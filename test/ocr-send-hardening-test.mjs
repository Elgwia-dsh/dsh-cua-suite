// ocrSend 加固测试：唯一精确联系人匹配、精确标题校验、新气泡判定、发送按钮前置条件（假 CUA + 假 OCR，不触碰真实桌面）。
import assert from 'node:assert/strict';
import { runFlowProgram } from '../src/cua-flow-program.js';

const clear = () => { delete globalThis.__dshCuaFlowCacheV1; };

function makeScene({ header = '文件传输助手', left = [], right = [], input = [], buttons = [], onClick = null, onKey = null } = {}) {
  clear();
  const state = { header, left: [...left], right: [...right], input: [...input], buttons: [...buttons] };
  const actions = [];
  const win = {
    async getScreenshot() { return { path: 'fake://shot.png', width: 1000, height: 700 }; },
    async click(target, opts) {
      actions.push(['click', target, opts ?? null]);
      if (typeof onClick === 'function') onClick(state, target);
      return { dispatched: true };
    },
    async typeText(text) { actions.push(['typeText', text]); return { dispatched: true }; },
    async pressKey(key, mods) {
      actions.push(['pressKey', key, mods ?? []]);
      if (typeof onKey === 'function') onKey(state, key);
      return { dispatched: true };
    },
  };
  const cua = {
    async getCapabilities() {
      return { platform: 'windows', permissions: { accessibility: true }, appLevelAccessibility: false, systemInput: false,
        keyboard: ['window'], sessionLocked: false, methods: ['getApp', 'getState'], coordinateSpace: 'screenshot-pixels', browser: false };
    },
    async getApp(selector) {
      actions.push(['getApp', selector]);
      return {
        async getWindows() { return [{ windowId: '42', title: '微信', bounds: { x: 0, y: 0, width: 1000, height: 700 }, isOnScreen: true }]; },
        async getWindow(windowId) { assert.equal(String(windowId), '42'); return win; },
      };
    },
  };
  return { state, actions, cua };
}

/** 装上假 OCR fetch：按裁剪区域返回对应行；行坐标为整窗坐标，返回时减去裁剪原点（与真实服务一致）。 */
async function withFakeOcr(state, fn) {
  const orig = globalThis.fetch;
  const fullLines = () => [
    ...state.left, ...state.right, ...state.input, ...state.buttons,
    { t: state.header, x: 400, y: 50 }, // 标题行：x>15%W 且 y<13%H，会被标题条扫描选中
  ];
  globalThis.fetch = async (url) => {
    const u = decodeURIComponent(String(url));
    const m = u.match(/[?&]crop=(-?\d+),(-?\d+),(-?\d+),(-?\d+)/);
    const crop = m ? { x0: +m[1], y0: +m[2], x1: +m[3], y1: +m[4] } : null;
    let lines = fullLines();
    if (crop) {
      lines = lines.filter((l) => l.x >= crop.x0 && l.x <= crop.x1 && l.y >= crop.y0 && l.y <= crop.y1);
    }
    const ox = crop ? crop.x0 : 0;
    const oy = crop ? crop.y0 : 0;
    return {
      ok: true, status: 200,
      json: async () => ({ ok: true, ms: 1, lines: lines.map((l) => ({ t: l.t, s: 0.99, cx: l.x - ox, cy: l.y - oy })) }),
    };
  };
  try { return await fn(); } finally { globalThis.fetch = orig; }
}

const send = (env, over = {}) => runFlowProgram(env.cua, {
  op: 'ocrSend', app: 'Test', to: '杨丽娜', text: '测试消息', ocrPort: 1, ocrToken: 't', ...over,
});

// 1) 两个同名候选 -> ambiguous，不点击
{
  const env = makeScene({ left: [{ t: '杨丽娜', x: 120, y: 100 }, { t: '杨丽娜', x: 120, y: 160 }, { t: '杨丽娜2', x: 120, y: 220 }] });
  const out = await withFakeOcr(env.state, () => send(env));
  assert.equal(out.status, 'ambiguous');
  assert.equal(out.candidates.length, 2);
  assert.ok(!env.actions.some((a) => a[0] === 'click'), '歧义时不得点击任何联系人');
  assert.ok(!env.actions.some((a) => a[0] === 'typeText'));
}

// 2) 只有包含式近似候选（杨丽娜2 / 杨丽娜的群）-> not-found + nearCandidates，绝不盲点第一个
{
  const env = makeScene({ left: [{ t: '杨丽娜2', x: 120, y: 100 }, { t: '杨丽娜的群', x: 120, y: 160 }] });
  const out = await withFakeOcr(env.state, () => send(env));
  assert.equal(out.status, 'not-found');
  assert.deepEqual(out.nearCandidates.sort(), ['杨丽娜2', '杨丽娜的群'].sort());
  assert.ok(!env.actions.some((a) => a[0] === 'click'));
}

// 3) 点击联系人后标题只是“包含”目标名（杨丽娜的群聊）-> header-mismatch，且不输入任何内容
{
  const env = makeScene({
    left: [{ t: '杨丽娜', x: 120, y: 100 }],
    onClick: (state, target) => { if (Array.isArray(target) && target[0] === 120 && target[1] === 100) state.header = '杨丽娜的群聊'; },
  });
  const out = await withFakeOcr(env.state, () => send(env));
  assert.equal(out.status, 'header-mismatch');
  assert.ok(!env.actions.some((a) => a[0] === 'typeText'), '标题不精确匹配时不得输入消息');
  assert.ok(!env.actions.some((a) => a[0] === 'pressKey' && a[1] === 'Enter'));
}

// 4) 历史里已有相同文本、Enter 后右侧没有新气泡、输入区已空 -> 绝不算成功，也不点发送按钮
{
  const env = makeScene({
    header: '杨丽娜',
    right: [{ t: '测试消息', x: 880, y: 400 }],
    buttons: [{ t: '发送', x: 900, y: 640 }],
  });
  const out = await withFakeOcr(env.state, () => send(env));
  assert.equal(out.status, 'unverified');
  assert.equal(out.baselineMatches, 1);
  assert.equal(out.matchedLines, 1);
  assert.equal(out.sendButtonSkipped, true);
  assert.ok(!env.actions.some((a) => a[0] === 'click' && Array.isArray(a[1]) && a[1][0] === 900 && a[1][1] === 640), '输入区为空时不得点发送按钮');
  assert.ok(env.actions.some((a) => a[0] === 'pressKey' && a[1] === 'Enter'));
}

// 5) Enter 是换行（输入区仍有文本）：点一次发送按钮后出现新气泡 -> sent + sentViaButton
{
  const env = makeScene({
    header: '杨丽娜',
    input: [{ t: '测试消息', x: 500, y: 660 }],
    buttons: [{ t: '发送', x: 900, y: 640 }],
    onClick: (state, target) => {
      if (Array.isArray(target) && target[0] === 900 && target[1] === 640) {
        state.right.push({ t: '测试消息', x: 880, y: 500 });
        state.input = [];
      }
    },
  });
  const out = await withFakeOcr(env.state, () => send(env));
  assert.equal(out.status, 'sent');
  assert.equal(out.sentViaButton, true);
  assert.equal(out.newBubbleConfirmed, true);
  assert.equal(out.baselineMatches, 0);
  assert.equal(out.matchedLines, 1);
  const btnClicks = env.actions.filter((a) => a[0] === 'click' && Array.isArray(a[1]) && a[1][0] === 900 && a[1][1] === 640);
  assert.equal(btnClicks.length, 1, '发送按钮只点一次');
}

// 6) 发送前已有 1 行相同文本，Enter 后新增第 2 行 -> sent（基线计数差判定）
{
  const env = makeScene({
    header: '杨丽娜',
    right: [{ t: '测试消息', x: 880, y: 400 }],
    onKey: (state, key) => { if (key === 'Enter') state.right.push({ t: '测试消息', x: 880, y: 520 }); },
  });
  const out = await withFakeOcr(env.state, () => send(env));
  assert.equal(out.status, 'sent');
  assert.equal(out.baselineMatches, 1);
  assert.equal(out.matchedLines, 2);
  assert.ok(!out.sentViaButton);
}

console.log('ocr-send-hardening test OK');
