// cua_flow 内层程序（Windows UIA）单元测试：假 cua 对象，不触碰真实桌面。
// 运行：node test/cua-flow-test.mjs
import assert from 'node:assert/strict';
import { runFlowProgram } from '../src/cua-flow-program.js';

const clearCache = () => { delete globalThis.__dshCuaFlowCacheV1; };

const BASE_TREE = [
  '- [1] Window "测试窗口" patterns=["Window"]',
  '  - [2] Edit valueWritable=true "Name" = "Sam" patterns=["Value", "Text"]',
  '  - [3] Edit valueWritable=true "Notes" = "old" patterns=["Value", "Text"]',
  '  - [4] Button "Advanced" patterns=["Invoke"]',
  '  - [5] Button "Save" patterns=["Invoke"]',
  '  - [6] Text "Status: draft" patterns=["Text"]',
].join('\n');

const ADVANCED_TREE = [
  '- [1] Window "高级" patterns=["Window"]',
  '  - [2] Edit valueWritable=true "Name" = "Sam" patterns=["Value", "Text"]',
  '  - [3] Edit valueWritable=true "Notes" = "old" patterns=["Value", "Text"]',
  '  - [5] Button "Save" patterns=["Invoke"]',
  '  - [6] Text "Status: draft" patterns=["Text"]',
].join('\n');

function makeEnv(options = {}) {
  clearCache();
  let page = options.page ?? 'basic';
  let status = 'draft';
  let name = options.name ?? 'Sam';
  let notes = options.notes ?? 'old';
  const actions = [];
  let reads = 0;
  let closed = false;
  let accepted = false;
  let selectedRadio = 'Option A';
  let selectedMode = 'Fast';
  const keysPressed = [];
  const limitCalls = [];
  const nodes = () => {
    const escape = (s) => JSON.stringify(s);
    const lines = ['- [1] Window "测试窗口" patterns=["Window", "ScrollItem"]'];
    if (page === 'advanced') {
      if (options.duplicateCity) {
        lines.push('  - [10] Edit valueWritable=true "City" = "A" patterns=["Value"]');
        lines.push('  - [11] Edit valueWritable=true "City" = "B" patterns=["Value"]');
      }
      lines.push(`  - [2] Edit valueWritable=true "Name" = ${escape(name)} patterns=["Value", "Text"]`);
      lines.push(`  - [3] Edit valueWritable=true "Notes" = ${escape(notes)} patterns=["Value", "Text"]`);
      lines.push('  - [5] Button "Save" patterns=["Invoke"]');
      lines.push(`  - [6] Text ${escape('Status: ' + status)} patterns=["Text"]`);
    } else {
      if (options.duplicateCity) {
        lines.push('  - [10] Edit valueWritable=true "City" = "A" patterns=["Value"]');
        lines.push('  - [11] Edit valueWritable=true "City" = "B" patterns=["Value"]');
      }
      const nameLabel = options.accentFields ? 'Name (&N)' : 'Name';
      lines.push(`  - [2] Edit valueWritable=true "${nameLabel}" = ${escape(name)} patterns=["Value", "Text"]`);
      lines.push(`  - [3] Edit valueWritable=true "Notes" = ${escape(notes)} patterns=["Value", "Text"]`);
      lines.push('  - [4] Button "Advanced" patterns=["Invoke"]');
      if (options.ambiguousSaves) {
        lines.push('  - [5] Button "Save (&A)" patterns=["Invoke"]');
        lines.push('  - [9] Button "Save (&B)" patterns=["Invoke"]');
      } else {
        const saveLabel = options.accentSaveButton ? 'Save (&S)' : 'Save';
        lines.push(`  - [5] Button${options.disabledSave ? ' disabled' : ''} "${saveLabel}" patterns=["Invoke"]`);
      }
      if (options.otherOpenButton || options.duplicateOtherButton) lines.push('  - [7] Other "打开(O)"');
      if (options.duplicateOtherButton) lines.push('  - [8] Other "打开(O)"');
      lines.push(`  - [6] Text ${escape('Status: ' + status)} patterns=["Text"]`);
      if (options.withOps) {
        lines.push(`  - [20] CheckBox "Accept" = "${accepted}" patterns=["Toggle"]`);
        lines.push(`  - [21] RadioButton selected=${selectedRadio === 'Option A'} "Option A" patterns=["SelectionItem"]`);
        lines.push(`  - [22] RadioButton selected=${selectedRadio === 'Option B'} "Option B" patterns=["SelectionItem"]`);
        lines.push('  - [23] ComboBox expanded=false "Mode" patterns=["ExpandCollapse", "Selection"]');
        lines.push('    - [24] List "Mode" patterns=["Selection"]');
        lines.push(`      - [25] ListItem selected=${selectedMode === 'Fast'} "Fast" patterns=["SelectionItem"]`);
        lines.push(`      - [26] ListItem selected=${selectedMode === 'Safe'} "Safe" patterns=["SelectionItem"]`);
        lines.push('  - [28] Button "Apply" patterns=["Invoke"]');
      }
    }
    lines.push(options.withDocument ? '  - [99] Document "文档" = "整页文本含 密码 与 保存 和 Name"' : '');
    return lines.filter(Boolean).join('\n');
  };
  let currentTree = nodes();
  const findByRoleName = (tree, role, label) => {
    const m = tree.match(new RegExp(`\\[([^\\]]+)\\] ${role} [^\\n]*"${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));
    return m ? m[1] : null;
  };
  const win = {
    async getAccessibilityTree(limits) {
      if (closed) throw new Error('WINDOW_CHANGED: no longer available');
      reads += 1;
      limitCalls.push(limits ? { maxElements: limits.maxElements, maxDepth: limits.maxDepth } : null);
      if (options.autoAdvanceAfterReads && reads >= options.autoAdvanceAfterReads) {
        name = 'AutoChanged';
        currentTree = nodes();
      }
      if (options.withTruncation) return currentTree + '\n[truncated: maxElements=1600, maxDepth=34]';
      return currentTree;
    },
    async setValue(id, value) {
      actions.push(['setValue', id, value]);
      if (options.wrongSetValue && value === 'Mira') {
        notes = value;
        name = 'Sam';
      } else if (id === '2') name = value;
      else if (id === '3') notes = value;
      else if (value === 'Mira') name = 'Mira';
      if (options.setFails) return { dispatched: false };
      currentTree = nodes();
      return { dispatched: true };
    },
    async invoke(id) {
      const tree = currentTree;
      actions.push(['invoke', id]);
      if (options.invokeFails) return { dispatched: false };
      if (options.closeOnSave && id === '5') { closed = true; return { dispatched: true }; }
      if (options.noChangeOnSave && id === '5') { /* leave UI unchanged */ return { dispatched: true }; }
      if (id === '4') { page = 'advanced'; currentTree = nodes(); return { dispatched: true }; }
      if (id === '5') {
        status = options.saveReceipt ?? 'Saved';
        currentTree = nodes();
        return { dispatched: true };
      }
      return { dispatched: true };
    },
    async click(id) {
      actions.push(['click', id]);
      if (options.clickFails) return { dispatched: false };
      if (options.otherOpenButton && id === '7') {
        status = 'Opened';
        currentTree = nodes();
        return { dispatched: true };
      }
      return { dispatched: true };
    },
    async performAction(id, action) {
      actions.push(['performAction', id, action]);
      if (action === 'Toggle.Toggle' && id === '20') {
        accepted = !accepted;
        currentTree = nodes();
        return { dispatched: true };
      }
      if (action === 'SelectionItem.Select') {
        if (id === '21') selectedRadio = 'Option A';
        else if (id === '22') selectedRadio = 'Option B';
        else if (id === '25') selectedMode = 'Fast';
        else if (id === '26') selectedMode = 'Safe';
        else return { dispatched: false };
        currentTree = nodes();
        return { dispatched: true };
      }
      return { dispatched: false };
    },
    async pressKey(key, modifiers) {
      actions.push(['pressKey', key, modifiers ?? []]);
      keysPressed.push([key, modifiers ?? []]);
      return { dispatched: true };
    },
  };
  const windows = options.windows ?? [{ windowId: '42', title: '测试窗口', bounds: { x: 0, y: 0, width: 800, height: 600 }, isOnScreen: true }];
  const cua = {
    async getCapabilities() {
      return { platform: 'windows', permissions: { accessibility: true }, appLevelAccessibility: false,
        systemInput: false, keyboard: ['window'], sessionLocked: options.locked === true ? true : false,
        methods: ['getApp', 'getState', 'setValue', 'invoke'], coordinateSpace: 'screenshot-pixels', browser: false };
    },
    async getApp(selector) {
      actions.push(['getApp', selector]);
      return {
        async getWindows() { return windows; },
        async getWindow(windowId) { assert.equal(String(windowId), '42'); return win; },
      };
    },
  };
  return { cua, win, actions, getState: () => ({ name, notes, page, status, reads, limitCalls, accepted, selectedRadio, selectedMode, keysPressed }) };
}

// ---------- status ----------
clearCache();
{
  const env = makeEnv();
  const out = await runFlowProgram(env.cua, { op: 'status' });
  assert.equal(out.status, 'ok');
  assert.equal(out.platform, 'windows');
  assert.equal(out.systemInput, false);
}

// ---------- observe: 过滤、压缩、同帧 unchanged、maxChars ----------
clearCache();
{
  const env = makeEnv({ withDocument: true });
  const a = await runFlowProgram(env.cua, { op: 'observe', app: 'Test' });
  assert.equal(a.status, 'observed');
  assert.ok(typeof a.frame === 'string' && a.frame.length > 0);
  assert.match(a.tree, /Edit .*"Name"|"Name"/);
  assert.equal(a.tree.includes('[99]'), false, 'Document 不应进入 observe 输出');
  assert.equal(a.tree.includes('patterns='), false, 'observe 输出应压缩掉 patterns');
  assert.equal(a.window.windowId, '42');

  const same = await runFlowProgram(env.cua, { op: 'observe', app: 'Test', frame: a.frame });
  assert.equal(same.status, 'unchanged');
  assert.equal(same.changed, false);
  assert.equal(same.tree, undefined);

  const filtered = await runFlowProgram(env.cua, { op: 'observe', app: 'Test', query: 'Name|Save' });
  assert.match(filtered.tree, /Name/);
  assert.match(filtered.tree, /Save/);
  assert.equal(filtered.tree.includes('Notes'), false);

  const bigEnv = makeEnv({ name: 'N'.repeat(900) });
  const big = await runFlowProgram(bigEnv.cua, { op: 'observe', app: 'Test' });
  assert.ok(big.tree.length <= 6000);
  const small = await runFlowProgram(bigEnv.cua, { op: 'observe', app: 'Test', maxChars: 500 });
  assert.ok(small.tree.length <= 500);
  assert.equal(small.outputTruncated, true);
  assert.equal(small.tree.includes('Document'), false);
}

// ---------- observe: 多窗口 select-window、锁定 ----------
clearCache();
{
  const env = makeEnv({ windows: [
    { windowId: '42', title: 'A', bounds: {}, isOnScreen: true },
    { windowId: '43', title: 'B', bounds: {}, isOnScreen: true },
  ] });
  const out = await runFlowProgram(env.cua, { op: 'observe', app: 'Test' });
  assert.equal(out.status, 'select-window');
  assert.equal(out.windows.length, 2);
  assert.equal(out.windows[0].windowId, '42');

  const locked = makeEnv({ locked: true });
  const l = await runFlowProgram(locked.cua, { op: 'observe', app: 'Test' });
  assert.equal(l.status, 'locked');
}

// ---------- apply: 字段写入 + 跳过相同值 + 提交 + until；结果无树 ----------
clearCache();
{
  const env = makeEnv();
  const out = await runFlowProgram(env.cua, {
    op: 'apply', app: 'Test', fields: [['Name', 'Mira'], ['Notes', 'old']],
    submit: 'Save', until: 'Saved', timeoutMs: 500,
  });
  assert.equal(out.status, 'matched');
  assert.deepEqual(out.completed.fields, [['Name', 'set'], ['Notes', 'unchanged']]);
  assert.equal(out.receipts[0], 'Saved');
  assert.equal(out.tree, undefined, 'apply 不应返回整棵树');
  assert.deepEqual(env.actions.filter((a) => a[0] === 'setValue'), [['setValue', '2', 'Mira']]);
  assert.ok(env.actions.some((a) => a[0] === 'invoke' && a[1] === '5'));
  assert.ok(typeof out.guard === 'string');
  assert.ok(JSON.stringify(out).length < 500, 'apply 结果应保持紧凑');
}

// ---------- apply: path 后字段 + until ----------
clearCache();
{
  const env = makeEnv();
  const out = await runFlowProgram(env.cua, {
    op: 'apply', app: 'Test', path: ['Advanced'], fields: [['Name', 'Mira']],
    submit: 'Save', until: 'Saved', timeoutMs: 500,
  });
  assert.equal(out.status, 'matched');
  assert.deepEqual(out.completed.path, ['Advanced']);
  assert.deepEqual(out.completed.fields, [['Name', 'set']]);
  assert.equal(env.getState().page, 'advanced');
  assert.equal(env.getState().name, 'Mira');
  assert.equal(env.getState().status, 'Saved');
}

// ---------- 歧义、缺失、敏感字段：不能有任何输入 ----------
clearCache();
{
  const env = makeEnv({ duplicateCity: true });
  const out = await runFlowProgram(env.cua, { op: 'apply', app: 'Test', fields: [['City', 'C']], submit: 'Save' });
  assert.equal(out.status, 'field-ambiguous');
  assert.deepEqual(env.actions.filter((a) => a[0] === 'setValue' || a[0] === 'invoke'), []);

  const missing = await runFlowProgram(env.cua, { op: 'apply', app: 'Test', fields: [['NoSuch', 'x']] });
  assert.equal(missing.status, 'field-not-found');

  const secret = await runFlowProgram(env.cua, { op: 'apply', app: 'Test', fields: [['Password', 'x']] });
  assert.equal(secret.status, 'error');
  assert.match(secret.summary, /不填写|密码/);
  assert.deepEqual(env.actions.filter((a) => a[0] === 'setValue'), []);
}

// ---------- 写后回读不一致 -> value-mismatch，且不提交 ----------
clearCache();
{
  const env = makeEnv({ wrongSetValue: true });
  const out = await runFlowProgram(env.cua, { op: 'apply', app: 'Test', fields: [['Name', 'Mira']], submit: 'Save' });
  assert.equal(out.status, 'value-mismatch');
  assert.equal(env.actions.some((a) => a[0] === 'invoke'), false);
}

// ---------- 按钮缺失 / 未确认派发 ----------
clearCache();
{
  const env = makeEnv();
  const out = await runFlowProgram(env.cua, { op: 'apply', app: 'Test', fields: [['Name', 'Mira']], submit: 'NoButton' });
  assert.equal(out.status, 'button-not-found');
  assert.equal(env.actions.some((a) => a[0] === 'invoke'), false);

  const env2 = makeEnv({ invokeFails: true });
  const out2 = await runFlowProgram(env2.cua, { op: 'apply', app: 'Test', submit: 'Save' });
  assert.equal(out2.status, 'not-dispatched');
}

// ---------- repeat-blocked：同一界面状态重复触发同一按钮 ----------
clearCache();
{
  const env = makeEnv({ noChangeOnSave: true });
  const first = await runFlowProgram(env.cua, { op: 'apply', app: 'Test', submit: 'Save' });
  assert.equal(first.status, 'submitted');
  assert.ok(typeof first.guard === 'string');
  const second = await runFlowProgram(env.cua, { op: 'apply', app: 'Test', submit: 'Save', guard: first.guard });
  assert.equal(second.status, 'repeat-blocked');
  assert.equal(env.actions.filter((a) => a[0] === 'invoke').length, 1, '第二次不应触发按钮');
  // 显式传当前 frame 确认后允许
  const obs = await runFlowProgram(env.cua, { op: 'observe', app: 'Test' });
  const third = await runFlowProgram(env.cua, { op: 'apply', app: 'Test', submit: 'Save', guard: first.guard, frame: obs.frame });
  assert.equal(third.status, 'submitted');
  assert.equal(env.actions.filter((a) => a[0] === 'invoke').length, 2);
}

// ---------- stale frame / 已存在回执不动作 ----------
clearCache();
{
  const env = makeEnv();
  const stale = await runFlowProgram(env.cua, { op: 'apply', app: 'Test', fields: [['Name', 'Mira']], frame: 'wrong-frame' });
  assert.equal(stale.status, 'stale');
  assert.equal(env.actions.filter((a) => a[0] === 'setValue').length, 0);

  const matched = await runFlowProgram(env.cua, { op: 'apply', app: 'Test', fields: [['Name', 'Mira']], until: 'Status: draft' });
  assert.equal(matched.status, 'matched');
  assert.equal(matched.already, true);
  assert.equal(env.actions.filter((a) => a[0] === 'setValue').length, 0);
}

// ---------- until 超时 -> unverified（不回退重放） ----------
clearCache();
{
  const env = makeEnv({ saveReceipt: '草稿' });
  const out = await runFlowProgram(env.cua, { op: 'apply', app: 'Test', submit: 'Save', until: 'Saved', timeoutMs: 60 });
  assert.equal(out.status, 'unverified');
  assert.equal(env.actions.filter((a) => a[0] === 'invoke').length, 1);
}

// ---------- wait: frame 变化 / until ----------
clearCache();
{
  const env = makeEnv({ autoAdvanceAfterReads: 3 });
  const obs = await runFlowProgram(env.cua, { op: 'observe', app: 'Test' });
  const waited = await runFlowProgram(env.cua, { op: 'wait', app: 'Test', frame: obs.frame, timeoutMs: 1000 });
  assert.equal(waited.status, 'matched');

  const env2 = makeEnv();
  const timeout = await runFlowProgram(env2.cua, { op: 'wait', app: 'Test', until: 'NeverAppears', timeoutMs: 60 });
  assert.equal(timeout.status, 'timeout');

  const already = await runFlowProgram(env2.cua, { op: 'wait', app: 'Test', until: 'Status: draft', timeoutMs: 60 });
  assert.equal(already.status, 'matched');
  assert.equal(already.receipts[0], 'Status: draft');
}

// ---------- 自适应读取上限：首次用保守起点，随后按该窗口实际规模收紧；截断时逐级扩读 ----------
clearCache();
{
  const env = makeEnv();
  const first = await runFlowProgram(env.cua, { op: 'observe', app: 'Test' });
  assert.deepEqual(env.getState().limitCalls[0], { maxElements: 600, maxDepth: 24 });
  assert.equal(first.readLimits.maxElements, 600);
  const second = await runFlowProgram(env.cua, { op: 'observe', app: 'Test' });
  assert.equal(second.readLimits.maxElements, 60);
  assert.equal(second.readLimits.maxDepth, 12);
  assert.deepEqual(env.getState().limitCalls.at(-1), { maxElements: 60, maxDepth: 12 });
  assert.equal(second.readLimits.expansions, 0);
}
clearCache();
{
  const env = makeEnv({ withTruncation: true });
  const out = await runFlowProgram(env.cua, { op: 'observe', app: 'Test' });
  assert.equal(out.treeTruncated, true);
  assert.deepEqual(out.readLimits, { maxElements: 4000, maxDepth: 48, expansions: 3 });
}

// ---------- 截断树：observe 标记；apply 拒绝不完全树 ----------
clearCache();
{
  const env = makeEnv({ withTruncation: true });
  const out = await runFlowProgram(env.cua, { op: 'observe', app: 'Test' });
  assert.equal(out.treeTruncated, true);
  const apply = await runFlowProgram(env.cua, { op: 'apply', app: 'Test', fields: [['Name', 'Mira']] });
  assert.equal(apply.status, 'incomplete-tree');
  assert.equal(env.actions.filter((a) => a[0] === 'setValue').length, 0);
}

// ---------- observe reuseMs（默认关；显式同 frame 才复用） ----------
clearCache();
{
  const env = makeEnv();
  const a = await runFlowProgram(env.cua, { op: 'observe', app: 'Test' });
  const readsBefore = env.getState().reads;
  const b = await runFlowProgram(env.cua, { op: 'observe', app: 'Test', frame: a.frame, reuseMs: 500 });
  assert.equal(b.status, 'unchanged');
  // unchanged 在读取前就返回，实际仍会读一次；测试 reuse 的读取次数在 changed 路径
  const c = await runFlowProgram(env.cua, { op: 'observe', app: 'Test', frame: 'other', reuseMs: 500 });
  assert.equal(c.reused, undefined);
  assert.ok(env.getState().reads > readsBefore);
}

// ---------- app 显示名：精确匹配后转成 id；歧义或无匹配不猜 ----------
clearCache();
{
  const env = makeEnv();
  const realGetApp = env.cua.getApp;
  env.cua.getApp = async (selector) => {
    if (selector === '测试显示名' || selector === '重名') {
      env.actions.push(['getApp-rejected', selector]);
      throw new Error('APP_NOT_FOUND: Use an exact application id or path');
    }
    return realGetApp(selector);
  };
  env.cua.findApps = async () => [
    { id: 'Test.App', displayName: '测试显示名' },
    { id: 'Other.App', displayName: '别的应用' },
  ];
  const out = await runFlowProgram(env.cua, { op: 'observe', app: '测试显示名' });
  assert.equal(out.status, 'observed');
  assert.ok(env.actions.some((a) => a[0] === 'getApp' && a[1] === 'Test.App'));

  env.cua.findApps = async () => [
    { id: 'A', displayName: '重名' },
    { id: 'B', displayName: '重名' },
  ];
  const ambiguous = await runFlowProgram(env.cua, { op: 'observe', app: '重名' });
  assert.equal(ambiguous.status, 'error');
  assert.match(ambiguous.summary, /APP_AMBIGUOUS/);
}

// ---------- Other 角色按钮：唯一同名时回退元素点击；重复则停止 ----------
clearCache();
{
  const env = makeEnv({ otherOpenButton: true });
  const out = await runFlowProgram(env.cua, { op: 'apply', app: 'Test', submit: '打开(O)', until: 'Opened', timeoutMs: 500 });
  assert.equal(out.status, 'matched');
  assert.ok(env.actions.some((a) => a[0] === 'click' && a[1] === '7'));
  assert.equal(env.actions.some((a) => a[0] === 'invoke'), false);

  const duplicate = makeEnv({ duplicateOtherButton: true });
  const blocked = await runFlowProgram(duplicate.cua, { op: 'apply', app: 'Test', submit: '打开(O)' });
  assert.equal(blocked.status, 'button-ambiguous');
  assert.equal(duplicate.actions.some((a) => a[0] === 'click'), false);
}

// ---------- profile：阶段耗时埋点只在显式开启时返回 ----------
clearCache();
{
  const env = makeEnv();
  const plain = await runFlowProgram(env.cua, { op: 'observe', app: 'Test' });
  assert.equal(plain.timing, undefined, '默认调用不应带 timing');
  const prof = await runFlowProgram(env.cua, { op: 'observe', app: 'Test', profile: true });
  assert.ok(prof.timing && prof.timing.ms >= 0, 'profile 应返回总耗时');
  assert.ok(prof.timing.stages.getTree >= 0, '应记录读树耗时');
  assert.ok(prof.timing.counts.getTree >= 1, '应记录读树次数');
  assert.ok((prof.timing.stages.getCapabilities ?? 0) >= 0, '应记录能力探测耗时（命中缓存可为 0）');
  assert.ok((prof.timing.stages.getApp ?? 0) >= 0, '应记录应用解析耗时（命中缓存可为 0）');
}

// ---------- 连接缓存：二次调用复用 caps/App/Window；读树失败后窗口缓存失效 ----------
clearCache();
{
  const env = makeEnv();
  const first = await runFlowProgram(env.cua, { op: 'observe', app: 'Test', profile: true });
  assert.equal(first.status, 'observed');
  assert.equal(first.timing.cache.window, false);
  assert.equal(env.actions.filter((a) => a[0] === 'getApp').length, 1);
  const readsAfterFirst = env.getState().reads;

  const second = await runFlowProgram(env.cua, { op: 'observe', app: 'Test', windowId: '42', profile: true });
  assert.equal(second.status, 'observed');
  assert.equal(second.timing.cache.caps, true);
  assert.equal(second.timing.cache.window, true);
  assert.equal(env.actions.filter((a) => a[0] === 'getApp').length, 1, '二次调用不应再 getApp');
  assert.equal(env.getState().reads, readsAfterFirst + 1, '缓存只省连接，仍要真实读一次树');

  // 窗口消失（读树抛 WINDOW_CHANGED）：应清掉窗口缓存，下次回退到重取窗口
  const originalRead = env.win.getAccessibilityTree;
  let failOnce = true;
  env.win.getAccessibilityTree = async (limits) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('WINDOW_CHANGED: no longer available');
    }
    return originalRead(limits);
  };
  const broken = await runFlowProgram(env.cua, { op: 'observe', app: 'Test', windowId: '42', profile: true });
  assert.equal(broken.status, 'error');

  const recovered = await runFlowProgram(env.cua, { op: 'observe', app: 'Test', windowId: '42', profile: true });
  assert.equal(recovered.status, 'observed');
  assert.equal(recovered.timing.cache.window, false, '窗口缓存应已失效并重取');
  assert.equal(recovered.timing.cache.app, true, 'App 句柄仍可复用');
}

// ---------- 名称归一化：加速键/全角/空白归一化匹配；归一化后歧义仍停止 ----------
clearCache();
{
  const env = makeEnv({ accentSaveButton: true, accentFields: true });
  const out = await runFlowProgram(env.cua, {
    op: 'apply', app: 'Test', fields: [['Name', 'Mira'], ['ＮＯＴＥＳ', 'wide']],
    submit: 'Save', until: 'Saved', timeoutMs: 500,
  });
  assert.equal(out.status, 'matched');
  assert.deepEqual(out.completed.fields, [['Name', 'set'], ['ＮＯＴＥＳ', 'set']]);
  assert.equal(env.getState().name, 'Mira');
  assert.equal(env.getState().notes, 'wide');

  const amb = makeEnv({ ambiguousSaves: true });
  const blocked = await runFlowProgram(amb.cua, { op: 'apply', app: 'Test', submit: 'Save' });
  assert.equal(blocked.status, 'button-ambiguous');
  assert.equal(amb.actions.some((a) => a[0] === 'invoke'), false);

  const env2 = makeEnv({ otherOpenButton: true });
  const opened = await runFlowProgram(env2.cua, { op: 'apply', app: 'Test', submit: '打开', until: 'Opened', timeoutMs: 500 });
  assert.equal(opened.status, 'matched');
  assert.ok(env2.actions.some((a) => a[0] === 'click' && a[1] === '7'));
}

// ---------- waitFor：语义等待（present/gone/enabled/disabled），wait 与 apply 均可用 ----------
clearCache();
{
  const env = makeEnv();
  const present = await runFlowProgram(env.cua, { op: 'wait', app: 'Test', waitFor: { name: 'Save', role: 'Button' }, timeoutMs: 100 });
  assert.equal(present.status, 'matched');
  assert.equal(present.waitFor, true);

  const goneTimeout = await runFlowProgram(env.cua, { op: 'wait', app: 'Test', waitFor: { name: 'Save', state: 'gone' }, timeoutMs: 60 });
  assert.equal(goneTimeout.status, 'timeout');

  const goneOk = await runFlowProgram(env.cua, { op: 'wait', app: 'Test', waitFor: { name: 'NoSuch', state: 'gone' }, timeoutMs: 60 });
  assert.equal(goneOk.status, 'matched');

  const bad = await runFlowProgram(env.cua, { op: 'wait', app: 'Test', waitFor: { name: 'Save', state: 'weird' }, timeoutMs: 60 });
  assert.equal(bad.status, 'error');

  const disabledEnv = makeEnv({ disabledSave: true });
  const disabled = await runFlowProgram(disabledEnv.cua, { op: 'wait', app: 'Test', waitFor: { name: 'Save', state: 'disabled' }, timeoutMs: 100 });
  assert.equal(disabled.status, 'matched');
  const enabledTimeout = await runFlowProgram(disabledEnv.cua, { op: 'wait', app: 'Test', waitFor: { name: 'Save', state: 'enabled' }, timeoutMs: 60 });
  assert.equal(enabledTimeout.status, 'timeout');

  const applyEnv = makeEnv();
  const applied = await runFlowProgram(applyEnv.cua, {
    op: 'apply', app: 'Test', fields: [['Name', 'Mira']], submit: 'Save',
    waitFor: { name: 'Status: Saved', role: 'Text' }, timeoutMs: 500,
  });
  assert.equal(applied.status, 'matched');
  assert.equal(applied.waitFor, true);
}

// ---------- 动作使窗口关闭（对话框确定/取消）：返回 windowClosed 而不是 error ----------
clearCache();
{
  const env = makeEnv({ closeOnSave: true });
  const out = await runFlowProgram(env.cua, { op: 'apply', app: 'Test', submit: 'Save' });
  assert.equal(out.status, 'submitted');
  assert.equal(out.windowClosed, true);
  assert.ok(env.actions.some((a) => a[0] === 'invoke' && a[1] === '5'));
}

// ---------- checks / choices / keys：常见表单一步完成 ----------
clearCache();
{
  const env = makeEnv({ withOps: true });
  const out = await runFlowProgram(env.cua, {
    op: 'apply', app: 'Test',
    checks: [{ name: 'Accept', state: true }, { name: 'Option B', state: true }],
    choices: [{ name: 'Mode', value: 'Safe' }],
    keys: ['Ctrl+S'],
  });
  assert.equal(out.status, 'done');
  assert.equal(env.getState().accepted, true);
  assert.equal(env.getState().selectedRadio, 'Option B');
  assert.equal(env.getState().selectedMode, 'Safe');
  assert.deepEqual(env.getState().keysPressed, [['S', ['ctrl']]]);
  assert.deepEqual(out.completed.checks, [['Accept', 'checked'], ['Option B', 'checked']]);
  assert.deepEqual(out.completed.choices, [['Mode', 'Safe']]);
  assert.deepEqual(out.completed.keys, ['Ctrl+S']);

  const bad = await runFlowProgram(env.cua, { op: 'apply', app: 'Test', checks: [{ name: 'Accept', state: 'yes' }] });
  assert.equal(bad.status, 'error');
  const badKey = await runFlowProgram(env.cua, { op: 'apply', app: 'Test', keys: ['Hyper+S'] });
  assert.equal(badKey.status, 'error');
  const missing = await runFlowProgram(env.cua, { op: 'apply', app: 'Test', choices: [{ name: 'Mode', value: 'Nope' }] });
  assert.equal(missing.status, 'option-not-found');
}

// ---------- observe：interactiveOnly 与 diff ----------
clearCache();
{
  const env = makeEnv({ withDocument: true });
  const a = await runFlowProgram(env.cua, { op: 'observe', app: 'Test', interactiveOnly: true });
  assert.equal(a.status, 'observed');
  assert.equal(a.interactiveOnly, true);
  assert.match(a.tree, /Edit .*"Name"/);
  assert.equal(a.tree.includes('Status:'), false, 'Text 不应出现在 interactiveOnly 输出');
  assert.equal(a.tree.includes('[99]'), false);

  const base = await runFlowProgram(env.cua, { op: 'observe', app: 'Test' });
  await runFlowProgram(env.cua, { op: 'apply', app: 'Test', fields: [['Name', 'Mira']] });
  const d = await runFlowProgram(env.cua, { op: 'observe', app: 'Test', frame: base.frame, diff: true });
  assert.equal(d.status, 'observed');
  assert.ok(d.diffCounts && d.diffCounts.changed >= 1, '应报告变化数');
  assert.match(d.tree, /^~ .*Mira/m, '变化行应有 ~ 前缀');
  assert.equal(d.tree.includes('Status:'), false, '未变化行不应出现');
}

// ---------- 跨会话持久化：windowLimits 重载后仍生效；stats 落盘 ----------
clearCache();
{
  const { mkdtempSync, readFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'cuaflow-state-'));
  const statePath = join(dir, 'state.json');
  try {
    const env = makeEnv();
    const first = await runFlowProgram(env.cua, { op: 'observe', app: 'Test', statePath });
    assert.deepEqual(env.getState().limitCalls.at(-1), { maxElements: 600, maxDepth: 24 });
    assert.equal(first.readLimits.maxElements, 600);
    // 模拟 PTC 进程/插件重载：清内存缓存后仍从 statePath 恢复已学到的 60/12 上限
    clearCache();
    const second = await runFlowProgram(env.cua, { op: 'observe', app: 'Test', statePath });
    assert.deepEqual(second.readLimits, { maxElements: 60, maxDepth: 12, expansions: 0 });
    assert.deepEqual(env.getState().limitCalls.at(-1), { maxElements: 60, maxDepth: 12 });
    const saved = JSON.parse(readFileSync(statePath, 'utf8'));
    assert.ok(saved.windowLimits && saved.windowLimits['42'], '应持久化窗口上限');
    assert.ok(saved.stats && saved.stats.calls >= 2, '应累计调用统计');
    assert.ok(saved.stats.byStatus.observed >= 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- ocr / ocrSend：本地 OCR 快路径（假截图 + 假 OCR 服务，不触碰真实桌面） ----------
clearCache();
{
  const env = makeEnv();
  let stage = 0;
  env.win.getScreenshot = async () => ({ path: 'fake://shot.png', width: 1000, height: 700 });
  env.win.click = async (target, opts) => {
    env.actions.push(['click', target, opts ?? null]);
    if (Array.isArray(target) && target[0] === 120 && target[1] === 100) stage = 1;
    return { dispatched: true };
  };
  env.win.typeText = async (text) => { env.actions.push(['typeText', text]); return { dispatched: true }; };
  env.win.pressKey = async (key, mods) => {
    env.actions.push(['pressKey', key, mods ?? []]);
    if (key === 'Enter') stage = 2;
    return { dispatched: true };
  };
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = decodeURIComponent(String(url));
    const crop = /[?&]crop=/.test(u);
    let lines;
    if (crop) {
      if (stage === 0) lines = [{ t: '文件传输助手', cx: 300, cy: 50 }];
      else if (stage === 1) lines = [{ t: '杨丽娜', cx: 300, cy: 50 }];
      else lines = [{ t: '测试消息', cx: 880, cy: 500 }];
    }
    else if (stage === 0) lines = [{ t: '文件传输助手', cx: 300, cy: 50 }, { t: '杨丽娜', cx: 120, cy: 100 }];
    else lines = [{ t: '杨丽娜', cx: 300, cy: 50 }, { t: '测试消息', cx: 880, cy: 500 }];
    return { ok: true, status: 200, json: async () => ({ ok: true, ms: 5, lines }) };
  };
  try {
    const seen = await runFlowProgram(env.cua, { op: 'ocr', app: 'Test', query: '杨丽娜', ocrPort: 1, ocrToken: 't' });
    assert.equal(seen.status, 'observed');
    assert.equal(seen.count, 1);
    assert.deepEqual([seen.lines[0].x, seen.lines[0].y], [120, 100]);

    const sent = await runFlowProgram(env.cua, {
      op: 'ocrSend', app: 'Test', to: '杨丽娜', text: '测试消息', ocrPort: 1, ocrToken: 't',
    });
    assert.equal(sent.status, 'sent');
    assert.ok(env.actions.some((a) => a[0] === 'click' && Array.isArray(a[1]) && a[1][0] === 120 && a[1][1] === 100), '应先点击列表里的联系人');
    assert.ok(env.actions.some((a) => a[0] === 'click' && Array.isArray(a[1]) && a[1][0] === 500 && a[1][1] === 630), '应点击输入区');
    assert.ok(env.actions.some((a) => a[0] === 'typeText' && a[1] === '测试消息'));
    assert.ok(env.actions.some((a) => a[0] === 'pressKey' && a[1] === 'Enter'));
  } finally {
    globalThis.fetch = origFetch;
  }
}

console.log('cua-flow-program test OK');
