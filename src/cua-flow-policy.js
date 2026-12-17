/**
 * cua-flow-policy.js —— cua_flow 的调用卡片分类、高影响操作识别与两段式确认所需的摘要。
 *
 * 背景（2026-12-18 评审）：
 *   · presentCall 曾对所有 op 返回 kind:'read'，apply/ocrSend 也一样，调用卡片在撒谎；
 *     DSH 的 ToolCallKind 只是展示/选图标用的（read/edit/execute/...），不是权限判断。
 *   · ocrSend 会直接发消息；含 submit / keys / path 的 apply 会点击或提交。它们在工具层
 *     需要先经过“列目标 → 一次性确认 → 执行”的两段式协议（见 cua-flow.js execute）。
 *     ocrSend 一律确认；apply 只有存在 submit / keys / path 时才确认（纯 fields/checks/choices
 *     编辑不打断一次调用）。其它 op 不确认。
 *   · 这是防误触、防“计划与执行不一致”的协议：token 由工具签发并绑定参数指纹与 Agent，一次性；
 *     它不代替用户判断，也不是权限沙箱（cua_run_code 仍可直接操作系统）。
 */
import { createHash } from 'node:crypto';

/**
 * cua_flow 调用卡片的展示投影（纯函数，便于测试）。
 * @param {any} args
 */
export function presentCuaFlowCall(args) {
  const op = args?.op;
  if (op === 'observe') return { card: 'generic', title: '查看窗口', kind: 'read' };
  if (op === 'status') return { card: 'generic', title: '查看桌面能力', kind: 'read' };
  if (op === 'wait') return { card: 'generic', title: '等待回执', kind: 'read' };
  if (op === 'ocr') return { card: 'generic', title: '识别窗口文字', kind: 'read' };
  if (op === 'apply') {
    const n = Array.isArray(args?.fields) ? args.fields.length : 0;
    return { card: 'generic', title: ('批量操作 ' + (n ? n + ' 字段' : '')).trim(), kind: 'edit' };
  }
  if (op === 'ocrSend') return { card: 'generic', title: '发送聊天消息', kind: 'execute' };
  return { card: 'generic', title: '电脑操作', kind: 'other' };
}

/**
 * 是否属于需要先确认的高影响操作。
 * @param {any} args
 * @returns {boolean}
 */
export function needsConfirmation(args) {
  if (!args || typeof args !== 'object') return false;
  if (args.op === 'ocrSend') return true;
  if (args.op !== 'apply') return false;
  const hasSubmit = typeof args.submit === 'string' && args.submit.trim().length > 0;
  const hasKeys = Array.isArray(args.keys) && args.keys.length > 0;
  const hasPath = Array.isArray(args.path) && args.path.length > 0;
  return hasSubmit || hasKeys || hasPath;
}

/** 高影响原因（给模型/用户看的短句）。 */
export function confirmationReasons(args) {
  const reasons = [];
  if (!args || typeof args !== 'object') return reasons;
  if (args.op === 'ocrSend') reasons.push('ocrSend 会直接发送消息');
  if (args.op === 'apply') {
    if (typeof args.submit === 'string' && args.submit.trim()) reasons.push('apply 含提交按钮「' + String(args.submit).slice(0, 40) + '」');
    if (Array.isArray(args.keys) && args.keys.length > 0) reasons.push('apply 含提交后按键「' + args.keys.slice(0, 4).map(String).join(', ') + '」');
    if (Array.isArray(args.path) && args.path.length > 0) reasons.push('apply 会点击按钮「' + args.path.slice(0, 4).map((x) => String(x).slice(0, 30)).join(' → ') + '」');
  }
  return reasons;
}

function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().filter((k) => value[k] !== undefined)
      .map((k) => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  }
  const out = JSON.stringify(value);
  return out === undefined ? 'null' : out;
}

/**
 * 确认令牌绑定的参数指纹：除 confirm 与诊断开关 profile 外的全部参数（键顺序无关）。
 * @param {any} args
 * @returns {string}
 */
export function confirmationDigest(args) {
  const rest = { ...(args && typeof args === 'object' ? args : {}) };
  delete rest.confirm;
  delete rest.profile;
  return createHash('sha256').update(canonical(rest)).digest('hex');
}

const clip = (text, n) => {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, Math.max(0, n - 1)) + '…' : s;
};

/**
 * 要展示给用户确认的目标与内容摘要（尽量短）。
 * @param {any} args
 */
export function confirmationSummary(args) {
  const s = { op: args?.op };
  if (args?.app) s.app = clip(args.app, 60);
  if (args?.windowId) s.windowId = String(args.windowId);
  if (args?.op === 'ocrSend') {
    s.to = clip(args.to, 40);
    s.text = clip(args.text, 120);
  }
  if (args?.op === 'apply') {
    if (typeof args.submit === 'string' && args.submit.trim()) s.submit = clip(args.submit, 40);
    if (Array.isArray(args.path) && args.path.length) s.path = args.path.slice(0, 8).map((x) => clip(x, 40));
    if (Array.isArray(args.keys) && args.keys.length) s.keys = args.keys.slice(0, 8).map(String);
    if (Array.isArray(args.fields) && args.fields.length) {
      s.fields = args.fields.slice(0, 12).map((f) => ({
        label: clip(Array.isArray(f) ? f[0] : '', 40),
        value: clip(Array.isArray(f) ? f[1] : '', 60),
      }));
    }
  }
  return s;
}
