#!/usr/bin/env node
// 判断 SealSuite（飞连 / CorpLink）VPN 是否已连接，必要时自动连上。
//
// 只看 SealSuite 上报给客户端自己的 vpn status 字段，不做 utun 接口、路由表、
// 内网 ping 之类的系统级推断——那些是"现象"，只有客户端上报的状态才是"结论"。
//
// 用法:
//   node scripts/sealsuite-vpn-status.mjs              # 只检测，输出 true / false
//   node scripts/sealsuite-vpn-status.mjs --connect    # 检测到没连就自动连上(幂等)
//   node scripts/sealsuite-vpn-status.mjs --verbose    # 附带判定明细(明细走 stderr)
//   node scripts/sealsuite-vpn-status.mjs --server "Cloud VPN" --mode split
//   node scripts/sealsuite-vpn-status.mjs --connect --mfa-type push
//   node scripts/sealsuite-vpn-status.mjs --connect --mfa-type otp --totp-key-file ~/.config/sealsuite/totp.key
//   node scripts/sealsuite-vpn-status.mjs --totp-new ~/.config/sealsuite/totp.key
//   node scripts/sealsuite-vpn-status.mjs --help
//
// 退出码: 0 判定完成(结果看 stdout) / 1 判定过程异常(此时 stdout 仍为 false)
//
// ── 检测(约 20ms) ─────────────────────────────────────────────────────
//
//   读客户端日志 ~/Library/Logs/SealSuite/fe/fe-main.log，同一时刻取两个信号里
//   时间戳更新的那个:
//     · changeVpnStatus 事件里的 vpnStatus  —— 客户端一跳变就立刻落盘
//     · 每分钟心跳轮询里的 vpn.status      —— 约 60s 一次，能发现静默掉线
//   事件与心跳都来自客户端自己的上报，等价于客户端眼中的当前状态。
//
//   两条附加约束:
//     · SealSuite 进程不在 → 判 false。客户端没了隧道必然也没了，此时日志里
//       可能还留着上次 "Connected" 的陈旧记录，不该采信。
//     · 日志里一个信号都没有 → 判 false(没有任何已连接的证据)。
//
//   注意: 检测是"客户端已知的最新状态"。实测客户端自己发现状态变化要花约 20s
//   (连接命令返回的那一刻 vpnStatus 事件才落盘)，所以在刚发生跳变的瞬间检测
//   可能给出上一个状态；稳定后即刻准确。
//
// ── 自动连接(--connect) ───────────────────────────────────────────────
//
//   流程:
//     1. 先用日志快速判一次，已连接就直接返回 true，不做任何多余动作(幂等)。
//     2. 未连接时，确认 SealSuite 进程在跑；不在就拉起来(open -a SealSuite)，
//        并等它的本地 gRPC 端口就绪。
//     3. 调 corplink-cli vpn connect 建隧道(实测约 20s)。
//     4. 连上后轮询日志等 vpnStatus 变 Connected —— 实测该事件恰好在 connect
//        命令返回的同一刻落盘，所以这一步是秒级的。
//        万一没等到，才退回 CLI 查一次状态兜底(仅失败路径才会走)。
//
// ── 提速:缓存服务端推荐的 MFA 类型 ──────────────────────────────────────
//
//   第一次 connect 故意不带 --mfa-type，是为了让服务端回 3002 告诉我们它推荐哪种
//   二次认证 —— 但那一轮探测本身要 ~20s(CLI 握手 + 建链)。服务端推荐的方式很少变,
//   所以把它记在本地状态文件里,下次 connect 直接带上,一次就成功。
//
//   状态文件: ~/Library/Application Support/SealSuiteVPN/mfa-cache.json
//             (可用 SEALSUITE_VPN_STATE_DIR 改位置)
//
//   如果缓存的类型这次不灵(服务端改了策略),会自动退回"不带类型重新探测",
//   行为退回到改动前,不会卡死。
//
// ── 退避:服务端拒绝时别每分钟硬撞 ─────────────────────────────────────
//
//   服务端策略拦截时会返回 "VPN连接请求被阻断，请联系企业管理员(10210002)"。
//   这种情况下每分钟重试一次没有意义(每次白烧 ~20s)。脚本会识别这个错误,
//   记一次退避: 10 → 20 → 40 → 60 分钟(封顶),退避期间直接跳过,连 CLI 都不调。
//   连上之后自动清空;也可以手工清:
//     node scripts/sealsuite-vpn-status.mjs --reset-backoff
//
//   状态文件: ~/Library/Application Support/SealSuiteVPN/connect-backoff.json
//
// ── 二次认证(MFA) ─────────────────────────────────────────────────────
//
//   服务端要求二次认证时，connect 返回错误码 3002 且 stage=mfa_selection:
//     {"error":"secondary authentication method selection required","code":3002,
//      "stage":"mfa_selection","available_mfa_types":["push","otp"],
//      "recommended_mfa_type":"push","retry_command_hint":"--mfa-type push"}
//
//   脚本的处理:
//     · 推荐 push        → 自动带 --mfa-type push 重试。push 是推送到手机让你点
//                          确认，CLI 阻塞等待，全程无需输入，最适合自动化。
//     · 推荐 otp 且本地有 TOTP 密钥 → 自动带 --mfa-type otp 重试，并把本地现算
//                          的动态口令通过标准输入喂给 CLI。
//     · 推荐 mobile/email → 不自动重试。厂商文档要求这类认证由用户在交互终端
//                          完成，且"不得通过参数、日志或聊天消息传递验证码"。
//                          脚本会打印出带 --mfa-type 的重试命令，交给你自己跑。
//
//   验证码怎么传: --mfa-type otp/mobile/email 时 CLI 会提示
//   "Enter xxx verification code:" 并从标准输入读取。本脚本把自身的 stdin 透传给
//   子进程，所以你直接在本脚本的标准输入里敲验证码即可——它不会出现在任何命令行
//   参数、进程列表或日志里。
//
//   TOTP 密钥怎么管:
//     · 放系统环境变量 SEALSUITE_VPN_TOTP_SECRET，值是纯 base32 密钥或完整的
//       otpauth:// URI(会从中解析 secret/digits/period)。不绑定任何项目目录。
//     · 注入方式: 终端用 ~/.zshrc 的 export；launchd 代理用 launchctl setenv
//       (代理不读 ~/.zshrc，所以代理场景必须走 launchctl 或写进它的 plist)。
//     · 脚本运行时现算动态口令(只在计算的那一瞬间存在，不落盘、不进日志)，
//       并通过标准输入提交给 CLI，不经过命令行参数。
//     · --totp-setenv 写入 launchd 会话环境；--totp-new 生成到指定文件。
//     · 不要把密钥贴进聊天(会话记录是持久化的)。
//
//   注意: 脚本以 --format json 发起 connect(厂商文档要求 AI 场景必须显式指定)，
//   因此不会弹出编号选择菜单；未指定 --mfa-type 时 CLI 也不会去读 stdin 做选择，
//   而是直接返回 mfa_selection。
//
// 也可以直接当模块用:
//   import { isSealSuiteVpnConnected, ensureSealSuiteVpnConnected } from './sealsuite-vpn-status.mjs';

import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { readFile, readdir, stat, writeFile, mkdir, unlink } from 'node:fs/promises';
import net from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 显式指定 SEALSUITE_VPN_CLI 时完全替换默认路径，便于测试与异机部署
const CLI_CANDIDATES = process.env.SEALSUITE_VPN_CLI
  ? [process.env.SEALSUITE_VPN_CLI]
  : ['/usr/local/corplink/corplink-cli'];

const LOG_DIR = path.join(homedir(), 'Library/Logs/SealSuite/fe');

// 建隧道实测约 20s，多给点余量
const CLI_CONNECT_TIMEOUT_MS = 120000;
// 仅失败路径兜底用：CLI 查状态要采样速率，固定十几秒
const CLI_STATUS_TIMEOUT_MS = 45000;

// 客户端本地 gRPC 服务端口
const GRPC_HOST = '127.0.0.1';
const GRPC_PORT = 31055;

// 需要从标准输入读验证码的认证方式
const CODE_MFA_TYPES = new Set(['otp', 'mobile', 'email']);

// 认这两个环境变量名: SEALSUITE_VPN_TOTP_SECRET(通用名) 和 SEAL_SECRET(简写)
const TOTP_ENV_NAMES = ['SEALSUITE_VPN_TOTP_SECRET', 'SEAL_SECRET'];

// ---- 本地状态 ----
//
// 两样东西要跨进程记住:
//   1) 服务端上次推荐的二次认证方式。记住它就能在第一次 connect 时直接带上,
//      省掉"先失败一次问推荐"的那一轮 —— 实测那一轮要 ~20s。
//   2) 服务端拒绝连接时的退避窗口。避免被策略拦截时每分钟硬撞一次。
//
// 放在用户级 Application Support，不绑定任何项目目录。
const STATE_DIR = process.env.SEALSUITE_VPN_STATE_DIR
  || path.join(homedir(), 'Library/Application Support/SealSuiteVPN');
const MFA_CACHE_FILE = path.join(STATE_DIR, 'mfa-cache.json');
const BACKOFF_FILE = path.join(STATE_DIR, 'connect-backoff.json');

// 服务端策略拦截的特征。命中就退避，不再每分钟硬重试。
const BLOCK_ERROR_RE = /\(10210002\)|VPN连接请求被阻断|请联系企业管理员|blocked by policy/i;

// 退避阶梯(分钟): 第 1 次 10 分，之后翻倍，封顶 60 分。
const BACKOFF_STEPS_MIN = [10, 20, 40, 60];

async function readJsonFile(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

async function writeJsonFile(file, obj) {
  try {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(obj, null, 2), { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/** 上次服务端推荐的二次认证方式；没有就返回 null */
async function readMfaCache() {
  const obj = await readJsonFile(MFA_CACHE_FILE);
  return obj && typeof obj.recommended === 'string' ? obj.recommended : null;
}

/** 记住服务端推荐的二次认证方式 */
async function writeMfaCache(recommended) {
  if (!recommended || typeof recommended !== 'string') return false;
  return await writeJsonFile(MFA_CACHE_FILE, { recommended, at: Date.now() });
}

/** 读退避状态；没有就返回 null */
async function readBackoff() {
  const obj = await readJsonFile(BACKOFF_FILE);
  if (!obj || typeof obj.until !== 'number') return null;
  return obj;
}

/**
 * 记一次退避。阶梯递增，封顶 60 分钟。
 * @returns {Promise<{until:number,count:number,minutes:number,code:string|null,message:string}>}
 */
async function recordBackoff(message) {
  const prev = await readBackoff();
  const count = prev && typeof prev.count === 'number' ? prev.count + 1 : 1;
  const idx = Math.min(count - 1, BACKOFF_STEPS_MIN.length - 1);
  const minutes = BACKOFF_STEPS_MIN[idx];
  const text = String(message || '');
  const codeMatch = text.match(/\((\d{5,})\)/);
  const state = {
    until: Date.now() + minutes * 60 * 1000,
    count,
    minutes,
    code: codeMatch ? codeMatch[1] : null,
    message: text.slice(0, 200),
    at: Date.now(),
  };
  await writeJsonFile(BACKOFF_FILE, state);
  return state;
}

/** 退避结束(或连上了)就清掉 */
async function clearBackoff() {
  try {
    await unlink(BACKOFF_FILE);
  } catch {
    /* 本来就没有 */
  }
}

/** 这个 MFA 类型能不能无人值守地完成 */
function canAutoMfa(type, totpKey) {
  if (type === 'push') return true;            // 推送到手机点确认，脚本不用输入
  if (type === 'otp') return Boolean(totpKey);  // 本地有 TOTP 密钥才能现算
  return false;                                 // mobile/email 必须人工
}

// CLI 报出来的说法可能随版本变，这些都算"连着"
const CONNECTED_WORDS = new Set(['connected', 'up', 'on', '1', 'true']);

function isConnectedValue(value) {
  if (typeof value !== 'string') return false;
  return CONNECTED_WORDS.has(value.trim().toLowerCase());
}

// ---- TOTP (RFC 6238, HMAC-SHA1) ----

const B32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Decode(input) {
  const s = String(input).replace(/[=+\s]/g, '').toUpperCase();
  if (!s) throw new Error('TOTP 密钥为空');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of s) {
    const idx = B32_ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error(`TOTP 密钥含非法 base32 字符: ${ch}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32_ALPHABET[(value << (5 - bits)) & 31];
  while (out.length % 8 !== 0) out += '=';
  return out;
}

/**
 * 生成 TOTP 动态口令。默认 6 位 / 30 秒步长，兼容主流认证器。
 */
export function generateTotp(secret, { digits = 6, period = 30, timestamp = Date.now() } = {}) {
  const key = base32Decode(secret);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(timestamp / 1000 / period)));
  const h = createHmac('sha1', key).update(counter).digest();
  const off = h[h.length - 1] & 0x0f;
  const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
}

/** 解析密钥文件内容：支持纯 base32 密钥，或完整的 otpauth:// URI */
export function parseTotpKey(text) {
  const raw = String(text).trim();
  if (raw.startsWith('otpauth://')) {
    const u = new URL(raw);
    const secret = u.searchParams.get('secret');
    if (!secret) throw new Error('otpauth URI 里没有 secret 参数');
    return {
      secret,
      digits: Number(u.searchParams.get('digits') || 6),
      period: Number(u.searchParams.get('period') || 30),
    };
  }
  return { secret: raw, digits: 6, period: 30 };
}

/** 读密钥文件，并检查权限(密钥文件应当只有本人可读) */
async function readTotpKey(file) {
  const abs = path.resolve(file);
  const st = await stat(abs);
  if ((st.mode & 0o077) !== 0) {
    console.error(`[sealsuite-vpn] 警告: 密钥文件 ${abs} 权限过宽(${(st.mode & 0o777).toString(8)})，建议 chmod 600`);
  }
  const text = await readFile(abs, 'utf8');
  const key = parseTotpKey(text);
  return { ...key, file: abs };
}

// ---- 密钥来源 ----
//
// 只认系统环境变量，不绑定任何项目目录。
// 注入方式(都是系统级的，与本脚本所在项目无关):
//   终端里用:       在 ~/.zshrc 里加 export SEALSUITE_VPN_TOTP_SECRET=<密钥>
//   launchd 代理用: launchctl setenv SEALSUITE_VPN_TOTP_SECRET <密钥>
//                   (GUI 域会话级，重启登录后失效；要永久化就写进代理 plist 的
//                    EnvironmentVariables，代理不会读 ~/.zshrc)
// 脚本读完会立刻把它从环境里删掉，不会传给 corplink-cli 子进程。

/**
 * 按优先级解析 TOTP 密钥来源:
 *   1. 显式文件   --totp-key-file
 *   2. 环境变量原文 SEALSUITE_VPN_TOTP_SECRET  (读完立刻从 env 删除，不被子进程继承)
 *   3. 环境变量路径 SEALSUITE_VPN_TOTP_KEY
 */
async function resolveTotpKey({ keyFile = null } = {}) {
  if (keyFile) return await readTotpKey(keyFile);

  for (const name of TOTP_ENV_NAMES) {
    const v = process.env[name];
    if (v) {
      // 关键: 立刻从环境里删掉，否则会被 corplink-cli 子进程继承
      delete process.env[name];
      return { ...parseTotpKey(v), file: `env:${name}` };
    }
  }

  const envFile = process.env.SEALSUITE_VPN_TOTP_KEY;
  if (envFile) return await readTotpKey(envFile);

  return null;
}

/** 把密钥写进当前登录会话的 launchd 环境(GUI 域代理可用，重启登录后失效) */
async function setenvForLaunchd(name, value) {
  const res = await run('/bin/launchctl', ['setenv', name, value], { timeout: 5000 });
  return res.ok;
}

/** 读完本进程的标准输入 */
function readAllStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { data += c; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

/** 生成一个新的 TOTP 密钥(供绑定到认证器 App) */
function createTotpKeyText() {
  const secret = base32Encode(randomBytes(20)).replace(/=+$/, '');
  const uri = `otpauth://totp/SealSuite?secret=${secret}&issuer=SealSuite&digits=6&period=30`;
  return { secret, uri };
}

async function createTotpKeyFile(file) {
  const { secret, uri } = createTotpKeyText();
  const abs = path.resolve(file);
  await mkdir(path.dirname(abs), { recursive: true });
  await writeFile(abs, secret + '\n', { mode: 0o600 });
  return { secret, uri, file: abs };
}

// ---- 外部命令 ----

// CLI 提示要验证码时的提示语。corplink-cli 里的原文是 "Enter %s verification code: "
// (二进制里还有 "read verification code: %w" / "read verification code: empty input")。
const OTP_PROMPT_RE = /verification\s+code\s*:/i;

// 兜底: 万一 CLI 改了提示语导致没匹配上，超过这个时间还没匹配就把码写出去，
// 免得 CLI 一直等 stdin 直到 120 秒超时。取 25s 是因为动态口令本身只有 30s 有效期。
const OTP_LAZY_FALLBACK_MS = 25000;

// 输出缓冲上限(原 execFile 的 maxBuffer)
const MAX_OUTPUT = 1024 * 1024;

/**
 * 跑一个外部命令。
 * stdinMode:
 *   'ignore'(默认) —— 立刻给子进程 EOF，避免它读 stdin 时无限阻塞
 *   'inherit'       —— 把本脚本的 stdin 透传给子进程(用于交互输入验证码)
 *   'input'         —— 把 input 写给子进程后关闭(用于喂固定内容)
 *   'otp-lazy'      —— 等子进程真的提示要验证码时，才调用 otpProvider 现算动态口令写入。
 *                      动态口令只有 30 秒有效期，而 CLI 从启动到打印提示之间还有
 *                      握手/建链耗时(实测 40 秒以上)，提前算好写进管道，
 *                      CLI 读到时口令早就过期了。所以必须等提示出现的那一刻才生成。
 */
function run(bin, args, opts = {}) {
  const {
    timeout = 8000,
    stdinMode = 'ignore',
    input = null,
    otpProvider = null,
    promptPattern = OTP_PROMPT_RE,
  } = opts;

  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let answered = false;
    let timedOut = false;
    let timer = null;
    let killTimer = null;
    let fallbackTimer = null;

    let child;
    try {
      child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ ok: false, error: err.message, stdout: '', stderr: '' });
      return;
    }

    // 真正把口令写进去。只写一次。
    const answer = () => {
      if (answered) return;
      answered = true;
      if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = null; }
      try {
        const code = otpProvider ? otpProvider() : input;
        if (code !== null && code !== undefined && code !== '') {
          child.stdin.write(String(code).replace(/\n?$/, '\n'));
        }
      } catch { /* 写不进去就算了 */ }
      try { child.stdin.end(); } catch { /* 已关闭 */ }
    };

    // 盯着子进程的输出，等它提示要验证码
    const scan = (chunk) => {
      if (answered || !otpProvider) return;
      if (promptPattern.test(chunk)) answer();
    };

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => {
      stdout += c;
      if (stdout.length > MAX_OUTPUT) stdout = stdout.slice(-MAX_OUTPUT);
      scan(c);
    });
    child.stderr.on('data', (c) => {
      stderr += c;
      if (stderr.length > MAX_OUTPUT) stderr = stderr.slice(-MAX_OUTPUT);
      scan(c);
    });
    child.stdin.on('error', () => {}); // 子进程提前退出时忽略 EPIPE

    const done = (ok, error) => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (fallbackTimer) clearTimeout(fallbackTimer);
      try { child.stdin.end(); } catch { /* 已关闭 */ }
      resolve({ ok, error, stdout, stderr });
    };

    child.on('error', (err) => done(false, err.message));
    child.on('close', (code) => {
      if (timedOut) {
        done(false, `Command timed out after ${timeout}ms: ${bin} ${args.join(' ')}`);
      } else if (code === 0) {
        done(true, null);
      } else {
        done(false, `Command failed: ${bin} ${args.join(' ')}`);
      }
    });

    if (timeout > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try { child.kill('SIGTERM'); } catch { /* 已退出 */ }
        killTimer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
        }, 3000);
        if (killTimer.unref) killTimer.unref();
      }, timeout);
    }

    if (stdinMode === 'inherit') {
      process.stdin.on('error', () => {});
      process.stdin.pipe(child.stdin);
    } else if (stdinMode === 'input' && input !== null) {
      child.stdin.write(String(input).replace(/\n?$/, '\n'));
      child.stdin.end();
    } else if (stdinMode === 'otp-lazy') {
      // 保持 stdin 开着，等 CLI 提示出现的那一刻再写
      fallbackTimer = setTimeout(answer, OTP_LAZY_FALLBACK_MS);
      if (fallbackTimer.unref) fallbackTimer.unref();
    } else {
      child.stdin.end();
    }
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// 轮询等待某个条件成立
async function waitFor(fn, { timeoutMs, intervalMs = 1500 }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() >= deadline) return null;
    await sleep(intervalMs);
  }
}

// ---- 日志信号 ----

const TS_RE = /^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?)\]/;
const EVENT_RE = /"vpnStatus"\s*:\s*"([^"]*)"/;
const POLL_RE = /vpn\\?"\s*:\s*\{\s*\\?"status\\?"\s*:\s*\\?"([^"\\]+)/;

/**
 * 从客户端日志里取两个 vpn status 信号，各自带上所在行的时间戳。
 */
async function readLogSignals() {
  let names;
  try {
    const all = await readdir(LOG_DIR);
    names = all.filter((n) => n === 'fe-main.log' || n.startsWith('fe-main.log.')).sort();
  } catch {
    return { event: null, poll: null };
  }

  let event = null;
  let poll = null;

  for (const name of names) {
    let text;
    try {
      text = await readFile(path.join(LOG_DIR, name), 'utf8');
    } catch {
      continue;
    }

    for (const line of text.split('\n')) {
      const ts = (TS_RE.exec(line) || [])[1];

      if (line.includes('changeVpnStatus')) {
        const m = EVENT_RE.exec(line);
        if (m && ts) event = { ts, value: m[1], file: name };
      } else if (line.includes('Polling: networkMonitorInstant')) {
        const m = POLL_RE.exec(line);
        if (m && ts) poll = { ts, value: m[1], file: name };
      }
    }
  }

  return { event, poll };
}

/** 取时间戳更新的那个信号；时间戳格式可直接按字符串比较 */
function pickNewer(a, b) {
  if (a && b) return a.ts >= b.ts ? a : b;
  return a || b || null;
}

/** 日志时间戳转成毫秒；解析不了返回 null */
function tsToMs(ts) {
  const t = Date.parse(String(ts).replace(' ', 'T'));
  return Number.isNaN(t) ? null : t;
}

/** 从日志里取当前 vpn status */
async function fromLog() {
  const { event, poll } = await readLogSignals();
  const sig = pickNewer(event, poll);
  if (!sig) return null;

  const kind = sig === event ? 'vpnStatus事件' : '轮询vpn.status';
  const ms = tsToMs(sig.ts);
  return {
    source: `log:${sig.file}/${kind}`,
    raw: sig.value,
    at: sig.ts,
    atMs: ms,
    ageMs: ms === null ? null : Math.max(0, Date.now() - ms),
    connected: isConnectedValue(sig.value),
  };
}

// 客户端进程是否还在
async function isClientAlive() {
  const res = await run('pgrep', ['-f', 'SealSuite.app/Contents/MacOS/SealSuite'], 4000);
  if (!res.ok) return false;
  return res.stdout.trim().length > 0;
}

// 本地 gRPC 端口是否已就绪
function isGrpcReady(timeoutMs = 1500) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: GRPC_HOST, port: GRPC_PORT });
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

// CLI 查状态。仅在"连接后日志没给出确认"这种失败路径兜底用。
async function fromCli() {
  for (const bin of CLI_CANDIDATES) {
    const res = await run(bin, ['vpn', 'status', '--format', 'json'], { timeout: CLI_STATUS_TIMEOUT_MS });
    if (!res.ok) continue;

    let obj = null;
    try {
      obj = JSON.parse(res.stdout.trim());
    } catch {
      const m = res.stdout.match(/\{[^{}]*\}/);
      if (m) {
        try { obj = JSON.parse(m[0]); } catch { obj = null; }
      }
    }
    if (obj && typeof obj.status === 'string') {
      return {
        source: `cli:${bin}`,
        raw: obj.status,
        at: null,
        atMs: null,
        ageMs: null,
        connected: isConnectedValue(obj.status),
      };
    }
  }
  return null;
}

// ---- 判定 ----

/**
 * 判断 SealSuite VPN 是否已连接(只读，纯日志，约 20ms)。
 */
export async function isSealSuiteVpnConnected() {
  // 客户端进程都不在了，隧道必然也不在了，别信日志里的陈旧状态
  if (!(await isClientAlive())) {
    return { connected: false, source: 'client-not-running', raw: null, at: null, ageMs: null };
  }

  const viaLog = await fromLog();
  if (!viaLog) {
    return { connected: false, source: 'no-signal-in-log', raw: null, at: null, ageMs: null };
  }
  return viaLog;
}

// ---- 建隧道(含二次认证处理) ----

/**
 * 调 corplink-cli 建隧道，处理服务端返回的二次认证要求。
 * @returns {Promise<{ok: boolean, reason: string|null, payload: object|null}>}
 */
async function connectVpn({ server, mode, protocol, mfaType, totpKey, steps }) {
  const bin = CLI_CANDIDATES[0];
  const base = ['vpn', 'connect', '--mode', mode, '--protocol', protocol];
  if (server) base.push('--name', server);
  base.push('--format', 'json'); // 厂商要求 AI 场景必须显式指定，否则会弹编号菜单

  const attempt = async (extra, opts = {}) => {
    const res = await run(bin, [...base, ...extra], { timeout: CLI_CONNECT_TIMEOUT_MS, ...opts });
    let payload = null;
    try {
      payload = JSON.parse(res.stdout.trim());
    } catch {
      payload = null;
    }
    return { res, payload };
  };

  // otp/mobile/email 需要从 stdin 读验证码
  const codeStdin = async (mfa) => {
    if (totpKey && mfa === 'otp') {
      // 不在这里就算！动态口令只有 30 秒有效期，而 CLI 从启动到打印
      // "Enter xxx verification code:" 之间还有握手/建链耗时(实测 40 秒以上)。
      // 提前算好写进 stdin 管道，CLI 真正读到时口令已经过期(实测就是��样)。
      // 所以改成 otp-lazy: 等 CLI 提示出现的那一刻才现算并写入。
      // 口令仍然只在计算那一瞬间存在，不落盘、不进日志、不经命令行参数。
      return {
        stdinMode: 'otp-lazy',
        otpProvider: () => generateTotp(totpKey.secret, { digits: totpKey.digits, period: totpKey.period }),
      };
    }
    return { stdinMode: 'inherit', input: null };
  };

  // 服务端回 3002 要求选二次认证方式时，按推荐值重试。
  // 抽成函数，探测和回退两条路径共用。
  const followSelection = async (selection) => {
    const available = Array.isArray(selection.available_mfa_types) ? selection.available_mfa_types : [];
    const recommended = selection.recommended_mfa_type || null;
    steps.push(`服务端要求二次认证(可用: ${available.join('/') || '未知'}${recommended ? `, 推荐: ${recommended}` : ''})`);

    // 记住推荐值：下次 connect 直接带上，省掉一整轮探测(实测 ~20s)
    await writeMfaCache(recommended);

    if (mfaType) {
      // 用户已明确指定方式，不静默降级到别的方式
      steps.push(`指定的 --mfa-type ${mfaType} 不可用，未自动降级`);
      return { res: { ok: false, stderr: '指定的 --mfa-type 不可用' }, payload: selection, reason: 'mfa-unavailable' };
    }

    if (recommended === 'push') {
      // push 是推送到手机点确认，全程无需输入，适合自动化
      steps.push('推荐方式为 push，自动以 --mfa-type push 重试，请在手机上确认');
      return await attempt(['--mfa-type', 'push'], { stdinMode: 'ignore' });
    }
    if (recommended === 'otp' && totpKey) {
      // 本地有 TOTP 密钥 → 自动算码并通过标准输入提交
      steps.push('推荐方式为 otp，用本地 TOTP 密钥自动计算动态口令并重试');
      return await attempt(['--mfa-type', 'otp'], await codeStdin('otp'));
    }
    // 验证码类认证必须由用户在交互终端完成，且不得经由参数/日志/聊天传递
    const hint = selection.retry_command_hint || (mfaType ? `--mfa-type ${mfaType}` : '');
    steps.push(`需人工完成二次认证，请在终端执行: corplink-cli vpn connect ${hint}`.trim());
    steps.push('（验证码请直接在终端里输入，不要写进命令行参数）');
    if (!totpKey) steps.push('若要全自动，可用 SEALSUITE_VPN_TOTP_SECRET 提供 TOTP 密钥');
    return { res: { ok: false, stderr: '需要人工完成二次认证' }, payload: selection, reason: 'mfa-required' };
  };

  // 第一次要带的 MFA 类型:
  //   显式 --mfa-type 优先;否则用上次服务端推荐的(存在状态文件里)。
  //   带上它就能一次 connect 成功，省掉"先失败一次问推荐"的那一轮(实测 ~20s)。
  const cached = mfaType || (await readMfaCache());
  const firstType = canAutoMfa(cached, totpKey) ? cached : null;
  if (cached && !firstType) {
    steps.push(`缓存的 MFA 类型 ${cached} 无法自动完成，本次不带 --mfa-type 探测`);
  } else if (firstType && !mfaType) {
    steps.push(`沿用上次服务端推荐的 MFA 类型: ${firstType}`);
  }

  let out = await attempt(
    firstType ? ['--mfa-type', firstType] : [],
    await codeStdin(firstType)
  );

  if (out.payload && out.payload.stage === 'mfa_selection') {
    out = await followSelection(out.payload);
  } else if (!out.res.ok && firstType && !mfaType) {
    // 缓存的类型这次不灵(服务端改了策略?)→ 退回不带类型再问一次推荐
    steps.push(`缓存的 --mfa-type ${firstType} 本次不可用，退回不带类型重新探测`);
    out = await attempt([], { stdinMode: 'ignore' });
    if (out.payload && out.payload.stage === 'mfa_selection') {
      out = await followSelection(out.payload);
    }
  }

  const { res, payload, reason } = out;

  if (!res.ok) {
    const detail = (res.stderr || res.error || (payload && payload.error) || '').trim().slice(0, 200);
    // payload.error 才是服务端说的原话;res.error 只是 "Command failed: ..." 这类壳
    const message = ((payload && payload.error) || '').trim().slice(0, 200) || detail;
    steps.push(`连接命令失败: ${detail}`);
    return { ok: false, reason: reason || 'connect-failed', payload, message };
  }
  if (payload && payload.error) {
    steps.push(`连接返回错误: ${payload.error}`);
    return { ok: false, reason: 'connect-failed', payload, message: String(payload.error).slice(0, 200) };
  }

  return { ok: true, reason: null, payload, message: null };
}

/**
 * 确保 SealSuite VPN 已连接；没连就把它连上。已连接时不做任何多余动作(幂等)。
 * @param {{ server?: string, mode?: 'split'|'full', protocol?: string, mfaType?: string, totpKey?: object|null }} [opts]
 */
export async function ensureSealSuiteVpnConnected(opts = {}) {
  const server = opts.server || null;
  const mode = opts.mode || 'split';
  const protocol = opts.protocol || 'auto';
  const mfaType = opts.mfaType || null;
  const totpKey = opts.totpKey || null;
  const steps = [];

  // 1) 先快速判一次，已连接直接返回
  const before = await isSealSuiteVpnConnected();
  if (before.connected) {
    return { connected: true, source: before.source, raw: before.raw, at: before.at, ageMs: before.ageMs, steps, action: 'none' };
  }
  steps.push(`初始判定未连接(${before.source})`);

  // 1.5) 服务端刚拒绝过就先退避，别每分钟硬撞一次。
  //     实测被策略拦截(10210002)时每分钟重试一次毫无意义，只是白烧 ~20s/次。
  const backoff = await readBackoff();
  if (backoff && backoff.until > Date.now()) {
    const left = Math.max(1, Math.ceil((backoff.until - Date.now()) / 60000));
    steps.push(`退避中(还剩 ${left} 分钟，${backoff.code ? '错误码 ' + backoff.code : '服务端拒绝'})，本次跳过重连`);
    return {
      connected: false,
      source: 'backoff',
      raw: backoff.message || null,
      at: null,
      ageMs: null,
      steps,
      action: 'skipped',
    };
  }
  if (backoff) {
    await clearBackoff(); // 退避已过期
  }

  // 2) 客户端没跑就拉起来，等它的 gRPC 端口就绪
  if (!(await isClientAlive())) {
    steps.push('SealSuite 未运行，正在拉起');
    await run('open', ['-a', 'SealSuite'], { timeout: 10000 });
    const ready = await waitFor(() => isGrpcReady(1500), { timeoutMs: 45000, intervalMs: 1500 });
    if (!ready) {
      return { connected: false, source: 'client-launch-failed', raw: null, at: null, ageMs: null, steps, action: 'failed' };
    }
    steps.push('SealSuite 已就绪');
  } else if (!(await isGrpcReady(1500))) {
    steps.push('等待客户端 gRPC 端口就绪');
    const ready = await waitFor(() => isGrpcReady(1500), { timeoutMs: 20000, intervalMs: 1500 });
    if (!ready) {
      return { connected: false, source: 'grpc-not-ready', raw: null, at: null, ageMs: null, steps, action: 'failed' };
    }
    steps.push('gRPC 端口已就绪');
  }

  // 3) 建隧道
  const cmdDesc = `corplink-cli vpn connect --mode ${mode}${server ? ` --name ${server}` : ''}${mfaType ? ` --mfa-type ${mfaType}` : ''}`;
  steps.push(`执行 ${cmdDesc}`);
  // 起点取在发起连接之前：vpnStatus 事件是在 connect 返回那一刻写的，
  // 晚于起点，所以用起点(加 2s 容差)就能把"本次连接的事件"与旧事件区分开
  const startedAt = Date.now();
  const conn = await connectVpn({ server, mode, protocol, mfaType, totpKey, steps });

  if (!conn.ok) {
    const message = conn.message || '';
    // 服务端明确拒绝(策略拦截/账号封禁) → 记退避，别再每分钟硬撞
    if (message && BLOCK_ERROR_RE.test(message)) {
      const bo = await recordBackoff(message);
      steps.push(`已记录退避至 ${new Date(bo.until).toLocaleString('zh-CN')}（${bo.minutes} 分钟${bo.code ? '，错误码 ' + bo.code : ''}）`);
    }
    return {
      connected: false,
      source: conn.reason || 'connect-failed',
      raw: conn.payload ? conn.payload.error || conn.payload.status || null : null,
      at: null,
      ageMs: null,
      steps,
      action: 'failed',
    };
  }
  await clearBackoff(); // 连上了，退避作废
  steps.push('连接命令已返回');

  // 4) 等日志里出现比连接开始更晚的 Connected 事件(实测与命令返回同一刻落盘)
  const sig = await waitFor(
    async () => {
      const s = await fromLog();
      if (s && s.connected && (s.atMs === null || s.atMs >= startedAt - 2000)) return s;
      return null;
    },
    { timeoutMs: 30000, intervalMs: 1000 }
  );

  if (sig) {
    steps.push(`已确认连接(日志事件 ${sig.at})`);
    return { connected: true, source: sig.source, raw: sig.raw, at: sig.at, ageMs: sig.ageMs, steps, action: 'connected' };
  }

  // 5) 日志没等到，用 CLI 兜底确认(仅失败路径)
  steps.push('日志未出现新事件，改用 CLI 兜底确认');
  const viaCli = await fromCli();
  if (viaCli && viaCli.connected) {
    steps.push('CLI 确认已连接');
    return { connected: true, source: viaCli.source, raw: viaCli.raw, at: viaCli.at, ageMs: viaCli.ageMs, steps, action: 'connected' };
  }

  steps.push('未能确认连接');
  return { connected: false, source: viaCli ? viaCli.source : 'connect-unconfirmed', raw: viaCli ? viaCli.raw : null, at: null, ageMs: null, steps, action: 'failed' };
}

// ---- 入口 ----

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(
      [
        '判断 SealSuite VPN 是否已连接，输出 true / false。',
        '',
        '  node scripts/sealsuite-vpn-status.mjs              # 只检测(约 20ms)',
        '  node scripts/sealsuite-vpn-status.mjs --connect    # 没连就自动连上(幂等)',
        '  node scripts/sealsuite-vpn-status.mjs --verbose    # 结果 + 判定明细(stderr)',
        '  node scripts/sealsuite-vpn-status.mjs --server "Cloud VPN" --mode split',
        '  node scripts/sealsuite-vpn-status.mjs --connect --mfa-type push',
        '  node scripts/sealsuite-vpn-status.mjs --connect --mfa-type otp --totp-key-file <文件>',
        '  node scripts/sealsuite-vpn-status.mjs --totp-new <文件>   # 生成新的 TOTP 密钥文件',
        '',
        '二次认证:',
        '  --mfa-type push    推送到手机点确认，CLI 阻塞等待，无需输入(最适合自动化)',
        '  --mfa-type otp     CLI 从标准输入读取动态口令。给了 --totp-key-file 就自动',
        '        本地计算并提交；不给就在本脚本的标准输入里手动敲',
        '  --mfa-type mobile|email  同上',
        '  不指定时若服务端要求二次认证:',
        '    推荐 push → 自动以 --mfa-type push 重试',
        '    推荐 otp 且有 --totp-key-file → 自动算码并以 --mfa-type otp 重试',
        '    其余 → 不自动重试，打印出交给你在终端执行的命令',
        '',
        'TOTP 密钥放哪儿(系统环境变量，不绑定项目目录):',
        '',
        '  环境变量  SEALSUITE_VPN_TOTP_SECRET=<base32密钥或otpauth URI>',
        '            SEAL_SECRET=<同上>            (简写，两个名字都认)',
        '    脚本读完会立刻把它从环境里删掉，不会传给 corplink-cli 子进程。',
        '    SEALSUITE_VPN_TOTP_KEY=<密钥文件路径>',
        '',
        '  注入方式:',
        '    终端里用      ~/.zshrc 里加一行 export SEAL_SECRET=<密钥>',
        '    launchd 代理  launchctl setenv SEAL_SECRET <密钥>',
        '                 (代理不读 ~/.zshrc，所以代理场景必须走这条；会话级，',
        '                  重启登录后失效，要永久化就写进代理 plist 的 EnvironmentVariables)',
        '                 脚本也能帮你写: node scripts/sealsuite-vpn-status.mjs --totp-setenv <密钥文件>',
        '',
        '  临时用文件  --totp-key-file <路径>   (建议 chmod 600)',
        '    生成: node scripts/sealsuite-vpn-status.mjs --totp-new <路径>',
        '',
        '  核对用      node scripts/sealsuite-vpn-status.mjs --totp-code',
        '              打印当前动态口令 + 剩余有效秒数，可跟认证器 App 对一下',
        '',
        '  密钥不要贴进聊天 —— 会话记录是持久化的，贴进来就长期留痕。',
        '',
        '环境变量:',
        '  SEALSUITE_VPN_CLI           指定 corplink-cli 路径(默认 /usr/local/corplink/corplink-cli)',
        '  SEALSUITE_VPN_AUTOCONNECT=1 等价于始终带 --connect',
        '  SEALSUITE_VPN_TOTP_KEY      等价于 --totp-key-file',
        '',
        '退出码: 0 判定完成 / 1 判定异常(stdout 仍为 false)',
      ].join('\n')
    );
    return;
  }

  const verbose = argv.includes('--verbose');
  const connect = argv.includes('--connect') || process.env.SEALSUITE_VPN_AUTOCONNECT === '1';

  // --reset-backoff: 手工清掉退避状态(服务端解封 / 策略放开后用)
  if (argv.includes('--reset-backoff')) {
    await clearBackoff();
    console.log('已清除退避状态');
    return;
  }

  let server = null;
  const si = argv.indexOf('--server');
  if (si !== -1 && argv[si + 1] !== undefined) server = argv[si + 1];

  let mode = 'split';
  const di = argv.indexOf('--mode');
  if (di !== -1 && argv[di + 1] !== undefined) mode = argv[di + 1];

  let mfaType = null;
  const fi = argv.indexOf('--mfa-type');
  if (fi !== -1 && argv[fi + 1] !== undefined) mfaType = argv[fi + 1];

  // --totp-new <路径>: 生成密钥文件后直接结束
  const ni = argv.indexOf('--totp-new');
  if (ni !== -1 && argv[ni + 1] !== undefined) {
    const created = await createTotpKeyFile(argv[ni + 1]);
    console.log(`已生成 TOTP 密钥文件: ${created.file} (权限 600)`);
    console.log(`secret: ${created.secret}`);
    console.log(`绑定 URI: ${created.uri}`);
    console.log('把上面的 URI 导入认证器 App；secret 只在这里出现一次，存好文件。');
    return;
  }

  // --totp-setenv [源]: 把密钥写进当前登录会话的 launchd 环境
  //                    GUI 域的 launchd 代理(如 GeeGeeBot 桥接)下次启动就能读到。
  //                    不带源 = 生成一个新密钥(并打印 otpauth URI 供绑定认证器)
  const setenvIdx = argv.indexOf('--totp-setenv');
  if (setenvIdx !== -1) {
    const src = argv[setenvIdx + 1];
    let raw;
    let generated = false;
    try {
      if (!src || src.startsWith('-')) {
        raw = createTotpKeyText().uri;
        generated = true;
      } else {
        raw = src === '-' ? await readAllStdin() : await readFile(path.resolve(src), 'utf8');
      }
    } catch (err) {
      console.error(`[sealsuite-vpn] 读取来源失败: ${err.message}`);
      process.exitCode = 1;
      return;
    }
    raw = raw.trim();
    if (!raw) {
      console.error('[sealsuite-vpn] 来源是空的');
      process.exitCode = 1;
      return;
    }
    try {
      parseTotpKey(raw); // 校验格式
    } catch (err) {
      console.error(`[sealsuite-vpn] 密钥格式不合法: ${err.message}`);
      process.exitCode = 1;
      return;
    }
    const ok = await setenvForLaunchd('SEALSUITE_VPN_TOTP_SECRET', raw);
    if (!ok) {
      console.error('[sealsuite-vpn] launchctl setenv 失败');
      process.exitCode = 1;
      return;
    }
    console.log('已写入当前登录会话的 launchd 环境: SEALSUITE_VPN_TOTP_SECRET');
    console.log('GUI 域的 launchd 代理(比如 GeeGeeBot 桥接)下次启动就能读到。');
    console.log('注意: 这是会话级的，重启登录后失效；要永久化请写进代理 plist 的 EnvironmentVariables。');
    if (generated) {
      console.log(`绑定 URI: ${raw}`);
      console.log('把它导入认证器 App；secret 只在这里出现一次。');
    }
    return;
  }

  // --totp-code: 打印当前动态口令，用于跟认证器 App 核对
  if (argv.includes('--totp-code')) {
    const ci = argv.indexOf('--totp-key-file');
    const cKeyFile = ci !== -1 && argv[ci + 1] !== undefined ? argv[ci + 1] : null;
    let key = null;
    try {
      key = await resolveTotpKey({ keyFile: cKeyFile });
    } catch (err) {
      console.error(`[sealsuite-vpn] 读取 TOTP 密钥失败: ${err.message}`);
      process.exitCode = 1;
      return;
    }
    if (!key) {
      console.error(`[sealsuite-vpn] 没找到 TOTP 密钥(环境变量 ${TOTP_ENV_NAMES.join(' 或 ')})`);
      process.exitCode = 1;
      return;
    }
    const period = key.period || 30;
    const remain = period - (Math.floor(Date.now() / 1000) % period);
    console.log(`当前口令: ${generateTotp(key.secret, { digits: key.digits, period: key.period })}`);
    console.log(`剩余有效: ${remain}s | 周期 ${period}s | ${key.digits} 位 | 来源 ${key.file}`);
    return;
  }

  // 读取 TOTP 密钥(按优先级自动解析)
  let totpKey = null;
  const ki = argv.indexOf('--totp-key-file');
  const keyFile = ki !== -1 && argv[ki + 1] !== undefined ? argv[ki + 1] : null;
  try {
    totpKey = await resolveTotpKey({ keyFile });
  } catch (err) {
    console.error(`[sealsuite-vpn] 读取 TOTP 密钥失败: ${err.message}`);
    console.log('false');
    process.exitCode = 1;
    return;
  }

  const t0 = Date.now();
  const result = connect
    ? await ensureSealSuiteVpnConnected({ server, mode, mfaType, totpKey })
    : await isSealSuiteVpnConnected();
  const ms = Date.now() - t0;

  if (verbose) {
    const age = result.ageMs === null || result.ageMs === undefined ? '-' : `${Math.round(result.ageMs / 1000)}s前`;
    console.error(
      `[sealsuite-vpn] 来源=${result.source} 时间=${result.at ?? '-'} 状态=${age} 原始值=${result.raw ?? 'null'} 判定=${result.connected} 耗时=${ms}ms`
    );
    if (result.steps?.length) {
      for (const s of result.steps) console.error(`[sealsuite-vpn]   · ${s}`);
    }
    const bo = await readBackoff();
    if (bo) {
      const left = Math.min(9999, Math.max(0, Math.ceil((bo.until - Date.now()) / 60000)));
      console.error(`[sealsuite-vpn] 退避状态: 剩余 ${left} 分钟，已退避 ${bo.count} 次，错误码 ${bo.code || '-'}`);
    }
  }
  console.log(result.connected ? 'true' : 'false');
}

// 仅在直接执行时跑 main，被 import 时不执行。
//
// 注意: 不能直接拿 import.meta.url 和 pathToFileURL(process.argv[1]).href 比。
// macOS 上 /tmp、/var 都是 /private/... 的软链，import.meta.url 解析成真实路径，
// pathToFileURL 不会 —— 两者不等时 main() 根本不会跑，脚本静默退出 0，
// 看起来像"检测通过"，实际什么都没做(掉线也不会重连)。两边都取真实路径再比。
function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  let a = entry;
  let b;
  try {
    b = fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
  // 取真实路径再比(消掉 /tmp、/var 这类软链造成的差异)。
  // 取不到就退回原始字符串比较 —— 宁可按老规矩比，也不能退化成"不执行"。
  try { a = realpathSync(a); } catch { /* 路径不存在就按原样比 */ }
  try { b = realpathSync(b); } catch { /* 同上 */ }
  return a === b;
}

if (isDirectRun()) {
  main().catch((err) => {
    console.error('[sealsuite-vpn] 判定失败:', err?.message || err);
    console.log('false');
    process.exitCode = 1;
  });
}
