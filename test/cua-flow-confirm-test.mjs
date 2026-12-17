// cua_flow 宿主层测试：调用卡片 kind、高影响操作两段式一次性确认（假 ctx / 假嵌套执行，不启动桌面与 OCR 进程）。
import assert from 'node:assert/strict';
process.env.DSH_CUA_CONFIRM_TTL_MS = '1000'; // 必须在模块加载前设置（模块级读取）
const { installCuaFlow } = await import('../src/cua-flow.js');

function setup() {
  let def = null;
  const calls = [];
  const ctx = {
    tools: {
      register(d) { def = d; return () => { def = null; }; },
      get(name) { return name === 'cua_run_code' ? { stub: true } : undefined; },
      async execute(opts) {
        calls.push(opts);
        return {
          results: [{ result: { isError: false, value: { logs: [JSON.stringify({ status: 'submitted', ok: true })] } } }],
        };
      },
    },
  };
  const dispose = installCuaFlow(ctx);
  return { get def() { return def; }, calls, dispose };
}

const env = setup();
const def = env.def;
const agentA = { id: 'A' };
const agentB = { id: 'B' };
const exec = (agent) => ({ agent, toolStep: { declares: () => true } });

assert.equal(typeof def, 'object');
// 1) 调用卡片：read / edit / execute 不再一律 read
assert.equal(def.presentCall({ op: 'observe' }).kind, 'read');
assert.equal(def.presentCall({ op: 'ocr' }).kind, 'read');
assert.equal(def.presentCall({ op: 'apply', fields: [['Name', 'Sam']] }).kind, 'edit');
assert.equal(def.presentCall({ op: 'ocrSend' }).kind, 'execute');
assert.match(def.presentCall({ op: 'ocrSend' }).title, /发送/);
assert.ok(def.parameters.properties.confirm, 'schema 应有 confirm 参数');

// 2) 纯字段编辑的 apply 不需要确认，直接执行
const fieldsOnly = { op: 'apply', app: 'Test', windowId: '42', fields: [['Name', 'Sam']] };
const direct = await def.execute(fieldsOnly, exec(agentA));
assert.equal(direct.status, 'submitted');
assert.equal(env.calls.length, 1);
assert.equal(env.calls[0].calls[0].name, 'cua_run_code');

// 3) 提交类 apply：不带 confirm -> confirm-required，且不执行任何嵌套动作
const submitArgs = { op: 'apply', app: 'Test', windowId: '42', fields: [['Name', 'Sam'], ['Notes', 'hello']], submit: 'Save' };
const r1 = await def.execute(submitArgs, exec(agentA));
assert.equal(r1.status, 'confirm-required');
assert.equal(env.calls.length, 1, '确认前不得执行');
assert.match(r1.confirmation.token, /^[0-9a-f]{32}$/);
assert.match(r1.confirmation.reasons.join(' '), /Save/);
assert.equal(r1.confirmation.summary.submit, 'Save');
assert.equal(r1.confirmation.summary.fields.length, 2);
assert.equal(r1.confirmation.summary.op, 'apply');
assert.ok(Date.parse(r1.confirmation.expiresAt) > Date.now());
const token = r1.confirmation.token;

// 4) 参数变化（内容/目标）-> confirm-mismatch，未执行，且令牌不被消耗
const mismatch = await def.execute({ ...submitArgs, fields: [['Name', 'Eve'], ['Notes', 'hello']], confirm: token }, exec(agentA));
assert.equal(mismatch.status, 'confirm-mismatch');
assert.equal(env.calls.length, 1);
// 4b) 别的 Agent 拿同一令牌 -> confirm-invalid，未执行，且令牌仍属原 Agent
const otherAgent = await def.execute({ ...submitArgs, confirm: token }, exec(agentB));
assert.equal(otherAgent.status, 'confirm-invalid');
assert.equal(env.calls.length, 1);

// 5) 原参数 + 令牌 -> 校验通过并执行；令牌一次性
const ok = await def.execute({ ...submitArgs, confirm: token }, exec(agentA));
assert.equal(ok.status, 'submitted');
assert.equal(env.calls.length, 2);
const reuse = await def.execute({ ...submitArgs, confirm: token }, exec(agentA));
assert.equal(reuse.status, 'confirm-invalid');
assert.equal(env.calls.length, 2, '重复使用令牌不得再次执行');

// 6) keys / path 也属于高影响 apply
assert.equal((await def.execute({ op: 'apply', app: 'T', keys: ['Enter'] }, exec(agentA))).status, 'confirm-required');
assert.equal((await def.execute({ op: 'apply', app: 'T', path: ['Advanced'] }, exec(agentA))).status, 'confirm-required');
assert.equal(env.calls.length, 2);

// 7) ocrSend 一律先确认；确认前的摘要含目标联系人与内容；此行不会走到 OCR 服务启动
const sendArgs = { op: 'ocrSend', app: '微信', to: '张三', text: '明天见' };
const ocrReq = await def.execute(sendArgs, exec(agentA));
assert.equal(ocrReq.status, 'confirm-required');
assert.equal(ocrReq.confirmation.summary.to, '张三');
assert.equal(ocrReq.confirmation.summary.text, '明天见');
assert.match(ocrReq.confirmation.reasons.join(' '), /ocrSend/);
assert.match(ocrReq.summary, /向用户确认/);
const ocrBad = await def.execute({ ...sendArgs, confirm: 'not-a-token' }, exec(agentA));
assert.equal(ocrBad.status, 'confirm-invalid');
const ocrMismatch = await def.execute({ ...sendArgs, text: '改主意了', confirm: ocrReq.confirmation.token }, exec(agentA));
assert.equal(ocrMismatch.status, 'confirm-mismatch');
assert.equal(env.calls.length, 2);

// 8) 过期令牌 -> confirm-expired（TTL 已在加载前设为 1000ms）
const expArgs = { op: 'apply', app: 'T', submit: 'Save' };
const expReq = await def.execute(expArgs, exec(agentA));
await new Promise((r) => setTimeout(r, 1100));
const expired = await def.execute({ ...expArgs, confirm: expReq.confirmation.token }, exec(agentA));
assert.equal(expired.status, 'confirm-expired');
assert.equal(env.calls.length, 2);

// 9) 未知 op 仍报错
const badOp = await def.execute({ op: 'nope' }, exec(agentA));
assert.equal(badOp.status, 'error');

env.dispose();
console.log('cua-flow-confirm test OK');
