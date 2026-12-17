// ocr-runtime 单元测试：Python 候选解析、启动前自检、失败摘要（注入假 spawnSync，不启动真实进程）。
import assert from 'node:assert/strict';
import {
  ocrPythonCandidates, probeOcrPython, resolveOcrPython, OCR_ENV_VAR, OCR_INSTALL_HINT, OCR_REQUIRED_MODULES,
} from '../src/ocr-runtime.js';

// 1) 候选：显式环境变量只用一个；未设置时平台回退
assert.deepEqual(ocrPythonCandidates({ [OCR_ENV_VAR]: 'C:\\venv\\Scripts\\python.exe' }, 'win32'), ['C:\\venv\\Scripts\\python.exe']);
assert.deepEqual(ocrPythonCandidates({ [OCR_ENV_VAR]: '  ' }, 'win32'), ['python', 'python3']);
assert.deepEqual(ocrPythonCandidates({}, 'linux'), ['python3', 'python']);
assert.deepEqual(ocrPythonCandidates({}, 'darwin'), ['python3', 'python']);
assert.ok(!JSON.stringify(ocrPythonCandidates({}, 'win32')).includes('dsh-1'), '不得再出现旧机硬编码路径');

const okOut = (version, missing = []) => JSON.stringify({ version, missing });
const fake = (handler) => (candidate, args, opts) => {
  assert.equal(args[0], '-c');
  assert.ok(args[1].includes('rapidocr_onnxruntime') && args[1].includes('numpy') && args[1].includes('PIL'));
  assert.equal(opts.windowsHide, true);
  return handler(candidate);
};

// 2) 探测成功
{
  const p = probeOcrPython('python', fake(() => ({ status: 0, stdout: okOut('3.12.1') + '\r\n', stderr: '' })));
  assert.deepEqual(p, { ok: true, candidate: 'python', version: '3.12.1' });
}
// 3) 缺模块
{
  const p = probeOcrPython('python', fake(() => ({ status: 0, stdout: okOut('3.11.9', ['rapidocr_onnxruntime', 'PIL']), stderr: '' })));
  assert.equal(p.ok, false);
  assert.equal(p.reason, 'missing-modules');
  assert.deepEqual(p.missing, ['rapidocr_onnxruntime', 'PIL']);
}
// 4) 找不到可执行文件
{
  const p = probeOcrPython('python', fake(() => ({ error: { code: 'ENOENT', message: 'spawn python ENOENT' } })));
  assert.equal(p.ok, false);
  assert.equal(p.reason, 'not-found');
}
// 5) 探测失败（非 0 退出）
{
  const p = probeOcrPython('python', fake(() => ({ status: 1, stdout: '', stderr: 'Traceback...\nSyntaxError: bad\n' })));
  assert.equal(p.ok, false);
  assert.equal(p.reason, 'probe-failed');
  assert.match(p.detail, /SyntaxError/);
}
// 6) spawnSync 抛异常不外泄
{
  const p = probeOcrPython('python', fake(() => { throw new Error('EACCES boom'); }));
  assert.equal(p.ok, false);
  assert.equal(p.reason, 'spawn-error');
  assert.match(p.detail, /EACCES/);
}
// 7) 输出不是 JSON
{
  const p = probeOcrPython('python', fake(() => ({ status: 0, stdout: 'not json', stderr: '' })));
  assert.equal(p.ok, false);
  assert.equal(p.reason, 'probe-failed');
}

// 8) 回退：第一个 ENOENT，第二个成功
{
  const r = resolveOcrPython({}, fake((c) => (c === 'python' ? { error: { code: 'ENOENT', message: 'no python' } } : { status: 0, stdout: okOut('3.12.2'), stderr: '' })), 'win32');
  assert.equal(r.ok, true);
  assert.equal(r.python, 'python3');
  assert.equal(r.version, '3.12.2');
  assert.equal(r.attempts.length, 2);
}
// 9) 显式环境变量失败时不静默回退到 PATH
{
  const tried = [];
  const r = resolveOcrPython({ [OCR_ENV_VAR]: 'D:\\py\\python.exe' }, fake((c) => { tried.push(c); return { error: { code: 'ENOENT', message: 'no' } }; }), 'win32');
  assert.equal(r.ok, false);
  assert.deepEqual(tried, ['D:\\py\\python.exe']);
}
// 10) 全失败：摘要包含每个原因、安装命令、环境变量、受影响范围
{
  const r = resolveOcrPython({}, fake((c) => (c === 'python' ? { error: { code: 'ENOENT' } } : { status: 0, stdout: okOut('3.12', ['numpy']), stderr: '' })), 'win32');
  assert.equal(r.ok, false);
  assert.match(r.summary, /找不到可执行文件/);
  assert.match(r.summary, /缺少 Python 模块：numpy/);
  assert.ok(r.summary.includes(OCR_INSTALL_HINT));
  assert.ok(r.summary.includes(OCR_ENV_VAR));
  assert.match(r.summary, /仅 cua_flow 的 ocr 与 ocrSend/);
  assert.equal(r.attempts.length, 2);
}
assert.deepEqual([...OCR_REQUIRED_MODULES], ['rapidocr_onnxruntime', 'numpy', 'PIL']);
console.log('ocr-runtime test OK');
