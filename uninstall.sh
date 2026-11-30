#!/bin/sh
# SealSuite VPN Keeper —— 卸载
#
# 移除 launchd 代理和安装目录。默认保留 TOTP 密钥文件，
# 想连密钥一起删就加 --purge。

set -eu

BASE_DIR="${SEALSUITE_VPN_HOME:-$HOME/.sealsuite-vpn-keeper}"
LAUNCH_AGENTS="$HOME/Library/LaunchAgents"
KEY_FILE="${SEALSUITE_VPN_TOTP_KEY:-$HOME/.config/sealsuite/totp.key}"
PURGE=0
ASSUME_YES=0

info() { printf '  %s\n' "$*"; }
warn() { printf '  ! %s\n' "$*" >&2; }

while [ $# -gt 0 ]; do
  case "$1" in
    --purge)   PURGE=1; shift ;;
    --yes|-y)  ASSUME_YES=1; shift ;;
    --help|-h) sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) printf '未知参数: %s\n' "$1" >&2; exit 1 ;;
  esac
done

uid=$(id -u)
for label in com.sealsuite.vpn-keepalive com.sealsuite.client; do
  plist="$LAUNCH_AGENTS/$label.plist"
  launchctl bootout "gui/$uid/$label" 2>/dev/null || true
  launchctl unload "$plist" 2>/dev/null || true
  if [ -f "$plist" ]; then rm -f "$plist"; info "已删除 $plist"; fi
done

if [ -d "$BASE_DIR" ]; then
  if [ "$ASSUME_YES" -eq 1 ]; then
    rm -rf "$BASE_DIR"
    info "已删除 $BASE_DIR"
  else
    printf '  删除安装目录 %s ? [Y/n] ' "$BASE_DIR"
    read -r ans || ans="Y"
    case "$ans" in
      [nN]*) info "保留 $BASE_DIR" ;;
      *) rm -rf "$BASE_DIR"; info "已删除 $BASE_DIR" ;;
    esac
  fi
fi

if [ "$PURGE" -eq 1 ]; then
  if [ -f "$KEY_FILE" ]; then
    rm -f "$KEY_FILE"
    info "已删除密钥文件 $KEY_FILE"
  fi
else
  [ -f "$KEY_FILE" ] && info "密钥文件保留在 ${KEY_FILE}（如需删除用 --purge）"
fi

echo ""
echo "卸载完成。SealSuite 客户端本身没有被改动。"
