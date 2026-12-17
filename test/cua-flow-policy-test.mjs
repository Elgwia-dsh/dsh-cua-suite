// cua-flow-policy 单元测试：调用卡片分类、高影响判定、参数指纹、确认摘要（纯函数）。
import assert from 'node:assert/strict';
import {
  presentCuaFlowCall, needsConfirmation, confirmationReasons, confirmationDigest, confirmationSummary,
} from '../src/cua-flow-policy.js';

// 1) 卡片不再一律标 read
assert.deepEqual(presentCuaFlowCall({ op: 'observe' }), { card: 'generic', title: '查看窗口', kind: 'read' });
assert.equal(presentCuaFlowCall({ op: 'status' }).kind, 'read');
assert.equal(presentCuaFlowCall({ op: 'wait' }).kind, 'read');
assert.equal(presentCuaFlowCall({ op: 'ocr' }).kind, 'read');
assert.deepEqual(presentCuaFlowCall({ op: 'apply', fields: [['a', 'b'], ['c', 'd']] }), { card: 'generic', title: '批量操作 2 字段', kind: 'edit' });
assert.equal(presentCuaFlowCall({ op: 'apply' }).title, '批量操作');
assert.equal(presentCuaFlowCall({ op: 'ocrSend' }).kind, 'execute');
assert.match(presentCuaFlowCall({ op: 'ocrSend' }).title, /发送/);
assert.equal(presentCuaFlowCall({ op: 'weird' }).kind, 'other');

// 2) 高影响判定
assert.equal(needsConfirmation({ op: 'ocrSend', to: 'A', text: 'hi' }), true);
for (const op of ['observe', 'wait', 'status', 'ocr']) assert.equal(needsConfirmation({ op }), false);
assert.equal(needsConfirmation({ op: 'apply', fields: [['Name', 'Sam']] }), false);
assert.equal(needsConfirmation({ op: 'apply', fields: [['Name', 'Sam']], checks: [{ name: 'Accept' }], choices: [{ name: 'Mode', value: 'Safe' }] }), false);
assert.equal(needsConfirmation({ op: 'apply', fields: [['Name', 'Sam']], submit: 'Save' }), true);
assert.equal(needsConfirmation({ op: 'apply', submit: '  ' }), false);
assert.equal(needsConfirmation({ op: 'apply', fields: [['Name', 'Sam']], keys: ['Enter'] }), true);
assert.equal(needsConfirmation({ op: 'apply', path: ['Advanced'] }), true);
assert.equal(needsConfirmation({ op: 'apply', path: [] }), false);
assert.equal(needsConfirmation(null), false);

// 3) 原因说明
assert.match(confirmationReasons({ op: 'ocrSend' }).join(' '), /直接发送消息/);
const reasons = confirmationReasons({ op: 'apply', submit: 'Save', keys: ['Ctrl+S'], path: ['Next', '确认'] }).join(' ');
assert.match(reasons, /提交按钮「Save」/);
assert.match(reasons, /Ctrl\+S/);
assert.match(reasons, /点击按钮「Next → 确认」/);

// 4) 指纹：键顺序无关；confirm / profile 不参与；任何行为参数变化都会改变
const a = { op: 'ocrSend', app: 'WeChat', to: '张三', text: '你好', windowId: '42' };
const b = { windowId: '42', text: '你好', to: '张三', app: 'WeChat', op: 'ocrSend' };
assert.equal(confirmationDigest(a), confirmationDigest(b));
assert.equal(confirmationDigest({ ...a, confirm: 'token-1' }), confirmationDigest(a), '携带 confirm 与不带 confirm 的指纹必须一致');
assert.equal(confirmationDigest({ ...a, profile: true }), confirmationDigest(a), 'profile 是诊断开关，不影响指纹');
assert.notEqual(confirmationDigest({ ...a, text: '你好！' }), confirmationDigest(a));
assert.notEqual(confirmationDigest({ ...a, to: '李四' }), confirmationDigest(a));
assert.notEqual(confirmationDigest({ op: 'apply', fields: [['a', '1']] }), confirmationDigest({ op: 'apply', fields: [['a', '2']] }));
assert.notEqual(confirmationDigest({ op: 'apply', keys: ['Enter'] }), confirmationDigest({ op: 'apply', keys: ['Esc'] }));
assert.match(confirmationDigest(a), /^[0-9a-f]{64}$/);

// 5) 确认摘要：含目标与内容，过长会截断
const s = confirmationSummary({ op: 'ocrSend', app: '微信', windowId: '42', to: '张三', text: 'x'.repeat(400) });
assert.deepEqual(Object.keys(s), ['op', 'app', 'windowId', 'to', 'text']);
assert.equal(s.to, '张三');
assert.ok(s.text.length <= 120 && s.text.endsWith('…'));
const s2 = confirmationSummary({ op: 'apply', app: 'App', fields: [['Name', 'Sam'], ['Notes', 'n'.repeat(200)]], submit: 'Save', keys: ['Enter'], path: ['Advanced'] });
assert.equal(s2.submit, 'Save');
assert.deepEqual(s2.keys, ['Enter']);
assert.deepEqual(s2.path, ['Advanced']);
assert.equal(s2.fields[0].label, 'Name');
assert.equal(s2.fields[0].value, 'Sam');
assert.ok(s2.fields[1].value.length <= 60);
assert.equal('password' in s2, false);

console.log('cua-flow-policy test OK');
