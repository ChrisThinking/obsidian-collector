/**
 * 纯函数单测（无需启动 DSH）
 * ============================================================================
 * 覆盖的都是"错了不会抛异常、只会静默写错位置"的地方：路径解析、内容切片映射、
 * 运行参数推导、设置信封解析。另含一条"无通信渠道语义"的边界断言。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);

const {
  resolveInboxDir, storeFromRules, obsidianConfigFromRules, resolveObsConfigRoot,
  resolvePython, pipelineConfig, runtimeConfig, workspaceRoot, collectorCwd, ledgerPath,
  defaultRuntimeWorkspace, pipelineEnv, PLATFORM_MAP,
} = await import(path.join(ROOT, 'lib', 'workspace.js'));
const { CollectorSchema } = await import(path.join(ROOT, 'lib', 'settings-ns.js'));

const VAULT = '/tmp/oc-unit-vault';
const WORKSPACE = '/tmp/oc-unit-ws';
const TOP = '80_WebArticle收藏池';

// ── resolveInboxDir：`{top}` 来自内容规则，不来自 DSH 设置 ────────────────

test('resolveInboxDir：留空默认落在 <vault>/<top>/attachments', () => {
  const dir = resolveInboxDir({ vaultRoot: VAULT }, WORKSPACE, TOP);
  assert.equal(dir, path.join(VAULT, TOP, 'attachments'));
});

test('resolveInboxDir：{top} 跟随内容规则给出的目录名', () => {
  const dir = resolveInboxDir({ vaultRoot: VAULT, inboxDir: '{top}/media' }, WORKSPACE, '70_RulesPool');
  assert.equal(dir, path.join(VAULT, '70_RulesPool', 'media'));
});

test('resolveInboxDir：{vault} / {workspace} 占位符', () => {
  assert.equal(resolveInboxDir({ vaultRoot: VAULT, inboxDir: '{vault}/inbox' }, WORKSPACE, TOP),
    path.join(VAULT, 'inbox'));
  assert.equal(resolveInboxDir({ vaultRoot: VAULT, inboxDir: '{workspace}/inbox' }, WORKSPACE, TOP),
    path.join(WORKSPACE, 'inbox'));
});

test('resolveInboxDir：绝对路径原样使用', () => {
  assert.equal(resolveInboxDir({ vaultRoot: VAULT, inboxDir: '/srv/inbox' }, WORKSPACE, TOP), '/srv/inbox');
});

test('resolveInboxDir：库未配置时相对路径退回工作区', () => {
  assert.equal(resolveInboxDir({ vaultRoot: '', inboxDir: 'media/inbox' }, WORKSPACE, TOP),
    path.join(WORKSPACE, 'media', 'inbox'));
});

test('resolveInboxDir：未知占位符必须报错（不能产出 {xxx} 字面目录）', () => {
  assert.throws(() => resolveInboxDir({ vaultRoot: VAULT, inboxDir: '{unknown}/x' }, WORKSPACE, TOP),
    /占位符不受支持/);
});

// ── storeFromRules：内容切片映射 ──────────────────────────────────────────

function rulesFixture({ monthly = true, top = TOP, assets = 'assets', platformDir = false, maxLen = 120 } = {}) {
  return {
    business: {
      storage: { top_dir: top, top_dir_source: 'declared', top_dir_error: '', year_rule: 'created', month_rule: monthly ? 'created' : null, platform_dir: platformDir },
      filename: { rule: 'title', no_extra_attrs: true, cleaning: { max_len: maxLen, forbidden_to_underscore: true, collapse_space: true, trim_edges: true } },
      package: { files: ['<name>.md', 'assets/', 'source_page.html'], article_package: true, assets_dir: assets, source_page_in_package: true },
    },
    template: { fields: [{ name: 'title', type: 'string', default: null, runtime: true }] },
  };
}

test('storeFromRules：按年/月规则生成 folder_pattern（monthly）', () => {
  const st = storeFromRules(rulesFixture(), {});
  assert.equal(st.rule, 'monthly');
  assert.equal(st.top_folder, TOP);
  assert.equal(st.folder_pattern, '{top}/{YYYY}/{MM}/{name}');
  assert.equal(st.month_field, 'created');
  assert.equal(st.year_field, 'created');
});

test('storeFromRules：不按月时退回按年 pattern', () => {
  const st = storeFromRules(rulesFixture({ monthly: false }), {});
  assert.equal(st.rule, 'yearly');
  assert.equal(st.folder_pattern, '{top}/{YYYY}/{name}');
  assert.equal(st.month_field, '');
});

test('storeFromRules：assets_dir / package / platform_dir 全部来自规则', () => {
  const st = storeFromRules(rulesFixture({ assets: 'imgs', platformDir: true }), {});
  assert.equal(st.assets_dir, 'imgs');
  assert.equal(st.platform_dir, true);
  assert.match(st.package, /imgs\//);
  assert.equal(st.source_page, '保留在 Stored Asset');
});

test('storeFromRules：conflict_suffix 是唯一来自 DSH 的键', () => {
  assert.equal(storeFromRules(rulesFixture(), {}).conflict_suffix, true);
  assert.equal(storeFromRules(rulesFixture(), { conflictSuffix: false }).conflict_suffix, false);
  assert.match(storeFromRules(rulesFixture(), { conflictSuffix: false }).naming.conflict, /直接失败/);
});

// ── obsidianConfigFromRules：运行投影 ─────────────────────────────────────

test('obsidianConfigFromRules：标明派生、含两个定位字段与 schema', () => {
  const cfg = obsidianConfigFromRules(rulesFixture(), { conflictSuffix: true },
    { vaultRoot: VAULT, obsConfigRoot: `${VAULT}/99_obsConfig`, workspace: WORKSPACE });
  assert.match(cfg['说明'], /DERIVED RUNTIME CONFIG/);
  assert.equal(cfg.vault.vault_root, VAULT);
  assert.equal(cfg.vault.obs_config_root, `${VAULT}/99_obsConfig`);
  assert.deepEqual(Object.keys(cfg.frontmatter.schema), ['title']);
  assert.deepEqual(cfg.frontmatter.required, ['title']);
  assert.equal(cfg.store.platform_map, PLATFORM_MAP);
});

// ── 运行路径默认值 ────────────────────────────────────────────────────────

test('workspaceRoot：设置优先；留空回落到默认 runtime 工作区', (t) => {
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = '/tmp/oc-home';
  t.after(() => { if (prev === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prev; });
  assert.equal(defaultRuntimeWorkspace(), '/tmp/oc-home/workspaces/obsidian-collector-runtime');
  assert.equal(workspaceRoot({}), '/tmp/oc-home/workspaces/obsidian-collector-runtime');
  assert.equal(workspaceRoot({ workspaceRoot: '/srv/ws' }), '/srv/ws');
  assert.equal(collectorCwd({ workspaceRoot: '/srv/ws' }), '/srv/ws');
  assert.equal(collectorCwd({ workspaceRoot: '/srv/ws', collectorCwd: '/srv/cwd' }), '/srv/cwd');
  assert.equal(ledgerPath({}, '/srv/ws'), '/srv/ws/logs/state/processed-urls.jsonl');
  assert.equal(ledgerPath({ ledgerFile: '/srv/l.jsonl' }, '/srv/ws'), '/srv/l.jsonl');
});

test('resolvePython：设置优先，否则 python3', () => {
  assert.equal(resolvePython({}), 'python3');
  assert.equal(resolvePython({ pipeline: { pythonBin: '/opt/py' } }), '/opt/py');
});

test('pipelineEnv：把工作区/库/账本/规则源交给子进程', () => {
  const env = pipelineEnv({
    workspace: WORKSPACE, vaultRoot: VAULT, obsConfigRoot: `${VAULT}/99_obsConfig`,
    ledgerFile: `${WORKSPACE}/logs/state/processed-urls.jsonl`, sitePackages: '/tmp/oc-pylibs',
  }, { pipeline: { markitdownCli: '/opt/markitdown' } });
  assert.equal(env.OBS_WS_ROOT, WORKSPACE);
  assert.equal(env.OBS_VAULT_ROOT, VAULT);
  assert.equal(env.OBS_RULES_DIR, `${VAULT}/99_obsConfig`);
  assert.equal(env.OBS_LEDGER_FILE, `${WORKSPACE}/logs/state/processed-urls.jsonl`);
  assert.equal(env.MARKITDOWN, '/opt/markitdown');
  assert.match(env.PYTHONPATH, /oc-pylibs/);
});

test('pipelineConfig：转换器路由与超时来自 DSH 设置', () => {
  const cfg = pipelineConfig({ pipeline: { convertTimeoutSec: 42 } });
  assert.equal(cfg.convert.timeout_sec, 42);
  assert.equal(cfg.convert.converters['m.toutiao.com|www.toutiao.com'], 'scripts/convert/convert_toutiao.py');
  assert.equal(cfg.convert.converter_fallbacks['mp.weixin.qq.com'].script, 'scripts/convert/wechat_share_v3.py');
  assert.equal(cfg.logging.processed_urls_file, 'logs/state/processed-urls.jsonl');
});

test('runtimeConfig：工具路径与 managed_by 标记', () => {
  const cfg = runtimeConfig({ pipeline: { pythonBin: '/opt/py', markitdownCli: '/opt/md' } }, WORKSPACE);
  assert.equal(cfg.workspace.root, WORKSPACE);
  assert.equal(cfg.python.bin, '/opt/py');
  assert.equal(cfg.markitdown.cli, '/opt/md');
  assert.equal(cfg.collector.managed_by, 'obsidian-collector');
  assert.ok(!JSON.stringify(cfg).includes('wecom'), 'runtime 配置不得再出现 wecom 标记');
});

// ── 设置 schema 边界：不含任何通信渠道语义 ────────────────────────────────

test('DSH Settings 默认值不含任何通信渠道语义（bots/凭证/回执/聊天 cwd）', () => {
  const defaults = CollectorSchema({});
  for (const forbidden of ['bots', 'botOverrides', 'botOps', 'replyAck', 'chatCwd', 'chatPreset', 'secret']) {
    assert.ok(!(forbidden in defaults), `Collector 设置不得包含 ${forbidden}`);
  }
  const text = fs.readFileSync(path.join(ROOT, 'lib', 'settings-ns.js'), 'utf8');
  assert.ok(!/wecom|aibot|botId/i.test(text), 'schema 源码不得含通信渠道语义');
});

// ── 客户端 bundle 测试接缝 ────────────────────────────────────────────────

test('client bundle：pickNamespace 同时接受信封与裸值', async () => {
  const clientSrc = fs.readFileSync(path.join(ROOT, 'client', 'client.js'), 'utf8');
  // 在最小 DOM 垫片下加载 bundle，取出接缝
  const prevWindow = globalThis.window;
  const prevLoader = globalThis.__ModuleLoader__;
  const loader = { load: ({ factory }) => factory((id) => (id === 'react' ? fakeReact() : undefined)) };
  // bundle 以 `window.__ModuleLoader__.load({...})` 形态注册，两个全局都要垫
  globalThis.window = { __ModuleLoader__: loader };
  globalThis.__ModuleLoader__ = loader;
  try {
    // eslint-disable-next-line no-eval
    (0, eval)(clientSrc);
  } finally {
    if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
    if (prevLoader === undefined) delete globalThis.__ModuleLoader__; else globalThis.__ModuleLoader__ = prevLoader;
  }
  const seam = globalThis.__obsidianCollectorInternals;
  assert.ok(seam, 'bundle 必须暴露测试接缝');
  assert.equal(seam.NS, 'obsidian-collector');

  const entry = { ns: 'obsidian-collector', value: { vaultRoot: '/v' }, revision: 7 };
  // 信封形态
  assert.equal(seam.pickNamespace({ ok: true, value: { namespaces: [entry], writable: true } }, 'obsidian-collector').entry, entry);
  // 裸值形态
  assert.equal(seam.pickNamespace({ namespaces: [entry], writable: false }, 'obsidian-collector').entry, entry);
  // 失败信封必须抛错（不得静默显示 0）
  assert.throws(() => seam.pickNamespace({ ok: false, error: { message: 'boom' } }, 'obsidian-collector'), /boom/);
});

/** 供客户端 bundle 加载用的极小 React 垫片。 */
function fakeReact() {
  return {
    createElement: () => null,
    useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
    useEffect: () => {},
    useMemo: (fn) => fn(),
  };
}
