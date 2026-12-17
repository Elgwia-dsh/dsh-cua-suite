// dsh-cua-suite 自检：命名一致性、依赖边界、部件安装、无内部插件残留。
// 运行：node test/selftest.mjs（离线，不碰桌面、不起宿主）
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  name as pluginName, inject, installParts, duplexEnabled, ensureDataDir,
  DEFAULT_PARTS, PACKAGE_DIR, DATA_DIR,
} from '../src/index.js';
import { loadCompactGuidance } from '../src/cua-lite.js';

const PKG = JSON.parse(readFileSync(path.join(PACKAGE_DIR, 'package.json'), 'utf8'));
const MANIFEST = JSON.parse(readFileSync(path.join(PACKAGE_DIR, 'dsh.plugin.json'), 'utf8'));
const PATCH = readFileSync(path.join(PACKAGE_DIR, 'cordis.patch.yml'), 'utf8');

/* ---------------------------------------------- 1. 命名与版本三处一致 ---- */
assert.equal(pluginName, 'dsh-cua-suite');
assert.equal(PKG.name, pluginName, 'package.json name 必须与 index.js 一致');
assert.equal(MANIFEST.name, pluginName, 'dsh.plugin.json name 必须与 index.js 一致');
assert.equal(MANIFEST.entry.name, pluginName, 'dsh.plugin.json entry.name 必须一致');
assert.equal(MANIFEST.version, PKG.version, 'dsh.plugin.json 版本必须与 package.json 一致');
assert.match(PATCH, /-\s*id:\s*cua-suite\b/, 'cordis.patch.yml 的插件 id 应为 cua-suite');
assert.ok(PATCH.includes(`name: ${pluginName}`), 'cordis.patch.yml 的 name 必须是包名');
assert.deepEqual(inject, ['tools']);
assert.equal(MANIFEST.entry.inject[0], 'tools');

// 不能撞官方包：@deepseek-ai/dsh-computer-use 与 npm 上已被占的 dsh-computer-use / dsh-cua
assert.notEqual(PKG.name, 'dsh-computer-use');
assert.notEqual(PKG.name, 'dsh-cua');
assert.ok(!PKG.name.startsWith('@deepseek-ai/'), '不得占用官方 scope');

/* -------------------------------------------------- 2. 发布清单完整 ---- */
assert.ok(Array.isArray(PKG.files) && PKG.files.includes('src'), 'files 必须包含 src');
for (const rel of ['dsh.plugin.json', 'cordis.patch.yml', 'README.md', 'CHANGELOG.md', 'LICENSE']) {
  assert.ok(existsSync(path.join(PACKAGE_DIR, rel)), `包内缺少 ${rel}`);
  assert.ok(PKG.files.includes(rel), `files 白名单缺少 ${rel}`);
}
assert.equal(PKG.dsh.bundle.patch, './cordis.patch.yml');
assert.equal(PKG.private, undefined, '要发 npm 就不能 private:true');
assert.equal(PKG.type, 'module');
assert.equal(PKG.exports['.'], './src/index.js');
assert.equal(PKG.exports['./package.json'], './package.json', '包自身元信息应可被解析（工具链常读）');
assert.equal(existsSync(path.join(PACKAGE_DIR, PKG.main)), true, 'main 指向的入口必须存在');
assert.equal(PKG.main, PKG.exports['.']);
assert.equal(statSync(path.join(PACKAGE_DIR, 'src')).isDirectory(), true);

/* ------------------------------------ 3. 依赖边界：不依赖其它插件 ---- */
const TEXT_EXT = new Set(['.js', '.mjs', '.md', '.json', '.yml', '.yaml', '.py', '.ps1', '.cs']);
const SKIP_DIRS = new Set(['node_modules', 'data', '.git']);
const packageFiles = [];
(function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (TEXT_EXT.has(path.extname(entry.name).toLowerCase())) packageFiles.push(full);
  }
}(PACKAGE_DIR));

const FORBIDDEN = ['dsh-codex', '法典', '操作手册', 'dsh-ops', '@local/'];
for (const file of packageFiles) {
  const rel = path.relative(PACKAGE_DIR, file).replaceAll('\\', '/');
  if (rel === 'test/selftest.mjs') continue; // 本文件自己带着这些名字做断言
  const text = readFileSync(file, 'utf8');
  for (const word of FORBIDDEN) {
    assert.ok(!text.includes(word), `${rel} 仍含「${word}」——本包必须与内部插件完全脱钩`);
  }
}

// 只允许 node 内置模块与包内相对路径
for (const file of packageFiles.filter((f) => f.includes(`${path.sep}src${path.sep}`) && f.endsWith('.js'))) {
  const text = readFileSync(file, 'utf8');
  for (const m of text.matchAll(/^\s*import\s[^;]*?from\s+'([^']+)'/gm)) {
    const spec = m[1];
    const ok = spec.startsWith('node:') || spec.startsWith('./') || spec.startsWith('../');
    if (spec === '../src/index.js') continue;
    assert.ok(ok, `${path.basename(file)} import 了非内置/非相对模块：${spec}`);
  }
}

/* ------------------------------------------- 4. 部件安装（假 ctx）---- */
function makeCtx() {
  const registered = [];
  const listeners = [];
  return {
    registered,
    listeners,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    on(event, fn) {
      listeners.push({ event, fn });
      return () => {
        const i = listeners.findIndex((l) => l.fn === fn);
        if (i >= 0) listeners.splice(i, 1);
      };
    },
    tools: {
      register(def) {
        registered.push(def);
        return () => {
          const i = registered.findIndex((d) => d === def);
          if (i >= 0) registered.splice(i, 1);
        };
      },
      get: () => undefined,
      getAll: () => [],
    },
  };
}

const ctx = makeCtx();
const result = installParts(ctx, { env: {} });
assert.deepEqual(result.failed, [], '默认部件不应有安装失败');
assert.deepEqual(result.installed, [...DEFAULT_PARTS], '默认应装 cua_flow / cua-lite / cua-budget');
assert.deepEqual(ctx.registered.map((d) => d.name), ['cua_flow'], '默认只注册 cua_flow（duplex 默认关）');
assert.equal(typeof ctx.registered[0].execute, 'function');
assert.equal(ctx.registered[0].parameters.required[0], 'op');
assert.equal(ctx.registered[0].timeoutMs, 120_000);
assert.equal(ctx.registered[0].isConcurrencySafe(), false);
assert.equal(ctx.registered[0].output.render({}, { status: 'ok' })[0].type, 'text');
assert.ok(ctx.listeners.some((l) => l.event === 'system-prompt/assemble'), '精简指引钩子未挂');
assert.ok(ctx.listeners.some((l) => l.event === 'tools/post-execute'), '输出预算钩子未挂');

// 双工监听：默认关，DSH_CUA_DUPLEX=1 才注册
assert.equal(duplexEnabled({}), false);
assert.equal(duplexEnabled({ DSH_CUA_DUPLEX: '0' }), false);
assert.equal(duplexEnabled({ DSH_CUA_DUPLEX: 'off' }), false);
assert.equal(duplexEnabled({ DSH_CUA_DUPLEX: '1' }), true);
assert.equal(duplexEnabled({ DSH_CUA_DUPLEX: 'YES' }), true);
const ctx2 = makeCtx();
const r2 = installParts(ctx2, { env: { DSH_CUA_DUPLEX: '1' } });
assert.deepEqual(r2.installed, ['cua_flow', 'cua-lite', 'cua-budget', 'cua_duplex']);
assert.deepEqual(ctx2.registered.map((d) => d.name), ['cua_flow', 'cua_duplex']);

// 卸载函数可调用、且可重复调用不抛
for (const off of r2.disposers) {
  off();
  off();
}
assert.deepEqual(ctx2.registered, [], '卸载后工具应注销');

/* ------------------------------------------------- 5. 精简指引可用 ---- */
const guidance = loadCompactGuidance();
assert.ok(guidance.length > 1000 && guidance.length < 4000, `精简指引长度异常：${guidance.length}`);
assert.match(guidance, /cua_flow/);
assert.match(guidance, /confirm-required/);

/* --------------------------- 6. 与官方 CUA 不抢名字（防冲突）---- */
// 官方 dsh-cua / dsh-cua-windows 注册的名字：cua_run_code + 程序模式内部工具 + cua preset。
const OFFICIAL_CUA_NAMES = new Set([
  'cua_run_code', 'cua', 'cua-program-initializer', 'cua-program-tools',
]);
const ourToolNames = ['cua_flow', 'cua_duplex'];
for (const n of ourToolNames) {
  assert.ok(!OFFICIAL_CUA_NAMES.has(n), `工具名 ${n} 与官方 CUA 重名`);
  assert.ok(!n.startsWith('@deepseek-ai'), '不得注册官方命名空间下的名字');
}
assert.ok(!PKG.keywords.includes('official'));

// 若别的插件已经注册了同名工具，宿主会抛「already registered」：
// 本包必须把它识别成「冲突」并明确报出来，而不是静默重复注册或整体崩掉。
function conflictingCtx(existingNames) {
  const ctx = makeCtx();
  ctx.tools.register = (def) => {
    if (existingNames.has(def.name)) throw new Error(`tool "${def.name}" is already registered`);
    ctx.registered.push(def);
    return () => {
      const i = ctx.registered.findIndex((d) => d === def);
      if (i >= 0) ctx.registered.splice(i, 1);
    };
  };
  return ctx;
}
const conflictCtx = conflictingCtx(new Set(['cua_flow']));
const conflictResult = installParts(conflictCtx, { env: {} });
assert.deepEqual(conflictResult.installed, ['cua-lite', 'cua-budget'], '冲突部件应被跳过，其余照装');
assert.equal(conflictResult.failed.length, 1);
assert.equal(conflictResult.failed[0].part, 'cua_flow');
assert.equal(conflictResult.failed[0].conflict, true, '应标记为冲突而不是普通失败');
assert.deepEqual(conflictCtx.registered.map((d) => d.name), [], '不得重复注册同名工具');

/* ----------------------------------------------------- 7. 状态目录 ---- */
assert.equal(ensureDataDir(), true, '状态目录应可创建');
assert.equal(existsSync(DATA_DIR), true);
assert.equal(path.basename(DATA_DIR), 'data');
// 状态路径可被环境变量接管（换机 / 只读安装目录时用）
const flowSrc = readFileSync(path.join(PACKAGE_DIR, 'src', 'cua-flow.js'), 'utf8');
assert.match(flowSrc, /DSH_CUA_STATE_FILE/, '状态路径应支持环境变量覆盖');
assert.ok(!/[A-Za-z]:\\\\/.test(flowSrc.replace(/C:\\\\\\\\path\\\\\\\\to\\\\\\\\venv[^']*/g, '')), 'cua-flow.js 不应写死盘符路径');

console.log('selftest OK · dsh-cua-suite ' + PKG.version + ' · 检查 ' + packageFiles.length + ' 个文本文件');
