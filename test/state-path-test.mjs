// 状态落盘的可移植性测试：可写时持久化、不可写时静默降级、跨进程能恢复学习值。
// 对应「装到别人电脑上」的三种情形（目录不存在 / 只读安装目录 / 换了绝对路径）。
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runFlowProgram } from '../src/cua-flow-program.js';

const TREE = [
  '- [1] Window "测试窗口" patterns=["Window"]',
  '  - [2] Button "Save" patterns=["Invoke"]',
  '  - [3] Text "Status: draft" patterns=["Text"]',
].join('\n');

const clearCache = () => { delete globalThis.__dshCuaFlowCacheV1; };

function makeCua() {
  const limitCalls = [];
  const win = {
    async getAccessibilityTree(limits) {
      limitCalls.push(limits ?? null);
      return TREE;
    },
  };
  const cua = {
    async getCapabilities() {
      return {
        platform: 'windows', permissions: { accessibility: true }, appLevelAccessibility: false,
        systemInput: false, keyboard: ['window'], sessionLocked: false,
        methods: ['getApp', 'getState', 'invoke'], coordinateSpace: 'screenshot-pixels', browser: false,
      };
    },
    async getApp() {
      return {
        async getWindows() { return [{ windowId: '7', title: '测试窗口', isOnScreen: true }]; },
        async getWindow(id) { assert.equal(String(id), '7'); return win; },
      };
    },
  };
  return { cua, limitCalls };
}

const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'dsh-cua-suite-state-'));

try {
  /* 1. 目标目录可写：observe 后应落盘，且含 version / windowLimits / stats ---- */
  {
    clearCache();
    const file = path.join(tmpRoot, 'writable', 'cua-window-limits.json');
    mkdirSync(path.dirname(file), { recursive: true });
    const { cua } = makeCua();
    const out = await runFlowProgram(cua, { op: 'observe', app: 'Test', statePath: file });
    assert.equal(out.status, 'observed');
    assert.equal(existsSync(file), true, '可写目录下应生成状态文件');
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(saved.version, 1);
    assert.ok(saved.windowLimits && typeof saved.windowLimits === 'object');
    assert.equal(saved.stats.calls >= 1, true, '应记录调用统计');
    assert.ok(saved.windowLimits['7'], '应记住该窗口的读取上限');
  }

  /* 2. 目标目录不存在且建不出来（模拟只读安装目录）：功能照常，不抛错 ---- */
  {
    clearCache();
    const file = path.join(tmpRoot, 'no-such-dir', 'deep', 'cua-window-limits.json');
    const { cua } = makeCua();
    const out = await runFlowProgram(cua, { op: 'observe', app: 'Test', statePath: file });
    assert.equal(out.status, 'observed', '状态文件写不进去不应影响 observe');
    assert.equal(existsSync(file), false);
  }

  /* 3. 未传 statePath：完全不碰磁盘 ---- */
  {
    clearCache();
    const { cua } = makeCua();
    const out = await runFlowProgram(cua, { op: 'observe', app: 'Test' });
    assert.equal(out.status, 'observed');
  }

  /* 4. 跨进程恢复：预先写好的学习值在冷启动后立刻生效，不用重新学 ---- */
  {
    clearCache();
    const file = path.join(tmpRoot, 'restore', 'cua-window-limits.json');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({
      version: 1,
      updatedAt: new Date().toISOString(),
      windowLimits: { 7: { maxElements: 61, maxDepth: 13, nodes: 3, at: Date.now() } },
      stats: { calls: 9, byStatus: { observed: 9 }, errorCodes: {} },
    }, null, 2), 'utf8');
    const { cua, limitCalls } = makeCua();
    const out = await runFlowProgram(cua, { op: 'observe', app: 'Test', statePath: file });
    assert.equal(out.status, 'observed');
    assert.deepEqual(limitCalls[0], { maxElements: 61, maxDepth: 13 }, '首个读取应直接用恢复的上限');
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(saved.stats.calls, 10, '统计应在原有基础上累加');
  }
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}

console.log('state-path test OK');
