// cua-budget 输出预算钩子测试（假 ctx，不启动宿主）。
import assert from 'node:assert/strict';
import { installCuaBudget, pruneCuaContent, CUA_BUDGET_DEFAULTS } from '../src/cua-budget.js';

const cfg = { ...CUA_BUDGET_DEFAULTS };
assert.equal(cfg.thresholdChars, 4096);
assert.equal(cfg.maxLineChars, 700);
assert.equal(cfg.lineHeadChars, 420);
assert.equal(cfg.lineTailChars, 120);
assert.ok(cfg.headChars + cfg.tailChars < cfg.thresholdChars);

// 1) 未超预算原样返回 null
assert.equal(pruneCuaContent([{ type: 'text', text: '短结果' }], cfg), null);
assert.equal(pruneCuaContent(null, cfg), null);

// 2) 超长单行：逐行压缩而不是让前 3072 字全是同一行；保留行首/行尾与显式提示
const huge = '甲'.repeat(2000) + '中'.repeat(6000) + '尾'.repeat(1000);
const out = pruneCuaContent([{ type: 'text', text: huge }], cfg);
assert.ok(Array.isArray(out));
const text = out[0].text;
assert.ok(text.startsWith('[输出预算] cua_run_code 原文 9000 字符；已逐行压缩 1 条超长行'));
assert.ok(text.includes('甲'.repeat(420) + '…[超长行压缩 8460 字符]…' + '尾'.repeat(120)));
assert.ok(!text.includes('甲'.repeat(421)), '行首应截到 420 字符');
assert.ok(!text.includes('中'.repeat(50)), '超长行中段不应进入模型');
assert.ok(text.includes('其余行完整保留'));
assert.ok(text.includes('勿原样 inspect 整页 Document'));
assert.ok(text.length < 1000, '压缩后的结果应远小于原文');

// 3) 真正的痛点：整页 Document 巨行后面的 Edit/Button/结果行必须保留，不再被中段截断丢掉
const docLine = '- [42/1] Document focused "抖音精选" = "' + '页面文案'.repeat(30000) + '"';
const useful = [
  '- [42/2] Edit valueWritable=true "搜索你感兴趣的内容" = "植物大战僵尸"',
  '- [42/3] Button "搜索"',
  '- [42/4] Text "哪些剑客能够帮助魔术帽通关 #植物大战僵尸"',
].join('\n');
const mixed = pruneCuaContent([{ type: 'text', text: docLine + '\n' + useful }], cfg);
const mixedText = mixed[0].text;
assert.match(mixedText, /已逐行压缩 1 条超长行/);
assert.ok(mixedText.includes('- [42/2] Edit valueWritable=true "搜索你感兴趣的内容" = "植物大战僵尸"'));
assert.ok(mixedText.includes('- [42/3] Button "搜索"'));
assert.ok(mixedText.includes('- [42/4] Text "哪些剑客能够帮助魔术帽通关 #植物大战僵尸"'));
assert.ok(!mixedText.includes('[输出预算]\n') && !mixedText.includes('已截断中段'), '压缩后已低于阈值时不应再丢中段');
assert.ok(mixedText.length < 1000, '含整页文案的筛选结果仍应短小可读');

// 4) 全是短行但总量超预算：沿用头尾截断，提示格式不变
const manyShort = Array.from({ length: 20 }, (_, i) => 'L' + String(i).padStart(2, '0') + ' ' + 'x'.repeat(500)).join('\n');
const sOut = pruneCuaContent([{ type: 'text', text: manyShort }], cfg);
const sText = sOut[0].text;
assert.match(sText, /\[输出预算\] cua_run_code 文本共 \d+ 字符，已截断中段 \d+ 字符，仅保留前 3072 与后 640 字符/);
assert.ok(sText.includes('slice(0,1200)'));
assert.ok(!sText.includes('超长行压缩'));
assert.ok(sText.length < 4096 + 300);

// 5) 多行超长 + 压缩后仍超预算：全局头尾截断，同时注明逐行压缩
const manyHuge = Array.from({ length: 12 }, (_, i) => 'R' + i + ' ' + String.fromCharCode(65 + i).repeat(1500)).join('\n');
const bOut = pruneCuaContent([{ type: 'text', text: manyHuge }], cfg);
const bText = bOut[0].text;
assert.match(bText, /另已逐行压缩 12 条超长行/);
assert.match(bText, /已截断中段 \d+ 字符/);
assert.ok(bText.length < 4096 + 400);

// 6) 图片等非文本块保留（逐行压缩早返回与全局截断两条路径）
const img = { type: 'image', attachment: { id: 'x' } };
const out2 = pruneCuaContent([{ type: 'text', text: 'x'.repeat(5000) }, img], cfg);
assert.equal(out2.length, 2);
assert.deepEqual(out2[1], img);
const out2b = pruneCuaContent([{ type: 'text', text: manyShort }, img], cfg);
assert.equal(out2b.length, 2);
assert.deepEqual(out2b[1], img);

// 7) 钩子：只截断成功的 cua_run_code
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
const hugeBlock = [{ type: 'text', text: 'y'.repeat(9000) }];
const r1 = await listener({ name: 'cua_run_code' }, { isError: false, content: hugeBlock }, accept);
assert.equal(r1.kind, 'accept');
assert.ok(r1.content[0].text.length < 5000);
assert.match(r1.content[0].text, /输出预算/);
assert.match(r1.content[0].text, /超长行压缩/);

// 小结果不改
const small = [{ type: 'text', text: 'ok' }];
const r2 = await listener({ name: 'cua_run_code' }, { isError: false, content: small }, accept);
assert.equal(r2.content, undefined);

// 错误结果不改
const r3 = await listener({ name: 'cua_run_code' }, { isError: true, content: hugeBlock }, accept);
assert.equal(r3.content, undefined);

// 其它工具不改
const r4 = await listener({ name: 'pwsh' }, { isError: false, content: hugeBlock }, accept);
assert.equal(r4.content, undefined);

// block 决定透传
const blocked = { kind: 'block', feedback: [{ type: 'text', text: 'no' }] };
const r5 = await listener({ name: 'cua_run_code' }, { isError: false, content: hugeBlock }, async () => blocked);
assert.equal(r5, blocked);

// 替换 value 的决定不碰
const r6 = await listener({ name: 'cua_run_code' }, { isError: false, content: hugeBlock }, async () => ({ kind: 'accept', value: 1 }));
assert.equal(r6.value, 1);
assert.equal(r6.content, undefined);

// 环境变量关闭
process.env.DSH_CUA_OUTPUT_BUDGET = 'off';
const r7 = await listener({ name: 'cua_run_code' }, { isError: false, content: hugeBlock }, accept);
delete process.env.DSH_CUA_OUTPUT_BUDGET;
assert.equal(r7.content, undefined);

off();
assert.equal(listener, null);
console.log('cua-budget test OK');
