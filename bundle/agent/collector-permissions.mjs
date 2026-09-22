/**
 * obsidian-collector —— 权限自持（Preset 自带行）
 * ============================================================================
 * 本文件随 obsidian-webarticle-collector Preset 一起分发，由 `agent.cordis.yml` 以
 * 相对说明符 `./collector-permissions.mjs` 挂载（预设行的相对路径按预设目录解析）。
 *
 * 职责**只有一个**：当加入**本 Preset** 的 Agent 被创建或恢复时，把这个 Agent
 * 的 Session 设为宿主已有的权限档位 `danger-full-access`
 * （= sandbox: danger-full-access + approval: never）。
 *
 * 为什么需要它
 * ------------
 * 收藏链（obsidian-collector-acquire → -format → -store）要把笔记写进真实 Obsidian Vault，而 Vault
 * 在会话工作区之外：DSH 的 `workspace-write` 边界就是**会话 cwd**
 * （dsh-sandbox-policy `resolve()`），且没有"额外可写根"配置。因此这个会话必须
 * 运行在更宽的档位上。权限声明属于**本 Preset 的静态可信配置** —— 不属于
 * Dispatcher、不属于路由表、不属于模型、不属于 Skill。
 *
 * 作用域纪律（为什么只影响自己的 Agent）
 * ------------------------------------
 * `agent/created` 按**作用域过滤**分发（dsh-scope `scopeTarget`）：监听者必须与
 * 被派发的会话 key 同源或是它的**祖先**。本行注册在预设的 standing composition
 * 里，因此只会收到"由本 Preset 组合出来的 Agent"的事件，天然覆盖不到其它
 * Preset / 其它会话。这里刻意**不**使用 `{ global: true }`。
 *
 * 刻意不做的六件事
 * ----------------
 *  1. 不新增权限档位（只能从部署 `permission.presets` 表里**选名**）；
 *  2. 不改部署默认权限（`DSH_PERMISSION_MODE` / `permission.defaultPreset`）；
 *  3. 不碰任何其它 Session / Agent；
 *  4. 不读模型输出、不读用户消息、不读 Skill —— 与运行内容完全无关；
 *  5. 不给 Dispatcher / 调用方提权（提权只落在本 Preset 自己的会话上）；
 *  6. 不在运行时申请更高权限（DSH 的 `never` 策略下这类申请一律被拒）。
 *
 * 幂等性
 * ------
 * `permissionPresets.set()` 在档位已相同时不追加任何事件
 * （dsh-permission-presets `apply()`：`current(session) !== name` 才 append，
 * 两个旋钮也只在值不同时才写）。因此重复创建/恢复不会污染会话日志。
 *
 * 为什么零 import
 * ---------------
 * 预设行的相对说明符由 Loader 相对**预设目录**（`$DSH_HOME/.agent-presets/<id>/`）
 * 解析，Node 的 `node_modules` 上溯在那里查不到宿主包。保持零 import 是让本文件
 * 与安装位置无关的唯一稳妥做法。
 */

/** 稳定插件名（出现在宿主日志与组合树里）。 */
export const name = 'obsidian-collector-permissions';

/** 硬依赖：宿主平面的权限档位服务。dsh-base 组合必然挂载 `permission`。 */
export const inject = ['permissionPresets'];

/** 本 Preset 的 Agent 应当运行的权限档位（部署档位表里的名字，不新建档位）。 */
const COLLECTOR_PERMISSION_PRESET = 'danger-full-access';

/**
 * 与本插件其它半边一致的日志形态：走 console，便于在 launchd 日志里排障。
 * @param {string} event - 事件名。
 * @param {object} [extra] - 附加字段。
 */
function log(event, extra) {
  const line = `[obsidian-collector] ${JSON.stringify({
    t: new Date().toISOString(),
    ev: event,
    ...(extra || {}),
  })}`;
  if (String(event).includes('failed')) console.error(line);
  else console.log(line);
}

/**
 * 挂载本 Preset 的权限自持行为。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - 预设 standing composition 的 Context。
 */
export function apply(ctx) {
  ctx.on('agent/created', (payload) => {
    const session = payload && payload.agent && payload.agent.session;
    if (!session) {
      log('permissions.skipped', { reason: 'agent 没有 live session' });
      return;
    }
    try {
      ctx.permissionPresets.set(session, COLLECTOR_PERMISSION_PRESET);
      log('permissions.applied', {
        sessionId: session.id,
        preset: COLLECTOR_PERMISSION_PRESET,
      });
    } catch (error) {
      // 绝不把预设装载或收藏链打挂：只记录，让缺少权限的会话以既有方式失败。
      log('permissions.failed', {
        sessionId: session.id,
        message: String((error && error.message) || error),
      });
    }
  });
}
