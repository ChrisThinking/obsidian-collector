/**
 * dsh-obsidian-collector —— Host 半边
 * ============================================================================
 * Obsidian WebArticle Collector 的宿主插件。**不含任何通信/传输职责**：
 * 它只负责
 *
 *   1. 声明条目设置 schema（`Config`），并读取 profile patch 里本条目实际的 `config`
 *   2. 把「DSH runtime 设置」与「Obsidian 规则源 99_obsConfig」装配成
 *      `config/obsidian.json`（唯一 Runtime Assembler）
 *   3. 把工作区/库/账本/规则源位置注册进 shellEnv，供收藏会话里的 bash 直接使用
 *
 * 明确的非职责（由别的组件承担）
 * ------------------------------
 *   · 消息入口（各通信渠道）→ 各自的入口插件/预设（本插件不感知任何渠道）
 *   · 会话路由与委派 → IM Personal Dispatcher（`personal-dispatcher` 预设）
 *   · 采集业务逻辑 → Collector Skills + Pipeline 脚本
 *
 * 生命周期纪律：`apply()` 里只做**不会抛出**的注册；任何失败降级为日志。
 *
 * DSH 0.1.7 适配（2026-09-24）
 * --------------------------
 *   0.1.7 移除了 `ctx.settings.register()`：设置改由「插件条目自己的 `Config` +
 *   profile patch 里的 `config`」承载，运行中的插件通过 `ctx.config` 读取，
 *   实时字段（`.volatile()`）变更时 loader 发 `loader/volatile-update`。
 *   本文件据此改写；旧版行为（`applies: 'live'`，改设置即重新装配）保持不变。
 */
import fs from 'node:fs';
import path from 'node:path';
import { SETTINGS_NS, CollectorSchema } from './settings-ns.js';
import {
  dataRoot,
  materialize,
  workspaceRoot,
  collectorCwd,
  ledgerPath,
  resolveObsConfigRoot,
} from './workspace.js';

/** 插件标识（出现在宿主日志与组合树里）。 */
export const name = 'obsidian-collector';

/**
 * 插件条目 `Config`（Cordis 读取此命名导出）。
 * 设置页按条目 id `obsidian-collector` 自动发现，插件无需再注册 namespace。
 */
export const Config = CollectorSchema;

/**
 * 硬依赖：shell 环境注册。
 *
 * `shellEnv` 是宿主 composition 的受限服务 —— 未在 `inject` 中声明就读会抛
 * `cannot get property "shellEnv" without inject`（会打挂整棵插件树）。
 *
 * 0.1.7 起不再注入 `settings`：settings 服务仍在，但只用于设置页的表单编排，
 * 插件读自己的 `ctx.config` 即可（见文件头「DSH 0.1.7 适配」）。
 */
export const inject = ['shellEnv'];

/**
 * 单例守卫（进程级）。
 *
 * 本包是**双面包**（`dsh.bundle` + `dsh.client`）：DSH 会为客户端半边派生第二个
 * 装载入口并落回本文件的 `main`，于是 `apply()` 可能在同一进程里被调用两次；
 * 第二次会撞上「settings namespace 已注册」并把插件树打挂。因此只允许一次真正的 apply。
 */
let applied = false;

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx - 插件 Context。
 * @param {object} [config] - 本条目已解析的配置（volatile 字段是引用对象）。
 */
export function apply(ctx, config) {
  const log = (event, extra) => {
    const line = `[obsidian-collector] ${JSON.stringify({ t: new Date().toISOString(), ev: event, ...(extra || {}) })}`;
    if (String(event).includes('failed') || String(event).includes('error')) console.error(line);
    else console.log(line);
  };

  if (applied) {
    log('apply.skipped', { reason: '同一进程内已 apply 过（双面包派生的第二个装载入口）' });
    return;
  }
  applied = true;

  try {
    applyOnce(ctx, config, log);
  } catch (error) {
    applied = false;
    log('apply.error', {
      message: String((error && error.message) || error),
      stack: String((error && error.stack) || '').split('\n').slice(0, 6).join(' | '),
    });
    throw error;
  }
}

/**
 * 真正的装配逻辑，只允许执行一次。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - 插件 Context。
 * @param {object} [config] - 本条目已解析的配置。
 * @param {(event: string, extra?: object) => void} log - 结构化日志。
 */
function applyOnce(ctx, config, log) {
  // ── 0. 运行时目录 ─────────────────────────────────────────────────────────
  try {
    fs.mkdirSync(path.join(dataRoot(), 'logs'), { recursive: true });
  } catch (error) {
    log('dirs.failed', { message: String((error && error.message) || error) });
  }

  // ── 1. 读取本条目设置（0.1.7：就是 apply 的第二个参数）──────────────────────
  // volatile 字段在运行时是「引用对象」（cosmokit 的 volatile ref），每次读快照都要走
  // `.get()`：loader 在实时更新时原地改写这些 ref，因此闭包里捕获的 config 始终是活的。
  // 这与 @deepseek-ai/dsh-llm-deepseek 的 `plainOptions(config)` 同一模式。
  // 本 schema 只有顶层字段标了 volatile，因此浅层解包足够。
  const unwrapVolatile = (value) => {
    if (value && typeof value === 'object' && typeof value.get === 'function') {
      try {
        return value.get();
      } catch {
        return value;
      }
    }
    return value;
  };

  const readSettings = () => {
    try {
      if (!config || typeof config !== 'object') return {};
      const out = {};
      for (const [key, value] of Object.entries(config)) out[key] = unwrapVolatile(value);
      return out;
    } catch (error) {
      log('settings.read.failed', { message: String((error && error.message) || error) });
      return {};
    }
  };

  // ── 2. 装配运行投影（DSH Settings + 99_obsConfig → config/obsidian.json）──
  /** 最近一次装配的路径集合；永远指向一个可用对象。 */
  let paths = {
    workspace: '',
    vaultRoot: '',
    obsConfigRoot: '',
    inbox: '',
    ledgerFile: '',
    collectorCwd: '',
    contentRules: { ok: false, generated: false, topFolder: '', error: 'not-materialized' },
  };

  const refreshPaths = (settings) => {
    try {
      paths = materialize(settings, { log });
    } catch (error) {
      log('workspace.materialize.failed', { message: String((error && error.message) || error) });
      const fallbackWorkspace = workspaceRoot(settings);
      paths = {
        workspace: fallbackWorkspace,
        vaultRoot: String((settings && settings.vaultRoot) || ''),
        obsConfigRoot: resolveObsConfigRoot(settings),
        inbox: '',
        ledgerFile: ledgerPath(settings, fallbackWorkspace),
        collectorCwd: collectorCwd(settings),
        contentRules: { ok: false, generated: false, topFolder: '', error: String((error && error.message) || error) },
      };
    }
    log('workspace.ready', {
      workspace: paths.workspace,
      vault: paths.vaultRoot,
      obsConfigRoot: paths.obsConfigRoot,
      inbox: paths.inbox,
      ledger: paths.ledgerFile,
      collectorCwd: paths.collectorCwd,
      contractRoot: paths.contentRules && paths.contentRules.rulesDir,
      // 内容规则是否成功装配：generated=false 表示**保留上一份配置**（规则源不可用）
      contentRules: paths.contentRules
        ? {
          ok: paths.contentRules.ok,
          generated: paths.contentRules.generated,
          topFolder: paths.contentRules.topFolder,
          error: paths.contentRules.error,
        }
        : null,
      templateSync: paths.template || null,
    });
    return paths;
  };

  refreshPaths(readSettings());

  // 本插件自带客户端设置节（client/client.js 注册 `settings.section`），
  // 因此关闭 settings 服务为它自动生成的表单，避免同一个条目出现两份 UI。
  // 与 @deepseek-ai/dsh-llm-deepseek 的用法一致。
  try {
    ctx.inject(['settings'], (child) => {
      child.effect(() => child.settings.configure({ auto: false }, ctx.fiber));
    });
  } catch (error) {
    log('settings.configure.failed', { message: String((error && error.message) || error) });
  }

  // ── 3. shell 环境变量（收藏会话里的 bash 直接可用）────────────────────────
  // 契约（`BashEnvContributor`）：{ name, variables, resolve(execution) => {KEY: string} }
  try {
    ctx.shellEnv.register({
      name: 'obsidian-collector',
      variables: {
        DSH_OBS_COLLECTOR_WS: { description: 'Collector runtime 工作区根（脚本以 OBS_WS_ROOT 使用）' },
        DSH_OBS_COLLECTOR_VAULT: { description: 'Obsidian Vault 根（定位字段，年/月由脚本拼接）' },
        DSH_OBS_COLLECTOR_LEDGER: { description: 'Collector 去重账本（processed-urls.jsonl）' },
        DSH_OBS_COLLECTOR_CONFIG_ROOT: { description: 'Obsidian 规则源目录（99_obsConfig）' },
      },
      resolve: () => ({
        DSH_OBS_COLLECTOR_WS: paths.workspace || '',
        DSH_OBS_COLLECTOR_VAULT: paths.vaultRoot || '',
        DSH_OBS_COLLECTOR_LEDGER: paths.ledgerFile || '',
        DSH_OBS_COLLECTOR_CONFIG_ROOT: paths.obsConfigRoot || '',
      }),
    });
  } catch (error) {
    log('shellEnv.register.failed', { message: String((error && error.message) || error) });
  }

  // ── 4. 订阅设置变更：任何一次提交都可能改了库/规则源/运行参数 → 重新装配 ──
  // 0.1.7：设置页写入 profile patch 后，loader 原地更新 ctx.config 并发
  // `loader/volatile-update`（只投递给本插件自己的 fiber）。
  try {
    ctx.on('loader/volatile-update', () => {
      log('settings.changed');
      try {
        refreshPaths(readSettings());
      } catch (error) {
        log('settings.reconcile.failed', { message: String((error && error.message) || error) });
      }
    });
  } catch (error) {
    log('watch.failed', { message: String((error && error.message) || error) });
  }

  // ── 5. 生命周期：清理函数必须同步 ─────────────────────────────────────────
  ctx.effect(() => () => {
    // 复位进程级单例守卫：live reload 会 dispose 再 apply，但模块实例仍在缓存里
    applied = false;
  }, 'obsidian-collector: dispose');

  log('applied', {
    settingsNs: SETTINGS_NS,
    dataRoot: dataRoot(),
    workspace: paths.workspace,
    vault: paths.vaultRoot,
    obsConfigRoot: paths.obsConfigRoot,
    collectorCwd: paths.collectorCwd,
    contentRulesGenerated: !!(paths.contentRules && paths.contentRules.generated),
  });
}
