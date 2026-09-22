/**
 * 配置架构专项测试（§26 验收清单）
 * ============================================================================
 * 证明两层配置真正正交，且运行投影只有一个写入者。
 *
 *   DSH Settings ─┐
 *                 ├→ materialize（唯一 Runtime Assembler）→ config/obsidian.json
 *   99_obsConfig ──┘
 *
 * 覆盖：
 *   1  DSH Settings 不存在 store.topFolder / store.folderPattern / store.assetsDir
 *   2  DSH Settings 存在 vaultRoot / obsConfigRoot
 *   3  obsConfigRoot 为空 → <vaultRoot>/99_obsConfig
 *   4  obsConfigRoot 显式填写 → 使用显式路径
 *   5  Frontmatter schema 来自 Templates/WebArticle.md
 *   6  正式存储根来自 webArticle同步配置规范.md
 *   7  改 DSH runtime 参数不改 Obsidian 内容规则
 *   8  改 99_obsConfig 不改 DSH runtime 设置
 *   9  反复 materialize / rule 校验稳定幂等
 *  10  运行投影只有一个生产写入者
 *  11  删除 config/obsidian.json 可完整重建
 *  12  同一业务字段不存在 DSH/Obsidian 两份事实值
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { CollectorSchema, SETTINGS_NS } from '../lib/settings-ns.js';
import { materialize, resolveObsConfigRoot, PLUGIN_ROOT } from '../lib/workspace.js';

const DEFAULTS = CollectorSchema({});

function runtimeEnv(t, { storageRoot = '80_WebArticle收藏池' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-cfg-'));
  const workspace = path.join(root, 'runtime');
  const vault = path.join(root, 'vault');
  const rules = path.join(root, 'rules', '99_obsConfig');
  fs.mkdirSync(vault, { recursive: true });
  fs.mkdirSync(path.join(rules, 'Templates'), { recursive: true });
  const src = path.join(PLUGIN_ROOT, 'pipeline', 'rule_src');
  fs.writeFileSync(path.join(rules, 'webArticle同步配置规范.md'),
    fs.readFileSync(path.join(src, 'webArticle同步配置规范.md'), 'utf8')
      .split('/80_WebArticle收藏池/').join(`/${storageRoot}/`));
  fs.writeFileSync(path.join(rules, 'Templates', 'WebArticle.md'),
    fs.readFileSync(path.join(src, 'WebArticle.md'), 'utf8'));

  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = path.join(root, 'dsh-home');
  const settings = {
    vaultRoot: vault,
    obsConfigRoot: rules,
    workspaceRoot: workspace,
    inboxDir: '{top}/attachments',
    conflictSuffix: true,
    pipeline: { pythonBin: 'python3', markitdownCli: '', convertTimeoutSec: 180, pipelineTimeoutSec: 600, mediaMaxMb: 50 },
  };
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, workspace, vault, rules, settings };
}

const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const projection = (ws) => path.join(ws, 'config', 'obsidian.json');

// ── 1 / 2：DSH Settings 字段边界 ───────────────────────────────────────────

test('1. DSH Settings 里不存在任何内容规则字段（store.topFolder/folderPattern/assetsDir）', () => {
  assert.ok(!('store' in DEFAULTS), 'DSH schema 不应再有 store 段');
  const json = JSON.stringify(DEFAULTS);
  for (const field of ['topFolder', 'folderPattern', 'assetsDir']) {
    assert.ok(!json.includes(field), `DSH Settings 不得包含内容规则字段 ${field}`);
  }
  const schemaText = fs.readFileSync(path.join(PLUGIN_ROOT, 'lib', 'settings-ns.js'), 'utf8');
  for (const field of ['topFolder', 'folderPattern', 'assetsDir']) {
    assert.ok(!new RegExp(`default\\([^)]*\\)[^\\n]*${field}|${field}[^\\n]*default\\(`).test(schemaText),
      `schema 源码不得再定义 ${field}`);
  }
});

test('2. DSH Settings 有 vaultRoot 与 obsConfigRoot（定位字段）', () => {
  assert.ok('vaultRoot' in DEFAULTS, '必须有 vaultRoot');
  assert.ok('obsConfigRoot' in DEFAULTS, '必须有 obsConfigRoot');
  assert.equal(DEFAULTS.vaultRoot, '');
  assert.equal(DEFAULTS.obsConfigRoot, '', 'obsConfigRoot 默认留空 = <vaultRoot>/99_obsConfig');
  // 也不得把 conflictSuffix 以外的内容规则塞回来
  assert.ok('conflictSuffix' in DEFAULTS, '执行机制开关仍在 DSH 侧');
});

// ── 3 / 4：obsConfigRoot 语义 ──────────────────────────────────────────────

test('3. obsConfigRoot 留空 → 解析为 <vaultRoot>/99_obsConfig', () => {
  assert.equal(resolveObsConfigRoot({ vaultRoot: '/tmp/vault', obsConfigRoot: '' }),
    '/tmp/vault/99_obsConfig');
  assert.equal(resolveObsConfigRoot({ vaultRoot: '/tmp/vault/' }),
    '/tmp/vault/99_obsConfig');
  assert.equal(resolveObsConfigRoot({}), '', '两者都空时返回空串（调用方按"规则不可用"处理）');
});

test('4. obsConfigRoot 显式填写 → 使用显式路径', () => {
  assert.equal(resolveObsConfigRoot({ vaultRoot: '/tmp/vault', obsConfigRoot: '/srv/rules' }), '/srv/rules');
});

// ── 5 / 6：内容切片的事实源 ────────────────────────────────────────────────

test('5. Frontmatter schema 唯一来自 Templates/WebArticle.md', (t) => {
  const { workspace, settings, rules } = runtimeEnv(t);
  materialize(settings);
  const cfg = readJson(projection(workspace));
  const tmpl = fs.readFileSync(path.join(rules, 'Templates', 'WebArticle.md'), 'utf8');
  const templateKeys = tmpl.split('\n')
    .slice(1, tmpl.split('\n').indexOf('---', 1))
    .map((line) => line.split(':')[0].trim())
    .filter(Boolean);
  assert.deepEqual(Object.keys(cfg.frontmatter.schema), templateKeys,
    'schema 字段与模板 frontmatter 键序必须一致');
  // 模板改名 → schema 跟随（证明不是插件硬编码）
  fs.writeFileSync(path.join(rules, 'Templates', 'WebArticle.md'),
    tmpl.replace('read: false', 'read: false\nmy_extra: ""'));
  materialize(settings);
  const cfg2 = readJson(projection(workspace));
  assert.ok('my_extra' in cfg2.frontmatter.schema, '模板新增字段必须反映到 schema');
});

test('6. 正式存储根唯一来自 webArticle同步配置规范.md', (t) => {
  const { workspace, settings } = runtimeEnv(t, { storageRoot: '55_RulesDrivenRoot' });
  materialize(settings);
  const cfg = readJson(projection(workspace));
  assert.equal(cfg.store.top_folder, '55_RulesDrivenRoot');
  // 再改一次规则源 → 投影跟随
  const specPath = path.join(settings.obsConfigRoot, 'webArticle同步配置规范.md');
  fs.writeFileSync(specPath, fs.readFileSync(specPath, 'utf8').split('/55_RulesDrivenRoot/').join('/66_SecondRename/'));
  materialize(settings);
  assert.equal(readJson(projection(workspace)).store.top_folder, '66_SecondRename',
    '规则源改名后投影必须跟随（不需要改 DSH 设置或插件代码）');
});

// ── 7 / 8：正交性 ─────────────────────────────────────────────────────────

test('7. 改 DSH runtime 参数不得改变 Obsidian 内容规则', (t) => {
  const { workspace, settings } = runtimeEnv(t);
  materialize(settings);
  const before = readJson(projection(workspace));
  materialize({
    ...settings,
    collectorCwd: '/tmp/other-cwd',
    inboxDir: '{workspace}/inbox2',
    ledgerFile: '/tmp/ledger.jsonl',
    conflictSuffix: false,
    pipeline: { pythonBin: '/usr/bin/python3', markitdownCli: '/opt/markitdown', bs4Dir: '/tmp/bs4', convertTimeoutSec: 42, pipelineTimeoutSec: 77, mediaMaxMb: 5 },
  });
  const after = readJson(projection(workspace));
  assert.deepEqual(after.store.top_folder, before.store.top_folder);
  assert.deepEqual(after.store.folder_pattern, before.store.folder_pattern);
  assert.deepEqual(after.store.assets_dir, before.store.assets_dir);
  assert.deepEqual(after.store.package, before.store.package);
  assert.deepEqual(after.frontmatter, before.frontmatter);
  // 仅执行机制开关可随 DSH 变化
  assert.equal(after.store.conflict_suffix, false);
});

test('8. 改 99_obsConfig 不得改变 DSH runtime 设置', (t) => {
  const { workspace, settings } = runtimeEnv(t);
  const settingsSnapshot = JSON.parse(JSON.stringify(settings));
  materialize(settings);
  const pipe1 = readJson(path.join(workspace, 'config', 'pipeline.json'));
  const rt1 = readJson(path.join(workspace, 'config', 'runtime.json'));

  const specPath = path.join(settings.obsConfigRoot, 'webArticle同步配置规范.md');
  fs.writeFileSync(specPath, fs.readFileSync(specPath, 'utf8').split('/80_WebArticle收藏池/').join('/77_RulesOnly/'));
  materialize(settings);

  const pipe2 = readJson(path.join(workspace, 'config', 'pipeline.json'));
  const rt2 = readJson(path.join(workspace, 'config', 'runtime.json'));
  assert.deepEqual(pipe2.convert.timeout_sec, pipe1.convert.timeout_sec, '转换超时不受规则源影响');
  assert.deepEqual(pipe2.convert.converters, pipe1.convert.converters, '转换器路由不受规则源影响');
  assert.deepEqual(rt2.markitdown, rt1.markitdown, '外部工具路径不受规则源影响');
  assert.deepEqual(rt2.python, rt1.python);
  assert.deepEqual(settings, settingsSnapshot, '装配过程不得改写传入的设置值');
});

// ── 9 / 11：幂等与可重建 ──────────────────────────────────────────────────

test('9. 反复 materialize + rule 校验：投影稳定且幂等', (t) => {
  const { workspace, settings } = runtimeEnv(t);
  materialize(settings);
  const first = fs.readFileSync(projection(workspace), 'utf8');
  for (let i = 0; i < 3; i += 1) {
    const proc = spawnSync('python3',
      [path.join(workspace, 'scripts', 'rule_parser.py'), '--json', '--rules-dir', settings.obsConfigRoot],
      { encoding: 'utf8' });
    assert.equal(proc.status, 0, proc.stderr);
    assert.equal(JSON.parse(proc.stdout).ok, true, '规则必须可解析');
    materialize(settings);
    assert.equal(fs.readFileSync(projection(workspace), 'utf8'), first,
      'materialize 必须幂等（字节级一致）');
  }
});

test('11. 删除 config/obsidian.json 后重新 materialize 可完整重建', (t) => {
  const { workspace, settings } = runtimeEnv(t);
  materialize(settings);
  const before = fs.readFileSync(projection(workspace), 'utf8');
  fs.rmSync(projection(workspace));
  assert.ok(!fs.existsSync(projection(workspace)));
  materialize(settings);
  assert.equal(fs.readFileSync(projection(workspace), 'utf8'), before);
});

// ── 10：唯一写入者 ────────────────────────────────────────────────────────

test('10. 运行投影只有一个生产写入者（rule_update 默认不写）', (t) => {
  const { workspace, settings } = runtimeEnv(t);
  materialize(settings);
  const before = fs.readFileSync(projection(workspace), 'utf8');
  const ledger = path.join(workspace, 'logs', 'state', 'ledger-probe.jsonl');

  const proc = spawnSync('python3',
    [path.join(workspace, 'scripts', 'manage', 'rule_update.py'), 'update'],
    {
      encoding: 'utf8',
      cwd: workspace,
      env: {
        ...process.env,
        OBS_WS_ROOT: workspace,
        OBS_RULES_DIR: settings.obsConfigRoot,
        OBS_LEDGER_FILE: ledger,
      },
    });
  assert.equal(proc.status, 0, `rule_update 应成功：${proc.stdout}${proc.stderr}`);
  assert.match(proc.stdout, /RULE_UPDATE_OK/);
  assert.equal(fs.readFileSync(projection(workspace), 'utf8'), before,
    'rule_update 默认不得触碰运行投影（唯一生产写入者 = 插件 materialize）');

  // 源码级纪律：只有 lib/workspace.js 写 config/obsidian.json
  const libFiles = fs.readdirSync(path.join(PLUGIN_ROOT, 'lib')).filter((f) => f.endsWith('.js'));
  const writers = libFiles.filter((f) => {
    const text = fs.readFileSync(path.join(PLUGIN_ROOT, 'lib', f), 'utf8');
    return /writeJsonAtomic\([^)]*'config'[^)]*'obsidian\.json'/.test(text);
  });
  assert.deepEqual(writers, ['workspace.js'], 'lib/ 下只能有 workspace.js 写运行投影');

  // Python 侧必须把写投影放在显式开关之后
  const python = fs.readFileSync(path.join(PLUGIN_ROOT, 'pipeline', 'scripts', 'manage', 'rule_update.py'), 'utf8');
  assert.match(python, /if emit_config:/, 'rule_update 写投影必须在 emit_config 分支内');
  assert.match(python, /--emit-config/, '必须显式开关才写投影');
});

// ── 12：不存在同一业务字段两份事实值 ──────────────────────────────────────

test('12. 同一业务字段不得在两层各有一份事实值', (t) => {
  const { workspace, settings } = runtimeEnv(t);
  materialize(settings);
  const cfg = readJson(projection(workspace));

  // 内容规则字段必须能追溯到规则源（而不是 DSH 设置的镜像）
  const spec = fs.readFileSync(path.join(settings.obsConfigRoot, 'webArticle同步配置规范.md'), 'utf8');
  assert.ok(spec.includes(`/${cfg.store.top_folder}/`),
    `store.top_folder(${cfg.store.top_folder}) 必须来自规则源声明`);
  const tmpl = fs.readFileSync(path.join(settings.obsConfigRoot, 'Templates', 'WebArticle.md'), 'utf8');
  for (const key of Object.keys(cfg.frontmatter.schema)) {
    assert.ok(tmpl.includes(`${key}:`), `frontmatter 字段 ${key} 必须来自模板`);
  }

  // 反向：DSH Settings 不得出现同类字段名
  const dshJson = JSON.stringify(DEFAULTS);
  for (const key of ['top_folder', 'folder_pattern', 'assets_dir', 'frontmatter', 'schema', 'naming']) {
    assert.ok(!dshJson.includes(key), `DSH Settings 不得出现内容规则键 ${key}`);
  }

  // 装配器也不得再定义 schema（历史上 lib/workspace.js 硬编码过一份）
  const wsSrc = fs.readFileSync(path.join(PLUGIN_ROOT, 'lib', 'workspace.js'), 'utf8');
  assert.ok(!/schema:\s*\{[\s\S]*?title:\s*\{/.test(wsSrc),
    'lib/workspace.js 不得再硬编码 frontmatter schema');
});

test('namespace 名称固定为 obsidian-collector', () => {
  assert.equal(SETTINGS_NS, 'obsidian-collector');
});
