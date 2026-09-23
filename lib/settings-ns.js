/**
 * 设置 schema：插件条目 `obsidian-collector` 的 Cordis `Config`
 * ============================================================================
 * **DSH 0.1.7 设置模型** —— 两层配置中的「Collector 怎么运行」那一层。
 *
 * 0.1.7 起的机制（本文件据此改写）
 * --------------------------------
 *   · 设置**不再**是独立的 namespace 注册（`ctx.settings.register` 在 0.1.7 已移除）；
 *     设置就是**插件本条目在 profile patch 里的 `config`**，由 loader 按本 schema 解析；
 *   · 本模块导出的 `Config` 即该条目的 schema。Web 设置页按**条目 id**
 *     （`obsidian-collector`）自动发现它，插件不需要再做任何注册；
 *   · 标了 `.volatile()` 的字段 = 「无需重载即可实时生效」：改动时 loader 原地更新
 *     运行中插件的 `ctx.config`（不重挂插件），并发出 `loader/volatile-update` 事件。
 *     这里**所有**字段都标 volatile，等价于旧版的 `{ applies: 'live' }`。
 *
 * 硬性架构（二审定稿，不得违反）
 * ------------------------------
 *   · 本 schema 只拥有 **runtime 配置** + **两个定位字段**；
 *   · **内容规则**（正式存储根 / 目录层级 / 命名 / frontmatter / 附件）**不属于这里**，
 *     它们唯一属于 Obsidian 规则源 `<obsConfigRoot>`（默认 `<vaultRoot>/99_obsConfig`）；
 *   · 因此本 schema **刻意不包含** `store.topFolder` / `store.folderPattern` /
 *     `store.assetsDir`（V2 之前它们误置于 DSH Settings，已删除）；
 *   · `vaultRoot` 与 `obsConfigRoot` 只是**定位**：告诉 Collector 去哪儿找 Vault 与规则源，
 *     不复制任何内容规则。
 *
 * 装配关系
 * --------
 *   profile patch `config`（本文件） ─┐
 *                                    ├─→ materialize（唯一 Runtime Assembler）→ config/obsidian.json
 *   99_obsConfig → rule_parser        ┘
 *
 * 详见 `docs/configuration.md` 与最终重构报告。
 */
import z from '@deepseek-ai/schemastery';

/** 本插件的设置 namespace 键。必须以连字符小写标识符形式出现。 */
export const SETTINGS_NS = 'obsidian-collector';

/** 采集流水线运行参数（外部工具 / 超时 / 媒体上限）。 */
const PipelineSchema = z.object({
  /** markitdown CLI 绝对路径，用于通用网页转换。留空则从 PATH 自动发现。 */
  markitdownCli: z.string().default(''),
  /** Python 解释器绝对路径，留空则从 PATH 自动发现 `python3`。 */
  pythonBin: z.string().default(''),
  /**
   * Python 第三方包目录（微信图文转换器需要的 beautifulsoup4）。
   * 留空 = 插件数据目录下的 `pylibs`。
   */
  bs4Dir: z.string().default(''),
  /** 单篇转换的墙钟上限（秒），由 `scripts/convert/_common.run_guarded()` 兜底。 */
  convertTimeoutSec: z.number().default(180),
  /** 整链处理上限（秒），收藏会话回合超时；也写入 runtime 供排障参考。 */
  pipelineTimeoutSec: z.number().default(600),
  /** 单条媒体（图片/文件）最大体积（MB）。 */
  mediaMaxMb: z.number().default(50),
});

/**
 * Obsidian Collector 的运行配置。
 *
 * 注意：**这里没有内容规则**。任何"内容进入 Obsidian 后长什么样 / 放在哪里"的字段，
 * 都必须写在 Obsidian 规则源里（`99_obsConfig`），由 `rule_parser` 解析后装配。
 *
 * 每个字段都 `.volatile()`：改动直接生效，不重挂插件（旧版 `applies: 'live'` 的等价物）。
 */
export const CollectorSchema = z.object({
  /** 配置版本，便于将来迁移。 */
  version: z.number().default(1).volatile(),

  // ── 定位字段（locator，只回答"去哪儿找"）──────────────────────────────
  /** Obsidian Vault 根目录（绝对路径）。 */
  vaultRoot: z.string().default('').volatile(),
  /**
   * Obsidian 规则源目录（`99_obsConfig`）的绝对路径。
   *
   * 留空 = 默认 `<vaultRoot>/99_obsConfig`；显式填写则使用显式路径。
   * 这里只定位配置源，**不复制**其中任何内容规则。
   */
  obsConfigRoot: z.string().default('').volatile(),

  // ── runtime 路径 ─────────────────────────────────────────────────────
  /** 采集流水线运行工作区（脚本、staging、logs）；留空 = 默认 Collector runtime 工作区。 */
  workspaceRoot: z.string().default('').volatile(),
  /** 收藏会话的工作目录（cwd）；留空 = 同 `workspaceRoot`。 */
  collectorCwd: z.string().default('').volatile(),
  /**
   * 媒体收件目录（图片/文件落盘位置）。
   *
   * 留空 = `{top}/attachments`（推荐：媒体与笔记同在 Obsidian 库内）。
   * 占位符：`{top}` 收藏主目录（**取值来自 Obsidian 规则源**）· `{vault}` 库根 · `{workspace}` 工作区。
   */
  inboxDir: z.string().default('{top}/attachments').volatile(),
  /** 去重账本文件；留空 = `<workspaceRoot>/logs/state/processed-urls.jsonl`。 */
  ledgerFile: z.string().default('').volatile(),

  // ── 执行机制（DSH 侧规则，不是 Obsidian 内容规则）─────────────────────
  /** 同名冲突时自动 `-2/-3` 递增；关闭则冲突直接失败并保留整包。 */
  conflictSuffix: z.boolean().default(true).volatile(),

  /** 流水线运行参数（整体 volatile：内部一次改完即全量生效）。 */
  pipeline: PipelineSchema.default({}).volatile(),
});

/**
 * 插件条目 `obsidian-collector` 的 Cordis `Config` 导出。
 *
 * Cordis 读取插件模块的 `Config` 命名导出作为该条目的 schema —— 设置页据此生成表单，
 * loader 据此识别 volatile 字段。`CollectorSchema` 保留原名以便既有测试/文档引用。
 */
export const Config = CollectorSchema;


/** 现存字段的行内默认（供测试/迁移对齐）。 */
export function baseLayer(overrides = {}) {
  const base = {};
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined && value !== null && value !== '') base[key] = value;
  }
  return base;
}
