/**
 * materialize（Runtime Assembler）回归
 * ============================================================================
 * 守三件事：
 *   1. 模板同步语义（首次落位 / 升级覆盖 / 用户数据不动 / 清单不落 config）
 *   2. **内容切片来自规则源**：改 `99_obsConfig` 的存储根声明 → 装配出的
 *      `config/obsidian.json → store.top_folder` 随之变化（DSH 设置不参与该字段）
 *   3. 规则源不可用时**保留上一份配置**（不写半份）
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { materialize, PLUGIN_ROOT } from '../lib/workspace.js';

/** 造一个临时规则源（复制本包的 rule_src 快照，作为 99_obsConfig 的替身）。 */
function makeRulesDir(root, { storageRoot = '80_WebArticle收藏池' } = {}) {
  const dir = path.join(root, '99_obsConfig');
  fs.mkdirSync(path.join(dir, 'Templates'), { recursive: true });
  const src = path.join(PLUGIN_ROOT, 'pipeline', 'rule_src');
  let spec = fs.readFileSync(path.join(src, 'webArticle同步配置规范.md'), 'utf8');
  spec = spec.split('/80_WebArticle收藏池/').join(`/${storageRoot}/`);
  fs.writeFileSync(path.join(dir, 'webArticle同步配置规范.md'), spec);
  fs.writeFileSync(path.join(dir, 'Templates', 'WebArticle.md'),
    fs.readFileSync(path.join(src, 'WebArticle.md'), 'utf8'));
  return dir;
}

function env(t, { storageRoot } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-ws-'));
  const workspace = path.join(root, 'runtime');
  const vault = path.join(root, 'vault');
  fs.mkdirSync(vault, { recursive: true });
  const rules = makeRulesDir(root, { storageRoot });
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

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

test('materialize：首次落位把模板脚本复制进 runtime 工作区', (t) => {
  const { workspace, settings } = env(t);
  const out = materialize(settings);
  assert.equal(out.workspace, workspace);
  assert.ok(fs.existsSync(path.join(workspace, 'scripts', 'manage', 'store.py')), '脚本应落位');
  assert.ok(fs.existsSync(path.join(workspace, 'scripts', 'rule_parser.py')), 'rule_parser 应落位');
  assert.ok(out.template.copied > 0, '首次应复制模板');
  assert.ok(fs.existsSync(path.join(workspace, '.obsidian-collector-template.json')), '清单应写入工作区');
  assert.ok(!fs.existsSync(path.join(workspace, 'config', '.obsidian-collector-template.json')), '清单不落 config/');
});

test('materialize：模板更新必须覆盖 runtime 旧脚本（升级路径）', (t) => {
  const { workspace, settings } = env(t);
  materialize(settings);
  const target = path.join(workspace, 'scripts', 'manage', 'store.py');
  fs.writeFileSync(target, '# 旧版本\n');
  const out = materialize(settings);
  assert.ok(out.template.copied >= 1, '内容不同应重写');
  assert.equal(fs.readFileSync(target, 'utf8'),
    fs.readFileSync(path.join(PLUGIN_ROOT, 'pipeline', 'scripts', 'manage', 'store.py'), 'utf8'));
});

test('materialize：用户数据（logs/staging）不被模板同步删除', (t) => {
  const { workspace, settings } = env(t);
  materialize(settings);
  const ledger = path.join(workspace, 'logs', 'state', 'processed-urls.jsonl');
  fs.writeFileSync(ledger, '{"url_key":"x"}\n');
  const pkgFile = path.join(workspace, 'staging', 'formatted', '网页', 'r1', 'pkg', 'a.md');
  fs.mkdirSync(path.dirname(pkgFile), { recursive: true });
  fs.writeFileSync(pkgFile, 'x');
  materialize(settings);
  assert.ok(fs.existsSync(ledger), '账本必须保留');
  assert.ok(fs.existsSync(pkgFile), 'staging 包必须保留');
});

// ── 内容切片来自规则源（两层正交的核心断言）────────────────────────────────

test('materialize：正式存储根来自 99_obsConfig 声明，而非 DSH 设置', (t) => {
  const { workspace, settings } = env(t, { storageRoot: '70_WhateverPool' });
  const out = materialize(settings);
  assert.equal(out.contentRules.ok, true);
  assert.equal(out.contentRules.generated, true);
  assert.equal(out.contentRules.topFolder, '70_WhateverPool');
  const cfg = readJson(path.join(workspace, 'config', 'obsidian.json'));
  assert.equal(cfg.store.top_folder, '70_WhateverPool');
  assert.equal(cfg.store.folder_pattern, '{top}/{YYYY}/{MM}/{name}');
  assert.equal(out.inbox, path.join(settings.vaultRoot, '70_WhateverPool', 'attachments'));
});

test('materialize：frontmatter schema 来自 Templates/WebArticle.md（字段序一致）', (t) => {
  const { workspace, settings } = env(t);
  materialize(settings);
  const cfg = readJson(path.join(workspace, 'config', 'obsidian.json'));
  assert.deepEqual(Object.keys(cfg.frontmatter.schema),
    ['title', 'type', 'url', 'author/ID', 'platform', 'published', 'created', 'path', 'read', 'tags']);
  assert.equal(cfg.frontmatter.schema.type.default, 'web_article');
  assert.equal(cfg.frontmatter.schema.read.type, 'bool');
  assert.deepEqual(cfg.frontmatter.schema.tags.default, []);
  assert.deepEqual(cfg.frontmatter.required, ['title', 'type', 'url', 'created']);
});

test('materialize：规则源不可用时不写坏配置，且保留上一份有效配置', (t) => {
  const { workspace, settings } = env(t);
  materialize(settings);
  const before = fs.readFileSync(path.join(workspace, 'config', 'obsidian.json'), 'utf8');
  const broken = { ...settings, obsConfigRoot: path.join(settings.vaultRoot, 'not-here') };
  const out = materialize(broken);
  assert.equal(out.contentRules.ok, false);
  assert.equal(out.contentRules.generated, false);
  assert.equal(fs.readFileSync(path.join(workspace, 'config', 'obsidian.json'), 'utf8'), before,
    '规则不可用时必须保留上一份配置（不得写半份）');
});

test('materialize：幂等——重复装配产出字节级一致的运行投影', (t) => {
  const { workspace, settings } = env(t);
  materialize(settings);
  const obs = fs.readFileSync(path.join(workspace, 'config', 'obsidian.json'), 'utf8');
  const pipe = fs.readFileSync(path.join(workspace, 'config', 'pipeline.json'), 'utf8');
  materialize(settings);
  assert.equal(fs.readFileSync(path.join(workspace, 'config', 'obsidian.json'), 'utf8'), obs);
  assert.equal(fs.readFileSync(path.join(workspace, 'config', 'pipeline.json'), 'utf8'), pipe);
});

test('materialize：删除 config/obsidian.json 后可完整重建', (t) => {
  const { workspace, settings } = env(t);
  materialize(settings);
  const before = fs.readFileSync(path.join(workspace, 'config', 'obsidian.json'), 'utf8');
  fs.rmSync(path.join(workspace, 'config', 'obsidian.json'));
  materialize(settings);
  assert.equal(fs.readFileSync(path.join(workspace, 'config', 'obsidian.json'), 'utf8'), before,
    '派生配置必须可删除重建');
});

test('materialize：DSH runtime 参数生效，且不影响内容规则', (t) => {
  const { workspace, settings } = env(t);
  materialize(settings);
  const cfg1 = readJson(path.join(workspace, 'config', 'obsidian.json'));
  materialize({ ...settings, conflictSuffix: false, pipeline: { ...settings.pipeline, convertTimeoutSec: 30 } });
  const cfg2 = readJson(path.join(workspace, 'config', 'obsidian.json'));
  const pipe2 = readJson(path.join(workspace, 'config', 'pipeline.json'));
  assert.equal(pipe2.convert.timeout_sec, 30, 'DSH runtime 参数应生效');
  assert.equal(cfg2.store.conflict_suffix, false, '执行机制开关应生效');
  assert.deepEqual(cfg2.store.top_folder, cfg1.store.top_folder, '内容规则不得被 DSH 设置改动');
  assert.deepEqual(cfg2.frontmatter, cfg1.frontmatter, 'frontmatter schema 不得被 DSH 设置改动');
});

test('materialize：工作区模板骨架是规则源模板的派生副本', (t) => {
  const { workspace, settings, rules } = env(t);
  materialize(settings);
  const derived = path.join(workspace, 'templates', '文章模板.md');
  assert.ok(fs.existsSync(derived), '工作区模板应存在');
  assert.equal(fs.readFileSync(derived, 'utf8'),
    fs.readFileSync(path.join(rules, 'Templates', 'WebArticle.md'), 'utf8'),
    '工作区模板必须与规则源模板一致（不是插件的第二事实源）');
});
