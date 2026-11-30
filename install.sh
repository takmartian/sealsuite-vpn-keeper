#!/bin/sh
# SealSuite VPN Keeper —— 一键安装
#
# 把保活脚本和 launchd 代理装到本机，并可选地生成 TOTP 密钥文件。
# 幂等: 重复执行会覆盖更新，不会装出两份代理。
#
# 用法:
#   ./install.sh                # 交互式安装
#   ./install.sh --yes          # 全部按默认来（无人值守）
#   ./install.sh --no-totp      # 不生成 TOTP 密钥，只用手机推送确认
#   ./install.sh --interval 120 # 自定义检查间隔（秒）
#   ./install.sh --base-dir <路径>   # 自定义安装目录

set -eu

BASE_DIR="${SEALSUITE_VPN_HOME:-$HOME/.sealsuite-vpn-keeper}"
LAUNCH_AGENTS="$HOME/Library/LaunchAgents"
KEEPALIVE_LABEL="com.sealsuite.vpn-keepalive"
CLIENT_LABEL="com.sealsuite.client"
KEY_FILE="${SEALSUITE_VPN_TOTP_KEY:-$HOME/.config/sealsuite/totp.key}"
CLI="${SEALSUITE_VPN_CLI:-/usr/local/corplink/corplink-cli}"
SEAL_APP="/Applications/SealSuite.app"
INTERVAL=60
DO_TOTP=1
ASSUME_YES=0
INSTALL_CLIENT=1
SRC_DIR=""

info()  { printf '  %s\n' "$*"; }
step()  { printf '\n==> %s\n' "$*"; }
warn()  { printf '  ! %s\n' "$*" >&2; }
die()   { printf '错误: %s\n' "$*" >&2; exit 1; }

usage() {
  sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'
  exit 0
}

while [ $# -gt 0 ]; do
  case "$1" in
    --base-dir)   BASE_DIR="${2:?--base-dir 需要参数}"; shift 2 ;;
    --interval)   INTERVAL="${2:?--interval 需要参数}"; shift 2 ;;
    --no-totp)    DO_TOTP=0; shift ;;
    --no-client)  INSTALL_CLIENT=0; shift ;;
    --yes|-y)     ASSUME_YES=1; shift ;;
    --help|-h)    usage ;;
    *) die "未知参数: $1（--help 看用法）" ;;
  esac
done

# 找到安装包所在目录（本脚本的上一级）
SRC_DIR="$(cd "$(dirname "$0")" && pwd)"

step "检查运行环境"

# 1) macOS
if [ "$(uname -s)" != "Darwin" ]; then
  warn "这不是 macOS，launchd 代理装不了。脚本本身仍可手动运行。"
fi

# 2) node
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
[ -n "$NODE" ] && [ -x "$NODE" ] || die "没找到 node。请先装 Node.js (https://nodejs.org) 再重跑本脚本。"
info "node: $NODE ($("$NODE" -v))"

# 3) corplink-cli（SealSuite 客户端自带）
if [ -x "$CLI" ]; then
  info "corplink-cli: $CLI"
else
  warn "找不到 $CLI —— 通常它由 SealSuite 客户端安装。请先装好 SealSuite 并启动一次。"
fi

# 4) SealSuite 客户端
if [ -d "$SEAL_APP" ]; then
  info "SealSuite 客户端: $SEAL_APP"
else
  warn "没找到 $SEAL_APP —— 请先安装飞连 / CorpLink 客户端。"
fi

step "安装脚本到 $BASE_DIR"
mkdir -p "$BASE_DIR/scripts" "$BASE_DIR/logs"
cp "$SRC_DIR/scripts/sealsuite-vpn-status.mjs" "$BASE_DIR/scripts/sealsuite-vpn-status.mjs"
cp "$SRC_DIR/scripts/sealsuite-vpn-keepalive.sh" "$BASE_DIR/scripts/sealsuite-vpn-keepalive.sh"
chmod +x "$BASE_DIR/scripts/sealsuite-vpn-status.mjs" "$BASE_DIR/scripts/sealsuite-vpn-keepalive.sh"
info "已安装到 $BASE_DIR/scripts/"

step "准备 TOTP 密钥"
if [ "$DO_TOTP" -eq 0 ]; then
  info "跳过 TOTP（--no-totp）。二次认证将走手机推送确认。"
else
  if [ -f "$KEY_FILE" ]; then
    info "密钥文件已存在，沿用: $KEY_FILE"
  else
    GENERATE=1
    if [ "$ASSUME_YES" -eq 0 ]; then
      printf '  生成新的 TOTP 密钥以支持全自动 OTP 输入? [Y/n] (n = 只用手机推送确认) '
      read -r ans || ans="Y"
      case "$ans" in
        [nN]*) GENERATE=0 ;;
      esac
    fi
    if [ "$GENERATE" -eq 1 ]; then
      mkdir -p "$(dirname "$KEY_FILE")"
      "$NODE" "$BASE_DIR/scripts/sealsuite-vpn-status.mjs" --totp-new "$KEY_FILE"
      info "密钥文件权限 600: $KEY_FILE"
      echo ""
      echo "  ⚠️ 上面那条 otpauth:// URI 只显示这一次，请立刻导入你的认证器 App"
      echo "     （1Password / Google Authenticator / Authy / 系统自带"密码"App 均可）。"
      echo "     导入后，掉线重连时脚本会自动算出动态口令并完成二次认证。"
    else
      info "未生成密钥。二次认证将走手机推送确认。"
    fi
  fi
fi

step "写入 launchd 代理"
mkdir -p "$LAUNCH_AGENTS"

cat >"$LAUNCH_AGENTS/$KEEPALIVE_LABEL.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>$KEEPALIVE_LABEL</string>

    <key>ProgramArguments</key>
    <array>
        <string>/bin/sh</string>
        <string>$BASE_DIR/scripts/sealsuite-vpn-keepalive.sh</string>
    </array>

    <key>WorkingDirectory</key>
    <string>$BASE_DIR</string>

    <!-- 检查间隔（秒） -->
    <key>StartInterval</key>
    <integer>$INTERVAL</integer>

    <!-- 装载后立刻先跑一次 -->
    <key>RunAtLoad</key>
    <true/>

    <!-- 后台低优先级 -->
    <key>ProcessType</key>
    <string>Background</string>
    <key>Nice</key>
    <integer>5</integer>

    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin:$HOME/.local/bin:$HOME/.local/lib/node/bin</string>
        <key>HOME</key>
        <string>$HOME</string>
        <key>SEALSUITE_VPN_HOME</key>
        <string>$BASE_DIR</string>
        <key>SEALSUITE_VPN_NODE</key>
        <string>$NODE</string>
        <key>SEALSUITE_VPN_TOTP_KEY</key>
        <string>$KEY_FILE</string>
    </dict>

    <key>StandardOutPath</key>
    <string>$BASE_DIR/logs/keepalive.out.log</string>
    <key>StandardErrorPath</key>
    <string>$BASE_DIR/logs/keepalive.err.log</string>
</dict>
</plist>
PLIST
info "已写入 $LAUNCH_AGENTS/$KEEPALIVE_LABEL.plist"

if [ "$INSTALL_CLIENT" -eq 1 ]; then
  if [ -x "$SEAL_APP/Contents/MacOS/SealSuite" ]; then
    cat >"$LAUNCH_AGENTS/$CLIENT_LABEL.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>$CLIENT_LABEL</string>
    <key>ProgramArguments</key>
    <array>
        <string>$SEAL_APP/Contents/MacOS/SealSuite</string>
        <string>--hidden</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
</dict>
</plist>
PLIST
    info "已写入 $LAUNCH_AGENTS/$CLIENT_LABEL.plist（客户端开机自启）"
  else
    warn "跳过客户端自启代理：没找到 $SEAL_APP/Contents/MacOS/SealSuite"
  fi
fi

step "装载代理"
uid=$(id -u)
for label in "$KEEPALIVE_LABEL" "$CLIENT_LABEL"; do
  plist="$LAUNCH_AGENTS/$label.plist"
  [ -f "$plist" ] || continue
  launchctl bootout "gui/$uid/$label" 2>/dev/null || true
  launchctl unload "$plist" 2>/dev/null || true
  if launchctl bootstrap "gui/$uid" "$plist" 2>/dev/null; then
    info "已装载 $label"
  elif launchctl load -w "$plist" 2>/dev/null; then
    info "已装载 ${label}（legacy load）"
  else
    warn "装载 $label 失败，手动执行: launchctl bootstrap gui/$uid $plist"
  fi
done

step "验证"
"$NODE" "$BASE_DIR/scripts/sealsuite-vpn-status.mjs" --verbose || true
echo ""
launchctl list 2>/dev/null | grep -i sealsuite || warn "没在 launchctl 里看到代理，检查上面的装载输出"

cat <<EOF

安装完成。

  检查间隔     每 $INTERVAL 秒
  安装目录     $BASE_DIR
  密钥文件     $KEY_FILE
  运行日志     $HOME/Library/Logs/SealSuite/vpn-keeper.log
  本地状态     $HOME/Library/Application Support/SealSuiteVPN/  (MFA 缓存 + 退避窗口)
  代理 plist   $LAUNCH_AGENTS/$KEEPALIVE_LABEL.plist

常用命令:
  # 立刻检查一次当前连接状态
  "$NODE" "$BASE_DIR/scripts/sealsuite-vpn-status.mjs" --verbose

  # 手动连一次（幂等：已连接就什么都不做）
  "$NODE" "$BASE_DIR/scripts/sealsuite-vpn-status.mjs" --connect --verbose

  # 看当前动态口令，跟认证器 App 对一下
  "$NODE" "$BASE_DIR/scripts/sealsuite-vpn-status.mjs" --totp-code

  # 服务端解封后手工清掉退避窗口
  "$NODE" "$BASE_DIR/scripts/sealsuite-vpn-status.mjs" --reset-backoff

  # 卸载
  sh "$SRC_DIR/uninstall.sh"

EOF
