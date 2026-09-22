#!/usr/bin/env bash
# ============================================================================
# dsh-obsidian-collector 安装
# ----------------------------------------------------------------------------
# 本脚本只做四件事：
#
#   1. Node 依赖：链接宿主同一份 @deepseek-ai/{cordis,schemastery}（类身份必须同源）；
#   2. 注册进 DSH Profile：写 `dependencies`（link）与 `dsh.profile.bundles`
#      —— **只登记 bundle，不往 profile 的 cordis.patch.yml 插行**
#        （composition 行由插件包自带的 bundle 补丁提供；插两次会让 apply 跑两遍，
#         第二次撞「settings namespace 已注册」把整棵插件树打挂）；
#   3. 安装收藏 Agent 预设 `obsidian-webarticle-collector`（含权限自持模块）；
#   4. 建立运行时数据目录与 Python 依赖目录（bs4 等）。
#
# 用法：bash install/install.sh
# ============================================================================
set -euo pipefail

PLUGIN_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STAMP="$(date +%Y%m%d-%H%M%S)"

say()  { printf '\033[1;36m[install]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[warn]\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m[err]\033[0m %s\n' "$*" >&2; exit 1; }

# ── 解析 DSH_HOME ───────────────────────────────────────────────────────────
# 优先级：显式 $DSH_HOME > 正在运行的 dsh 进程环境 > ~/.dsh。
#
# 为什么不能只默认 ~/.dsh：DSH 允许把 DSH_HOME 指到任意目录（本机就是一个工作区
# 目录），只认 ~/.dsh 会去找一个根本不存在的 profile，甚至把 preset 与依赖登记
# 写到错误位置，而插件永远不会被加载。
detect_dsh_home() {
  local pid env_home
  if command -v pgrep >/dev/null 2>&1 && command -v ps >/dev/null 2>&1; then
    pid="$(pgrep -f 'dsh/lib/bin.js' 2>/dev/null | head -1 || true)"
    if [ -n "${pid:-}" ]; then
      env_home="$(ps eww -p "$pid" 2>/dev/null | tr ' ' '\n' | sed -n 's/^DSH_HOME=//p' | head -1 || true)"
      if [ -n "${env_home:-}" ] && [ -d "$env_home" ]; then
        printf '%s\n' "$env_home"
        return 0
      fi
    fi
  fi
  printf '%s\n' "$HOME/.dsh"
}

if [ -n "${DSH_HOME:-}" ]; then
  HOME_DIR="$DSH_HOME"
else
  HOME_DIR="$(detect_dsh_home)"
  [ "$HOME_DIR" = "$HOME/.dsh" ] || say "自动识别到 DSH_HOME：${HOME_DIR}"
fi

PROFILE="${DSH_PROFILE:-web}"
PROFILE_DIR="$HOME_DIR/profiles/$PROFILE"
PACKAGE_NAME="dsh-obsidian-collector"
PRESET_ID="obsidian-webarticle-collector"
PRESET_DIR="$HOME_DIR/.agent-presets/$PRESET_ID"
DATA_DIR="$HOME_DIR/obsidian-collector"
RUNTIME_DIR="$HOME_DIR/runtimes/obsidian-collector"

say "插件目录  = $PLUGIN_DIR"
say "DSH_HOME  = $HOME_DIR"
say "Profile   = $PROFILE_DIR"
say "预设      = $PRESET_ID"

# ── 0. 环境检查 ─────────────────────────────────────────────────────────────
command -v node >/dev/null 2>&1 || die "未找到 node"
if [ ! -d "$PROFILE_DIR" ]; then
  die "找不到 DSH Profile 目录：${PROFILE_DIR}
       DSH_HOME=${HOME_DIR} 可能是错的（本机实际 DSH_HOME 见正在运行的 dsh 进程）。
       请显式指定后重跑，例如：
         DSH_HOME=/path/to/dsh-home bash install/install.sh
       可用 'ps eww -p \$(pgrep -f dsh/lib/bin.js | head -1)' 查当前 DSH_HOME。"
fi

# ── 1. Node 依赖：链接宿主的 cordis / schemastery ───────────────────────────
# 这两个包必须与宿主**同一份**（类身份/符号一致性），因此从 Profile 的
# node_modules 软链过来，而不是各自装一份。
HOST_MODULES=""
for cand in "$HOME_DIR/profiles/node_modules" "$HOME/.dsh/profiles/node_modules" \
            "$(dirname "$PLUGIN_DIR")/../profiles/node_modules"; do
  if [ -d "$cand/@deepseek-ai/cordis" ]; then HOST_MODULES="$cand"; break; fi
done

if node -e "require.resolve('@deepseek-ai/cordis',{paths:['$PLUGIN_DIR']})" >/dev/null 2>&1; then
  say "宿主内部包已可解析（跳过软链）"
elif [ -n "$HOST_MODULES" ]; then
  mkdir -p "$PLUGIN_DIR/node_modules/@deepseek-ai"
  for pkg in cordis schemastery; do
    [ -d "$HOST_MODULES/@deepseek-ai/$pkg" ] || continue
    ln -sfn "$HOST_MODULES/@deepseek-ai/$pkg" "$PLUGIN_DIR/node_modules/@deepseek-ai/$pkg"
  done
  say "已链接宿主内部包：$HOST_MODULES/@deepseek-ai/{cordis,schemastery}"
else
  warn "找不到宿主的 @deepseek-ai/cordis；插件启动可能报模块解析失败"
fi

# ── 2. 注册进 DSH Profile ──────────────────────────────────────────────────
PNPM=()
if command -v pnpm >/dev/null 2>&1; then PNPM=(pnpm)
elif command -v corepack >/dev/null 2>&1; then PNPM=(corepack pnpm); fi

# 复用既有 pnpm store（否则 ERR_PNPM_UNEXPECTED_STORE）
EXISTING_STORE=""
MODULES_META="$PROFILE_DIR/node_modules/.modules.yaml"
if [ -f "$MODULES_META" ]; then
  EXISTING_STORE="$(node -e 'const fs=require("fs");try{process.stdout.write(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).storeDir||"")}catch{}' "$MODULES_META" 2>/dev/null || true)"
  if [ -n "$EXISTING_STORE" ] && [ -d "$EXISTING_STORE" ]; then
    say "复用既有 pnpm store：${EXISTING_STORE}"
  else
    EXISTING_STORE=""
  fi
fi

if [ "${#PNPM[@]}" -gt 0 ]; then
  PNPM_CMD=("${PNPM[@]}")
  [ -n "$EXISTING_STORE" ] && PNPM_CMD+=(--store-dir "$EXISTING_STORE")
  say "把插件登记为 Profile 依赖（link:${PLUGIN_DIR}）…"
  ( cd "$PROFILE_DIR" && "${PNPM_CMD[@]}" add "link:$PLUGIN_DIR" --silent ) \
    || warn "pnpm add 失败；稍后由依赖表兜底写入"
else
  warn "本机没有 pnpm / corepack：跳过 pnpm add，依赖表仍会写入（需手工 pnpm install）"
fi

say "登记依赖与 bundle 层（$PROFILE_DIR/package.json）…"
node - "$PROFILE_DIR/package.json" "$PACKAGE_NAME" "$PLUGIN_DIR" <<'NODE'
const fs = require('node:fs');
const [file, name, dir] = process.argv.slice(2);
const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
pkg.dependencies = pkg.dependencies || {};
pkg.dependencies[name] = `link:${dir}`;
pkg.dsh = pkg.dsh || {};
pkg.dsh.profile = pkg.dsh.profile || {};
const bundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles.slice() : [];
if (!bundles.includes(name)) bundles.push(name);
pkg.dsh.profile.bundles = bundles;
fs.writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
console.log('  bundles    =', bundles.join(', '));
console.log('  dependency =', name, '→', pkg.dependencies[name]);
NODE

# 兜底：即使 pnpm add 没成功，也把 link 依赖写进依赖表
node - "$PROFILE_DIR/package.json" "$PACKAGE_NAME" "$PLUGIN_DIR" <<'NODE'
const fs = require('node:fs');
const [file, name, dir] = process.argv.slice(2);
const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
pkg.dependencies = pkg.dependencies || {};
if (!pkg.dependencies[name] || !String(pkg.dependencies[name]).startsWith('link:')) {
  pkg.dependencies[name] = `link:${dir}`;
}
fs.writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
NODE

PROFILE_LINKED=0
if [ -e "$PROFILE_DIR/node_modules/$PACKAGE_NAME/package.json" ]; then
  PROFILE_LINKED=1
elif [ "${#PNPM[@]}" -gt 0 ]; then
  say "Profile 里还没有插件链接，补一次 pnpm install…"
  ( cd "$PROFILE_DIR" && "${PNPM_CMD[@]}" install --silent ) || warn "pnpm install 失败"
  [ -e "$PROFILE_DIR/node_modules/$PACKAGE_NAME/package.json" ] && PROFILE_LINKED=1
fi

# ── 3. 安装收藏 Agent 预设 ─────────────────────────────────────────────────
say "安装收藏 Agent 预设 → $PRESET_DIR"
mkdir -p "$PRESET_DIR"
cp "$PLUGIN_DIR/bundle/agent/preset.yml" "$PRESET_DIR/preset.yml"
sed "s|@@PLUGIN_ROOT@@|$PLUGIN_DIR|g" "$PLUGIN_DIR/bundle/agent/agent.cordis.yml" > "$PRESET_DIR/agent.cordis.yml"
grep -q "$PLUGIN_DIR" "$PRESET_DIR/agent.cordis.yml" || die "预设路径替换失败，请检查 $PLUGIN_DIR 是否含特殊字符"
cp "$PLUGIN_DIR/bundle/agent/collector-permissions.mjs" "$PRESET_DIR/collector-permissions.mjs"
grep -q "collector-permissions.mjs" "$PRESET_DIR/agent.cordis.yml" || die "预设缺少权限自持行"
[ -s "$PRESET_DIR/collector-permissions.mjs" ] || die "权限自持模块未落位"
say "预设已写入，技能来源：$PLUGIN_DIR/pipeline/skills"

# ── 4. 运行时目录与 Python 依赖 ────────────────────────────────────────────
mkdir -p "$DATA_DIR"/{logs,pylibs} "$RUNTIME_DIR"/{config,logs/state,staging}
say "运行时目录已就绪：$DATA_DIR / $RUNTIME_DIR"

# legacy 路径提示（不迁移、不删除：仅告知旧落点已被取代）
LEGACY_RUNTIME_DIR="$HOME_DIR/workspaces/obsidian-collector-runtime"
if [ -d "$LEGACY_RUNTIME_DIR" ]; then
  say "注意：检测到 legacy runtime 目录（旧默认落点，已废弃）："
  say "  $LEGACY_RUNTIME_DIR"
  say "  当前默认落点已改为：$RUNTIME_DIR"
  say "  本脚本不会自动迁移或删除它；如需处理请人工确认后自行归档/删除。"
fi

PYLIBS="$DATA_DIR/pylibs"
PY="$(command -v python3 || command -v python || true)"
if [ -n "$PY" ]; then
  if "$PY" -c "import bs4" >/dev/null 2>&1; then
    say "beautifulsoup4 已可用（微信图文转换器）"
  elif PYTHONPATH="$PYLIBS" "$PY" -c "import bs4" >/dev/null 2>&1; then
    say "beautifulsoup4 在插件 pylibs 中可用"
  else
    warn "未找到 beautifulsoup4：微信图文（mp.weixin.qq.com）会失败"
    warn "安装：$PY -m pip install --target \"$PYLIBS\" beautifulsoup4"
  fi
else
  warn "未找到 python3 —— 采集流水线无法运行"
fi

if command -v markitdown >/dev/null 2>&1 || [ -x "$HOME/.local/bin/markitdown" ]; then
  say "markitdown 可用（通用网页转换）"
else
  warn "未找到 markitdown —— 只影响「其它任意网页」；微信/小红书/头条各有专用转换器"
  warn "安装：uv tool install 'markitdown[all]'，或在 DSH 设置页填绝对路径"
fi

# ── 5. 完成 ─────────────────────────────────────────────────────────────────
if [ "$PROFILE_LINKED" != "1" ]; then
  cat <<EOF

$(warn "安装未完成：插件没有被登记进 Profile。")
  Profile：${PROFILE_DIR}
  依赖表已写入，但 node_modules 里没有 ${PACKAGE_NAME}。
  请修复上面的报错后重跑：
      cd "$PROFILE_DIR" && pnpm install
      DSH_HOME="${HOME_DIR}" bash "$PLUGIN_DIR/install/install.sh"

EOF
  exit 1
fi

say "安装完成。重启 DSH 后生效："
cat <<EOF

  Profile  : $PROFILE_DIR
  预设     : $PRESET_DIR
  数据目录 : $DATA_DIR
  运行工作区: $RUNTIME_DIR

  重启 DSH：
    launchctl kickstart -k gui/\$(id -u)/ai.deepseek.dsh.web

  设置页（DSH Web → 设置 → Obsidian Collector）：
    · Vault Root / Obsidian Config Root（定位）
    · Runtime Workspace / 收件目录 / 账本
    · markitdown / python / bs4 / 超时 / 媒体上限 / 同名冲突
  内容规则（正式存储根、目录层级、命名、frontmatter、附件）在 Obsidian 规则源里定义：
    <Vault Root>/99_obsConfig
EOF
