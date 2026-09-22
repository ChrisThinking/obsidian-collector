/**
 * 设置注册与读写回归（对着**真实** `@deepseek-ai/dsh-settings` 的 SettingsProvider 跑）
 * ============================================================================
 * 守两件事：
 *   1. DSH Web 设置页能改的是"运行参数"，改完立刻生效（scope.get() 反映新值）；
 *   2. **内容规则字段在 DSH 侧不存在**（写进去也不会成为设置值）——两层配置的硬边界。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const require = createRequire(import.meta.url);

async function loadHostSettings() {
  let cordisPath;
  try {
    cordisPath = require.resolve('@deepseek-ai/cordis');
  } catch {
    return null;
  }
  const hostModules = path.resolve(path.dirname(cordisPath), '..', '..', '..');
  const entry = path.join(hostModules, '@deepseek-ai', 'dsh-settings', 'lib', 'index.js');
  if (!fs.existsSync(entry)) return null;
  const [{ Context }, { SettingsProvider }] = await Promise.all([
    import(pathToFileURL(cordisPath).href),
    import(pathToFileURL(entry).href),
  ]);
  return { Context, SettingsProvider };
}

const host = await loadHostSettings();
const skip = host ? false : '未找到宿主 @deepseek-ai/dsh-settings（干净 clone）：跳过真实设置服务回归';

const { SETTINGS_NS, CollectorSchema } = await import(pathToFileURL(path.join(ROOT, 'lib/settings-ns.js')).href);

async function harness(seed = {}) {
  const { Context, SettingsProvider } = host;
  class MemProvider extends SettingsProvider {
    constructor(ctx, initial) { super(ctx); this._seed = initial; this.writable = true; }
    async load() { return JSON.parse(JSON.stringify(this._seed || {})); }
    async persist(ns, section) { this._seed = { ...(this._seed || {}), [ns]: section }; }
  }
  const ctx = new Context();
  ctx.plugin(MemProvider, { [SETTINGS_NS]: seed });
  for (let i = 0; i < 100 && !ctx.get('settings'); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const settings = ctx.get('settings');
  assert.ok(settings, '真实 SettingsProvider 未能启动');
  const scope = settings.register(SETTINGS_NS, CollectorSchema, { applies: 'live' });
  return { ctx, settings, scope };
}

test('设置服务：namespace 为 obsidian-collector，默认值只含运行配置与定位字段', { skip }, async () => {
  const h = await harness();
  const v = h.scope.get();
  assert.equal(SETTINGS_NS, 'obsidian-collector');
  assert.equal(v.vaultRoot, '');
  assert.equal(v.obsConfigRoot, '');
  assert.equal(v.inboxDir, '{top}/attachments');
  assert.equal(v.conflictSuffix, true);
  assert.equal(v.pipeline.convertTimeoutSec, 180);
  assert.equal(v.pipeline.pipelineTimeoutSec, 600);
  assert.equal(v.pipeline.mediaMaxMb, 50);
  // 内容规则字段一律不存在
  assert.ok(!('store' in v), 'DSH 设置不得再有 store 段（内容规则属于 99_obsConfig）');
  for (const k of ['topFolder', 'folderPattern', 'assetsDir']) {
    assert.ok(!(k in v), `DSH 设置不得包含 ${k}`);
  }
});

test('设置服务：运行参数可写、可读、立即生效（设置页写入路径）', { skip }, async () => {
  const h = await harness();
  await h.scope.update({
    vaultRoot: '/tmp/test-vault',
    obsConfigRoot: '/tmp/test-vault/99_obsConfig',
    workspaceRoot: '/tmp/oc-runtime',
    collectorCwd: '/tmp/oc-runtime',
    ledgerFile: '/tmp/oc-runtime/logs/state/processed-urls.jsonl',
    conflictSuffix: false,
    pipeline: { markitdownCli: '/opt/markitdown', convertTimeoutSec: 42, pipelineTimeoutSec: 700, mediaMaxMb: 8 },
  });
  const v = h.scope.get();
  assert.equal(v.vaultRoot, '/tmp/test-vault');
  assert.equal(v.obsConfigRoot, '/tmp/test-vault/99_obsConfig');
  assert.equal(v.conflictSuffix, false);
  assert.equal(v.pipeline.convertTimeoutSec, 42);
  assert.equal(v.pipeline.mediaMaxMb, 8);
  // runtime 参数互不干扰
  assert.equal(v.pipeline.pipelineTimeoutSec, 700);
});

test('设置服务：即使遗留数据里带内容规则键，也不会成为 Collector 的运行值', { skip }, async () => {
  // 行为级边界：settings 文档里**残留** store.topFolder 也无所谓 ——
  // 装配器只读 schema 定义的运行字段，内容规则一律来自 99_obsConfig。
  const h = await harness({ store: { topFolder: '01_文章分享' } });
  const v = h.scope.get();
  assert.ok(!('topFolder' in v), '顶层不得出现 topFolder（它从来不是 Collector 的设置字段）');

  const { materialize } = await import(pathToFileURL(path.join(ROOT, 'lib/workspace.js')).href);
  const os = await import('node:os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-set-'));
  const rules = path.join(tmp, '99_obsConfig');
  fs.mkdirSync(path.join(rules, 'Templates'), { recursive: true });
  const src = path.join(ROOT, 'pipeline', 'rule_src');
  fs.writeFileSync(path.join(rules, 'webArticle同步配置规范.md'),
    fs.readFileSync(path.join(src, 'webArticle同步配置规范.md'), 'utf8'));
  fs.writeFileSync(path.join(rules, 'Templates', 'WebArticle.md'),
    fs.readFileSync(path.join(src, 'WebArticle.md'), 'utf8'));
  const prevHome = process.env.DSH_HOME;
  process.env.DSH_HOME = path.join(tmp, 'home');
  try {
    const out = materialize({
      ...v,
      vaultRoot: tmp,
      obsConfigRoot: rules,
      workspaceRoot: path.join(tmp, 'ws'),
    });
    const cfg = JSON.parse(fs.readFileSync(path.join(tmp, 'ws', 'config', 'obsidian.json'), 'utf8'));
    assert.equal(cfg.store.top_folder, '80_WebArticle收藏池',
      '落点必须来自规则源，不得被设置文档里的残留 key 影响');
    assert.notEqual(cfg.store.top_folder, '01_文章分享');
    assert.equal(out.contentRules.generated, true);
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('设置服务：给内容规则字段的提交不会覆盖运行参数', { skip }, async () => {
  const h = await harness();
  await h.scope.update({ vaultRoot: '/tmp/v', pipeline: { convertTimeoutSec: 11 } });
  // 模拟旧版遗留提交（浏览器缓存里的老表单）
  try {
    await h.scope.update({ store: { topFolder: '01_文章分享', folderPattern: '{top}/{name}' } });
  } catch { /* schemastery 也可能直接拒绝未知键，同样可接受 */ }
  const v = h.scope.get();
  assert.equal(v.vaultRoot, '/tmp/v', '运行参数不得被内容规则提交清掉');
  assert.equal(v.pipeline.convertTimeoutSec, 11, '运行参数不得被内容规则提交清掉');
});
