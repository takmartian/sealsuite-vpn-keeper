# SealSuite VPN Keeper

飞连 / CorpLink（SealSuite）VPN 保活工具：每 60 秒检查一次是否已连接，没连上就自动连上，并在服务端要求二次认证时自动完成（动态口令 / 手机推送确认）。

以 launchd 代理的形式在后台常驻，不占前台窗口。

---

## 它是怎么判断"连上了"的

只看 SealSuite 客户端自己上报的状态，不做 utun 接口、路由表、内网 ping 之类的系统级推断——那些是"现象"，只有客户端上报的状态才是"结论"。

读客户端日志 `~/Library/Logs/SealSuite/fe/fe-main.log`，同一时刻取两个信号里时间戳更新的那个：

- `changeVpnStatus` 事件里的 `vpnStatus` —— 客户端一跳变就立刻落盘
- 每分钟心跳轮询里的 `vpn.status` —— 约 60s 一次，能发现静默掉线

另外两条约束：

- SealSuite 进程不在 → 判 false（客户端没了隧道必然也没了，日志里的 "Connected" 是陈旧记录）
- 日志里一个信号都没有 → 判 false（没有任何已连接的证据）

检测约 20ms。已连接时 `--connect` 是幂等的，什么都不做（≈40ms）；没连接才真正去建隧道（≈25s）。所以每分钟跑一次的负载可以忽略。

## 掉线重连的流程

1. 先用日志快速判一次，已连接就直接返回
2. 未连接时确认 SealSuite 进程在跑；不在就 `open -a SealSuite` 拉起来，等它的本地 gRPC 端口（127.0.0.1:31055）就绪
3. 调 `corplink-cli vpn connect` 建隧道
4. 连上后轮询日志等 `vpnStatus` 变 Connected（实测该事件恰好在 connect 命令返回的同一刻落盘，所以这步是秒级的）
5. 万一没等到，才退回 CLI 查一次状态兜底（仅失败路径才走）

## 提速：缓存服务端推荐的 MFA 类型

第一次 `connect` 故意不带 `--mfa-type`，是为了让服务端回 3002 告诉我们它推荐哪种二次认证。但那一轮探测本身要 **~20 秒**（CLI 握手 + 建链），而服务端推荐的方式几乎不变。

所以脚本把推荐值记在本地状态文件里，下次 `connect` 直接带上，一次就成功：

| | 改动前 | 改动后 |
| --- | --- | --- |
| connect 次数 | 2 次（先失败问推荐，再带类型重试） | **1 次** |
| 重连总耗时 | ~55s | **~31s** |

状态文件：`~/Library/Application Support/SealSuiteVPN/mfa-cache.json`（可用 `SEALSUITE_VPN_STATE_DIR` 改位置）

如果缓存的类型这次不灵（服务端改了策略），会自动退回"不带类型重新探测"，行为退回到改动前，不会卡死。

## 退避：服务端拒绝时别每分钟硬撞

服务端策略拦截时会返回：

```
VPN连接请求被阻断，请联系企业管理员(10210002)
```

这种情况下每分钟重试一次毫无意义——每次白烧 ~20 秒。实测连续两天被拦时，脚本硬撞了 **672 次**，累计约 **3.7 小时**的无效重连。

现在脚本会识别这个错误，记一次退避：

| 第几次失败 | 退避时长 |
| --- | --- |
| 1 | 10 分钟 |
| 2 | 20 分钟 |
| 3 | 40 分钟 |
| 4+ | 60 分钟（封顶） |

退避期间直接跳过，**连 CLI 都不调**（40ms 返回），日志也不会每分钟刷一行。连上之后自动清空。

手工清除：

```bash
node ~/.sealsuite-vpn-keeper/scripts/sealsuite-vpn-status.mjs --reset-backoff
```

> 这个错误码是服务端的策略拦截（账号被禁 / 设备不合规），本地改不了，需要联系企业管理员。

## 二次认证（MFA）怎么处理

服务端要求二次认证时，connect 返回错误码 3002 且 `stage=mfa_selection`，形如：

```json
{"error":"secondary authentication method selection required","code":3002,
 "stage":"mfa_selection","available_mfa_types":["push","otp"],
 "recommended_mfa_type":"otp","retry_command_hint":"--mfa-type otp"}
```

脚本的处理：

- **推荐 push** → 自动带 `--mfa-type push` 重试。推到手机让你点确认，CLI 阻塞等待，全程无需输入
- **推荐 otp 且本地有 TOTP 密钥** → 自动带 `--mfa-type otp` 重试，并把本地现算的动态口令通过**标准输入**喂给 CLI
- **推荐 mobile / email** → 不自动重试。厂商文档要求这类认证由用户在交互终端完成，且"不得通过参数、日志或聊天消息传递验证码"。脚本会打印出带 `--mfa-type` 的重试命令，交给你自己跑

### 验证码是怎么传的

`--mfa-type otp/mobile/email` 时 CLI 会提示 `Enter xxx verification code:` 并从标准输入读取。本脚本把自身的 stdin 透传给子进程，所以验证码**不会出现在任何命令行参数、进程列表或日志里**。

### 口令是"要的那一刻"才生成的

动态口令只有 30 秒有效期，而 `corplink-cli` 从启动到打印那句提示之间还有握手/建链耗时（实测可达 40 秒以上）。

所以脚本**不是**在拉起 CLI 的那一刻就把口令算好写进管道 —— 那样等 CLI 真正读到时，令牌已经过期了。脚本会盯着 CLI 的输出，等提示语出现的那一刻才现算动态口令并立刻写进去，CLI 拿到的保证是当前有效的那一个。

（万一将来 CLI 改了提示语导致没匹配上，还有个 25 秒的兜底会自动把口令送出去，不会干等到超时。）

口令依然只在这一瞬间存在：不落盘、不进日志、不经命令行参数。

### TOTP 密钥放哪儿

只认系统环境变量 / 密钥文件，不绑定任何项目目录：

| 方式 | 说明 |
| --- | --- |
| `SEALSUITE_VPN_TOTP_SECRET` | 纯 base32 密钥，或完整的 `otpauth://` URI。**通用名** |
| `SEAL_SECRET` | 同上，**简写**，两个名字都认 |
| `SEALSUITE_VPN_TOTP_KEY` | 密钥文件的路径（推荐给 launchd 用） |

脚本运行时现算动态口令（只在计算的那一瞬间存在，不落盘、不进日志），并通过标准输入提交给 CLI。

> ⚠️ **密钥不会随安装包分发。** 每台机器的密钥必须由使用者自己在本机生成并绑定到自己的认证器 App——把密钥发给别人等于把 2FA 交出去。安装脚本会在本机生成。

---

## 前置条件

- macOS（launchd 代理）
- 飞连 / CorpLink 客户端（SealSuite.app），它自带 `corplink-cli`
- Node.js 18 以上

安装脚本会逐项检查，缺什么会直接告诉你。

---

## 安装

```bash
git clone https://github.com/takmartian/sealsuite-vpn-keeper.git
cd sealsuite-vpn-keeper
sh install.sh
```

也可以直接下载 zip 解压后进入目录执行 `sh install.sh`。

> GitHub 只记录文件内容、不记录权限位，所以仓库里的脚本默认不带可执行位。
> 统一用 `sh install.sh` 调用即可；想直接 `./install.sh` 的话，先 `chmod +x *.sh scripts/*.sh`。

安装脚本做四件事：

1. 检查 node / corplink-cli / SealSuite.app
2. 把脚本装到 `~/.sealsuite-vpn-keeper/`
3. 生成 TOTP 密钥文件 `~/.config/sealsuite/totp.key`（权限 600），并打印一条 `otpauth://` URI
4. 写入并装载 launchd 代理

**第 3 步打印的 URI 只显示这一次**，请立刻导入你的认证器 App（1Password / Google Authenticator / Authy / 系统自带"密码"App 均可）。导入后，掉线重连时脚本才能自动算出动态口令。

### 常用参数

```bash
sh install.sh --yes              # 全按默认来（无人值守）
sh install.sh --no-totp          # 不生成 TOTP 密钥，只用手机推送确认
sh install.sh --interval 120     # 自定义检查间隔（秒）
sh install.sh --base-dir <路径>  # 自定义安装目录
sh install.sh --no-client        # 不装客户端开机自启代理
```

### 装到哪儿了

| 东西 | 位置 |
| --- | --- |
| 脚本 | `~/.sealsuite-vpn-keeper/scripts/` |
| 代理 plist | `~/Library/LaunchAgents/com.sealsuite.vpn-keepalive.plist` |
| 客户端自启 plist | `~/Library/LaunchAgents/com.sealsuite.client.plist` |
| TOTP 密钥 | `~/.config/sealsuite/totp.key`（600） |
| 运行日志 | `~/Library/Logs/SealSuite/vpn-keeper.log` |
| 本地状态 | `~/Library/Application Support/SealSuiteVPN/`（MFA 类型缓存 + 退避窗口） |

日志只在**真的重连了**或**出问题时**才写，不会每分钟堆一行。

---

## 日常使用

```bash
# 立刻检查一次当前连接状态
node ~/.sealsuite-vpn-keeper/scripts/sealsuite-vpn-status.mjs --verbose

# 手动连一次（幂等：已连接就什么都不做）
node ~/.sealsuite-vpn-keeper/scripts/sealsuite-vpn-status.mjs --connect --verbose

# 看当前动态口令 + 剩余有效秒数，跟认证器 App 对一下
node ~/.sealsuite-vpn-keeper/scripts/sealsuite-vpn-status.mjs --totp-code

# 服务端解封 / 策略放开后，手工清掉退避窗口
node ~/.sealsuite-vpn-keeper/scripts/sealsuite-vpn-status.mjs --reset-backoff

# 定时任务是否在跑
launchctl list | grep sealsuite
```

首次使用脚本会提示它要用 `node` 运行，命令前加 `node ` 即可，或直接用安装目录里记录的解释器路径。

保活脚本会**自动定位自己所在的位置**，所以不管你从哪个目录调用它，都能找到同目录的检测脚本：

```bash
# 直接手动跑一次保活逻辑（等价于代理每分钟做的事：没连就自动连上）
sh ~/.sealsuite-vpn-keeper/scripts/sealsuite-vpn-keepalive.sh
```

## 卸载

```bash
sh uninstall.sh            # 保留 TOTP 密钥
sh uninstall.sh --purge    # 连密钥一起删
```

卸载只移除 launchd 代理和安装目录，不会动 SealSuite 客户端本身。

---

## 常见问题

**检测到"已连接"，但实际连不上？**
客户端上报状态变化本身有约 20s 的延迟（`vpnStatus` 事件是连接命令返回的那一刻才落盘），所以在刚发生跳变的瞬间检测可能给出上一个状态；稳定后即刻准确。

**服务端推荐 otp，但没自动重试？**
说明本机没解析到 TOTP 密钥。跑一下 `--totp-code` 看看能不能读出来，读不到就是密钥没配好——重新跑 `sh install.sh --yes` 生成，或手动把已有的 base32 密钥写进 `~/.config/sealsuite/totp.key`（`chmod 600`）。

**想用连不通的公司 VPN / 别的线路？**
`--server` 指定线路名，`--mode` 指定 `split`（分流，默认）或 `full`（全局）：

```bash
node ~/.sealsuite-vpn-keeper/scripts/sealsuite-vpn-status.mjs --connect --server "Cloud VPN" --mode split
```

**服务端说"VPN连接请求被阻断，请联系企业管理员(10210002)"？**
这是服务端的策略拦截，本地修不了，要找企业管理员。脚本会自动退避（10/20/40/60 分钟），不会每分钟硬撞。管理员放开后跑一次 `--connect --verbose` 即可；要是它还停在退避里，先 `--reset-backoff`。

**代理没跑起来？**
```bash
launchctl list | grep sealsuite
tail -50 ~/Library/Logs/SealSuite/vpn-keeper.log
cat ~/Library/LaunchAgents/com.sealsuite.vpn-keepalive.plist
```

---

## 安全说明

- 安装包**不含任何密钥**，密钥由使用者在本机生成，权限 600
- 动态口令只在计算的那一瞬间存在，不落盘、不进日志、不进命令行参数
- 验证码类认证（mobile / email）坚持由人在交互终端输入，不经参数或日志传递
- 密钥不要贴进聊天——会话记录是持久化的，贴进来就长期留痕
