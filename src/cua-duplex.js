/**
 * cua-duplex.js —— 实验性本地双工窗口监听（视频流式采集 + 事件接口）。
 *
 * 设计目的（原型）：
 *   · 插件宿主侧常驻一个本机 PowerShell/C# 采集服务，以 ~15–20fps 连续读取窗口画面；
 *   · 本地完成画面差分、运动检测与稳定判定，只把「motion / stable」语义事件和关键帧路径交给模型；
 *   · 模型无需每步等截图/读树，cua_run_code 发按键与 watch 事件订阅可并行；
 *   · 默认仅绑定 127.0.0.1 随机端口并使用随机 token；stop 或插件卸载时回收子进程。
 *
 * 原型边界：GDI CopyFromScreen 只适用于当前桌面上可见、未最小化且未被完全遮挡的窗口；
 * 不是完整生产级 WGC/DXGI 管线，也不把原始视频帧送进模型上下文。
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CUA_DUPLEX_TOOL = 'cua_duplex';
const SCRIPT = fileURLToPath(new URL('./cua-duplex-server.ps1', import.meta.url));

const parameters = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: ['start', 'status', 'watch', 'events', 'key', 'plan', 'stop'],
      description: 'start=对新窗口启动持续画面监听；watch=长轮询等下一个视觉事件；events=读取最近事件；key=通过该本地服务发送简单按键（可延迟，先返回后动作）；plan=让本地控制器按视觉稳定事件自动执行一串按键；status=查看帧率/状态/plan结果；stop=停止监听。',
    },
    windowId: {
      type: 'string',
      description: 'start 必填。CUA 返回的窗口 ID（十进制 HWND 字符串，例如 6948502）。',
    },
    fps: { type: 'integer', minimum: 1, maximum: 60, description: 'start 可选，目标采集帧率，默认 20。' },
    stableMs: { type: 'integer', minimum: 30, maximum: 5000, description: 'start 可选，画面无变化持续多久判定为 stable，默认 120ms。' },
    threshold: { type: 'number', minimum: 0.05, maximum: 50, description: 'start 可选，帧间灰度差阈值，默认 0.8。' },
    region: {
      type: 'object',
      additionalProperties: false,
      description: 'start 可选，只监听窗口内的一块区域（相对窗口左上角像素），例如只看棋盘/对话框主体。',
      properties: {
        x: { type: 'integer', minimum: 0 },
        y: { type: 'integer', minimum: 0 },
        width: { type: 'integer', minimum: 16 },
        height: { type: 'integer', minimum: 16 },
      },
      required: ['x', 'y', 'width', 'height'],
    },
    afterSeq: { type: 'integer', minimum: 0, description: 'watch/events 可选：只返回 seq 大于该值的事件。watch 省略时等待下一个新事件。' },
    type: {
      type: 'string',
      enum: ['any', 'motion', 'stable'],
      description: 'watch/events 可选，事件类型过滤，默认 watch=stable、events=any。',
    },
    timeoutMs: { type: 'integer', minimum: 50, maximum: 15000, description: 'watch 可选，等待超时毫秒，默认 5000。' },
    limit: { type: 'integer', minimum: 1, maximum: 100, description: 'events 可选，最多返回事件数，默认 20。' },
    key: {
      type: 'string',
      description: 'key 动作必填：ArrowLeft/ArrowRight/ArrowUp/ArrowDown/Enter/Esc/Tab/Space/Backspace 或单个字母数字。',
    },
    delayMs: { type: 'integer', minimum: 0, maximum: 5000, description: 'key 动作可选：延迟多少毫秒后发送，默认 0；用于先返回再执行并配合 watch 等待视觉结果。' },
    pressMs: { type: 'integer', minimum: 1, maximum: 500, description: 'key 动作可选：按键按住毫秒数，默认 30。' },
    keys: {
      type: 'array',
      maxItems: 20,
      items: { type: 'string' },
      description: 'plan 动作必填：按顺序执行的按键序列（如 ["ArrowLeft","ArrowUp"]）；本地控制器会在每一步的 motion→stable 视觉事件后自动发下一步，无需模型逐步介入。',
    },
  },
};

const DESCRIPTION = [
  '实验性本地视频监听/事件接口（不是逐帧给模型看视频）：',
  '在插件侧启动一个常驻本机采集服务，连续以视频帧率读取指定窗口画面并本地计算差分/稳定，只把语义事件和稳定关键帧路径交给模型。',
  'start 对 CUA windowId 启动；watch 长轮询等待事件（默认 stable），可与 cua_run_code 的 pressKey 等动作并行调用；events/status 查看事件与帧率；stop 停止。',
  'key 通过本地动作通道向该窗口发送简单按键，delayMs 可让调用先返回再异步发送；随后 watch 能在同一事件循环里等到视觉效果，用于验证“本地动作 + 事件介入”。',
  'plan 把一串按键交给本地控制器：每一步发出后等待画面 motion→stable 再发下一步，期间不占用模型轮次；随后用 status 读取 plan 的逐动作结果和稳定关键帧路径。',
  '适用于可见、未最小化、未被完全遮挡的窗口；region 可缩小到窗口内的目标区域。默认绑定 127.0.0.1 随机端口 + 随机 token，子进程随 stop/插件卸载回收。',
].join('\n');

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close(() => resolve(port));
    });
  });
}

export function installCuaDuplex(ctx) {
  let state = null;
  const warn = (message) => {
    try { ctx?.logger?.warn?.(`[${CUA_DUPLEX_TOOL}] ${message}`); } catch { /* ignore */ }
  };

  async function request(rec, route, params = {}) {
    const u = new URL(`http://127.0.0.1:${rec.port}${route}`);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
    }
    u.searchParams.set('token', rec.token);
    const res = await fetch(u, { signal: AbortSignal.timeout(20000) });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json) throw new Error(json?.error || `duplex HTTP ${res.status}`);
    return json;
  }

  async function stop() {
    const rec = state;
    if (!rec) return { ok: true, status: 'stopped' };
    state = null;
    try { await request(rec, '/stop'); } catch { /* ignore */ }
    try {
      if (rec.proc.exitCode === null) rec.proc.kill();
    } catch { /* ignore */ }
    return { ok: true, status: 'stopped' };
  }

  async function start(args) {
    const windowId = String(args?.windowId ?? '').trim();
    if (!/^\d+$/.test(windowId)) return { ok: false, status: 'error', summary: 'start 需要十进制 CUA windowId（如 6948502）。' };
    if (state) await stop();
    const port = await freePort();
    const token = randomUUID();
    const framesDir = path.join(os.tmpdir(), 'dsh-cua-duplex', token.slice(0, 8));
    const fps = Math.max(1, Math.min(60, Number(args?.fps) || 20));
    const stableMs = Math.max(30, Math.min(5000, Number(args?.stableMs) || 120));
    const threshold = Math.max(0.05, Math.min(50, Number(args?.threshold) || 0.8));
    let regionArg = '';
    const r = args?.region;
    if (r && Number.isFinite(Number(r.x)) && Number.isFinite(Number(r.y)) && Number.isFinite(Number(r.width)) && Number.isFinite(Number(r.height))) {
      regionArg = `${Math.trunc(Number(r.x))},${Math.trunc(Number(r.y))},${Math.trunc(Number(r.width))},${Math.trunc(Number(r.height))}`;
    }
    const psArgs = [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT,
      '-Port', String(port), '-Token', token, '-Hwnd', windowId,
      '-Fps', String(fps), '-StableMs', String(stableMs), '-Threshold', String(threshold),
      '-FramesDir', framesDir,
    ];
    if (regionArg) psArgs.push('-Region', regionArg);
    const proc = spawn('powershell.exe', psArgs, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const rec = { proc, port, token, framesDir, windowId, stdout: '', stderr: '' };
    state = rec;
    proc.stdout.on('data', (d) => { rec.stdout = (rec.stdout + d.toString()).slice(-4000); });
    proc.stderr.on('data', (d) => { rec.stderr = (rec.stderr + d.toString()).slice(-4000); });
    proc.on('exit', () => { if (state === rec) state = null; });
    for (let i = 0; i < 100; i++) {
      if (proc.exitCode !== null) {
        if (state === rec) state = null;
        return { ok: false, status: 'error', summary: `duplex 子进程提前退出（${proc.exitCode}）：${(rec.stderr || rec.stdout).trim().slice(-600)}` };
      }
      try {
        const st = await request(rec, '/status');
        return { ...st, ok: true, started: true };
      } catch { /* not ready yet */ }
      await sleep(100);
    }
    await stop();
    return { ok: false, status: 'error', summary: `duplex 子进程启动超时：${(rec.stderr || rec.stdout).trim().slice(-600)}` };
  }

  async function execute(args) {
    const action = String(args?.action ?? '');
    try {
      if (action === 'start') return await start(args);
      if (action === 'status') {
        if (!state) return { ok: false, status: 'stopped' };
        return await request(state, '/status');
      }
      if (action === 'stop') return await stop();
      if (action === 'events') {
        if (!state) return { ok: false, status: 'stopped', summary: '双工监听尚未启动。' };
        const params = { afterSeq: args?.afterSeq ?? 0, type: args?.type ?? 'any', limit: args?.limit ?? 20 };
        return await request(state, '/events', params);
      }
      if (action === 'watch') {
        if (!state) return { ok: false, status: 'stopped', summary: '双工监听尚未启动。' };
        const timeoutMs = Math.max(50, Math.min(15000, Number(args?.timeoutMs) || 5000));
        const params = { timeoutMs, type: args?.type ?? 'stable' };
        if (args?.afterSeq !== undefined) params.afterSeq = args.afterSeq;
        return await request(state, '/watch', params);
      }
      if (action === 'key') {
        if (!state) return { ok: false, status: 'stopped', summary: '双工监听尚未启动。' };
        const key = String(args?.key ?? '').trim();
        if (!key) return { ok: false, status: 'error', summary: 'key 动作需要 key 参数。' };
        const params = {
          key,
          delayMs: Math.max(0, Math.min(5000, Number(args?.delayMs) || 0)),
          pressMs: Math.max(1, Math.min(500, Number(args?.pressMs) || 30)),
        };
        return await request(state, '/key', params);
      }
      if (action === 'plan') {
        if (!state) return { ok: false, status: 'stopped', summary: '双工监听尚未启动。' };
        const keys = Array.isArray(args?.keys) ? args.keys.map((k) => String(k).trim()).filter(Boolean) : [];
        if (keys.length === 0) return { ok: false, status: 'error', summary: 'plan 动作需要非空 keys 数组。' };
        return await request(state, '/plan', { keys: keys.slice(0, 20).join(','), timeoutPerStepMs: 3000 });
      }
      return { ok: false, status: 'error', summary: '未知 action；可选 start / status / watch / events / key / plan / stop。' };
    } catch (error) {
      return { ok: false, status: 'error', summary: String(error?.message ?? error).slice(0, 500) };
    }
  }

  const definition = {
    name: CUA_DUPLEX_TOOL,
    description: DESCRIPTION,
    parameters,
    output: {
      schema: {},
      render(_args, value) { return [{ type: 'text', text: JSON.stringify(value) }]; },
    },
    timeoutMs: 20_000,
    isConcurrencySafe() { return true; },
    presentCall(args) {
      const labels = { start: '启动持续画面监听', watch: '等待视觉事件', events: '读取视觉事件', key: '本地动作通道发送按键', plan: '本地控制器执行按键序列', status: '查看双工监听', stop: '停止双工监听' };
      return { card: 'generic', title: labels[args?.action] ?? '双工监听', kind: args?.action === 'watch' || args?.action === 'events' || args?.action === 'status' ? 'read' : 'edit' };
    },
    async execute(args) { return execute(args); },
  };

  const disposeTool = ctx.tools.register(definition);
  return () => {
    try { disposeTool?.(); } catch (error) { warn(`卸载 cua_duplex 失败：${error?.message ?? error}`); }
    const rec = state;
    state = null;
    if (rec) {
      try { if (rec.proc.exitCode === null) rec.proc.kill(); } catch { /* ignore */ }
    }
  };
}
