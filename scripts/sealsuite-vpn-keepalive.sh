#!/bin/sh
# SealSuite VPN 保活：每 60 秒检查一次 SealSuite（飞连 / CorpLink）是否已连接，
# 没连上就自动连上；服务端要求二次认证时自动处理（OTP 动态口令 / 手机推送确认）。
#
# 由 launchd 代理 com.sealsuite.vpn-keepalive 调用（见 install.sh）。
# 所有路径都基于 ${HOME}，不写死用户名，便于在多台 Mac 之间分发。
#
# 关于密钥:
#   密钥不写在本脚本里，也不随安装包分发。运行时按下面的优先级解析:
#     1) SEALSUITE_VPN_TOTP_KEY 指向的密钥文件（plist 注入，或默认 ~/.config/sealsuite/totp.key）
#     2) SEALSUITE_VPN_TOTP_SECRET / SEAL_SECRET 环境变量
#     3) ~/.zshrc 里的 export SEAL_SECRET=...（兜底，只取这一行，不执行整个 zsh 启动流程）
#   密钥只在计算动态口令的那一瞬间存在：不进命令行参数、不进日志、不传给子进程。

set -u

# ---- 路径 ----
# 安装根目录：优先用 plist 注入的 SEALSUITE_VPN_HOME；没有就按脚本自身位置推断
# (脚本在 <根目录>/scripts/ 下，所以上一级就是根目录)。这样脚本在哪个目录跑都能找到同伴。
SELF_DIR=$(cd "$(dirname "$0")" 2>/dev/null && pwd || true)
if [ -z "${SEALSUITE_VPN_HOME:-}" ] && [ -n "$SELF_DIR" ]; then
  SEALSUITE_VPN_HOME=$(cd "$SELF_DIR/.." && pwd)
fi
BASE_DIR="${SEALSUITE_VPN_HOME:-$HOME/.sealsuite-vpn-keeper}"
SCRIPT="$BASE_DIR/scripts/sealsuite-vpn-status.mjs"
LOG_DIR="${SEALSUITE_VPN_LOG_DIR:-$HOME/Library/Logs/SealSuite}"
LOG="$LOG_DIR/vpn-keeper.log"
DEFAULT_KEY_FILE="$HOME/.config/sealsuite/totp.key"

log() {
  mkdir -p "$LOG_DIR" 2>/dev/null || true
  printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >>"$LOG" 2>/dev/null || true
}

# ---- 找 node（launchd 的 PATH 很短，必须自己兜底找）----
NODE="${SEALSUITE_VPN_NODE:-}"
if [ -z "$NODE" ] || [ ! -x "$NODE" ]; then
  for c in \
    "$HOME/.local/bin/node" \
    "$HOME/.local/lib/node/bin/node" \
    /opt/homebrew/bin/node \
    /usr/local/bin/node \
    /usr/bin/node
  do
    if [ -x "$c" ]; then NODE="$c"; break; fi
  done
fi
if [ -z "$NODE" ]; then
  NODE=$(command -v node 2>/dev/null || true)
fi
if [ -z "$NODE" ] || [ ! -x "$NODE" ]; then
  log "找不到 node 可执行文件，跳过本次检查"
  exit 1
fi

if [ ! -f "$SCRIPT" ]; then
  log "检测脚本不存在: $SCRIPT"
  exit 1
fi

# ---- 解析 TOTP 密钥来源 ----
# 1) 明确指向的密钥文件（plist 注入）
if [ -n "${SEALSUITE_VPN_TOTP_KEY:-}" ]; then
  if [ -f "$SEALSUITE_VPN_TOTP_KEY" ]; then
    : # 文件存在，保留，由 node 脚本自己读
  else
    unset SEALSUITE_VPN_TOTP_KEY
  fi
fi
# 2) 默认位置的密钥文件
if [ -z "${SEALSUITE_VPN_TOTP_KEY:-}" ] && [ -z "${SEALSUITE_VPN_TOTP_SECRET:-}" ] && \
   [ -z "${SEAL_SECRET:-}" ] && [ -f "$DEFAULT_KEY_FILE" ]; then
  SEALSUITE_VPN_TOTP_KEY="$DEFAULT_KEY_FILE"
  export SEALSUITE_VPN_TOTP_KEY
fi
# 3) ~/.zshrc 兜底（只取这一行，避免执行整个 zsh 启动流程）
if [ -z "${SEALSUITE_VPN_TOTP_KEY:-}" ] && [ -z "${SEALSUITE_VPN_TOTP_SECRET:-}" ] && \
   [ -z "${SEAL_SECRET:-}" ] && [ -r "$HOME/.zshrc" ]; then
  line=$(grep -E '^[[:space:]]*export[[:space:]]+(SEALSUITE_VPN_TOTP_SECRET|SEAL_SECRET)=' "$HOME/.zshrc" 2>/dev/null | tail -1)
  if [ -n "$line" ]; then
    value=$(printf '%s' "${line#*=}" | sed -e "s/^[[:space:]]*//" -e "s/[[:space:]]*$//" -e "s/^['\"]//" -e "s/['\"]$//")
    if [ -n "$value" ]; then
      SEALSUITE_VPN_TOTP_SECRET="$value"
      export SEALSUITE_VPN_TOTP_SECRET
    fi
  fi
fi

# ---- 执行检测 + 按需连接 ----
tmp=$(mktemp)
"$NODE" "$SCRIPT" --connect --verbose >"$tmp" 2>&1
rc=$?
res=$(tail -1 "$tmp")

# 只在"真的重连了"或"出问题时"才落日志，避免每分钟写一行把日志撑大
mkdir -p "$LOG_DIR" 2>/dev/null || true
#
# 退避期间(服务端明确拒绝过)不刷日志 —— 每分钟记一行没意义。
# 但"刚开始退避"那一次要留痕，方便知道什么时候被拦的、拦了多久。
log_it=0
if grep -q '已记录退避' "$tmp"; then
  log_it=1
elif grep -q '退避中' "$tmp"; then
  log_it=0
elif [ "$rc" -ne 0 ] || [ "$res" != "true" ] || grep -q '初始判定未连接' "$tmp"; then
  log_it=1
fi
if [ "$log_it" -eq 1 ]; then
  {
    printf '[%s] rc=%s result=%s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$rc" "$res"
    cat "$tmp"
    printf '\n'
  } >>"$LOG"
fi

rm -f "$tmp"
exit "$rc"
