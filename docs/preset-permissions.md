# 收藏 Preset 的权限自持（P0.5）

> 适用范围：`obsidian-webarticle-collector` Agent 预设。
> 实施依据：`Personal-Dispatcher-Permission-Model-v0.1.md`（DSH 0.1.5-rc.1 源码核验）。

## 1. 问题

收藏链（`acquire` → `obsidian-format` → `obsidian-store`）最终要把笔记原子写入
真实 Obsidian Vault。而 Vault 位于**会话工作区之外**：

- DSH 的 `workspace-write` 边界就是**会话 cwd**（`dsh-sandbox-policy` 的 `resolve()`：
  `workspaceRoot = session.header.cwd`），且 DSH 没有"额外可写根"配置；
- 收藏会话的 cwd 是插件 Runtime 工作区（`<runtime-root>`，例如
  `$DSH_HOME/runtimes/obsidian-collector`），而 Vault 是 `<vault-root>`
  （例如 `$DSH_HOME/../<vault>`）—— 两者都在会话 cwd 的边界之外。

因此收藏会话必须运行在更宽的档位上，否则 `store` 阶段会被沙箱拒绝，或在
`approval: ask` 下弹出人工审批（**这正是历史会话 `pd-collector-main` 里那次
`allowed-once` 审批的真实原因**）。

在 P0.5 之前，这个档位由 obsidian-collector 的 `lib/session-router.js`
（`applyCollectorPermissions()`）在**会话创建之后**用代码写进去 —— 也就是说
权限知识寄生在"谁创建会话"上。任何**别的**调用方（例如未来的 Personal
Dispatcher）自建会话时都拿不到它，只能自己再复制一遍这个知识。

## 2. 做法

把权限声明变成**预设的静态组成部分**：预设目录里多一个极小模块，由
`agent.cordis.yml` 以相对说明符挂载。

```
obsidian-webarticle-collector Preset
        │  agent.cordis.yml
        ▼
- id: collector-permissions
  name: './collector-permissions.mjs'     ← 相对说明符，随预设目录分发
        │
        │  该 Preset 的 Agent 被创建/恢复 → agent/created
        ▼
permissionPresets.set(agent.session, 'danger-full-access')
        │
        ▼
permission/preset=danger-full-access · sandbox/mode=danger-full-access · approval/policy=never
        │
        ▼
Skills / Tools 在该边界内执行 → 无人值守
```

实现文件：`bundle/agent/collector-permissions.mjs`（零 import，约 70 行）。

## 3. 为什么是安全的

| 性质 | 机制 |
|---|---|
| **只影响本 Preset 的 Agent** | `agent/created` 按作用域过滤分发（`dsh-scope` `scopeTarget`）：监听者必须与被派发的会话 key 同源或是它的**祖先**。本行注册在预设的 standing composition 里，因此只覆盖"由本 Preset 组合出来的 Agent"。代码刻意**不**使用 `{ global: true }`。 |
| **不新增权限档位** | 只能 `set(session, name)`，`name` 必须存在于**部署**的 `permission.presets` 表（`danger-full-access` 是 dsh-base 的默认档位之一）；未知名会让 `resolve()` 抛错。 |
| **不改部署默认** | 不触碰 `DSH_PERMISSION_MODE` 与 `permission.defaultPreset`；普通会话仍走部署默认（`workspace-write` / `ask`）。 |
| **模型无法改权限** | 全仓没有任何模型侧工具调用 `setSandboxMode` / `setApprovalPolicy` / `permissionPresets.set`。模型唯一的权限动作是"一次性沙箱升级申请"，而在 `danger-full-access` 下该申请结构上不可能（`WIDER_MODES` 中没有更宽目标），在 `never` 策略下也一律确定性拒绝。 |
| **与运行内容无关** | 不读模型输出、不读用户消息、不读 Skill —— 只依赖"Agent 被创建"这一事实。 |
| **幂等** | `permissionPresets.set()` 在档位已相同时不追加任何事件（`apply()` 先比 `current(session) !== name`，两个旋钮也只在不同时才写），因此重复创建/恢复不会污染会话日志。 |
| **失败不致命** | `set()` 抛错只记日志，不会把预设装载或收藏链打挂。 |

### 已知的信任边界（诚实记录）

预设是一个 Cordis 组合，与 shell 同级信任。**技术上**一个预设行可以声明
`inject: ['sessions']` 并去改别的会话 —— DSH 没有机制禁止这种越界。本模块的
"只作用于自己的 Agent"是**编码纪律 + 作用域过滤**共同保证的，不是沙箱强制的。
因此修改本文件必须走代码审查。

## 4. 与既有权限逻辑的关系（P0.5 阶段刻意保留）

`lib/session-router.js` 的 `applyCollectorPermissions()` **本阶段不删除**：

- 它调用的是同一个 `permissionPresets.set(session, 'danger-full-access')`，
  在预设已应用之后是**幂等空操作**（不会产生第二批事件）；
- 保留它是为了在 Preset 侧出问题时，原企微入口仍有第二道保险；
- 待 Personal Dispatcher 稳定后再单独决定是否删除。

**两处叠加不会污染会话日志** —— 依据是 `apply()` 的条件写入（见上表"幂等"）。

## 5. 分发与重装

`install/install.sh` 第 3 步会把模块与组合文件一起落位到
`${DSH_HOME}/.agent-presets/obsidian-webarticle-collector/`，并校验：

```
agent.cordis.yml          （sed 替换 @@PLUGIN_ROOT@@）
collector-permissions.mjs （新增：权限自持模块）
```

两者缺一不可：缺组合行则模块不被挂载，缺模块则组合装载失败。脚本对两者都做了
`die` 校验，因此重装/升级不会静默丢失权限能力。

## 6. 生效时机

预设文件是**每次 Agent 创建时**读取的（discovery 每次重新扫描根目录），因此：

- 修改预设文件后，**此后新建/恢复的 Agent** 立即生效，无需重启 DSH；
- 已经存在的会话：其权限事件已写入会话日志，冷重建时按日志折叠 —— 行为不变。

## 7. 回滚

```bash
# 1) 从预设目录移除模块与那一行（或恢复备份）
rm -f  "$DSH_HOME/.agent-presets/obsidian-webarticle-collector/collector-permissions.mjs"
# 2) 用未含该行的组合文件覆盖回去
#    （安装脚本会重新生成；或在 agent.cordis.yml 里删除 collector-permissions 行）
```

回滚后行为退回 P0.5 之前：权限只由 `applyCollectorPermissions()` 提供，
原企微入口不受影响。

## 8. 未覆盖 / 待后续

- **Skill 级权限**：DSH 0.1.5-rc.1 不存在该机制（`dsh-skill*` / `dsh-tool-skill`
  类型里无任何 sandbox/permission 字段）。本方案按"Preset 定义上限、Skills/Tools
  在其中执行"处理，不自造。
- **按 Preset 的审批策略声明**：DSH 只有会话级与部署级；本方案通过
  `danger-full-access` 档位（其定义即 `approval: never`）一次性获得两者。
