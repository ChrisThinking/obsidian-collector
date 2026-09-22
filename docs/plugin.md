# dsh-obsidian-collector — 插件实现与运维

> 收藏能力的**独立插件**：把"收藏请求 + URL"变成 Obsidian WebArticle 资产。
> 它**不感知任何通信渠道**（个人微信 / 企业微信 / 飞书…都由各自的入口转发过来）。
>
> 配置边界见 `docs/configuration.md`（两层配置，硬性）；权限见 `docs/preset-permissions.md`。

## 1. 它是什么

```
调用方（如 IM Personal Dispatcher 的 collect 路由 / 任意 Agent 会话）
   │  收藏请求 + URL
   ▼
Preset: obsidian-webarticle-collector（Agent：Obsidian WebArticle Collector）
   │
   ├─ Skill: obsidian-collector-acquire   → scripts/convert/*        → Content Package
   ├─ Skill: obsidian-collector-format    → scripts/format/*         → Note Package
   └─ Skill: obsidian-collector-store     → scripts/verify|manage/*  → Stored Asset + ledger
   │
   ▼
<vault>/<正式存储根>/<年>/<月>/<name>/   ← 由 99_obsConfig 的规则决定
```

## 2. 安装

```bash
bash install/install.sh          # 登记 profile bundle + 安装预设 + 建运行时目录
bash install/uninstall.sh        # 卸载（不动 runtime 工作区与账本）
bash install/verify.sh           # 发布前自检（语法 / 隐私 / 脚本健壮性 / 测试）
```

安装后重启 DSH：

```bash
launchctl kickstart -k gui/$(id -u)/ai.deepseek.dsh.web
```

## 3. 运行时位置

| 路径 | 内容 |
|---|---|
| `${DSH_HOME}/workspaces/obsidian-collector` | **插件源码**（只读模板源；`pipeline/**` 是脚本事实源） |
| `${DSH_HOME}/workspaces/obsidian-collector-runtime` | **runtime 工作区**（`config/`、`scripts/`、`staging/`、`logs/`、账本） |
| `${DSH_HOME}/obsidian-collector/` | 插件数据目录（`pylibs/`、`logs/`） |
| `${DSH_HOME}/.agent-presets/obsidian-webarticle-collector/` | 收藏 Agent 预设（含 `collector-permissions.mjs`） |
| `${DSH_HOME}/settings.yaml` → `obsidian-collector:` 段 | DSH 运行配置事实源 |
| `<vaultRoot>/99_obsConfig/` | Obsidian 内容规则事实源 |
| `<runtime>/config/obsidian.json` | **派生的**运行投影（可删除重建） |

源码与 runtime **分离**：materialize 把 `pipeline/{scripts,templates,rule_src}` 同步进 runtime（新增/覆盖/清理），
`config/` 与 `logs/`、`staging/` 永远是派生物或用户数据。

## 4. 依赖矩阵

| 能力 | 依赖 |
|---|---|
| 微信图文 / 微信分享页 / 小红书 / 今日头条 | 纯标准库（`python3`） |
| 通用网页 | `markitdown` CLI（`uv tool install "markitdown[all]"`） |
| 规则解析（`rule_parser.py`） | 纯标准库 |
| Frontmatter / 入库 / 校验 | 纯标准库 |
| 媒体下载（由入口插件负责） | 入口侧 |

## 5. 排障

```bash
# 1) 插件有没有加载（应有 applied 一行）
grep -a "\[obsidian-collector\]" ~/Library/Logs/dsh/launchd-stdout.log | tail -5

# 2) 装配是否成功（contentRules.generated=true 才代表规则源可用）
grep -a "workspace.ready" ~/Library/Logs/dsh/launchd-stdout.log | tail -1

# 3) 规则源是否可解析
python3 <runtime>/scripts/rule_parser.py --json --rules-dir <vault>/99_obsConfig | head -c 400

# 4) 手动复现一条收藏（不开任何入口）
cd <runtime> && python3 scripts/convert/convert_url.py "https://example.com" \
  && python3 scripts/format/format_note.py <converted包> \
  && python3 scripts/manage/store.py <formatted包> --run-id manual-1
```

常见症状：

| 症状 | 原因 | 处理 |
|---|---|---|
| 日志出现 `rules.unavailable` | `vaultRoot`/`obsConfigRoot` 指向的规则源缺失或不可读 | 修正定位字段；确认 99_obsConfig 已挂载 |
| 出现 `rules.content.invalid` | 规范里没有「正式存储根目录」声明，或存在互相冲突的声明 | 修 `webArticle同步配置规范.md` §3 |
| 入库落到错误目录 | 规则源被改成了别的存储根 | 看 `<runtime>/config/obsidian.json → store.top_folder` |
| 收藏会话无技能 | 预设 `customSkillDirs` 未指向本包 `pipeline/skills` | 重跑 `install/install.sh` 并重启 |

## 6. 边界（明确的非职责）

- 不做消息接收 / 长连接 / 回调 / 签名校验（入口插件负责）。
- 不做会话路由与委派（IM Personal Dispatcher 负责）。
- 不编辑、不复制 Obsidian 内容规则（唯一事实源是 `99_obsConfig`）。
- 不把 `config/obsidian.json` 当配置事实源（它是可重建的运行投影）。
