#!/usr/bin/env bash
# ============================================================================
# dsh-obsidian-collector 卸载
# ----------------------------------------------------------------------------
# 只撤销「安装脚本做的四件事」，**不动用户数据**：
#
#   bash install/uninstall.sh            # 卸载插件，保留 runtime 数据与设置
#   bash install/uninstall.sh --purge    # 连插件数据目录一起删
#
# 具体动作：
#   1. 从 Profile 的 dsh.profile.bundles 移除本插件；
#   2. 从 Profile 依赖表移除 link 依赖；
#   3. 删除已安装的收藏 Agent 预设目录；
#   4. --purge 时删除 ${DSH_HOME}/obsidian-collector/。
#
# 注意：**不删除 runtime 工作区**（含去重账本），那是业务数据。
# ============================================================================
set -euo pipefail

PLUGIN_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
PROFILE="${DSH_PROFILE:-web}"
PROFILE_DIR="$DSH_HOME/profiles/$PROFILE"
PACKAGE_NAME="dsh-obsidian-collector"
PRESET_DIR="$DSH_HOME/.agent-presets/obsidian-webarticle-collector"
DATA_DIR="$DSH_HOME/obsidian-collector"
PURGE=0
[ "${1:-}" = "--purge" ] && PURGE=1

say()  { printf '\033[1;36m[uninstall]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[warn]\033[0m %s\n' "$*"; }

if [ -f "$PROFILE_DIR/package.json" ]; then
  say "从 Profile 移除 bundle 与依赖登记…"
  node - "$PROFILE_DIR/package.json" "$PACKAGE_NAME" <<'NODE'
const fs = require('node:fs');
const [file, name] = process.argv.slice(2);
const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
if (pkg.dsh && pkg.dsh.profile && Array.isArray(pkg.dsh.profile.bundles)) {
  pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter((row) => row !== name);
}
if (pkg.dependencies && pkg.dependencies[name]) delete pkg.dependencies[name];
fs.writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
console.log('剩余 bundles =', ((pkg.dsh && pkg.dsh.profile && pkg.dsh.profile.bundles) || []).join(', '));
NODE
else
  warn "找不到 Profile 目录 ${PROFILE_DIR}，跳过 Profile 清理"
fi

if [ -d "$PRESET_DIR" ]; then
  say "删除收藏 Agent 预设：$PRESET_DIR"
  rm -rf "$PRESET_DIR"
fi

if [ "$PURGE" = "1" ]; then
  [ -d "$DATA_DIR" ] && { say "删除插件数据目录：$DATA_DIR"; rm -rf "$DATA_DIR"; }
else
  say "保留插件数据目录（--purge 可一并删除）：${DATA_DIR}"
fi

cat <<EOF

$(say "卸载完成。")

保留运行时数据（runtime 工作区与去重账本）**未动**：
  ${DSH_HOME}/workspaces/obsidian-collector-runtime/

重启 DSH 后生效：
  launchctl kickstart -k gui/\$(id -u)/ai.deepseek.dsh.web

设置文档 ${DSH_HOME}/settings.yaml 里的 obsidian-collector 段不会被自动删除
（由 DSH 设置服务管理）。如需彻底清空，请在设置页清空或手工删除该段后重启。
EOF
