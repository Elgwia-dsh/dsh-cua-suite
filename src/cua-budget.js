/**
 * cua-budget.js —— cua_run_code 模型可见结果的硬输出预算。
 *
 * 背景（2026-12-18 B 站打开任务复盘）：模型对 AX 树的筛选结果常有整段
 * inspect，单次 4–12k 字符；这些文本进入历史后，此后每个模型步都要按
 * 上下文重新计费（多为缓存读取）。精简指引只能“劝”，这里在 tools/post-execute
 * 瀑布上做确定性收口：
 *   · 仅作用于 cua_run_code 的成功结果；错误结果原样保留，便于排障；
 *   · 先逐行压缩超过 maxLineChars 的超长行（保留行首 + 行尾 + 省略提示），
 *     避免一整页 Document 的单行巨串吃光预算、把真正可操作的短行挤出上下文；
 *   · 压缩后文本总量仍超过 thresholdChars 时，保留前 headChars + 后 tailChars，
 *     中段替换为一段可操作的提示；图片等非文本块不动；
 *   · 处理的是模型可见内容；程序内部拿到的值、会话日志与截图附件不变；
 *   · 环境变量 DSH_CUA_OUTPUT_BUDGET=0|off|false 可整段关闭（排障用）。
 *
 * 注意：cua_flow 通过嵌套 cua_run_code 执行，但它读取的是 result.value.logs
 * （程序返回值），不读渲染后的 content，因此本钩子不会破坏 cua_flow 的 JSON。
 */

export const CUA_BUDGET_DEFAULTS = Object.freeze({
  thresholdChars: 4096,
  headChars: 3072,
  tailChars: 640,
  maxLineChars: 700,
  lineHeadChars: 420,
  lineTailChars: 120,
});

function budgetDisabled() {
  const v = String(process.env.DSH_CUA_OUTPUT_BUDGET ?? '').trim().toLowerCase();
  return v === '0' || v === 'off' || v === 'false' || v === 'no';
}

function clipOverlongLines(text, config) {
  const maxLineChars = Number.isFinite(config.maxLineChars) ? config.maxLineChars : CUA_BUDGET_DEFAULTS.maxLineChars;
  const wantHead = Number.isFinite(config.lineHeadChars) ? config.lineHeadChars : CUA_BUDGET_DEFAULTS.lineHeadChars;
  const wantTail = Number.isFinite(config.lineTailChars) ? config.lineTailChars : CUA_BUDGET_DEFAULTS.lineTailChars;
  if (!(maxLineChars > 0)) return { text, clippedLines: 0, removedChars: 0 };
  const lineHead = Math.max(0, Math.min(wantHead, maxLineChars));
  const lineTail = Math.max(0, Math.min(wantTail, maxLineChars - lineHead));
  let clippedLines = 0;
  let removedChars = 0;
  const clipped = text.split('\n').map((line) => {
    const chars = Array.from(line);
    if (chars.length <= maxLineChars) return line;
    const omitted = chars.length - lineHead - lineTail;
    const head = chars.slice(0, lineHead).join('');
    const tail = lineTail > 0 ? chars.slice(chars.length - lineTail).join('') : '';
    clippedLines += 1;
    removedChars += omitted;
    return head + '…[超长行压缩 ' + omitted + ' 字符]…' + tail;
  });
  return { text: clipped.join('\n'), clippedLines, removedChars };
}

/**
 * 对 cua_run_code 的内容块应用输出预算。
 * @param {unknown} blocks 模型可见的 content 块数组
 * @param {{thresholdChars?:number,headChars?:number,tailChars?:number,maxLineChars?:number,lineHeadChars?:number,lineTailChars?:number}} config
 * @returns {Array<object> | null} 未超预算且无需压缩返回 null；否则返回压缩/截断后的块数组
 */
export function pruneCuaContent(blocks, config = CUA_BUDGET_DEFAULTS) {
  if (!Array.isArray(blocks)) return null;
  const cfg = { ...CUA_BUDGET_DEFAULTS, ...(config ?? {}) };
  const textBlocks = blocks.filter((b) => b && b.type === 'text' && typeof b.text === 'string');
  const total = textBlocks.reduce((n, b) => n + Array.from(b.text).length, 0);
  if (total <= cfg.thresholdChars) return null;
  const whole = textBlocks.map((b) => b.text).join('');
  const others = blocks.filter((b) => !(b && b.type === 'text'));
  const compacted = clipOverlongLines(whole, cfg);
  const points = Array.from(compacted.text);
  if (compacted.clippedLines > 0 && points.length <= cfg.thresholdChars) {
    const notice = '[输出预算] cua_run_code 原文 ' + total + ' 字符；已逐行压缩 ' + compacted.clippedLines
      + ' 条超长行（每行只保留首 ' + cfg.lineHeadChars + ' + 尾 ' + cfg.lineTailChars
      + ' 字符），其余行完整保留。需要完整字段请缩小读取范围，勿原样 inspect 整页 Document。\n\n';
    return [{ type: 'text', text: notice + compacted.text }, ...others];
  }
  const head = points.slice(0, cfg.headChars).join('');
  const tail = points.slice(Math.max(0, points.length - cfg.tailChars)).join('');
  const removed = Math.max(0, points.length - cfg.headChars - cfg.tailChars);
  const lineNote = compacted.clippedLines > 0 ? '；另已逐行压缩 ' + compacted.clippedLines + ' 条超长行（原文 ' + total + ' 字符）' : '';
  const notice = '\n\n[输出预算] cua_run_code 文本共 ' + points.length + ' 字符' + lineNote + '，已截断中段 ' + removed + ' 字符，仅保留前 ' + cfg.headChars + ' 与后 ' + cfg.tailChars + ' 字符。'
    + '需要被截掉的内容时，请缩小 inspect（只取需要的行并 slice(0,1200)）后重跑，不要重复整段输出。\n\n';
  return [{ type: 'text', text: head + notice + tail }, ...others];
}

/**
 * 安装 tools/post-execute 钩子。
 * @param {any} ctx cordis Context
 * @param {{thresholdChars?:number,headChars?:number,tailChars?:number,maxLineChars?:number,lineHeadChars?:number,lineTailChars?:number}} [config]
 * @returns {() => void}
 */
export function installCuaBudget(ctx, config = CUA_BUDGET_DEFAULTS) {
  if (typeof ctx?.on !== 'function') return () => {};
  const dispose = ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next();
    if (decision?.kind !== 'accept') return decision;
    if (exec?.name !== 'cua_run_code' || result?.isError) return decision;
    if (decision.value !== undefined) return decision;
    if (budgetDisabled()) return decision;
    const content = decision.content ?? result?.content;
    const pruned = pruneCuaContent(content, config);
    if (!pruned) return decision;
    return { ...decision, content: pruned };
  });
  return () => {
    try { dispose?.(); } catch { /* ignore */ }
  };
}
