# skills/ — Obsidian Collector 三 Skill 索引

| Skill ID | 显示名 | 目录 | 阶段 | 输入 → 输出 | 主要实现（scripts/） |
|---|---|---|---|---|---|
| **obsidian-collector-acquire** | Obsidian Collector Acquire | `obsidian-collector-acquire/SKILL.md` | ACQUIRE | URL → Content Package | convert/（微信图文 / **微信分享页（图片消息·文字消息）** / 小红书 / 今日头条 / convert_url） |
| **obsidian-collector-format** | Obsidian Collector Format | `obsidian-collector-format/SKILL.md` | FORMAT | Content Package → Note Package（schema 由规则源派生） | format/format_note.py |
| **obsidian-collector-store** | Obsidian Collector Store | `obsidian-collector-store/SKILL.md` | STORE | Note Package → Stored Asset（verify/去重/原子/记账/清理） | verify/ + manage/store.py |

- 每个 SKILL.md 自含：定位与边界 / 契约 / 步骤 / 判定退出 / 自检清单。
- **两层配置**：Skill 不持有内容规则。
  - 运行参数（workspace / inbox / ledger / python / markitdown / 超时…）→ DSH Plugin Settings（namespace `obsidian-collector`）。
  - 内容规则（正式存储根 / 目录层级 / 命名 / frontmatter / 附件）→ Obsidian 规则源 `<obsConfigRoot>`（默认 `<vaultRoot>/99_obsConfig`），由 `rule_parser` 解析、由 Runtime Assembler 装配进 `config/obsidian.json`。
  - 因此 Skill 只描述「调用哪个脚本、成功标记是什么、边界在哪」，落点一律引用运行配置。
- 层关系：Collector Agent（Preset `obsidian-webarticle-collector`）→ Skill（本目录）→ Script（确定性执行层）。
- Rule Maintenance（`scripts/rule_parser.py` + `scripts/manage/rule_update.py`）**不在收藏主链路上**，不构成 Skill / Agent。
