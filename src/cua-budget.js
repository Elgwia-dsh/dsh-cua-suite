/**
 * cua-budget.js —— cua_run_code 模型可见结果的硬输出预算。
 *
 * 背景（2026-12-18 B 站打开任务复盘）：模型对 AX 树的筛选结果常有整段
 * inspect，单次 4–12k 字符；这些文本进入历史后，此后每个模型步都要按
 * 上下文重新计费（多为缓存读取）。精简指引只能“劝”，这里在
 * tools/post-execute 瀑布上做确定性收口：
 *   · 仅作用于 cua_run_code 的成功结果；错误结果原样保留，便于排障；
 *   · 文本总量超过 thresholdChars 时保留前 headChars + 后 tailChars，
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
});

function budgetDisabled() {
  const v = String(process.env.DSH_CUA_OUTPUT_BUDGET ?? '').trim().toLowerCase();
  return v === '0' || v === 'off' || v === 'false' || v === 'no';
}

/**
 * 对 cua_run_code 的内容块应用输出预算。
 * @param {unknown} blocks 模型可见的 content 块数组
 * @param {{thresholdChars:number, headChars:number, tailChars:number}} config
 * @returns {Array<object> | null} 未超预算返回 null；否则返回截断后的块数组
 */
export function pruneCuaContent(blocks, config = CUA_BUDGET_DEFAULTS) {
  if (!Array.isArray(blocks)) return null;
  const textBlocks = blocks.filter((b) => b && b.type === 'text' && typeof b.text === 'string');
  const total = textBlocks.reduce((n, b) => n + Array.from(b.text).length, 0);
  if (total <= config.thresholdChars) return null;
  const whole = textBlocks.map((b) => b.text).join('');
  const points = Array.from(whole);
  const head = points.slice(0, config.headChars).join('');
  const tail = points.slice(Math.max(0, points.length - config.tailChars)).join('');
  const removed = Math.max(0, points.length - config.headChars - config.tailChars);
  const notice = `\n\n[输出预算] cua_run_code 文本共 ${points.length} 字符，已截断中段 ${removed} 字符，仅保留前 ${config.headChars} 与后 ${config.tailChars} 字符。`
    + '需要被截掉的内容时，请缩小 inspect（只取需要的行并 slice(0,1200)）后重跑，不要重复整段输出。\n\n';
  const others = blocks.filter((b) => !(b && b.type === 'text'));
  return [{ type: 'text', text: head + notice + tail }, ...others];
}

/**
 * 安装 tools/post-execute 钩子。
 * @param {any} ctx cordis Context
 * @param {{thresholdChars:number, headChars:number, tailChars:number}} [config]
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
