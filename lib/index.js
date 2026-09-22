/**
 * dsh-obsidian-collector —— Host 半边
 * ============================================================================
 * Obsidian WebArticle Collector 的宿主插件。**不含任何通信/传输职责**：
 * 它只负责
 *
 *   1. 注册设置 namespace `obsidian-collector`（DSH Plugin Settings）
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
 * 硬依赖：设置读写与 shell 环境注册。
 *
 * `shellEnv` 是宿主 composition 的受限服务 —— 未在 `inject` 中声明就读会抛
 * `cannot get property "shellEnv" without inject`（会打挂整棵插件树）。
 */
export const inject = ['settings', 'shellEnv'];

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
 */
export function apply(ctx) {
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
    applyOnce(ctx, log);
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
 * @param {(event: string, extra?: object) => void} log - 结构化日志。
 */
function applyOnce(ctx, log) {
  // ── 0. 运行时目录 ─────────────────────────────────────────────────────────
  try {
    fs.mkdirSync(path.join(dataRoot(), 'logs'), { recursive: true });
  } catch (error) {
    log('dirs.failed', { message: String((error && error.message) || error) });
  }

  // ── 1. 注册设置 namespace（不允许抛错打挂宿主）────────────────────────────
  let scope;
  try {
    scope = ctx.settings.register(SETTINGS_NS, CollectorSchema, { applies: 'live' });
  } catch (error) {
    const message = String((error && error.message) || error);
    if (!message.includes('already registered')) throw error;
    log('settings.already-registered', { message, note: '复用已注册的 scope，跳过重复注册' });
    scope = {
      get: () => ctx.settings.get(SETTINGS_NS),
      watch: () => () => {},
      update: (patch) => ctx.settings.update(SETTINGS_NS, patch),
      replace: (section) => ctx.settings.replace(SETTINGS_NS, section),
    };
  }

  const readSettings = () => {
    try {
      const value = scope.get();
      return value && typeof value === 'object' ? value : {};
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
  try {
    ctx.effect(() => scope.watch(() => {
      log('settings.changed');
      try {
        refreshPaths(readSettings());
      } catch (error) {
        log('settings.reconcile.failed', { message: String((error && error.message) || error) });
      }
    }), 'obsidian-collector: settings re-assemble');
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
