# dsh-obsidian-collector

> **Obsidian WebArticle Collector** —— 一个不感知通信渠道的收藏插件：把"收藏请求 + URL"
> 变成结构化、本地优先的 Obsidian WebArticle 资产。

```
URL / 分享内容
   ↓  obsidian-collector-acquire
Content Package（staging/converted/<平台>/<包>）
   ↓  obsidian-collector-format
Note Package（staging/formatted/<平台>/<run>/<name>）
   ↓  obsidian-collector-store（VERIFY → DEDUP → TARGET → ATOMIC COMMIT → LEDGER → CLEANUP）
Obsidian Vault：<正式存储根>/<年>/<月>/<name>/
```

## 两层配置（硬性）

| 层 | 事实源 | 管什么 |
|---|---|---|
| DSH Plugin Settings | `settings.yaml → obsidian-collector`（DSH Web → 设置 → Obsidian Collector） | **怎么运行**：Vault/规则源定位、runtime 工作区、收件目录、账本、python/markitdown/超时/媒体上限、同名冲突 |
| Obsidian 规则源 | `<vaultRoot>/99_obsConfig`（默认） | **内容进库后长什么样、放哪**：正式存储根、目录层级、命名、frontmatter、附件 |

两者正交，共同装配出**唯一运行投影** `<runtime>/config/obsidian.json`（派生物，可删除重建；禁止人工维护）。
详见 [`docs/configuration.md`](docs/configuration.md)。

## 组成

| 组件 | 名称 |
|---|---|
| Plugin（package / plugin id） | `dsh-obsidian-collector` / `obsidian-collector` |
| Settings namespace | `obsidian-collector` |
| Agent Preset | `obsidian-webarticle-collector`（显示名 *Obsidian WebArticle Collector*） |
| Skills | `obsidian-collector-acquire` · `obsidian-collector-format` · `obsidian-collector-store` |
| 权限自持 | `bundle/agent/collector-permissions.mjs`（`danger-full-access`，作用域过滤） |

## 要求（Requirements）

| 项 | 说明 |
|---|---|
| DSH | 需要可加载 profile bundle 的 DSH（`dsh.bundle.patch` + `dsh.client` 元数据） |
| Node.js | ≥ 18（plugin host 半边与 Node 测试） |
| Python | ≥ 3.9（pipeline 脚本与 Python 测试） |
| MarkItDown | 可选；仅在通用网页回退路径使用（`pipeline.markitdownCli` 可留空） |
| BeautifulSoup | 可选；用于部分 HTML 解析（`pipeline.bs4Dir` 可留空） |

本仓库**不含**任何机器专属路径、凭据或运行态数据；`install/install.sh` 会自动解析 `DSH_HOME`
（优先级：显式 `$DSH_HOME` > 运行中的 dsh 进程环境 > `~/.dsh`），因此 clone 后无需知道作者机器布局。

## Source 与 Runtime

本仓库是 **Source**（插件源码 / 测试 / 文档 / 安装逻辑）。**运行时不在本仓库内**：

| 角色 | 位置 | 说明 |
|---|---|---|
| Source（本仓库） | `$DSH_HOME/workspaces/obsidian-collector` | 唯一编辑位置；由人维护 |
| Runtime | `$DSH_HOME/runtimes/obsidian-collector` | materialize 生成；含 `config/`、`scripts/`、`rule_src/`、`templates/`、`staging/`、`logs/`（含账本） |
| 安装投影 | `$DSH_HOME/.agent-presets/obsidian-webarticle-collector/` | 由 `install.sh` 生成（Host State，非事实源） |

**Source 内不得存放生产 runtime 数据**（账本、运行日志、staging、锁、物化配置、凭据、机器态）。
`.gitignore` 只排除自然开发产物，不承担架构隔离职责。

## 安装 / 卸载

```bash
bash install/install.sh      # 登记 profile bundle + 安装预设 + 建运行时目录
bash install/uninstall.sh    # 卸载（保留 runtime 工作区与账本）
bash install/verify.sh       # 发布前自检（权限/布局/路径残留/密钥/语法/测试/必需文件）
npm test                     # Node 测试 + Python 测试
```

**边界**：`uninstall.sh` 只摘除 profile 登记与预设投影，**不删除** runtime 工作区与账本；
如需清理运行时数据，请单独评估（账本属于持久运行态，删除会导致去重历史丢失）。

## 文档

- [`docs/configuration.md`](docs/configuration.md) — 两层配置架构（字段归属、写入者纪律、环境变量）
- [`docs/plugin.md`](docs/plugin.md) — 实现、运行时位置、依赖矩阵与排障
- [`docs/preset-permissions.md`](docs/preset-permissions.md) — 权限自持模型
- [`pipeline/skills/`](pipeline/skills/) — 三个 Skill 的契约（ACQUIRE / FORMAT / STORE）

## 运行时装配（materialize）

```text
DSH Plugin Settings ──┐
                      ├─→ materialize()（唯一 Runtime Config Assembler）
Obsidian 规则源 ──────┘        ↓
                    <runtime>/config/obsidian.json   （DERIVED RUNTIME CONFIG）
                               ↓
                        Collector pipeline 执行
```

- 运行投影是**派生文件**：可删除，重新装配即可重建；**禁止人工维护**。
- `materialize()` 是 `config/obsidian.json` 的**唯一生产写入者**；`rule_update.py` 默认不写它。
- 本仓库 `pipeline/config/*.json` 是**测试夹具 / bootstrap 默认值**，不是运行事实源。

## 测试

```bash
node --test tests/*.test.mjs                                   # Node（含配置架构 / 安装脚本 / 生命周期 / 边界）
python3 -m unittest discover -s pipeline/tests -t pipeline/tests  # Python（转换器 / 格式化 / 规则 / 入库）
```

测试设计原则：**不依赖真实 Vault、真实 Runtime、真实账本或用户目录** —— 全部使用临时目录与显式 fixture
（`OBS_*` 环境变量或 `tests/tmp_vault`），因此 clone 后可在任意机器直接运行。

**前置依赖（Node 测试）**：`lib/settings-ns.js` 需要 `@deepseek-ai/schemastery`（以及 `@deepseek-ai/cordis`）
来构造设置 schema。这两者是 **DSH host 提供的 peer dependency**（在 `peerDependencies` 中标为 optional）：

- 当本仓库作为 DSH 插件安装（位于 DSH 的 profile/workspace 树内）时，它们由 host 解析，**无需额外安装**；
- 独立 clone 后若要在仓库外直接跑 Node 测试，需要先让它们可解析（例如 `npm install`，或在克隆目录内
  指向 host 的 `node_modules`）。缺少它们时，依赖 schema 的 4 个测试文件会报
  `ERR_MODULE_NOT_FOUND: @deepseek-ai/schemastery`，属**前置依赖缺失**而非代码缺陷。

Python 测试（`pipeline/tests`）不依赖任何 DSH 包，可在纯净环境直接运行。

## 许可

MIT（见 `LICENSE`）。
