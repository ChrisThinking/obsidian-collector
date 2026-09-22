/**
 * Obsidian 规则源读取（DSH → 99_obsConfig 的唯一桥）
 * ============================================================================
 * 两层配置里的「Obsidian 内容规则」那一层的读取入口。
 *
 *   DSH Settings ─┐
 *                 ├→ materialize（Runtime Assembler）→ config/obsidian.json
 *   本模块（rules）┘
 *
 * 设计要点
 * --------
 * 1. **不引入持久中间文件**：直接以子进程调用 `scripts/rule_parser.py --json`，
 *    读取其 stdout 上的**单个 JSON 信封**（见该脚本 `export()` 的约定）。
 *    因此 `business-rules.json` 之类的中间产物在本项目里不是必需的。
 * 2. **失败即不装配**：规则源不可读/不可解析时返回 `ok:false`，由调用方保留
 *    上一份 `config/obsidian.json`（绝不静默写半份配置）。
 * 3. **本模块不解释内容规则语义**：它只把 `rule_parser` 的结构化结果原样带回，
 *    字段→配置键的映射集中在 `workspace.js` 的装配函数里，避免第二处规则解读。
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';

/** 规则源目录名（`<vaultRoot>/99_obsConfig`）。 */
export const OBS_CONFIG_DIRNAME = '99_obsConfig';

/**
 * 解析规则源目录：显式 `obsConfigRoot` 优先，否则 `<vaultRoot>/99_obsConfig`。
 *
 * @param {object} settings - 已解析的设置值。
 * @returns {string} 绝对路径；`vaultRoot` 与 `obsConfigRoot` 都为空时返回空串。
 */
export function resolveObsConfigRoot(settings) {
  const explicit = String((settings && settings.obsConfigRoot) || '').trim();
  if (explicit) return path.resolve(explicit);
  const vault = String((settings && settings.vaultRoot) || '').trim();
  if (!vault) return '';
  return path.join(path.resolve(vault), OBS_CONFIG_DIRNAME);
}

/**
 * 解析 Python 解释器（设置页优先，其次 PATH 探测，最后字面量 `python3`）。
 *
 * @param {object} settings - 已解析的设置值。
 * @returns {string} 可执行路径或名字。
 */
export function resolvePython(settings) {
  const configured = String((((settings || {}).pipeline) || {}).pythonBin || '').trim();
  return configured || 'python3';
}

/**
 * 调用 `rule_parser.py --json` 读取并解析 Obsidian 规则源。
 *
 * @param {object} options - 选项。
 * @param {string} options.workspace - Collector runtime 工作区（脚本所在处）。
 * @param {object} options.settings - 已解析的设置值。
 * @param {number} [options.timeoutMs] - 子进程超时（毫秒）。
 * @returns {{ok: boolean, rulesDir: string, rules: object|null, error: string|null}}
 *   `ok=false` 时调用方必须**保留旧配置**、只记日志。
 */
export function loadContentRules({ workspace, settings, timeoutMs = 20000 }) {
  const rulesDir = resolveObsConfigRoot(settings);
  if (!rulesDir) {
    return { ok: false, rulesDir: '', rules: null, error: '未配置 vaultRoot / obsConfigRoot，无法定位 Obsidian 规则源' };
  }
  const script = path.join(workspace, 'scripts', 'rule_parser.py');
  const python = resolvePython(settings);
  let proc;
  try {
    proc = spawnSync(python, [script, '--json', '--rules-dir', rulesDir], {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      cwd: workspace,
    });
  } catch (error) {
    return { ok: false, rulesDir, rules: null, error: `rule_parser 启动失败: ${String((error && error.message) || error)}` };
  }
  if (proc.error) {
    return { ok: false, rulesDir, rules: null, error: `rule_parser 执行失败: ${String(proc.error.message || proc.error)}` };
  }
  const stdout = String(proc.stdout || '').trim();
  if (!stdout) {
    return { ok: false, rulesDir, rules: null, error: `rule_parser 无输出（exit=${proc.status}）: ${String(proc.stderr || '').slice(0, 400)}` };
  }
  let payload;
  try {
    payload = JSON.parse(stdout);
  } catch (error) {
    return { ok: false, rulesDir, rules: null, error: `rule_parser 输出不是 JSON: ${stdout.slice(0, 200)}` };
  }
  if (!payload || payload.ok !== true || !payload.rules) {
    return {
      ok: false,
      rulesDir: String((payload && payload.rules_dir) || rulesDir),
      rules: null,
      error: String((payload && payload.error) || `rule_parser 返回 ok!=true（exit=${proc.status}）`),
    };
  }
  return { ok: true, rulesDir: String(payload.rules_dir || rulesDir), rules: payload.rules, error: null };
}
