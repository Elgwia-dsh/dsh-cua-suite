// cua-lite 系统提示精简钩子测试（假 ctx，不启动宿主）。
import assert from 'node:assert/strict';
import {
  installCuaLite, loadCompactGuidance, CUA_SECTION_NAME, isCuaSectionName,
} from '../src/cua-lite.js';

// 段落名容忍度：DSH 换命名空间 / 换 provider 前缀时不要把精简悄悄关掉
assert.equal(isCuaSectionName(CUA_SECTION_NAME), true);
assert.equal(isCuaSectionName('computer-use'), true);
assert.equal(isCuaSectionName('cua:computer-use:dsh-cua'), true);
assert.equal(isCuaSectionName('computer-use:cua-windows'), false, '别的 provider 不该被接管');
assert.equal(isCuaSectionName('mcp:rea'), false);
assert.equal(isCuaSectionName(undefined), false);
assert.equal(isCuaSectionName(''), false);

const compact = loadCompactGuidance();
assert.ok(compact.length > 1000 && compact.length < 3500, '精简指引应在合理长度范围内');
assert.match(compact, /自动电脑操作/);
assert.match(compact, /getAccessibilityTree/);
assert.match(compact, /cua_flow/);
assert.match(compact, /每会话只查一次/);
assert.match(compact, /禁止直接 `inspect\(fullTree\)`/);
assert.match(compact, /程序内轮询/);
assert.match(compact, /截图约 0\.7–1k token/);
assert.match(compact, /maxElements=600/);
assert.match(compact, /maxDepth=14/);
assert.match(compact, /80\/12/);
assert.match(compact, /全程在该应用界面内导航与选择/);
assert.match(compact, /动作不重发/);
assert.match(compact, /showDiff:true/);
assert.match(compact, /≤1,200 字符/);
assert.match(compact, /达到目标即停/);
assert.match(compact, /confirm-required/);
assert.match(compact, /confirmation\.summary/);
assert.match(compact, /不确认不执行/);
assert.match(compact, /先立即回读/);
assert.match(compact, /cua_flow observe\(\{query,interactiveOnly:true,maxChars\}\)/);
assert.match(compact, /同一窗口的 `win` 可直接用/);
assert.match(compact, /整页文案的 `Document` 是单行巨串/);
assert.match(compact, /绝不可原样 `inspect`/);

let listener = null;
const fakeCtx = {
  on(event, fn) {
    assert.equal(event, 'system-prompt/assemble');
    listener = fn;
    return () => { if (listener === fn) listener = null; };
  },
};
const off = installCuaLite(fakeCtx);
assert.equal(typeof listener, 'function');

const winLong = 'Windows: accessibility tree operations are available only at window level.\n' + 'x'.repeat(20000);
const sections = () => ([
  { name: CUA_SECTION_NAME, text: winLong },
  { name: 'other', text: 'keep me' },
]);
let result = await listener({}, { scope: {} }, async () => ({ sections: sections() }));
assert.equal(result.sections[0].text, compact.trim());
assert.equal(result.sections[1].text, 'keep me');

// 短段落/非 Windows 段落不替换
const short = 'Windows: short';
const mac = 'macOS: accessibility tree operations ...';
const r2 = await listener({}, {}, async () => ({ sections: [
  { name: CUA_SECTION_NAME, text: short },
  { name: 'other', text: 'x' },
] }));
assert.equal(r2.sections[0].text, short);
const r3 = await listener({}, {}, async () => ({ sections: [
  { name: CUA_SECTION_NAME, text: mac + 'y'.repeat(20000) },
] }));
assert.ok(r3.sections[0].text.startsWith('macOS:'));

off();
assert.equal(listener, null);

// 命名空间换了（仍指向 dsh-cua）：照旧替换，避免 DSH 升级后精简静默失效
{
  let listener2 = null;
  const off2 = installCuaLite({ on: (_e, fn) => { listener2 = fn; return () => { listener2 = null; }; } });
  const replaced = await listener2({}, {}, async () => ({ sections: [
    { name: 'prompt:computer-use:dsh-cua', text: winLong },
  ] }));
  assert.equal(replaced.sections[0].text, compact.trim());

  // 同样长、同样的正文，但 provider 不是 dsh-cua：不接管
  const kept = await listener2({}, {}, async () => ({ sections: [
    { name: 'computer-use:cua-windows', text: winLong },
  ] }));
  assert.equal(kept.sections[0].text, winLong);
  off2();
}

console.log('cua-lite test OK');
