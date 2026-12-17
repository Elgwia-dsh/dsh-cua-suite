/**
 * index.js —— dsh-cua-suite 插件入口（宿主半边）。
 *
 * 只装 Windows 本地「自动电脑操作」（CUA）相关能力，一共四件：
 *
 *   1. cua_flow     —— 确定性批量 UI 执行（observe / apply / wait / status / ocr / ocrSend）；
 *   2. cua-lite     —— 把内置 16k 字符的 CUA 系统提示换成约 3k 字符的精简指引；
 *   3. cua-budget   —— cua_run_code 模型可见结果的硬输出预算（超长结果截中段）；
 *   4. cua_duplex   —— 实验性双工窗口监听（默认不注册，DSH_CUA_DUPLEX=1 才开）。
 *
 * 依赖边界：只用宿主公开服务（tools 注册 + system-prompt/assemble 事件）与 node 内置模块。
 * 不 import 任何其它插件，也不重实现 CUA 本身——底层能力来自
 * DSH 自带的计算机操作（@deepseek-ai/dsh-computer-use + cua-windows），本插件只是
 * 在它上面加一层「确定性批量执行 + 省 token」的外壳。
 */

import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installCuaFlow } from './cua-flow.js';
import { installCuaLite } from './cua-lite.js';
import { installCuaBudget } from './cua-budget.js';
import { installCuaDuplex } from './cua-duplex.js';

/** 插件 id，必须与 package.json / dsh.plugin.json / cordis.patch.yml 三处一致。 */
export const name = 'dsh-cua-suite';
export const inject = ['tools'];

/** 本插件目录（<pkg>/src 的上一级）。 */
export const PACKAGE_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
/** 运行期状态目录：窗口读取上限学习值与调用统计（cua-window-limits.json）。 */
export const DATA_DIR = path.join(PACKAGE_DIR, 'data');

/** 默认注册的部件（cua_duplex 实验性，默认关）。 */
export const DEFAULT_PARTS = Object.freeze(['cua_flow', 'cua-lite', 'cua-budget']);

/**
 * 实验性双工监听是否开启：DSH_CUA_DUPLEX=1|on|true|yes 才注册。
 * @param {Record<string, string | undefined>} [env]
 */
export function duplexEnabled(env = process.env) {
  const v = String(env?.DSH_CUA_DUPLEX ?? '').trim().toLowerCase();
  return v === '1' || v === 'on' || v === 'true' || v === 'yes';
}

/** 建好状态目录；失败不致命（写状态本身也是 fail-soft）。 */
export function ensureDataDir(dir = DATA_DIR) {
  try {
    mkdirSync(dir, { recursive: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * 逐个安装部件，单个部件失败不影响其余部件。
 * 单独抽出来是为了让自检脚本能用假 ctx 直接跑，不必起宿主。
 *
 * @param {any} ctx cordis Context
 * @param {{ env?: Record<string, string | undefined>, quiet?: boolean }} [options]
 * @returns {{ installed: string[], failed: Array<{ part: string, error: unknown }>, disposers: Array<() => void> }}
 */
export function installParts(ctx, options = {}) {
  const env = options.env ?? process.env;
  const warn = (message) => {
    try { ctx?.logger?.warn?.(`[${name}] ${message}`); } catch { /* ignore */ }
  };
  const installed = [];
  const failed = [];
  const disposers = [];

  const parts = [
    ['cua_flow', installCuaFlow],
    ['cua-lite', installCuaLite],
    ['cua-budget', installCuaBudget],
    ...(duplexEnabled(env) ? [['cua_duplex', installCuaDuplex]] : []),
  ];

  for (const [part, installer] of parts) {
    try {
      const off = installer(ctx);
      disposers.push(typeof off === 'function' ? off : () => {});
      installed.push(part);
    } catch (error) {
      // 工具名被别的插件先注册时，宿主的注册表会直接抛 `tool "xxx" is already registered`。
      // 这时绝不能吞掉：要么卸载重复的那个 CUA 插件，要么关掉本包的对应部件。
      const conflict = /is already registered/i.test(String(error?.message ?? ''));
      failed.push({ part, error, conflict });
      warn(conflict
        ? `${part} 没有安装：同名工具已被另一个插件注册（${String(error?.message ?? error).slice(0, 160)}）。同一个 profile 里只能留一个 CUA 插件，否则 cua_flow 到底听谁的不确定。`
        : `${part} 安装失败：${error?.stack ?? error}`);
    }
  }
  return { installed, failed, disposers };
}

export async function apply(ctx) {
  ensureDataDir();
  const { installed, failed } = installParts(ctx);
  const conflicts = failed.filter((f) => f.conflict).map((f) => f.part);
  try {
    ctx?.logger?.info?.(`[${name}] 已装 ${installed.join(' / ') || '无'}${failed.length > 0 ? `；失败 ${failed.map((f) => f.part).join(' / ')}` : ''}${conflicts.length > 0 ? `；冲突 ${conflicts.join(' / ')}（同名工具已被其它插件注册）` : ''}`);
  } catch { /* ignore */ }
  return () => {
    try { ctx?.logger?.info?.(`[${name}] 卸载`); } catch { /* ignore */ }
  };
}
