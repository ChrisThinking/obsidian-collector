# Obsidian Collector · 配置架构（两层，硬性）

> 本文是 `dsh-obsidian-collector` 的配置契约。**任何修改都必须遵守这里的边界**。

## 1. 两个事实源 + 一个运行投影

```
        DSH Plugin Settings                        99_obsConfig
   （namespace: obsidian-collector）          （Obsidian 内容规则事实源）
        │   "Collector 怎么运行"                    │   "内容进库后长什么样、放哪"
        │                                          │
        │                                    rule_parser.py（只读解析）
        │                                          │
        └──────────────┬───────────────────────────┘
                       ▼
        materialize()  —— **唯一 Runtime Assembler / 唯一写入者**
                       ▼
             <runtime>/config/obsidian.json      ← DERIVED RUNTIME CONFIG
                       ▼
              Collector Pipeline（acquire → format → store）
```

- **不是**三层配置，**不是**两份相同字段。两层职责正交，共同构成 Effective Collector Configuration。
- `config/obsidian.json` **不是事实源**：可以删除，重新 materialize 即可完整重建；禁止人工维护。

## 2. A. DSH Plugin Settings（`obsidian-collector`）

只放"运行机制"：

| 分组 | 字段 | 说明 |
|---|---|---|
| 定位 | `vaultRoot` | Obsidian Vault 根（绝对路径） |
| 定位 | `obsConfigRoot` | 规则源目录；**留空 = `<vaultRoot>/99_obsConfig`** |
| 运行路径 | `workspaceRoot` | runtime 工作区；留空 = `${DSH_HOME}/workspaces/obsidian-collector-runtime` |
| 运行路径 | `collectorCwd` | 收藏会话 cwd；留空 = 同 `workspaceRoot` |
| 运行路径 | `inboxDir` | 媒体收件目录；支持 `{top}` / `{vault}` / `{workspace}` |
| 运行路径 | `ledgerFile` | 去重账本；留空 = `<workspaceRoot>/logs/state/processed-urls.jsonl` |
| 运行机制 | `conflictSuffix` | 同名冲突 `-2/-3` 递增（DSH 机制，不是 Obsidian 内容规则） |
| 流水线 | `pipeline.markitdownCli` / `pythonBin` / `bs4Dir` | 外部工具 |
| 流水线 | `pipeline.convertTimeoutSec` / `pipelineTimeoutSec` / `mediaMaxMb` | 超时与媒体上限 |

**刻意没有**（V2 之前误置于此，已删除）：`store.topFolder`、`store.folderPattern`、`store.assetsDir`
—— 它们是内容规则，唯一事实源是 `99_obsConfig`。

设置入口：DSH Web → 设置 → **Obsidian Collector**（`client/client.js`）。

## 3. B. Obsidian 规则源（`99_obsConfig`）

默认位置 `<vaultRoot>/99_obsConfig`（可用 `obsConfigRoot` 覆盖）。当前文件：

| 文件 | 负责 |
|---|---|
| `webArticle同步配置规范.md` | 正式存储根（§3.1 声明）、目录层级（§3.2 年/月）、平台是否成目录（§3.3）、单篇资料组织方式（§4 原子包 / `assets/` / `source_page.html`）、文件命名（§5）、Frontmatter（§6）、时间与路径语义（§8）、标签（§9） |
| `Templates/WebArticle.md` | **Frontmatter schema 唯一事实源**（字段、默认值、运行期字段） |
| `Templates/Knowledge.md` / `Templates/Source.md` | 其它资料类型模板（Collector 不产出） |
| `README.md` | 目录说明 |

解析方式：`pipeline/scripts/rule_parser.py`（Rule Maintenance，只读、**不在收藏主链路上**）：

```bash
python3 scripts/rule_parser.py --json --rules-dir <obsConfigRoot>   # 单个 JSON 信封到 stdout
```

## 4. 字段归属（谁写进运行投影）

| `config/obsidian.json` 字段 | 来源 | 归属 |
|---|---|---|
| `vault.vault_root` / `vault.obs_config_root` | DSH Settings | locator |
| `store.top_folder` / `folder_pattern` / `year_field` / `month_field` / `platform_dir` | 规则源 §3 | **Obsidian** |
| `store.assets_dir` / `package` / `source_page` | 规则源 §4 | **Obsidian** |
| `store.naming.*` | 规则源 §5 | **Obsidian** |
| `store.conflict_suffix` | DSH Settings | DSH（执行机制） |
| `store.platform_map` | 装配器常量 | Collector 运行标注（域名→平台标签；规则源未定义该映射） |
| `frontmatter.schema` / `required` | 规则源 `Templates/WebArticle.md` | **Obsidian** |
| `config/pipeline.json`（转换器路由 / 超时） | DSH Settings + 装配器常量 | DSH（运行机制） |
| `config/runtime.json`（工具路径） | DSH Settings | DSH |

**同一业务字段不得在两侧各有一份**。新增字段前先问：*"Collector 怎么运行"* → DSH；*"内容进库后是什么样/放哪"* → 规则源。

## 5. 写入者纪律

- `config/obsidian.json` 的**唯一生产写入者**是插件 `materialize()`（`lib/workspace.js`）。
- `scripts/manage/rule_update.py` **默认不再写它**；只为显式维护保留 `--emit-config` 逃生门（与生产互斥，不得用于日常运行）。
- 规则源不可用（Vault 未挂载 / 规则文件损坏 / 缺声明）时：**保留上一份有效配置**，只记日志，绝不写半份配置。
- 工作区 `templates/文章模板.md` 是规则源模板的**派生副本**（materialize 复制），不是第二事实源。

## 6. 环境变量（注册给收藏会话的 bash）

| 变量 | 含义 |
|---|---|
| `DSH_OBS_COLLECTOR_WS` | runtime 工作区（脚本以 `OBS_WS_ROOT` 使用） |
| `DSH_OBS_COLLECTOR_VAULT` | Vault 根（定位） |
| `DSH_OBS_COLLECTOR_LEDGER` | 去重账本文件 |
| `DSH_OBS_COLLECTOR_CONFIG_ROOT` | 规则源目录（`99_obsConfig`） |

脚本自身也支持 `OBS_WS_ROOT` / `OBS_VAULT_ROOT` / `OBS_LEDGER_FILE` / `OBS_RULES_DIR` 显式覆盖。

## 7. 常见操作

```bash
# 改运行参数（工作区/超时/工具路径）→ DSH 设置页，或直接改 settings 文档后热重载
# 改内容规则（存储根/层级/命名/frontmatter）→ 改 99_obsConfig 下的规范与模板
# 校验规则源
python3 <runtime>/scripts/rule_parser.py --json --rules-dir <vault>/99_obsConfig | python3 -m json.tool | head -40
# 重建运行投影（删除后由 materialize 重新装配）
rm <runtime>/config/obsidian.json     # 改动一次设置（或重启 DSH）即重建
```
