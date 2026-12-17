// cua-budget 输出预算钩子测试（假 ctx，不启动宿主）。
import assert from 'node:assert/strict';
import { installCuaBudget, pruneCuaContent, CUA_BUDGET_DEFAULTS } from '../src/cua-budget.js';

const cfg = { ...CUA_BUDGET_DEFAULTS };
assert.equal(cfg.thresholdChars, 4096);
assert.ok(cfg.headChars + cfg.tailChars < cfg.thresholdChars);

// 1) 未超预算原样返回 null
assert.equal(pruneCuaContent([{ type: 'text', text: '短结果' }], cfg), null);
assert.equal(pruneCuaContent(null, cfg), null);

// 2) 超预算：保留头尾，中段被提示替换，长度受控
const big = '甲'.repeat(2000) + '中'.repeat(6000) + '尾'.repeat(1000);
const out = pruneCuaContent([{ type: 'text', text: big }], cfg);
assert.ok(Array.isArray(out));
const text = out[0].text;
assert.ok(text.startsWith('甲'.repeat(2000)));
assert.ok(text.endsWith('尾'.repeat(100)));
assert.match(text, /\[输出预算\] cua_run_code 文本共 9000 字符，已截断中段 5288 字符/);
assert.match(text, /slice\(0,1200\)/);
assert.ok(text.length < big.length);
assert.ok(!text.includes('中'.repeat(2000)));

// 3) 图片等非文本块保留
const img = { type: 'image', attachment: { id: 'x' } };
const out2 = pruneCuaContent([{ type: 'text', text: 'x'.repeat(5000) }, img], cfg);
assert.equal(out2.length, 2);
assert.deepEqual(out2[1], img);

// 4) 钩子：只截断成功的 cua_run_code
let listener = null;
const fakeCtx = {
  on(event, fn) {
    assert.equal(event, 'tools/post-execute');
    listener = fn;
    return () => { if (listener === fn) listener = null; };
  },
};
const off = installCuaBudget(fakeCtx, cfg);
assert.equal(typeof listener, 'function');
const accept = async () => ({ kind: 'accept' });
const huge = [{ type: 'text', text: 'y'.repeat(9000) }];

const r1 = await listener({ name: 'cua_run_code' }, { isError: false, content: huge }, accept);
assert.equal(r1.kind, 'accept');
assert.ok(r1.content[0].text.length < 5000);
assert.match(r1.content[0].text, /输出预算/);

// 小结果不改
const small = [{ type: 'text', text: 'ok' }];
const r2 = await listener({ name: 'cua_run_code' }, { isError: false, content: small }, accept);
assert.equal(r2.content, undefined);

// 错误结果不改
const r3 = await listener({ name: 'cua_run_code' }, { isError: true, content: huge }, accept);
assert.equal(r3.content, undefined);

// 其它工具不改
const r4 = await listener({ name: 'pwsh' }, { isError: false, content: huge }, accept);
assert.equal(r4.content, undefined);

// block 决定透传
const blocked = { kind: 'block', feedback: [{ type: 'text', text: 'no' }] };
const r5 = await listener({ name: 'cua_run_code' }, { isError: false, content: huge }, async () => blocked);
assert.equal(r5, blocked);

// 替换 value 的决定不碰
const r6 = await listener({ name: 'cua_run_code' }, { isError: false, content: huge }, async () => ({ kind: 'accept', value: 1 }));
assert.equal(r6.value, 1);
assert.equal(r6.content, undefined);

// 环境变量关闭
process.env.DSH_CUA_OUTPUT_BUDGET = 'off';
const r7 = await listener({ name: 'cua_run_code' }, { isError: false, content: huge }, accept);
delete process.env.DSH_CUA_OUTPUT_BUDGET;
assert.equal(r7.content, undefined);

off();
assert.equal(listener, null);
console.log('cua-budget test OK');
