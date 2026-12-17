/**
 * cua-lite.js —— 把内置 CUA 的 16k 字符系统提示章节换成精简版。
 *
 * 只替换 Windows 平台的 `computer-use:dsh-cua` 段落；其它平台/短段落不动。
 * 具体操作规则仍以 DSH 的 CUA 权限/审批为准；精简版保留全部方法签名、
 * Windows 限制、安全规则和已知的上限默认值（配合 cua-windows config:
 * maxElements=600, maxDepth=14, maxClickHoldMs=5000, blockSystemInput=true）。
 *
 * 指引文件按 mtime 在每次装配时增量重读：改 computer-use-lite.md 存盘后
 * 下一次提示词装配即生效，不必热重载插件。
 */
import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const CUA_SECTION_NAME = 'computer-use:dsh-cua';

/**
 * 判断某个系统提示段落是不是「内置 CUA 的 Windows 指引」。
 *
 * DSH 的段落名是按「命名空间:provider」拼的，实测为 `computer-use:dsh-cua`。
 * 为免 DSH 换命名空间后本插件静默失效，这里容忍三种写法；真正的判据仍是
 * 段落正文（必须含 Windows 锚点且明显长于精简版），所以放宽段落名不会误伤
 * 别的段落（例如 dsh-cua 的通用 skill 说明）。
 *
 * @param {unknown} sectionName
 * @returns {boolean}
 */
export function isCuaSectionName(sectionName) {
  const name = String(sectionName ?? '');
  if (name === '') return false;
  if (name === CUA_SECTION_NAME) return true;
  if (name === 'computer-use') return true;
  return /:dsh-cua$/.test(name);
}

const GUIDANCE_PATH = fileURLToPath(new URL('./computer-use-lite.md', import.meta.url));
/** @type {{ mtimeMs: number, text: string } | null} */
let cache = null;

export function loadCompactGuidance() {
  const mtimeMs = statSync(GUIDANCE_PATH).mtimeMs;
  if (!cache || cache.mtimeMs !== mtimeMs) {
    cache = { mtimeMs, text: readFileSync(GUIDANCE_PATH, 'utf8').trim() };
  }
  return cache.text;
}

export function installCuaLite(ctx) {
  if (typeof ctx?.on !== 'function') return () => {};
  const dispose = ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
    const result = await next();
    if (!Array.isArray(result?.sections)) return result;
    let compact;
    try {
      compact = loadCompactGuidance();
    } catch {
      return result;
    }
    for (const section of result.sections) {
      if (!isCuaSectionName(section?.name) || typeof section.text !== 'string') continue;
      if (!section.text.includes('Windows: accessibility tree operations')) continue;
      if (section.text.length > compact.length + 200) section.text = compact;
    }
    return result;
  });
  return () => {
    try { dispose?.(); } catch { /* ignore */ }
  };
}
