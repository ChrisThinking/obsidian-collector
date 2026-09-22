/**
 * Runtime Assembler —— 把两层配置装配成唯一运行投影
 * ============================================================================
 *   DSH Plugin Settings（`lib/settings-ns.js`）─┐
 *                                              ├→ materialize() → config/obsidian.json
 *   Obsidian 规则源 99_obsConfig → rule_parser ─┘        （DERIVED RUNTIME CONFIG）
 *
 * 硬性纪律
 * --------
 * 1. **唯一写入者**：本模块的 `materialize()` 是 `config/obsidian.json` 的**唯一生产写入者**。
 *    Python 侧 `rule_update.py` 默认不再写它（仅保留显式 `--emit-config` 逃生门，且与生产互斥）。
 * 2. **内容切片来自规则源**：`store.*`（存储根 / 层级 / 命名 / 附件 / 原子包）与
 *    `frontmatter.schema` 全部由 `rule_parser` 解析 Obsidian 规则得到，**不在本文件里硬编码**
 *    （V2 之前 `lib/workspace.js` 硬编码了一份 schema，已删除）。
 * 3. **DSH 切片只含运行机制**：`vault.vault_root`（定位）、`store.conflict_suffix`（冲突机制）、
 *    `store.platform_map`（Collector 侧平台标签映射）以及 pipeline/runtime 参数。
 * 4. **规则不可用时不写**：宁可保留上一份配置，也不写半份/错误配置。
 *
 * 目录约定（全部可被设置覆盖）：
 *
 *   ${DSH_HOME}/obsidian-collector/         ← 插件数据目录（dataRoot）
 *     settings.json                          ← 运行时快照（只读派生，非事实源）
 *     pylibs/                                ← Python 第三方包（bs4）
 *   ${DSH_HOME}/runtimes/obsidian-collector/            ← 默认 runtime workspace
 *     config/{obsidian,pipeline,runtime}.json
 *     scripts/…  templates/…  rule_src/…  staging/…  logs/…
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadContentRules, resolveObsConfigRoot, resolvePython } from './rules.js';

// 路径解析的重导出：`rules.js` 负责"在哪儿读规则"，装配器负责"读到了怎么装配"，
// 但调用方（index.js / 测试）只应依赖一个入口。
export { resolveObsConfigRoot, resolvePython, OBS_CONFIG_DIRNAME } from './rules.js';

/** 插件包根目录（`lib/` 的上一级）。 */
export const PLUGIN_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/** 只读模板源：随插件包分发的流水线骨架（scripts / 引导用模板 / 规则快照）。 */
export const TEMPLATE_PIPELINE = path.join(PLUGIN_ROOT, 'pipeline');

/**
 * Collector 侧的平台标签映射（用于 `{platform}` 占位符与 frontmatter `platform`）。
 *
 * 说明：这不是 Obsidian 内容规则（99_obsConfig 未定义域名→标签映射），
 * 而是 Collector 运行时对采集来源的**标注**，因此保留在装配器一侧。
 */
export const PLATFORM_MAP = {
  'mp.weixin.qq.com': '微信',
  'xiaohongshu.com|xhslink.cn': '小红书',
  'm.toutiao.com|www.toutiao.com': '网页',
  default: '网页',
};

/** 插件数据目录（`${DSH_HOME}/obsidian-collector`）。 */
export function dataRoot() {
  const home = process.env.DSH_HOME || path.join(process.env.HOME || '.', '.dsh');
  return path.join(home, 'obsidian-collector');
}

/**
 * 默认 runtime workspace：`${DSH_HOME}/runtimes/obsidian-collector`。
 *
 * **源码与 runtime 分离**：插件源码在 `…/workspaces/obsidian-collector`（只读模板源），
 * runtime 工作区在 `…/runtimes/obsidian-collector`（脚本、staging、logs、账本都在这里）。
 * 历史默认曾为 `…/workspaces/obsidian-collector-runtime`（已废弃，不再作为落点）。
 */
export function defaultRuntimeWorkspace() {
  const home = process.env.DSH_HOME || path.join(process.env.HOME || '.', '.dsh');
  return path.join(home, 'runtimes', 'obsidian-collector');
}

/** 解析 runtime workspace：设置优先，否则默认 runtime 工作区。 */
export function workspaceRoot(settings) {
  const configured = settings && typeof settings.workspaceRoot === 'string' ? settings.workspaceRoot.trim() : '';
  return configured ? path.resolve(configured) : defaultRuntimeWorkspace();
}

/** 收藏会话 cwd：设置优先，否则 = runtime workspace。 */
export function collectorCwd(settings) {
  const configured = settings && typeof settings.collectorCwd === 'string' ? settings.collectorCwd.trim() : '';
  return configured ? path.resolve(configured) : workspaceRoot(settings);
}

/** 账本文件：设置优先，否则 `<workspace>/logs/state/processed-urls.jsonl`。 */
export function ledgerPath(settings, workspace) {
  const configured = settings && typeof settings.ledgerFile === 'string' ? settings.ledgerFile.trim() : '';
  if (configured) return path.resolve(configured);
  return path.join(workspace, 'logs', 'state', 'processed-urls.jsonl');
}

/** 记录上一次落位进工作区的模板文件清单（相对路径），供升级时精确清理。 */
const TEMPLATE_MANIFEST = '.obsidian-collector-template.json';

/**
 * 用户数据顶层目录：模板同步**永不**读取、复制或删除。
 *
 * 采集账本（`logs/state/processed-urls.jsonl`）与中间产物（`staging/`）是用户的
 * 去重依据与在途资产，不是插件模板。
 */
const USER_DATA_TOP = new Set(['logs', 'staging']);

/** 递归列出一个模板目录里的全部文件（相对路径，POSIX 分隔符）。 */
function listTree(from, prefix = '', excludeTop) {
  const out = [];
  if (!fs.existsSync(from)) return out;
  const isTop = from === TEMPLATE_PIPELINE;
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (isTop && excludeTop && excludeTop.has(entry.name)) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const src = path.join(from, entry.name);
    if (entry.isDirectory()) out.push(...listTree(src, rel, excludeTop));
    else out.push(rel);
  }
  return out;
}

/** 内容相同则不动，避免每次设置变更都重写整棵模板树（也会打乱 mtime）。 */
function copyIfChanged(src, dst) {
  const source = fs.readFileSync(src);
  try {
    if (fs.readFileSync(dst).equals(source)) return false;
  } catch { /* 目标不存在或不可读：按需要写入处理 */ }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.writeFileSync(dst, source, { mode: fs.statSync(src).mode & 0o777 });
  return true;
}

/**
 * 把模板树**同步**进可写工作区：新增 + 覆盖更新 + 清理已删除的模板文件。
 *
 * 排除顶层：`skills`（唯一副本在插件包）、`config`（装配器生成）、`tests`、
 * `logs` / `staging`（用户数据）。清理只针对上一次清单里记录过、这一版已不存在的
 * 模板文件，不碰用户数据。
 */
function syncTemplateTree(from, to, excludeTop) {
  if (!fs.existsSync(from)) return { copied: 0, removed: 0 };
  fs.mkdirSync(to, { recursive: true });
  const wanted = new Set(listTree(from, '', excludeTop));

  let copied = 0;
  for (const rel of wanted) {
    if (copyIfChanged(path.join(from, rel), path.join(to, rel))) copied += 1;
  }

  const manifestPath = path.join(to, TEMPLATE_MANIFEST);
  let previous = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    previous = Array.isArray(parsed && parsed.files) ? parsed.files : [];
  } catch { /* 首次运行 / 清单损坏：当作没有历史清单 */ }

  let removed = 0;
  for (const rel of previous) {
    if (typeof rel !== 'string' || !rel || wanted.has(rel) || rel.includes('..')) continue;
    if (USER_DATA_TOP.has(rel.split('/')[0])) continue;
    try {
      fs.rmSync(path.join(to, rel));
      removed += 1;
    } catch { /* 已经不在了 */ }
  }

  try {
    fs.writeFileSync(manifestPath, `${JSON.stringify({
      plugin: PLUGIN_ROOT,
      updatedAt: new Date().toISOString(),
      files: [...wanted].sort(),
    }, null, 2)}\n`, { encoding: 'utf8' });
  } catch (error) {
    console.warn(`[obsidian-collector] 模板清单写入失败 ${manifestPath}: ${String((error && error.message) || error)}`);
  }
  return { copied, removed };
}

/** 原子写 JSON（先写临时文件再 rename），避免脚本读到半截配置。 */
export function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

// ── 内容切片：Obsidian 规则 → 运行配置 ────────────────────────────────────

/**
 * 由**规则解析结果**构造 `config/obsidian.json → store` 段。
 *
 * 每个键都来自 Obsidian 规则源，绝非 DSH Settings：
 *   · `top_folder`     ← `business.storage.top_dir`（规范 §3.1 正式存储根目录声明）
 *   · `folder_pattern` ← `business.storage.{year_rule,month_rule}`（§3.2 年/月层级）
 *   · `platform_dir`   ← `business.storage.platform_dir`（§3.3 是否按平台建物理目录）
 *   · `assets_dir`     ← `business.package.assets_dir`（§4 单篇资料组织方式）
 *   · `package` / `source_page` ← §4 原子包与快照规则
 *   · `naming.*`       ← `business.filename.cleaning`（§5 文件命名）
 * 唯一由 DSH 侧提供的键是 `conflict_suffix`（同名冲突=执行机制）。
 *
 * @param {object} rules - `rule_parser --json` 的 `rules`。
 * @param {object} settings - 已解析的设置值（仅取 conflictSuffix）。
 * @returns {object} `store` 段。
 */
export function storeFromRules(rules, settings) {
  const storage = (rules.business && rules.business.storage) || {};
  const pkg = (rules.business && rules.business.package) || {};
  const naming = (rules.business && rules.business.filename) || {};
  const monthly = !!storage.month_rule;
  const assetsDir = String(pkg.assets_dir || 'assets');
  const conflictSuffix = !(settings && settings.conflictSuffix === false);
  return {
    rule: monthly ? 'monthly' : 'yearly',
    top_folder: String(storage.top_dir || ''),
    folder_pattern: monthly ? '{top}/{YYYY}/{MM}/{name}' : '{top}/{YYYY}/{name}',
    year_field: String(storage.year_rule || 'created'),
    month_field: monthly ? 'created' : '',
    platform_map: PLATFORM_MAP,
    platform_dir: !!storage.platform_dir,
    assets_dir: assetsDir,
    conflict_suffix: conflictSuffix,
    naming: {
      pattern: '纯标题（Obs 默认标题命名）',
      cleanup: '禁符→_；压缩空白；去首尾点空格；上限%s字（Obs 5.3）'
        .replace('%s', String((naming.cleaning && naming.cleaning.max_len) || 120)),
      conflict: conflictSuffix ? '-2/-3 递增（名称保护）' : '同名直接失败',
    },
    package: `<name>/{<name>.md + ${assetsDir}/ + source_page.html}（原子资产包，禁止跨文章共享）`,
    source_page: pkg.source_page_in_package ? '保留在 Stored Asset' : '（Obs 未确认入库）',
  };
}

/**
 * 由**规则解析结果**构造 `config/obsidian.json` 全文（唯一运行投影）。
 *
 * @param {object} rules - `rule_parser --json` 的 `rules`。
 * @param {object} settings - 已解析的设置值。
 * @param {object} paths - `{vaultRoot, obsConfigRoot, workspace}`。
 * @returns {object} 完整配置对象。
 */
export function obsidianConfigFromRules(rules, settings, paths) {
  const fields = (rules.template && rules.template.fields) || [];
  const schema = {};
  for (const field of fields) {
    schema[field.name] = { type: field.type, default: field.default, runtime: !!field.runtime };
  }
  const required = ['title', 'type', 'url', 'created'].filter((k) => k in schema);
  return {
    说明:
      '【obsidian-collector 插件生成】DERIVED RUNTIME CONFIG —— 由 DSH Settings（runtime）与 '
      + 'Obsidian 规则源（内容规则）装配而成，**不是事实源、禁止人工维护**；'
      + '改运行参数去 DSH 设置页，改内容规则去 99_obsConfig。删除本文件后 materialize 可完整重建。',
    vault: {
      kind: 'external',
      vault_root: String(paths.vaultRoot || ''),
      vault_test_root: 'tests/tmp_vault',
      obs_config_root: String(paths.obsConfigRoot || ''),
      resolve_order: 'OBS_VAULT_ROOT 环境变量 > vault_root（本文件）> vault_test_root',
    },
    template: {
      name: 'WebArticle',
      // 工作区骨架文件由规则源模板派生（materialize 时复制），此处仅登记路径。
      path: 'templates/文章模板.md',
      source: 'Obsidian 规则源 Templates/WebArticle.md（派生副本）',
    },
    store: storeFromRules(rules, settings),
    frontmatter: {
      schema,
      required,
      note: 'schema 唯一来自 Obsidian 规则源 Templates/WebArticle.md（经 rule_parser 解析）',
    },
  };
}

/** 由设置推导 `config/pipeline.json`（运行机制；不含内容规则）。 */
export function pipelineConfig(settings) {
  const pipeline = (settings && settings.pipeline) || {};
  const convertTimeoutSec = Number(pipeline.convertTimeoutSec) > 0 ? Number(pipeline.convertTimeoutSec) : 180;
  return {
    说明: '【obsidian-collector 插件生成】DERIVED RUNTIME CONFIG（转换器路由与超时=运行机制）；内容规则见 config/obsidian.json（源自 99_obsConfig）。',
    webp_to_png: true,
    convert: {
      timeout_sec: convertTimeoutSec,
      staging_base: 'staging/converted',
      wechat_output_base: 'staging/converted/微信文章',
      xhs_output_base: 'staging/converted/小红书笔记',
      converters: {
        'mp.weixin.qq.com': 'scripts/convert/wechat_read_v3.py',
        'xhslink.cn|xiaohongshu.com': 'scripts/convert/xhs_convert.py',
        'm.toutiao.com|www.toutiao.com': 'scripts/convert/convert_toutiao.py',
        default: 'scripts/convert/convert_url.py',
      },
      converter_fallbacks: {
        'mp.weixin.qq.com': {
          script: 'scripts/convert/wechat_share_v3.py',
          when: '主转换器判定失败（无 js_content / captcha）时按同域兜底',
          handles: '微信「图片消息」与「文字消息」分享页',
          success_marker: 'md written: <…>.md',
          output_base: 'staging/converted/微信文章',
        },
      },
    },
    format: { out_base: 'staging/formatted', template: 'templates/文章模板.md' },
    logging: {
      runs_dir: 'logs/runs',
      state_dir: 'logs/state',
      processed_urls_file: 'logs/state/processed-urls.jsonl',
      errors_dir: 'logs/state/errors',
    },
    retry: { attempts: 3 },
    _pipeline: pipeline,
  };
}

/** 从 PATH 里找一个可执行文件。 */
function whichSync(name) {
  try {
    const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch { /* 继续找下一个目录 */ }
    }
  } catch { /* 无 PATH 时放弃 */ }
  return '';
}

/** markitdown CLI：设置页优先，其次 PATH。 */
export function resolveMarkitdown(settings) {
  const configured = String((((settings || {}).pipeline) || {}).markitdownCli || '').trim();
  if (configured) return configured;
  return whichSync('markitdown');
}

/** bs4 等 Python 第三方包的安装目录（插件自管，可用设置覆盖）。 */
export function sitePackagesOf(settings) {
  const configured = String(((((settings || {}).pipeline) || {}).bs4Dir) || '').trim();
  return configured || path.join(dataRoot(), 'pylibs');
}

/** 由设置推导 `config/runtime.json`（外部工具与运行参数）。 */
export function runtimeConfig(settings, workspace) {
  const markitdown = resolveMarkitdown(settings);
  const python = resolvePython(settings);
  return {
    说明: '【obsidian-collector 插件生成】外部工具与运行参数（runtime）。',
    workspace: { root: workspace },
    markitdown: {
      cli: markitdown,
      resolved_from: markitdown ? 'settings|PATH' : 'not-found',
      install_note: 'uv tool install "markitdown[all]"（或 pipx install markitdown）；也可在设置页显式填写绝对路径',
    },
    python: { bin: python },
    beautifulsoup4: {
      dir: sitePackagesOf(settings),
      install: `python3 -m pip install --target "${sitePackagesOf(settings)}" beautifulsoup4`,
      note: '仅微信图文（mp.weixin.qq.com）需要；分享页/小红书/头条为纯标准库',
    },
    collector: { managed_by: 'obsidian-collector' },
    obsidian_vault: { note: '库内容不在此文件；写入规则见 config/obsidian.json（内容规则源自 99_obsConfig）' },
  };
}

/**
 * 解析媒体收件目录。
 *
 * `{top}` 的取值来自**内容规则**（`topFolder` 参数，由规则解析结果给出），
 * 不再来自 DSH Settings —— 这是两层配置正交化的直接体现。
 *
 * 支持写法：留空 / `{top}` / `{vault}` / `{workspace}` / 绝对路径 / 相对库根。
 *
 * @param {object} settings - 已解析的设置值。
 * @param {string} workspace - 运行工作区绝对路径。
 * @param {string} topFolder - 内容规则给出的顶层目录名（`store.top_folder`）。
 * @returns {string} 收件目录绝对路径。
 */
export function resolveInboxDir(settings, workspace, topFolder) {
  const top = String(topFolder || '').trim();
  const vaultRoot = String((settings && settings.vaultRoot) || '').trim();
  const raw = String((settings && settings.inboxDir) || '').trim();
  const template = raw || '{top}/attachments';

  const unknown = template.match(/\{(?!top\}|vault\}|workspace\})[a-zA-Z]+\}/);
  if (unknown) {
    throw new Error(
      `媒体收件目录里的占位符不受支持：${template}（${unknown[0]}）。`
      + '支持 {top}（收藏主目录，取自 Obsidian 规则源）/ {vault}（库根）/ {workspace}（工作区）；'
      + '也可以直接留空，默认用 <库根>/<顶层目录>/attachments。',
    );
  }

  const expanded = template
    .replace(/\{top\}/g, top)
    .replace(/\{vault\}/g, vaultRoot)
    .replace(/\{workspace\}/g, workspace);

  if (path.isAbsolute(expanded)) return path.normalize(expanded);
  return vaultRoot
    ? path.resolve(vaultRoot, expanded)
    : path.resolve(workspace, expanded);
}

/**
 * 确保工作区存在，并把两层配置装配进 `config/`。
 *
 * 幂等：可反复调用（每次设置变更后调用一次）。
 *
 * @param {object} settings - 已解析的设置值。
 * @param {{log?: Function}} [options] - 可选日志回调。
 * @returns {object} 解析后的路径集合与配置（含 `contentRules` 状态）。
 */
export function materialize(settings, options = {}) {
  const log = typeof options.log === 'function' ? options.log : () => {};
  const workspace = workspaceRoot(settings);
  const vaultRoot = String((settings && settings.vaultRoot) || '').trim();
  const obsConfigRoot = resolveObsConfigRoot(settings);

  // 1. 骨架落位（模板源 → 工作区：新增 + 覆盖更新 + 清理已删模板文件）
  const sync = syncTemplateTree(
    TEMPLATE_PIPELINE, workspace,
    new Set(['skills', 'config', 'tests', ...USER_DATA_TOP]));
  for (const sub of ['staging/converted', 'staging/formatted', 'logs/runs', 'logs/state']) {
    fs.mkdirSync(path.join(workspace, sub), { recursive: true });
  }

  // 2. 读取 Obsidian 内容规则（唯一内容事实源）
  const loaded = loadContentRules({ workspace, settings });
  const content = {
    ok: loaded.ok,
    rulesDir: loaded.rulesDir,
    error: loaded.error,
    topFolder: '',
    generated: false,
  };

  // 3. 装配唯一运行投影 config/obsidian.json（**唯一生产写入者**）
  let obsidian = null;
  if (loaded.ok) {
    obsidian = obsidianConfigFromRules(loaded.rules, settings, { vaultRoot, obsConfigRoot, workspace });
    content.topFolder = String(obsidian.store.top_folder || '');
    const storage = (loaded.rules.business && loaded.rules.business.storage) || {};
    if (storage.top_dir_error) {
      log('rules.content.invalid', { error: String(storage.top_dir_error) });
    }
    writeJsonAtomic(path.join(workspace, 'config', 'obsidian.json'), obsidian);
    content.generated = true;

    // 3b. 工作区模板骨架 ← 规则源模板（派生副本，唯一事实源仍是 Templates/WebArticle.md）
    try {
      const src = path.join(loaded.rulesDir, 'Templates', 'WebArticle.md');
      if (fs.existsSync(src)) copyIfChanged(src, path.join(workspace, 'templates', '文章模板.md'));
    } catch (error) {
      log('template.projection.failed', { message: String((error && error.message) || error) });
    }
  } else {
    // 规则不可用：**不写**（保留上一份有效配置），只报错
    log('rules.unavailable', { rulesDir: loaded.rulesDir, error: String(loaded.error || '') });
  }

  // 4. 运行参数配置（运行机制，与内容规则无关）
  writeJsonAtomic(path.join(workspace, 'config', 'pipeline.json'), pipelineConfig(settings));
  writeJsonAtomic(path.join(workspace, 'config', 'runtime.json'), runtimeConfig(settings, workspace));

  // 5. 媒体收件目录：`{top}` 取自内容规则（规则不可用时退回上一份配置里的 top_folder）
  let inbox = '';
  let topFolder = content.topFolder;
  if (!topFolder) {
    try {
      const prev = JSON.parse(fs.readFileSync(path.join(workspace, 'config', 'obsidian.json'), 'utf8'));
      topFolder = String(((prev.store || {}).top_folder) || '');
      content.topFolder = topFolder;
      content.usedPrevious = true;
    } catch { /* 没有上一份配置 */ }
  }
  try {
    inbox = resolveInboxDir(settings, workspace, topFolder);
    if (topFolder) fs.mkdirSync(inbox, { recursive: true });
  } catch (error) {
    log('inbox.resolve.failed', { message: String((error && error.message) || error) });
  }

  // 6. Python 第三方包目录（微信图文转换器需要的 beautifulsoup4）
  const sitePackages = sitePackagesOf(settings);
  try {
    fs.mkdirSync(sitePackages, { recursive: true });
  } catch { /* 不致命 */ }

  return {
    workspace,
    vaultRoot,
    obsConfigRoot,
    collectorCwd: collectorCwd(settings),
    inbox,
    sitePackages,
    ledgerFile: ledgerPath(settings, workspace),
    template: sync,
    contentRules: content,
    obsidian,
    pipeline: pipelineConfig(settings),
    runtime: runtimeConfig(settings, workspace),
  };
}

/**
 * 为子进程构造采集流水线所需的环境变量（脚本已支持的覆盖点）。
 *
 * @param {object} paths - {@link materialize} 的返回值。
 * @param {object} settings - 已解析的设置值。
 * @returns {object} 追加到 process.env 的键值。
 */
export function pipelineEnv(paths, settings) {
  const env = {
    OBS_WS_ROOT: paths.workspace,
    OBS_LEDGER_FILE: paths.ledgerFile,
  };
  if (paths.vaultRoot) env.OBS_VAULT_ROOT = paths.vaultRoot;
  if (paths.obsConfigRoot) env.OBS_RULES_DIR = paths.obsConfigRoot;
  const markitdown = resolveMarkitdown(settings);
  if (markitdown) env.MARKITDOWN = markitdown;
  if (paths.sitePackages) {
    env.PYTHONPATH = [paths.sitePackages, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter);
  }
  return env;
}
