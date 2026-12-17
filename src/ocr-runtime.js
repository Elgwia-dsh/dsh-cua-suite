/**
 * ocr-runtime.js —— cua_flow 的本地 OCR Python 解析与启动前自检（可移植，不写死本机路径）。
 *
 * 背景（2026-12-18 评审）：旧实现把 Python 写死为
 *   E:\dsh-1\ocr\.venv\Scripts\python.exe
 * 换机器后 ocr / ocrSend 必挂，且错误信息要等到 spawn 失败或 25 秒超时才出现。
 *
 * 规则：
 *   · 显式环境变量 DSH_OCR_PYTHON（python.exe 完整路径或命令名）优先；一旦设置就只用它，
 *     不静默回退到别的 Python，免得用错解释器；
 *   · 未设置时按平台回退：Windows → python、python3；其它平台 → python3、python；
 *   · 启动前先跑一次 `-c` 自检：解释器可启动 + 三个依赖模块可被找到；
 *   · 失败时给出：每个候选失败的原因、安装命令、受影响功能范围。
 * 只检查模块是否存在（find_spec）；传递依赖的导入错误在真正启动服务时由 ensureOcr 报出。
 */
import { spawnSync } from 'node:child_process';

export const OCR_ENV_VAR = 'DSH_OCR_PYTHON';
/** ocr-server.py 实际 import 的第三方模块。 */
export const OCR_REQUIRED_MODULES = Object.freeze(['rapidocr_onnxruntime', 'numpy', 'PIL']);
export const OCR_INSTALL_HINT = 'pip install rapidocr-onnxruntime numpy pillow';

/**
 * 候选 Python 命令（按尝试顺序，已去重）。
 * @param {Record<string, string | undefined>} [env]
 * @param {NodeJS.Platform} [platform]
 * @returns {string[]}
 */
export function ocrPythonCandidates(env = process.env, platform = process.platform) {
  const explicit = String(env?.[OCR_ENV_VAR] ?? '').trim();
  if (explicit) return [explicit];
  const list = platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
  return [...new Set(list)];
}

/**
 * 探测一个候选：能否启动、依赖模块是否可见。
 * @param {string} candidate
 * @param {typeof spawnSync} [spawnSyncImpl] 可注入的 spawnSync（测试用）
 * @returns {{ ok: boolean, candidate: string, reason?: string, detail?: string, missing?: string[], version?: string }}
 */
export function probeOcrPython(candidate, spawnSyncImpl = spawnSync) {
  const code = 'import importlib.util as u, sys, json; '
    + 'mods=' + JSON.stringify(OCR_REQUIRED_MODULES) + '; '
    + 'missing=[m for m in mods if u.find_spec(m) is None]; '
    + 'print(json.dumps({"version": sys.version.split()[0], "missing": missing}))';
  let r;
  try {
    r = spawnSyncImpl(candidate, ['-c', code], { encoding: 'utf8', timeout: 15000, windowsHide: true });
  } catch (error) {
    return { ok: false, candidate, reason: 'spawn-error', detail: String(error?.message ?? error).slice(0, 160) };
  }
  if (!r || r.error) {
    const codeName = r?.error?.code;
    return {
      ok: false, candidate,
      reason: codeName === 'ENOENT' ? 'not-found' : 'spawn-error',
      detail: String(r?.error?.message ?? '无输出').slice(0, 160),
    };
  }
  if (r.status !== 0) {
    const detail = String(r.stderr || r.stdout || r.error || '').trim().split(/\r?\n/).slice(-2).join(' ').slice(0, 200);
    return { ok: false, candidate, reason: 'probe-failed', detail: detail || ('退出码 ' + String(r.status)) };
  }
  let info;
  try {
    info = JSON.parse(String(r.stdout ?? '').trim().split(/\r?\n/).pop() || '{}');
  } catch {
    return { ok: false, candidate, reason: 'probe-failed', detail: '无法解析自检输出：' + String(r.stdout ?? '').slice(0, 120) };
  }
  const missing = Array.isArray(info.missing) ? info.missing.map(String) : [];
  if (missing.length > 0) {
    return { ok: false, candidate, reason: 'missing-modules', missing, version: info.version };
  }
  return { ok: true, candidate, version: info.version };
}

/**
 * 依次探测候选；返回可用的 Python，或一份可直接给模型/用户看的失败摘要。
 * @param {Record<string, string | undefined>} [env]
 * @param {typeof spawnSync} [spawnSyncImpl]
 * @param {NodeJS.Platform} [platform]
 * @returns {{ ok: true, python: string, version?: string, attempts: object[] } | { ok: false, summary: string, attempts: object[] }}
 */
export function resolveOcrPython(env = process.env, spawnSyncImpl = spawnSync, platform = process.platform) {
  const candidates = ocrPythonCandidates(env, platform);
  const attempts = [];
  for (const candidate of candidates) {
    const probed = probeOcrPython(candidate, spawnSyncImpl);
    attempts.push(probed);
    if (probed.ok) return { ok: true, python: probed.candidate, version: probed.version, attempts };
  }
  const lines = attempts.map((a) => {
    if (a.reason === 'not-found') return '「' + a.candidate + '」找不到可执行文件';
    if (a.reason === 'missing-modules') return '「' + a.candidate + '」缺少 Python 模块：' + (a.missing || []).join(', ');
    return '「' + a.candidate + '」不可用（' + (a.detail || a.reason) + '）';
  });
  const summary = [
    '本地 OCR 不可用：' + lines.join('；') + '。',
    '安装方式：在目标 Python 环境执行 ' + OCR_INSTALL_HINT + '；或用环境变量 ' + OCR_ENV_VAR
      + ' 指定带这些依赖的 python.exe 完整路径（如 C:\\path\\to\\venv\\Scripts\\python.exe）后重启或重载 DSH。',
    '受影响功能：仅 cua_flow 的 ocr 与 ocrSend；其它 op（observe / apply / wait / status）不受影响。',
  ].join(' ');
  return { ok: false, summary, attempts };
}
