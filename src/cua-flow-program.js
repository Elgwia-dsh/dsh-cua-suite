/**
 * cua-flow-program.js
 *
 * 这个函数会被序列化后放进 DSH 的 cua_run_code 程序环境里执行（见 cua-flow.js）。
 * 因此它必须完全自包含：不能引用模块级变量、import 或 Node 内置模块。
 * 单元测试可以直接在 Node 里传入一个假的 cua 对象调用它。
 *
 * 只面向 Windows（UI Automation）树：
 *   - [id] Role [flags] ["name"] = "value" ... patterns=["Invoke", ...]
 *
 * 支持的操作：observe / apply / wait / status。
 * 默认结果只回摘要；只有 observe 才回（过滤/截断后的）树。
 */
export async function runFlowProgram(cua, args) {
  'use strict';

  const START_LIMITS = Object.freeze({ maxElements: 600, maxDepth: 24 });
  const MIN_LIMITS = Object.freeze({ maxElements: 60, maxDepth: 12 });
  const MAX_LIMITS = Object.freeze({ maxElements: 4000, maxDepth: 48 });
  const RECEIPT_ROLES = new Set(['Text', 'ListItem', 'DataItem', 'Header', 'Heading', 'StaticText', 'Hyperlink', 'TabItem']);
  const BUTTON_ROLES = new Set(['Button', 'Hyperlink', 'MenuItem']);
  const INTERACTIVE_ROLES = new Set(['Button', 'Hyperlink', 'MenuItem', 'Edit', 'CheckBox', 'ComboBox', 'RadioButton',
    'ListItem', 'TreeItem', 'DataItem', 'TabItem', 'Slider', 'Spinner', 'SplitButton', 'Document']);
  const SECRET_LABEL = /(密码|口令|验证码|校验码|动态码|password|passwd|passcode|verification\s*code|\botp\b|\bsecret\b|\bpin\b)/i;
  const CACHE_KEY = '__dshCuaFlowCacheV1';
  const CONN_TTL_MS = 5 * 60 * 1000;
  const WINDOW_TTL_MS = 5 * 60 * 1000;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const clip = (text, n) => {
    const s = String(text ?? '');
    return s.length > n ? s.slice(0, Math.max(0, n - 1)) + '…' : s;
  };
  const errText = (error) => clip(error && error.message ? error.message : error, 320);

  // ---- 阶段耗时埋点（仅 args.profile === true 时随结果返回，日常调用零输出开销）----
  const PROFILE = args !== null && typeof args === 'object' && args.profile === true;
  const STARTED_AT = Date.now();
  const stages = {};
  const counts = {};
  const noteStage = (name, startedAt) => {
    stages[name] = (stages[name] ?? 0) + Math.max(0, Date.now() - startedAt);
    counts[name] = (counts[name] ?? 0) + 1;
  };
  const timed = async (name, fn) => {
    const startedAt = Date.now();
    try { return await fn(); } finally { noteStage(name, startedAt); }
  };
  const withTiming = (value) => {
    if (!PROFILE || !value || typeof value !== 'object' || Array.isArray(value)) return value;
    const rootStats = (() => { try { return globalThis[CACHE_KEY]?.stats; } catch { return null; } })();
    value.timing = {
      ms: Math.max(0, Date.now() - STARTED_AT), stages: { ...stages }, counts: { ...counts },
      cache: { caps: cacheUsed.caps, app: cacheUsed.app, window: cacheUsed.window },
      ...(rootStats ? { stats: rootStats } : {}),
    };
    return value;
  };
  const cacheUsed = { caps: false, app: false, window: false };

  // ---- 连接缓存：上次的 caps / App 句柄 / Window 句柄复用（TTL 内命中；任何失效都会回退重连）----
  const connStore = () => {
    try {
      const root = globalThis[CACHE_KEY] || (globalThis[CACHE_KEY] = {});
      if (!root.conn || typeof root.conn !== 'object') root.conn = { caps: null, apps: {}, windows: {} };
      if (!root.conn.apps || typeof root.conn.apps !== 'object') root.conn.apps = {};
      if (!root.conn.windows || typeof root.conn.windows !== 'object') root.conn.windows = {};
      return root.conn;
    } catch { return null; }
  };
  const windowCacheKey = (selector, windowId) => String(selector) + '\u0000' + String(windowId);
  function forgetWindowCache(windowId) {
    const conn = connStore();
    if (!conn) return;
    for (const key of Object.keys(conn.windows)) {
      if (String(conn.windows[key]?.windowId) === String(windowId)) delete conn.windows[key];
    }
  }
  function forgetCapsCache() {
    const conn = connStore();
    if (conn) conn.caps = null;
  }

  // ---- 跨会话持久化：窗口读取上限学习结果 + 调用/错误统计（可选，由 cua-flow.js 传入 statePath）----
  const STATE_PATH = typeof args?.statePath === 'string' && args.statePath ? args.statePath : null;
  let stateFs = null;
  if (STATE_PATH) {
    try {
      stateFs = await import('node:fs');
      const saved = JSON.parse(stateFs.readFileSync(STATE_PATH, 'utf8'));
      const root = globalThis[CACHE_KEY] || (globalThis[CACHE_KEY] = {});
      if (saved && typeof saved === 'object') {
        if (saved.windowLimits && typeof saved.windowLimits === 'object') {
          const existing = root.windowLimits && typeof root.windowLimits === 'object' ? root.windowLimits : {};
          root.windowLimits = { ...existing, ...saved.windowLimits };
        }
        if (saved.stats && typeof saved.stats === 'object') root.stats = saved.stats;
      }
    } catch { /* 文件不存在或不可读：首次运行忽略 */ }
  }
  function saveState() {
    if (!STATE_PATH || !stateFs) return;
    try {
      const root = globalThis[CACHE_KEY] || {};
      const limits = root.windowLimits && typeof root.windowLimits === 'object' ? root.windowLimits : {};
      const recent = Object.entries(limits)
        .filter(([, v]) => v && typeof v === 'object' && Number.isFinite(v.at))
        .sort((a, b) => b[1].at - a[1].at)
        .slice(0, 200);
      const saved = {
        version: 1,
        updatedAt: new Date().toISOString(),
        windowLimits: Object.fromEntries(recent),
        stats: root.stats && typeof root.stats === 'object' ? root.stats : { calls: 0, byStatus: {}, errorCodes: {} },
      };
      stateFs.writeFileSync(STATE_PATH, JSON.stringify(saved, null, 2), 'utf8');
    } catch { /* 持久化失败不影响主流程 */ }
  }
  function recordStat(status, extra) {
    try {
      const root = globalThis[CACHE_KEY] || (globalThis[CACHE_KEY] = {});
      const stats = root.stats && typeof root.stats === 'object' ? root.stats : (root.stats = { calls: 0, byStatus: {}, errorCodes: {} });
      if (!stats.byStatus) stats.byStatus = {};
      if (!stats.errorCodes) stats.errorCodes = {};
      stats.calls = (Number(stats.calls) || 0) + 1;
      const key = String(status || 'unknown').slice(0, 40);
      stats.byStatus[key] = (stats.byStatus[key] || 0) + 1;
      if (key === 'error') {
        const m = /^([A-Z][A-Z0-9_]{2,40})/.exec(String(extra?.summary ?? ''));
        const code = m ? m[1] : 'other-error';
        stats.errorCodes[code] = (stats.errorCodes[code] || 0) + 1;
      }
    } catch { /* ignore */ }
  }

  function scanString(s, i) {
    if (s[i] !== '"') return null;
    let j = i + 1;
    let escaped = false;
    while (j < s.length) {
      const c = s[j];
      if (escaped) { escaped = false; j += 1; continue; }
      if (c === '\\') { escaped = true; j += 1; continue; }
      if (c === '"') {
        const raw = s.slice(i, j + 1);
        let value;
        try { value = JSON.parse(raw); } catch { value = raw.slice(1, -1); }
        return { value, end: j + 1 };
      }
      j += 1;
    }
    return null;
  }

  function scanBracket(s, i) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    let k = i;
    while (k < s.length) {
      const c = s[k];
      if (inString) {
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') inString = false;
      } else if (c === '"') inString = true;
      else if (c === '[') depth += 1;
      else if (c === ']') {
        depth -= 1;
        if (depth === 0) {
          k += 1;
          const raw = s.slice(i, k);
          try { return { value: JSON.parse(raw), end: k }; } catch { return { value: raw, end: k }; }
        }
      }
      k += 1;
    }
    const raw = s.slice(i);
    return { value: raw, end: s.length };
  }

  function parseLine(line) {
    const m = /^(\s*)- \[([^\]]+)\] (\S+)(.*)$/.exec(line);
    if (!m) return null;
    const node = {
      id: m[2], role: m[3], name: undefined, value: undefined,
      attrs: {}, flags: {}, patterns: [],
      depth: Math.floor(m[1].length / 2), raw: line,
    };
    let rest = m[4];
    let i = 0;
    while (i < rest.length) {
      while (i < rest.length && /\s/.test(rest[i])) i += 1;
      if (i >= rest.length) break;
      if (rest[i] === '"') {
        const str = scanString(rest, i);
        if (!str) break;
        if (node.name === undefined) node.name = str.value;
        i = str.end;
        continue;
      }
      if (rest[i] === '=') {
        i += 1;
        while (i < rest.length && /\s/.test(rest[i])) i += 1;
        if (rest[i] === '"') {
          const str = scanString(rest, i);
          node.value = str ? str.value : undefined;
          i = str ? str.end : i + 1;
        } else {
          let j = i;
          while (j < rest.length && !/\s/.test(rest[j])) j += 1;
          node.value = rest.slice(i, j);
          i = j;
        }
        continue;
      }
      let j = i;
      while (j < rest.length && !/[\s=]/.test(rest[j])) j += 1;
      const key = rest.slice(i, j);
      i = j;
      while (i < rest.length && /\s/.test(rest[i])) i += 1;
      if (rest[i] === '=') {
        i += 1;
        while (i < rest.length && /\s/.test(rest[i])) i += 1;
        if (rest[i] === '"') {
          const str = scanString(rest, i);
          node.attrs[key] = str ? str.value : undefined;
          i = str ? str.end : i + 1;
        } else if (rest[i] === '[') {
          const bracket = scanBracket(rest, i);
          node.attrs[key] = bracket.value;
          i = bracket.end;
        } else {
          let k = i;
          while (k < rest.length && !/\s/.test(rest[k])) k += 1;
          const raw = rest.slice(i, k);
          node.attrs[key] = raw === 'true' ? true : raw === 'false' ? false : raw;
          i = k;
        }
        if (key === 'patterns' && Array.isArray(node.attrs[key])) node.patterns = node.attrs[key];
      } else if (key) {
        node.flags[key] = true;
        node.attrs[key] = true;
      }
    }
    return node;
  }

  function parseTree(text) {
    const nodes = [];
    let truncated = false;
    let incomplete = false;
    for (const rawLine of String(text ?? '').split(/\r?\n/)) {
      if (!rawLine.trim()) continue;
      if (rawLine.includes('[truncated:')) { truncated = true; continue; }
      if (/\[(?:Child list incomplete|One child could not be read)/.test(rawLine)) { incomplete = true; continue; }
      const node = parseLine(rawLine);
      if (node) { node.index = nodes.length; nodes.push(node); }
    }
    return { nodes, truncated, incomplete: truncated || incomplete };
  }

  function hashText(text) {
    let h1 = 0xdeadbeef ^ text.length;
    let h2 = 0x41c6ce57 ^ text.length;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
  }

  function isDisabled(n) { return n.flags.disabled === true || n.attrs.disabled === true; }
  function hasPattern(n, name) { return Array.isArray(n.patterns) && n.patterns.includes(name); }
  function normalizeLabel(text) {
    return String(text ?? '')
      .normalize('NFKC')
      .replace(/\s*\(\s*&?\s*[A-Za-z0-9]\s*\)\s*$/, '') // 去掉「打开(O)」「保存(&S)」尾部加速键标记
      .replace(/\s*(?:\.\.\.|…)\s*$/, '') // 去掉尾部省略号
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }
  // 精确名优先；无精确命中时再按归一化名（全半角/空白/加速键/省略号）匹配，仍须唯一。
  function findUniqueLabeled(nodes, predicate, label) {
    const exact = [];
    for (const n of nodes) if (predicate(n) && n.name === label) exact.push(n);
    if (exact.length === 1) return { node: exact[0], match: 'exact' };
    if (exact.length > 1) return { reason: 'ambiguous', count: exact.length };
    const target = normalizeLabel(label);
    if (!target) return { reason: 'not-found' };
    const near = [];
    for (const n of nodes) if (predicate(n) && normalizeLabel(n.name) === target) near.push(n);
    if (near.length === 1) return { node: near[0], match: 'normalized' };
    if (near.length > 1) return { reason: 'ambiguous', count: near.length };
    return { reason: 'not-found' };
  }
  function isWritableEdit(n) {
    if (n.role !== 'Edit' || isDisabled(n)) return false;
    if (n.attrs.valueWritable === false) return false;
    if (n.patterns.length > 0 && !hasPattern(n, 'Value')) return false;
    return true;
  }

  function findUnique(nodes, predicate) {
    const hits = [];
    for (const n of nodes) if (predicate(n)) hits.push(n);
    if (hits.length === 1) return { node: hits[0] };
    if (hits.length === 0) return { reason: 'not-found' };
    return { reason: 'ambiguous', count: hits.length };
  }

  function locateEdit(nodes, label) {
    return findUniqueLabeled(nodes, isWritableEdit, label);
  }

  function locateButton(nodes, label) {
    const invokable = findUniqueLabeled(nodes, (n) => BUTTON_ROLES.has(n.role) && !isDisabled(n) && hasPattern(n, 'Invoke'), label);
    if (invokable.node || invokable.reason === 'ambiguous') {
      return invokable.node ? { node: invokable.node, via: 'invoke' } : invokable;
    }
    // 部分 Win32 对话框把「打开(O)」等按钮暴露为 Other 且没有 Invoke pattern；
    // 只接受唯一同名的 Other，并回退到元素点击；歧义时仍停止。
    const fallback = findUniqueLabeled(nodes, (n) => n.role === 'Other' && !isDisabled(n)
      && n.attrs.offscreen !== true, label);
    if (fallback.node) {
      return { node: fallback.node, via: hasPattern(fallback.node, 'Invoke') ? 'invoke' : 'click' };
    }
    return fallback.reason === 'ambiguous' ? fallback : invokable;
  }

  function hasReceipt(nodes, until) {
    const needle = String(until ?? '').normalize('NFKC').toLowerCase();
    if (!needle) return false;
    for (const n of nodes) {
      if (!RECEIPT_ROLES.has(n.role)) continue;
      if (String(n.name ?? '').normalize('NFKC').toLowerCase().includes(needle)) return true;
      if (n.value !== undefined && String(n.value).normalize('NFKC').toLowerCase().includes(needle)) return true;
    }
    return false;
  }

  function validWaitFor(cond) {
    if (cond === undefined) return null;
    if (!cond || typeof cond !== 'object' || Array.isArray(cond)) return 'waitFor 必须是对象。';
    if (typeof cond.name !== 'string' || !cond.name.trim() || cond.name.length > 120) return 'waitFor.name 必须是非空字符串（≤120 字符）。';
    if (cond.role !== undefined && (typeof cond.role !== 'string' || !cond.role.trim())) return 'waitFor.role 必须是非空字符串。';
    const state = cond.state ?? 'present';
    if (!['present', 'gone', 'enabled', 'disabled'].includes(state)) return 'waitFor.state 只能是 present / gone / enabled / disabled。';
    return null;
  }

  // 语义条件：某个控件存在/消失/可用/不可用（名称精确或归一化匹配）。
  function waitForMet(nodes, cond) {
    const role = cond.role ? String(cond.role) : undefined;
    const target = normalizeLabel(cond.name);
    const hits = [];
    for (const n of nodes) {
      if (role && n.role !== role) continue;
      if (n.name === cond.name || (target && normalizeLabel(n.name) === target)) hits.push(n);
    }
    const state = cond.state ?? 'present';
    if (state === 'present') return hits.length > 0;
    if (state === 'gone') return hits.length === 0;
    if (state === 'enabled') return hits.length > 0 && hits.some((n) => !isDisabled(n));
    if (state === 'disabled') return hits.length > 0 && hits.every((n) => isDisabled(n));
    return false;
  }

  function isCheckedNode(n) {
    if (n.value === 'true' || n.attrs.checked === true || n.flags.checked === true
        || n.attrs.selected === true || n.flags.selected === true) return true;
    if (n.value === 'false' || n.attrs.checked === false || n.attrs.selected === false) return false;
    return undefined;
  }

  function descendantsOf(nodes, parentNode) {
    const out = [];
    for (let i = parentNode.index + 1; i < nodes.length; i += 1) {
      if (nodes[i].depth <= parentNode.depth) break;
      out.push(nodes[i]);
    }
    return out;
  }

  function locateChoiceControl(nodes, name) {
    const combo = findUniqueLabeled(nodes, (n) => n.role === 'ComboBox', name);
    if (combo.node || combo.reason === 'ambiguous') return combo;
    return findUniqueLabeled(nodes, (n) => n.role === 'List', name);
  }

  // 简单按键语法："Enter"、"Esc"、"Ctrl+S"、"Shift+Tab"（修饰键 ctrl/alt/shift/win）。
  function parseKeySpec(spec) {
    if (typeof spec !== 'string') return null;
    const raw = spec.trim();
    if (!raw || raw.length > 40) return null;
    const parts = raw.split('+').map((p) => p.trim()).filter(Boolean);
    if (parts.length === 0) return null;
    const key = parts[parts.length - 1];
    const modifiers = parts.slice(0, -1).map((p) => p.toLowerCase());
    if (!key || key.length > 20) return null;
    if (!modifiers.every((m) => ['ctrl', 'alt', 'shift', 'win'].includes(m))) return null;
    return { key, modifiers: [...new Set(modifiers)] };
  }

  function compactNode(n) {
    let s = '[' + n.id + '] ' + n.role;
    for (const flag of ['focused', 'disabled', 'selected', 'expanded', 'checked']) {
      if (n.flags[flag] === true || n.attrs[flag] === true) s += ' ' + flag;
    }
    if (n.attrs.valueWritable === true) s += ' valueWritable=true';
    if (n.name !== undefined) s += ' ' + JSON.stringify(clip(n.name, 240));
    if (n.value !== undefined && n.value !== n.name) s += ' = ' + JSON.stringify(clip(n.value, 360));
    return s.length > 900 ? s.slice(0, 899) + '…' : s;
  }

  function windowInfo(w) {
    return {
      windowId: String(w.windowId), title: w.title, bounds: w.bounds,
      ...(w.isOnScreen === false ? { isOnScreen: false } : {}),
    };
  }

  function clampInt(value, min, max) {
    return Math.max(min, Math.min(max, Math.trunc(Number(value) || 0)));
  }

  function windowLimitStore() {
    try {
      const root = globalThis[CACHE_KEY] || (globalThis[CACHE_KEY] = {});
      if (!root.windowLimits || typeof root.windowLimits !== 'object') root.windowLimits = {};
      return root.windowLimits;
    } catch { return null; }
  }

  function limitsForWindow(windowId) {
    const store = windowLimitStore();
    const hint = store ? store[String(windowId)] : null;
    if (hint && Number.isFinite(hint.maxElements) && Number.isFinite(hint.maxDepth)) {
      return {
        maxElements: clampInt(hint.maxElements, MIN_LIMITS.maxElements, MAX_LIMITS.maxElements),
        maxDepth: clampInt(hint.maxDepth, MIN_LIMITS.maxDepth, MAX_LIMITS.maxDepth),
      };
    }
    return { maxElements: START_LIMITS.maxElements, maxDepth: START_LIMITS.maxDepth };
  }

  function learnWindowLimits(windowId, parsed) {
    const nodes = Array.isArray(parsed?.nodes) ? parsed.nodes : [];
    if (nodes.length < 2) return;
    const maxNodeDepth = nodes.reduce((m, n) => Math.max(m, Number(n.depth) || 0), 0);
    const learned = {
      maxElements: clampInt(Math.ceil(nodes.length * 1.25) + 20, MIN_LIMITS.maxElements, MAX_LIMITS.maxElements),
      maxDepth: clampInt(maxNodeDepth + 2, MIN_LIMITS.maxDepth, MAX_LIMITS.maxDepth),
      nodes: nodes.length,
      at: Date.now(),
    };
    const store = windowLimitStore();
    if (store) store[String(windowId)] = learned;
    saveState();
  }

  async function readView(win, windowId, expand = true) {
    let lastError;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        let limits = limitsForWindow(windowId);
        let raw = await timed('getTree', () => win.getAccessibilityTree(limits));
        let parsed = await timed('parse', () => parseTree(raw));
        let expansions = 0;
        while (expand && parsed.incomplete && expansions < 4) {
          // 先按该窗口历史规模收紧读取；实际被截断时逐级扩读，并记住下次所需规模。
          const nextElements = Math.min(MAX_LIMITS.maxElements, Math.max(limits.maxElements * 2, limits.maxElements + 200));
          const nextDepth = Math.min(MAX_LIMITS.maxDepth, limits.maxDepth + 8);
          if (nextElements === limits.maxElements && nextDepth === limits.maxDepth) break;
          limits = { maxElements: nextElements, maxDepth: nextDepth };
          raw = await timed('getTree', () => win.getAccessibilityTree(limits));
          parsed = await timed('parse', () => parseTree(raw));
          expansions += 1;
        }
        const limitsUsed = { maxElements: limits.maxElements, maxDepth: limits.maxDepth, expansions };
        if (!parsed.incomplete) learnWindowLimits(windowId, parsed);
        const frame = hashText(String(windowId) + '\u0001' + String(raw ?? ''));
        const view = { raw: String(raw ?? ''), nodes: parsed.nodes, truncated: parsed.truncated,
          incomplete: parsed.incomplete, frame, at: Date.now(), windowId: String(windowId), limitsUsed };
        try {
          const store = globalThis[CACHE_KEY] || (globalThis[CACHE_KEY] = {});
          store.last = { windowId: view.windowId, frame: view.frame, raw: view.raw,
            incomplete: view.incomplete, at: view.at, limitsUsed: view.limitsUsed };
          if (!store.snapshots || typeof store.snapshots !== 'object') store.snapshots = {};
          store.snapshots[frame] = { windowId: view.windowId, frame, raw: view.raw,
            incomplete: view.incomplete, at: view.at, limitsUsed: view.limitsUsed };
          const snapKeys = Object.keys(store.snapshots);
          if (snapKeys.length > 8) {
            for (const key of snapKeys.slice(0, snapKeys.length - 8)) delete store.snapshots[key];
          }
        } catch { /* ignore cache failure */ }
        return view;
      } catch (error) {
        lastError = error;
        if (/WINDOW_CHANGED|no longer available/i.test(String(error?.message ?? ''))) {
          forgetWindowCache(windowId);
        }
        if (attempt >= 2 || !/NATIVE_ERROR|STALE_SNAPSHOT|AXError|transient|timed out|timeout/i.test(String(error?.message ?? ''))) throw error;
        await sleep(80 * (attempt + 1));
      }
    }
    throw lastError;
  }

  function patchView(view, win) {
    // Re-parse cached raw tree as fresh nodes (no shared mutable node objects).
    const parsed = parseTree(view.raw);
    return { raw: view.raw, nodes: parsed.nodes, truncated: parsed.truncated,
      incomplete: parsed.incomplete, frame: view.frame, at: view.at, windowId: view.windowId, win,
      limitsUsed: view.limitsUsed };
  }

  async function openApp(selector) {
    try {
      return await cua.getApp(selector);
    } catch (error) {
      const message = errText(error);
      const looksLikePath = /^(?:[a-zA-Z]:[\\/]|\\\\|\/)/.test(selector);
      if (looksLikePath || !/APP_NOT_FOUND|not\s*found|找不到/i.test(message)) throw error;
      let apps = [];
      try {
        apps = await timed('findApps', () => cua.findApps(selector));
      } catch {
        throw error;
      }
      if (!Array.isArray(apps)) throw error;
      const wanted = selector.trim().toLowerCase();
      const exact = apps.filter((app) => String(app && app.displayName || '').trim().toLowerCase() === wanted);
      if (exact.length === 1 && exact[0].id) return await cua.getApp(exact[0].id);
      if (exact.length > 1) {
        const names = exact.slice(0, 5).map((app) => clip(String(app.displayName || app.id || '?'), 32)).join('、');
        throw new Error('APP_AMBIGUOUS: 显示名「' + clip(selector, 60) + '」精确匹配多个应用：' + names);
      }
      if (apps.length > 0) {
        const names = apps.slice(0, 5).map((app) => clip(String(app.displayName || app.id || '?'), 32)).join('、');
        throw new Error('APP_NOT_FOUND: 显示名未精确匹配「' + clip(selector, 60) + '」；候选：' + names);
      }
      throw error;
    }
  }

  async function connect() {
    const conn = connStore();
    let caps;
    const capsHit = conn?.caps;
    if (capsHit && capsHit.value && Date.now() - capsHit.at >= 0 && Date.now() - capsHit.at < CONN_TTL_MS) {
      caps = capsHit.value;
      cacheUsed.caps = true;
    } else {
      caps = await timed('getCapabilities', () => cua.getCapabilities());
      if (conn && caps && caps.sessionLocked === false) conn.caps = { value: caps, at: Date.now() };
    }
    if (args.op === 'status') {
      return withTiming({ ok: true, value: {
        status: 'ok', platform: caps.platform, sessionLocked: caps.sessionLocked,
        systemInput: caps.systemInput, keyboard: caps.keyboard,
        methods: Array.isArray(caps.methods) ? caps.methods.length : undefined,
      } });
    }
    if (caps.sessionLocked !== false) return withTiming({ stop: { status: 'locked', summary: '桌面已锁定：已停止界面操作，请先解锁桌面。' } });
    const selector = String(args.app);
    // 快路径：已显式给出 windowId 且该窗口句柄仍在 TTL 内，直接复用，省掉 getApp/getWindows/getWindow。
    if (args.windowId !== undefined && conn) {
      const hit = conn.windows[windowCacheKey(selector, args.windowId)];
      if (hit && hit.win && hit.info && Date.now() - hit.at >= 0 && Date.now() - hit.at < WINDOW_TTL_MS) {
        cacheUsed.window = true;
        return withTiming({ caps, win: hit.win, windowId: String(args.windowId), info: hit.info });
      }
    }
    let app;
    const appHit = conn?.apps?.[selector];
    if (appHit && appHit.app && Date.now() - appHit.at >= 0 && Date.now() - appHit.at < CONN_TTL_MS) {
      app = appHit.app;
      cacheUsed.app = true;
    } else {
      app = await timed('getApp', () => openApp(selector));
      if (conn) conn.apps[selector] = { app, at: Date.now() };
    }
    let wins;
    try {
      wins = await timed('getWindows', () => app.getWindows());
    } catch (error) {
      // 缓存的 App 句柄可能随应用重启失效：丢弃缓存重取一次（不重放任何输入）。
      if (appHit) {
        if (conn) delete conn.apps[selector];
        app = await timed('getApp', () => openApp(selector));
        if (conn) conn.apps[selector] = { app, at: Date.now() };
        wins = await timed('getWindows', () => app.getWindows());
      } else {
        throw error;
      }
    }
    const list = wins.map(windowInfo);
    let chosen;
    if (args.windowId !== undefined) {
      chosen = wins.find((w) => String(w.windowId) === String(args.windowId));
      if (!chosen) return withTiming({ stop: { status: 'window-not-found', summary: '找不到指定的 windowId；请先用 observe（省略 windowId）重新选择。', windows: list } });
    } else {
      const visible = wins.filter((w) => w.isOnScreen !== false);
      if (visible.length !== 1) {
        return withTiming({ stop: { status: 'select-window', summary: '请从 windows 中选择一个 windowId 后重试。', windows: list } });
      }
      chosen = visible[0];
    }
    const win = await timed('getWindow', () => app.getWindow(chosen.windowId));
    const info = windowInfo(chosen);
    if (conn) conn.windows[windowCacheKey(selector, chosen.windowId)] = { win, info, windowId: String(chosen.windowId), at: Date.now() };
    return withTiming({ caps, win, windowId: String(chosen.windowId), info });
  }

  async function poll(match, timeoutMs) {
    const pollStartedAt = Date.now();
    const deadline = Date.now() + timeoutMs;
    let pause = 35;
    try {
      for (;;) {
        const view = await readView(win, windowId, false);
        if (match(view)) return view;
        const left = deadline - Date.now();
        if (left <= 0) return null;
        await sleep(Math.min(left, pause));
        pause = Math.min(pause * 1.6, 300);
      }
    } finally {
      noteStage('poll', pollStartedAt);
    }
  }

  let win;
  let windowId;
  let info;
  let view;
  let guard = typeof args.guard === 'string' ? args.guard : null;
  let initialFrame;
  const completed = { fields: [], path: [] };
  const result = (status, extra = {}) => {
    recordStat(status, extra);
    saveState();
    return withTiming({ status, ...extra });
  };

  try {
    if (!args || typeof args !== 'object' || typeof args.op !== 'string') {
      return result('error', { summary: '参数无效：需要 op。' });
    }
    if (!['observe', 'apply', 'wait', 'status', 'ocr', 'ocrSend'].includes(args.op)) {
      return result('error', { summary: '未知 op；可选 observe / apply / wait / status / ocr / ocrSend。' });
    }
    if (args.op !== 'status' && (typeof args.app !== 'string' || !args.app.trim())) {
      return result('error', { summary: '需要非空的 app 选择器。' });
    }
    const connected = await connect();
    if (connected.stop) return connected.stop;
    if (args.op === 'status') return withTiming({ ...connected.value });
    win = connected.win;
    windowId = connected.windowId;
    info = connected.info;

    // ---------------- ocr / ocrSend：自定义绘制窗口的快路径（截图→本地 OCR，不把图片送进模型）----------------
    if (args.op === 'ocr' || args.op === 'ocrSend') {
      const ocrPort = Number(args.ocrPort);
      const ocrToken = typeof args.ocrToken === 'string' ? args.ocrToken : '';
      if (!ocrPort || !ocrToken) return result('error', { summary: '本地 OCR 服务不可用（未启动）。' });
      const ocrFetch = async (imgPath, crop) => {
        let u = 'http://127.0.0.1:' + ocrPort + '/ocr?token=' + encodeURIComponent(ocrToken) + '&path=' + encodeURIComponent(imgPath);
        if (crop) u += '&crop=' + encodeURIComponent(crop.x0 + ',' + crop.y0 + ',' + crop.x1 + ',' + crop.y1);
        const res = await fetch(u, { signal: AbortSignal.timeout(30000) });
        const json = await res.json().catch(() => null);
        if (!res.ok || !json || !json.ok) throw new Error('OCR 失败：' + String(json && json.error || ('HTTP ' + res.status)));
        const ox = crop ? crop.x0 : 0;
        const oy = crop ? crop.y0 : 0;
        const lines = (json.lines || []).map((l) => ({
          t: String(l.t ?? ''), s: l.s,
          x: Math.round((Number(l.cx) || 0) + ox), y: Math.round((Number(l.cy) || 0) + oy),
        })).sort((a, b) => (a.y - b.y) || (a.x - b.x));
        return { lines, ms: Number(json.ms) || 0 };
      };
      const shotOnce = async () => {
        const shot = await timed('getScreenshot', () => win.getScreenshot());
        return { path: shot.path, width: shot.width, height: shot.height };
      };
      const ocrShot = async (crop) => {
        const sh = await shotOnce();
        const ocr = await timed('ocr', () => ocrFetch(sh.path, crop));
        return { width: sh.width, height: sh.height, lines: ocr.lines };
      };

      if (args.op === 'ocr') {
        const shot = await shotOnce();
        const terms = typeof args.query === 'string'
          ? args.query.split('|').map((s) => s.trim()).filter(Boolean) : [];
        const ocr = await timed('ocr', () => ocrFetch(shot.path, null));
        let lines = ocr.lines;
        if (terms.length > 0) {
          lines = lines.filter((l) => terms.some((t) => normalizeLabel(l.t).includes(normalizeLabel(t))));
        }
        const maxLines = Math.max(1, Math.min(80, Number.isFinite(args.maxLines) ? Math.trunc(args.maxLines) : 40));
        const total = lines.length;
        const kept = lines.slice(0, maxLines);
        return result('observed', {
          width: shot.width, height: shot.height,
          count: total, returned: kept.length,
          ...(kept.length < total ? { linesTruncated: true } : {}),
          lines: kept.map((l) => ({ t: clip(l.t, 80), x: l.x, y: l.y })),
          summary: '本地 OCR 完成（' + total + ' 行）。',
        });
      }

      // ---- ocrSend：to + text ----
      const to = typeof args.to === 'string' ? args.to.trim() : '';
      const text = typeof args.text === 'string' ? args.text : '';
      if (!to || to.length > 80) return result('error', { summary: 'ocrSend 需要 1..80 字符的 to（联系人/会话名）。' });
      if (!text.trim() || text.length > 2000) return result('error', { summary: 'ocrSend 需要 1..2000 字符且非空的 text。' });
      const toN = normalizeLabel(to);
      const textN = normalizeLabel(text);
      const compact = (s) => normalizeLabel(s).replace(/\s+/g, '');
      const textC = compact(text);
      const isHeaderLine = (l, w, h) => l.x > w * 0.15 && l.y < h * 0.13;
      // 只接受归一化后完全相等的联系人/标题；包含式匹配只用于给出近似候选，绝不用于点击或通过校验。
      const exactText = (line, target) => normalizeLabel(line.t) === target;
      // 1) 先只 OCR 顶部标题条（快）；标题已是目标会话时无需全图 OCR
      const shot0 = await shotOnce();
      const topH = Math.max(40, Math.round(shot0.height * 0.16));
      const headerLinesScan = async () => {
        const v = await ocrShot({ x0: 0, y0: 0, x1: shot0.width, y1: topH });
        return v.lines.filter((l) => isHeaderLine(l, v.width, v.height)).map((l) => normalizeLabel(l.t));
      };
      const headerMatches = (lines) => lines.some((l) => l === toN);
      let headerLines = await headerLinesScan();
      let headerText = headerLines.join(' ');
      let clickedContact = false;
      if (!headerMatches(headerLines)) {
        const v0 = await ocrShot(null);
        const left = v0.lines.filter((l) => l.x < v0.width * 0.5);
        const exact = left.filter((l) => exactText(l, toN));
        if (exact.length === 0) {
          const hints = [...new Set(left.map((l) => l.t).filter((t) => {
            const n = normalizeLabel(t);
            return n !== toN && n.includes(toN);
          }).map((t) => clip(t, 40)))].slice(0, 8);
          return result('not-found', {
            summary: '左侧会话列表里没有与「' + clip(to, 40) + '」精确同名的会话；未点击。'
              + (hints.length ? '近似候选：' + hints.join('、') + '（名称可能带未读角标/时间，或只是包含该词；未猜选，请让用户确认）。' : '请先让该会话出现在列表里（或滚动/搜索）。'),
            header: clip(headerText, 60),
            ...(hints.length ? { nearCandidates: hints } : {}),
          });
        }
        if (exact.length > 1) {
          return result('ambiguous', {
            summary: '左侧列表里有 ' + exact.length + ' 处与「' + clip(to, 40) + '」同名的条目；未点击。请让用户指定是哪一个（例如先在界面里选中目标会话，或换一个唯一、精确的名称重试）。',
            header: clip(headerText, 60),
            candidates: exact.map((l) => ({ text: clip(l.t, 40), x: l.x, y: l.y })),
          });
        }
        const target = exact[0];
        const c = await timed('click', () => win.click([target.x, target.y]));
        if (!c || c.dispatched !== true) return result('not-dispatched', { summary: '点击联系人「' + clip(to, 40) + '」未确认派发。' });
        clickedContact = true;
        await sleep(700);
        // 2) 只 OCR 顶部标题区，确认已切换到目标会话（标题必须精确等于目标名）
        headerLines = await headerLinesScan();
        headerText = headerLines.join(' ');
        if (!headerMatches(headerLines)) {
          return result('header-mismatch', { summary: '点击后顶部标题与「' + clip(to, 40) + '」不完全一致；未输入任何内容。', header: clip(headerText, 60) });
        }
      }
      // 右侧聊天区（排除左侧会话列表与底部输入区）的 OCR 行；发送前先取基线，只有“新出现”的匹配行才算发送成功
      const rightCropOf = (sh) => ({
        x0: Math.round(sh.width * 0.45), y0: Math.round(sh.height * 0.14),
        x1: sh.width, y1: Math.round(sh.height * 0.80),
      });
      const scanRightLines = async () => {
        const sh = await shotOnce();
        const v = await ocrShot(rightCropOf(sh));
        return v.lines.map((l) => normalizeLabel(l.t));
      };
      const baselineMatches = (await scanRightLines()).filter((l) => l.includes(textN)).length;
      // 3) 点输入区 → 键入 → 回车发送
      const layout = await shotOnce();
      const ic = await timed('click', () => win.click([Math.round(layout.width * 0.5), Math.round(layout.height * 0.90)]));
      if (!ic || ic.dispatched !== true) return result('not-dispatched', { summary: '点击输入区未确认派发。' });
      await sleep(250);
      const typed = await timed('typeText', () => win.typeText(text));
      if (!typed || typed.dispatched !== true) return result('not-dispatched', { summary: '消息文本未确认派发；未发送。' });
      await sleep(350);
      const pressed = await timed('pressKey', () => win.pressKey('Enter'));
      if (!pressed || pressed.dispatched !== true) return result('not-dispatched', { summary: '回车未确认派发；未确认发送。' });
      await sleep(900);
      const verify = async () => {
        const lines = await scanRightLines();
        const after = lines.filter((l) => l.includes(textN)).length;
        // 历史上的相同文本不算：必须有比发送前基线更多的新匹配行（发送前没有 → 至少 1 行；发送前已有 → 还需再多）
        return { ok: after > baselineMatches, after, baselineMatches };
      };
      let check = await verify();
      let sendButtonClicked = false;
      let sendButtonSkipped = false;
      if (!check.ok) {
        // 回车可能只是换行：先看输入区里是否仍有待发送文本；没有就不点“发送”按钮，避免 Enter 已发送但 OCR 延迟时重复发送
        const sh2 = await shotOnce();
        const iv = await ocrShot({
          x0: Math.round(sh2.width * 0.30), y0: Math.round(sh2.height * 0.80),
          x1: sh2.width, y1: sh2.height,
        });
        const inputHasText = iv.lines.some((l) => compact(l.t).includes(textC));
        if (inputHasText) {
          const vr = await ocrShot(null);
          const btn = vr.lines.find((l) => ['发送', 'send'].includes(normalizeLabel(l.t)));
          if (btn) {
            const bc = await timed('click', () => win.click([btn.x, btn.y]));
            if (bc && bc.dispatched === true) {
              sendButtonClicked = true;
              await sleep(800);
              check = await verify();
            }
          }
        } else {
          sendButtonSkipped = true;
        }
      }
      if (check.ok) {
        return result('sent', {
          to, text: clip(text, 60),
          ...(clickedContact ? { openedConversation: true } : {}),
          header: clip(headerText, 40),
          newBubbleConfirmed: true, matchedLines: check.after, baselineMatches: check.baselineMatches,
          ...(sendButtonClicked ? { sentViaButton: true } : {}),
          summary: '已在「' + clip(to, 40) + '」发送，并确认到发送后新出现的消息气泡。',
        });
      }
      return result('unverified', {
        header: clip(headerText, 40),
        matchedLines: check.after, baselineMatches: check.baselineMatches,
        ...(sendButtonSkipped ? { sendButtonSkipped: true } : {}),
        summary: '未确认到新出现的消息气泡（发送前右侧已有匹配 ' + check.baselineMatches + ' 行；发送后 ' + check.after + ' 行）。'
          + (sendButtonSkipped ? '输入区已无待发送文本，未再点发送按钮；' : '')
          + '请核对界面，不要盲目重发。',
      });
    }

    // ---------------- observe ----------------
    if (args.op === 'observe') {
      const reuseMs = Number.isInteger(args.reuseMs) ? Math.max(1, Math.min(500, args.reuseMs)) : 0;
      let reused = false;
      // diff 需要上一帧快照；readView 会用当前树覆盖 CACHE.last，所以必须在读取前取出。
      let prior = null;
      if (args.diff === true && typeof args.frame === 'string') {
        try {
          const root = globalThis[CACHE_KEY];
          const snap = root?.snapshots?.[args.frame];
          if (snap && snap.windowId === windowId && typeof snap.raw === 'string') prior = snap;
          else if (root?.last && root.last.windowId === windowId && root.last.frame === args.frame && typeof root.last.raw === 'string') prior = root.last;
        } catch { /* ignore cache */ }
      }
      if (reuseMs > 0 && typeof args.frame === 'string') {
        try {
          const cache = globalThis[CACHE_KEY]?.last;
          if (cache && cache.windowId === windowId && cache.frame === args.frame
              && !cache.incomplete && Date.now() - cache.at >= 0 && Date.now() - cache.at <= reuseMs) {
            view = patchView({ raw: cache.raw, frame: cache.frame, incomplete: cache.incomplete, at: cache.at, windowId: cache.windowId, limitsUsed: cache.limitsUsed }, win);
            reused = true;
          }
        } catch { /* ignore cache */ }
      }
      if (!view) view = await readView(win, windowId);
      const changed = typeof args.frame === 'string' ? view.frame !== args.frame : undefined;
      if (typeof args.frame === 'string' && changed === false) {
        return result('unchanged', { frame: view.frame, changed: false, reused: reused || undefined,
          window: { windowId, title: info.title, bounds: info.bounds } });
      }
      const terms = typeof args.query === 'string'
        ? args.query.split('|').map((s) => s.trim()).filter(Boolean) : [];
      const interactiveOnly = args.interactiveOnly === true;
      const collect = (nodes) => {
        const rows = [];
        let considered = 0;
        let matched = 0;
        for (const n of nodes) {
          if (interactiveOnly && !INTERACTIVE_ROLES.has(n.role)) continue;
          if (['Document', 'Window', 'Pane', 'Other', 'Group', 'List', 'Tree', 'Tab', 'MenuBar', 'Table'].includes(n.role)) {
            if (!n.name || n.role === 'Document' || n.role === 'Window') continue;
          }
          if (!n.name && n.value === undefined && !['Edit', 'Button', 'CheckBox', 'ComboBox'].includes(n.role)) continue;
          considered += 1;
          if (terms.length > 0) {
            const hay = ((n.name ?? '') + '\u0000' + (n.value ?? '') + '\u0000' + compactNode(n)).toLowerCase();
            if (!terms.some((t) => hay.includes(t.toLowerCase()))) continue;
          }
          matched += 1;
          rows.push({ id: n.id, line: compactNode(n) });
        }
        return { rows, considered, matched };
      };
      const current = collect(view.nodes);
      let lines = current.rows.map((r) => r.line);
      let diffCounts;
      if (prior) {
        const prev = collect(parseTree(prior.raw).nodes);
        const prevMap = new Map(prev.rows.map((r) => [r.id, r.line]));
        const curMap = new Map(current.rows.map((r) => [r.id, r.line]));
        const diffLines = [];
        let added = 0;
        let updated = 0;
        let removed = 0;
        let unchanged = 0;
        for (const r of current.rows) {
          const old = prevMap.get(r.id);
          if (old === undefined) { added += 1; diffLines.push('+ ' + r.line); }
          else if (old !== r.line) { updated += 1; diffLines.push('~ ' + r.line); }
          else unchanged += 1;
        }
        for (const r of prev.rows) {
          if (!curMap.has(r.id)) { removed += 1; diffLines.push('- ' + r.line); }
        }
        lines = diffLines;
        diffCounts = { added, changed: updated, removed, unchanged };
      }
      const maxChars = Math.max(500, Math.min(12000, Number.isFinite(args.maxChars) ? Math.trunc(args.maxChars) : 6000));
      let text = lines.join('\n');
      let outputTruncated = false;
      if (text.length > maxChars) {
        let cut = text.lastIndexOf('\n', maxChars);
        if (cut < maxChars * 0.5) cut = maxChars;
        text = text.slice(0, cut);
        outputTruncated = true;
      }
      const out = {
        status: 'observed', frame: view.frame,
        ...(changed !== undefined ? { changed } : {}),
        window: { windowId, title: info.title, bounds: info.bounds },
        counts: { considered: current.considered, matched: current.matched, returned: text ? text.split('\n').length : 0 },
        ...(diffCounts ? { diffCounts, diffBase: args.frame } : {}),
        ...(interactiveOnly ? { interactiveOnly: true } : {}),
        ...(view.truncated || view.incomplete ? { treeTruncated: true } : {}),
        ...(outputTruncated ? { outputTruncated: true } : {}),
        ...(reused ? { reused: true } : {}),
        ...(view.limitsUsed ? { readLimits: view.limitsUsed } : {}),
        ...(text ? { tree: text } : {}),
      };
      recordStat('observed', out);
      saveState();
      return withTiming(out);
    }

    // ---------------- apply / wait ----------------
    if (args.op === 'wait') {
      const timeoutMs = Math.max(50, Math.min(15000, Number.isFinite(args.timeoutMs) ? Math.trunc(args.timeoutMs) : 3000));
      const hasUntil = typeof args.until === 'string' && args.until.trim().length > 0;
      const hasFrame = typeof args.frame === 'string' && args.frame.length > 0;
      const waitForError = validWaitFor(args.waitFor);
      if (waitForError) return result('error', { summary: waitForError });
      const hasWaitFor = args.waitFor !== undefined;
      if (!hasUntil && !hasFrame && !hasWaitFor) return result('error', { summary: 'wait 需要 until、frame 或 waitFor。' });
      view = await readView(win, windowId);
      initialFrame = view.frame;
      const check = (v) => (hasWaitFor ? waitForMet(v.nodes, args.waitFor)
        : hasUntil ? hasReceipt(v.nodes, args.until) : v.frame !== args.frame);
      const waitSummary = hasWaitFor ? '等待控件状态' : hasUntil ? '等待回执' : '等待窗口变化';
      if (check(view)) {
        return result('matched', {
          frame: view.frame, changed: hasFrame ? view.frame !== args.frame : false,
          ...(hasUntil ? { receipts: [args.until] } : {}),
          ...(hasWaitFor ? { waitFor: true } : {}),
          ...(hasUntil || hasWaitFor ? { already: true } : {}),
          summary: hasWaitFor ? '等待条件已经满足。' : hasUntil ? '回执已经出现。' : '窗口已经变化。',
        });
      }
      const found = await poll(check, timeoutMs);
      if (found) {
        return result('matched', {
          frame: found.frame, changed: found.frame !== initialFrame,
          ...(hasUntil ? { receipts: [args.until] } : {}),
          ...(hasWaitFor ? { waitFor: true } : {}),
          summary: hasWaitFor ? '等到控件状态。' : hasUntil ? '等到回执。' : '窗口已变化。',
        });
      }
      const latest = await readView(win, windowId);
      return result('timeout', { frame: latest.frame, changed: latest.frame !== initialFrame,
        summary: waitSummary + '超时；请核对界面，不要盲目重放输入。' });
    }

    // apply
    const fields = args.fields === undefined ? [] : args.fields;
    if (!Array.isArray(fields) || fields.length > 12
        || fields.some((pair) => !Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || !pair[0].trim() || typeof pair[1] !== 'string')) {
      return result('error', { summary: 'fields 需要 [标签, 值] 字符串数组，最多 12 项。' });
    }
    const path = args.path === undefined ? [] : args.path;
    if (!Array.isArray(path) || path.length > 8 || path.some((x) => typeof x !== 'string' || !x.trim())) {
      return result('error', { summary: 'path 需要按钮名称字符串数组，最多 8 项。' });
    }
    if (args.submit !== undefined && (typeof args.submit !== 'string' || !args.submit.trim())) {
      return result('error', { summary: 'submit 需要非空按钮名称。' });
    }
    const keysInput = args.keys === undefined ? [] : args.keys;
    if (!Array.isArray(keysInput) || keysInput.length > 8 || keysInput.some((k) => !parseKeySpec(k))) {
      return result('error', { summary: 'keys 需要 0..8 个按键字符串，如 "Enter"、"Esc"、"Ctrl+S"（修饰键 ctrl/alt/shift/win）。' });
    }
    const checksInput = args.checks === undefined ? [] : args.checks;
    if (!Array.isArray(checksInput) || checksInput.length > 8
        || checksInput.some((c) => !c || typeof c !== 'object' || typeof c.name !== 'string' || !c.name.trim()
          || (c.state !== undefined && typeof c.state !== 'boolean'))) {
      return result('error', { summary: 'checks 需要 [{name, state?}] 数组，state 为布尔（默认 true），最多 8 项。' });
    }
    const choicesInput = args.choices === undefined ? [] : args.choices;
    if (!Array.isArray(choicesInput) || choicesInput.length > 8
        || choicesInput.some((c) => !c || typeof c !== 'object' || typeof c.name !== 'string' || !c.name.trim()
          || typeof c.value !== 'string' || !c.value.trim())) {
      return result('error', { summary: 'choices 需要 [{name, value}] 数组，最多 8 项；name 为下拉/列表控件名，value 为选项名。' });
    }
    if (fields.length === 0 && path.length === 0 && typeof args.submit !== 'string'
        && keysInput.length === 0 && checksInput.length === 0 && choicesInput.length === 0) {
      return result('error', { summary: 'apply 至少需要 fields、path、checks、choices、keys、submit 之一。' });
    }
    for (const [label] of fields) {
      if (SECRET_LABEL.test(label)) return result('error', { summary: '检测到疑似密码/验证码字段「' + clip(label, 40) + '」：cua_flow 不填写此类字段，请由用户本人输入。' });
    }
    const until = typeof args.until === 'string' && args.until.trim() ? args.until.trim() : undefined;
    if (until !== undefined && (until.length > 240 || /[\u0000-\u0008\u000b-\u001f]/.test(until))) {
      return result('error', { summary: 'until 必须是 1..240 字符的短回执。' });
    }
    const waitForError = validWaitFor(args.waitFor);
    if (waitForError) return result('error', { summary: waitForError });
    const waitForCond = args.waitFor;
    const timeoutMs = Math.max(50, Math.min(15000, Number.isFinite(args.timeoutMs) ? Math.trunc(args.timeoutMs) : 3000));
    const originalFrame = typeof args.frame === 'string' ? args.frame : undefined;
    view = await readView(win, windowId);
    initialFrame = view.frame;
    if (until && hasReceipt(view.nodes, until) && (!waitForCond || waitForMet(view.nodes, waitForCond))) {
      return result('matched', { frame: view.frame, changed: originalFrame ? view.frame !== originalFrame : false,
        already: true, receipts: [until], summary: '回执已经在界面中，未发送任何输入。' });
    }
    if (originalFrame && view.frame !== originalFrame) {
      return result('stale', { frame: view.frame, summary: '界面已变化（frame 不符）；请先 observe 再决定。' });
    }

    const fail = (status, summary, extra = {}) => result(status, { frame: view.frame, changed: view.frame !== initialFrame,
      completed, ...guardSet(), ...extra, summary });
    const guardSet = () => (guard ? { guard } : {});
    const setGuard = (next) => { guard = next; };

    const buttonSignature = (label, frame) => hashText(windowId + '|' + label + '|' + frame);
    const invokeLabel = async (label, phase, changeTimeoutMs) => {
      let located = locateButton(view.nodes, label);
      // 界面刷新可能正处中间态（上一动作后控件短暂消失/树不完整）：只重读，不重放输入。
      for (let attempt = 0; attempt < 2 && (!located.node || view.incomplete); attempt += 1) {
        await sleep(100 * (attempt + 1));
        view = await readView(win, windowId, true);
        located = locateButton(view.nodes, label);
      }
      if (!located.node) {
        return { stop: result(located.reason === 'ambiguous' ? 'button-ambiguous' : 'button-not-found', {
          frame: view.frame, changed: view.frame !== initialFrame, completed, ...guardSet(),
          label, phase, summary: located.reason === 'ambiguous' ? '按钮名称不唯一：「' + clip(label, 60) + '」，未发送输入。' : '找不到可调用的按钮「' + clip(label, 60) + '」，未发送输入。',
        }) };
      }
      const signature = buttonSignature(label, view.frame);
      if (guard === signature && originalFrame !== view.frame) {
        return { stop: result('repeat-blocked', {
          frame: view.frame, changed: false, completed, guard, label, phase,
          summary: '检测到重复提交（同一界面状态下再次触发「' + clip(label, 60) + '」）；已阻止。若确需重复，请先 observe 并显式传当前 frame。',
        }) };
      }
      const before = view.frame;
      const response = located.via === 'click'
        ? await timed('click', () => win.click(located.node.id))
        : await timed('invoke', () => win.invoke(located.node.id));
      if (!response || response.dispatched !== true) {
        return { stop: result('not-dispatched', { frame: view.frame, changed: view.frame !== initialFrame, completed, ...guardSet(),
          label, phase, summary: '按钮「' + clip(label, 60) + '」未确认派发。' }) };
      }
      setGuard(signature);
      // 等待界面回应（不是等待最终成功；最终成功另由 until 判定）
      let changed = null;
      let closed = false;
      try {
        changed = await poll((v) => v.frame !== before, Math.min(changeTimeoutMs, 3000));
      } catch (error) {
        // 对话框类窗口被确定/取消后直接销毁：这是合法的界面回应，不能当成错误。
        if (/WINDOW_CHANGED|no longer available/i.test(String(error?.message ?? error))) {
          closed = true;
          forgetWindowCache(windowId);
        } else {
          throw error;
        }
      }
      if (closed) {
        windowClosed = true;
        view = null;
        return { ok: true, closed: true };
      }
      view = changed ?? await readView(win, windowId);
      if (!changed && phase === 'path') {
        return { stop: result('no-progress', { frame: view.frame, changed: view.frame !== initialFrame, completed, guard,
          label, phase, summary: '点击「' + clip(label, 60) + '」后界面无变化；已停止，请重新观察。' }) };
      }
      return { ok: true };
    };

    let windowClosed = false;
    // 1) path buttons (sequential; each must be unique and invokable)
    for (let i = 0; i < path.length; i += 1) {
      const label = path[i];
      const step = await invokeLabel(label, 'path', timeoutMs);
      if (step.stop) return step.stop;
      completed.path.push(label);
      if (step.closed && (i < path.length - 1 || fields.length > 0 || checksInput.length > 0
          || choicesInput.length > 0 || keysInput.length > 0 || typeof args.submit === 'string')) {
        return result('done', { frame: null, changed: true, completed, ...guardSet(), windowClosed: true,
          summary: '操作后窗口已关闭，剩余步骤未执行。' });
      }
    }

    // 2) fields: re-read, preflight all labels, then set/verify one by one
    if (fields.length > 0) {
      if (!view) view = await readView(win, windowId);
      if (path.length > 0) view = await readView(win, windowId);
      const plan = [];
      for (const [label, value] of fields) {
        if (view.incomplete) return fail('incomplete-tree', '当前界面树不完整，无法可靠定位字段；请先 observe 并缩小范围。', { label });
        const located = locateEdit(view.nodes, label);
        if (!located.node) {
          return fail(located.reason === 'ambiguous' ? 'field-ambiguous' : 'field-not-found',
            located.reason === 'ambiguous' ? '字段名称不唯一：「' + clip(label, 60) + '」，未修改任何字段。' : '找不到可写的文本字段「' + clip(label, 60) + '」，未修改任何字段。',
            { label });
        }
        plan.push([label, value, located.node]);
      }
      for (const [label, value] of plan) {
        const found = locateEdit(view.nodes, label);
        if (!found.node) return fail(found.reason === 'ambiguous' ? 'field-ambiguous' : 'field-not-found',
          '字段「' + clip(label, 60) + '」在执行中变得不唯一或消失；已停止，请重新观察。', { label });
        if ((found.node.value ?? '') === value) {
          completed.fields.push([label, 'unchanged']);
          continue;
        }
        const response = await timed('setValue', () => win.setValue(found.node.id, value));
        if (!response || response.dispatched !== true) {
          return fail('not-dispatched', '字段「' + clip(label, 60) + '」未确认写入；已停止。', { label });
        }
        view = await readView(win, windowId);
        const after = locateEdit(view.nodes, label);
        if (!after.node || (after.node.value ?? '') !== value) {
          return fail('value-mismatch', '字段「' + clip(label, 60) + '」写入后回读不一致；已停止，尚未提交。', { label });
        }
        completed.fields.push([label, 'set']);
      }
    }

    // 2.5) checks：勾选/取消勾选 CheckBox、选中 RadioButton（UIA Toggle / SelectionItem）
    if (checksInput.length > 0) {
      if (!view) view = await readView(win, windowId);
      const checkPredicate = (n) => n.role === 'CheckBox' || n.role === 'RadioButton' || hasPattern(n, 'Toggle');
      for (const item of checksInput) {
        const wanted = item.state === undefined ? true : item.state;
        const located = findUniqueLabeled(view.nodes, checkPredicate, item.name);
        if (!located.node) {
          return fail(located.reason === 'ambiguous' ? 'check-ambiguous' : 'check-not-found',
            located.reason === 'ambiguous' ? '勾选控件名称不唯一：「' + clip(item.name, 60) + '」，未修改。' : '找不到勾选控件「' + clip(item.name, 60) + '」，未修改。',
            { name: item.name });
        }
        const node = located.node;
        if (isCheckedNode(node) === wanted) {
          (completed.checks ??= []).push([item.name, 'unchanged']);
          continue;
        }
        if (node.role === 'RadioButton' && !wanted) {
          return fail('action-unsupported', '单选框不能直接取消选中：「' + clip(item.name, 60) + '」；请改选同组另一个单选项。', { name: item.name });
        }
        let action = null;
        if (hasPattern(node, 'Toggle') && node.role !== 'RadioButton') action = 'Toggle.Toggle';
        else if (hasPattern(node, 'SelectionItem') && wanted) action = 'SelectionItem.Select';
        if (!action) {
          return fail('action-unsupported', '控件「' + clip(item.name, 60) + '」不支持勾选操作（没有 Toggle/SelectionItem 模式）。', { name: item.name });
        }
        const response = await timed('performAction', () => win.performAction(node.id, action));
        if (!response || response.dispatched !== true) {
          return fail('not-dispatched', '勾选控件「' + clip(item.name, 60) + '」未确认派发。', { name: item.name });
        }
        view = await readView(win, windowId);
        const after = findUniqueLabeled(view.nodes, checkPredicate, item.name);
        if (!after.node || isCheckedNode(after.node) !== wanted) {
          return fail('check-mismatch', '勾选状态回读不一致：「' + clip(item.name, 60) + '」；已停止。', { name: item.name });
        }
        (completed.checks ??= []).push([item.name, wanted ? 'checked' : 'unchecked']);
      }
    }

    // 2.6) choices：下拉框/列表选唯一项（UIA SelectionItem.Select）
    if (choicesInput.length > 0) {
      const itemPredicate = (n) => n.role === 'ListItem' || n.role === 'TreeItem' || n.role === 'DataItem';
      for (const item of choicesInput) {
        if (!view) view = await readView(win, windowId);
        const located = locateChoiceControl(view.nodes, item.name);
        if (!located.node) {
          return fail(located.reason === 'ambiguous' ? 'choice-ambiguous' : 'choice-not-found',
            located.reason === 'ambiguous' ? '选择控件名称不唯一：「' + clip(item.name, 60) + '」，未修改。' : '找不到下拉/列表控件「' + clip(item.name, 60) + '」，未修改。',
            { name: item.name });
        }
        const kids = descendantsOf(view.nodes, located.node);
        const option = findUniqueLabeled(kids, itemPredicate, item.value);
        if (!option.node) {
          return fail(option.reason === 'ambiguous' ? 'option-ambiguous' : 'option-not-found',
            option.reason === 'ambiguous' ? '选项名不唯一：「' + clip(item.value, 40) + '」，未修改。' : '控件「' + clip(item.name, 40) + '」里找不到选项「' + clip(item.value, 40) + '」，未修改。',
            { name: item.name, value: item.value });
        }
        if (!hasPattern(option.node, 'SelectionItem')) {
          return fail('action-unsupported', '选项「' + clip(item.value, 40) + '」不支持 SelectionItem.Select，未修改。', { name: item.name, value: item.value });
        }
        const response = await timed('performAction', () => win.performAction(option.node.id, 'SelectionItem.Select'));
        if (!response || response.dispatched !== true) {
          return fail('not-dispatched', '选项「' + clip(item.value, 40) + '」未确认派发。', { name: item.name, value: item.value });
        }
        view = await readView(win, windowId);
        const afterControl = locateChoiceControl(view.nodes, item.name);
        let ok = false;
        if (afterControl.node) {
          const afterKids = descendantsOf(view.nodes, afterControl.node);
          ok = afterKids.some((n) => itemPredicate(n)
            && (n.attrs.selected === true || n.flags.selected === true)
            && (n.name === item.value || normalizeLabel(n.name) === normalizeLabel(item.value)));
        }
        if (!ok) {
          return fail('choice-mismatch', '选择「' + clip(item.value, 40) + '」后回读未确认选中；已停止。', { name: item.name, value: item.value });
        }
        (completed.choices ??= []).push([item.name, item.value]);
      }
    }

    // 3) submit / receipt
    let submitted;
    if (typeof args.submit === 'string') {
      const step = await invokeLabel(args.submit, 'submit', timeoutMs);
      if (step.stop) return step.stop;
      submitted = args.submit;
      if (step.closed) windowClosed = true;
    }
    // 3.5) keys：字段/选择/提交之后发送按键（如 Ctrl+S、Enter、Esc）
    if (keysInput.length > 0) {
      if (windowClosed) {
        return result(submitted ? 'submitted' : 'done', { frame: null, changed: true, completed, ...guardSet(),
          ...(submitted ? { submitted } : {}), windowClosed: true, summary: '窗口已关闭，剩余按键未发送。' });
      }
      for (const spec of keysInput) {
        const parsedKey = parseKeySpec(spec);
        const response = await timed('pressKey', () => win.pressKey(parsedKey.key, parsedKey.modifiers));
        if (!response || response.dispatched !== true) {
          return fail('not-dispatched', '按键「' + clip(spec, 30) + '」未确认派发；已停止。');
        }
        (completed.keys ??= []).push(spec);
      }
      try {
        view = await readView(win, windowId);
      } catch (error) {
        if (/WINDOW_CHANGED|no longer available/i.test(String(error?.message ?? error))) {
          windowClosed = true;
          view = null;
          forgetWindowCache(windowId);
        } else {
          throw error;
        }
      }
    }
    const hasPost = until !== undefined || waitForCond !== undefined;
    const postCheck = (v) => (!until || hasReceipt(v.nodes, until)) && (!waitForCond || waitForMet(v.nodes, waitForCond));
    const postExtra = { ...(until ? { receipts: [until] } : {}), ...(waitForCond ? { waitFor: true } : {}) };
    const postDone = (v) => result('matched', {
      frame: v.frame, changed: v.frame !== initialFrame, completed, ...guardSet(),
      ...(submitted ? { submitted } : {}), ...postExtra,
      summary: '操作完成并满足完成条件。',
    });
    if (hasPost) {
      if (!view) {
        return result('unverified', { frame: null, changed: true, windowClosed: true, completed, ...guardSet(),
          ...(submitted ? { submitted } : {}), summary: '动作后窗口已关闭，无法核对后续条件；未重放输入。' });
      }
      if (postCheck(view)) return postDone(view);
      const found = await poll(postCheck, timeoutMs);
      if (found) return postDone(found);
      view = await readView(win, windowId);
      return result('unverified', { frame: view.frame, changed: view.frame !== initialFrame, completed, ...guardSet(),
        ...(submitted ? { submitted } : {}), summary: '已执行到提交/修改，但超时未看到完成条件（until/waitFor）；请核对界面，不要盲目重放。' });
    }
    if (!view) {
      if (windowClosed) {
        return result(submitted ? 'submitted' : 'done', {
          frame: null, changed: true, completed, ...guardSet(), ...(submitted ? { submitted } : {}), windowClosed: true,
          summary: submitted ? '已提交；窗口已关闭（通常是对话框确认/取消），未做独立回执验证。' : '操作完成；窗口已关闭。',
        });
      }
      view = await readView(win, windowId);
    }
    return result(submitted ? 'submitted' : 'done', {
      frame: view.frame, changed: view.frame !== initialFrame, completed, ...guardSet(),
      ...(submitted ? { submitted } : {}),
      summary: submitted ? '已提交并回读界面；未提供 until，独立回执未验证。' : '已完成修改并回读验证。',
    });
  } catch (error) {
    const message = String(error?.message ?? error);
    if (/SESSION_LOCKED/i.test(message)) forgetCapsCache();
    if (/WINDOW_CHANGED|no longer available/i.test(message)) forgetWindowCache(windowId);
    if (args && args.op === 'observe' && view) {
      return result('error', { frame: view.frame, summary: errText(error) });
    }
    return result('error', { summary: errText(error) });
  }
}
