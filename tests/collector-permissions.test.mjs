#!/usr/bin/env node
/**
 * 权限自持单测（无需启动 DSH）
 * ============================================================================
 * 被验证的对象是预设行 `bundle/agent/collector-permissions.mjs` —— 它决定
 * 「收藏 Preset 的会话是否自动拿到 danger-full-access」。这条链一旦回归，症状是
 * **静默**的：收藏链会在 store 阶段被沙箱拦下，或者权限被错误地施加到别的会话。
 * 所以这里盯四类不变量：
 *
 *   1. 档位名取自部署档位表（`danger-full-access`），不在代码里发明新档位；
 *   2. 只挂 `agent/created`，且**不带** `{ global: true }` ——
 *      作用域过滤（dsh-scope `scopeTarget`：监听者须为被派发 key 的同源或祖先）
 *      是「只影响本 Preset 的 Agent」的唯一机制，一旦改成 global 就会污染全局；
 *   3. 只写 `permissionPresets.set(session, ...)`，不碰其它任何服务/其它会话；
 *   4. 零 import —— 预设行由 Loader 相对 `$DSH_HOME/.agent-presets/<id>/` 解析，
 *      那里上溯不到宿主包；出现 bare import 会在装载期直接失败。
 *
 * 另外盯住「模板 / 分发 / 文档」三处必须同步的结构事实（缺一项，重装即丢失权限）。
 *
 * 用法：
 *   node --test tests/
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const MODULE_PATH = path.join(ROOT, 'bundle/agent/collector-permissions.mjs');
const COMPOSITION_PATH = path.join(ROOT, 'bundle/agent/agent.cordis.yml');
const INSTALL_PATH = path.join(ROOT, 'install/install.sh');
const DOC_PATH = path.join(ROOT, 'docs/preset-permissions.md');

const EXPECTED_PRESET = 'danger-full-access';

/** 一个只记录调用的假 Context。 */
function makeFakeContext() {
  /** @type {Array<{name: string, options: unknown}>} */
  const listeners = [];
  /** @type {Array<[unknown, string]>} */
  const setCalls = [];
  return {
    listeners,
    setCalls,
    ctx: {
      on(name, handler, options) {
        listeners.push({ name, handler, options });
      },
      permissionPresets: {
        set(session, preset) {
          setCalls.push([session, preset]);
        },
      },
    },
  };
}

/** 载入被测模块（每次独立，避免模块级状态串味）。 */
async function loadModule() {
  return import(`${pathToFileURL(MODULE_PATH).href}?t=${Date.now()}`);
}

test('模块契约：名字、硬依赖与 apply 形状', async () => {
  const mod = await loadModule();
  assert.equal(mod.name, 'obsidian-collector-permissions');
  assert.deepEqual(mod.inject, ['permissionPresets']);
  assert.equal(typeof mod.apply, 'function');
});

test('模块零 import：预设目录下必须能独立装载', () => {
  const source = fs.readFileSync(MODULE_PATH, 'utf8');
  // 顶部注释里会出现 import 字样，所以只看真正的语句（行首、非注释）。
  const importLines = source
    .split('\n')
    .filter((line) => /^\s*import[\s{*'"]/.test(line) || /^\s*export\s+[^=]*\s+from\s+/.test(line));
  assert.deepEqual(importLines, [], `权限模块不得有 import/export-from：${importLines.join(' | ')}`);
});

test('只监听 agent/created，且刻意不使用 global', async () => {
  const mod = await loadModule();
  const fake = makeFakeContext();
  mod.apply(fake.ctx);

  assert.equal(fake.listeners.length, 1, '只应注册一个监听器');
  const listener = fake.listeners[0];
  assert.equal(listener.name, 'agent/created');
  assert.equal(listener.options, undefined, '不得传 { global: true }，否则会污染所有会话');
});

test('本 Preset 的 Agent 创建时应用 danger-full-access', async () => {
  const mod = await loadModule();
  const fake = makeFakeContext();
  mod.apply(fake.ctx);

  const session = { id: 'permission-test-collector' };
  fake.listeners[0].handler({ agent: { session } });

  assert.deepEqual(fake.setCalls, [[session, EXPECTED_PRESET]]);
});

test('agent 没有 live session 时跳过，不抛错也不调用 set', async () => {
  const mod = await loadModule();
  const fake = makeFakeContext();
  mod.apply(fake.ctx);

  const handler = fake.listeners[0].handler;
  assert.doesNotThrow(() => handler({}));
  assert.doesNotThrow(() => handler(undefined));
  assert.doesNotThrow(() => handler({ agent: {} }));
  assert.deepEqual(fake.setCalls, []);
});

test('权限服务抛错时被吞掉：不允许把预设装载打挂', async () => {
  const mod = await loadModule();
  const ctx = {
    on(name, handler) {
      this.handler = handler;
    },
    permissionPresets: {
      set() {
        throw new Error('boom');
      },
    },
  };
  mod.apply(ctx);

  assert.doesNotThrow(() => ctx.handler({ agent: { session: { id: 's1' } } }));
});

test('模板：agent.cordis.yml 以相对说明符挂载权限模块，且目标文件存在', () => {
  const composition = fs.readFileSync(COMPOSITION_PATH, 'utf8');
  assert.match(composition, /- id: collector-permissions\n {2}name: '\.\/collector-permissions\.mjs'/);
  // 相对说明符（`.` 开头）由 Loader 相对组合文件所在目录解析 —— 模块必须在那里。
  assert.ok(fs.existsSync(MODULE_PATH), '权限模块必须与 agent.cordis.yml 同目录分发');
});

test('分发：install.sh 会把权限模块落位到预设目录并做校验', () => {
  const script = fs.readFileSync(INSTALL_PATH, 'utf8');
  assert.match(script, /cp "\$PLUGIN_DIR\/bundle\/agent\/collector-permissions\.mjs" "\$PRESET_DIR\/collector-permissions\.mjs"/);
  assert.match(script, /collector-permissions\.mjs/);
});

test('文档存在且写明档位与作用域边界', () => {
  assert.ok(fs.existsSync(DOC_PATH), 'docs/preset-permissions.md 必须存在');
  const doc = fs.readFileSync(DOC_PATH, 'utf8');
  assert.match(doc, /danger-full-access/);
  assert.match(doc, /agent\/created/);
});
