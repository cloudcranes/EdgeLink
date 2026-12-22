// 主动通知渠道（Webhook / Bark / Telegram / ServerChan / SMTP / 企业微信 / 钉钉 / 飞书）：
// 目标地址安全校验、渠道校验与请求构造/加签、SMTP 最小客户端、失败重试、投递历史、
// 冷却去重与串行发送队列。
// 依赖：node:fs、node:path、node:crypto、node:net、node:tls、node:dns、node:http、node:https、
//       ./config（CONFIG_PATH/readConfig）、./logs（pushServerLog）、./oplog（appendOperation）。
// 安全约束：返回结果、服务日志与投递历史中不得包含渠道 token、密码、secret 或目标 URL 原文。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const tls = require('node:tls');
const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const { CONFIG_PATH, readConfig } = require('./config');
const { pushServerLog } = require('./logs');
const { appendOperation } = require('./oplog');

const NOTIFY_EVENTS = [
  'app_down',
  'app_up',
  'deploy_failed',
  'deploy_partial',
  'deploy_rollback',
  'deploy_rollback_failed',
  'cert_expiring',
  'audit_issue',
  'ddns_error',
  'alert_reminder',
  'alert_escalated',
  'backup_failed',
];

// 事件默认标题/文案：调用方未提供 title/message 时兜底（不影响既有事件的自定义文案）
const EVENT_DEFAULTS = {
  backup_failed: {
    title: '自动备份失败',
    message: '自动备份任务执行失败，请检查备份配置或服务端日志',
  },
  deploy_rollback: {
    title: '部署已自动回滚',
    message: '部署后验证未通过或部署失败，已恢复到部署前快照并重新同步',
  },
  deploy_rollback_failed: {
    title: '部署回滚失败',
    message: '自动回滚部署失败，请立即检查配置、快照与远端服务状态',
  },
};

const CHANNEL_TYPES = new Set(['webhook', 'bark', 'telegram', 'serverchan', 'smtp', 'wecom', 'dingtalk', 'feishu']);
const SMTP_PASSWORD_FIELD = 'password';
const STATE_FILE = path.join(path.dirname(CONFIG_PATH), 'notifications-state.json');
const HISTORY_FILE = path.join(path.dirname(CONFIG_PATH), 'notifications-history.json');
const HISTORY_LIMIT = 100;
const NOTIFY_TIMEOUT_MS = 5000;
const SMTP_TIMEOUT_MS = 10000;
// 失败重试：首次失败后指数退避 200ms / 600ms（最多 2 次重试，即共 3 次尝试），总时长上限避免阻塞告警流程
const RETRY_DELAYS_MS = [200, 600];
const RETRY_MAX = 2;
const RETRY_TOTAL_BUDGET_MS = 3000;
const PRIVATE_TARGET_ERROR = '不允许向本机或内网地址发送通知（可在设置中显式允许内网目标）';
// 记录模块加载时的 fetch 引用，用于区分 Node 原生 fetch 与测试/运行环境替换的 mock fetch
const NATIVE_FETCH = globalThis.fetch;

function isPrivateIPv4(ip) {
  const parts = String(ip).split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 169 && b === 254) return true; // 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24 IETF 协议保留
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 基准测试保留
  if (a >= 224) return true; // 224.0.0.0/4 组播 + 240.0.0.0/4 保留（含广播）
  return false;
}

// 展开 IPv6 为 8 个 16 位整数；非法返回 null
function expandIPv6(ip) {
  let text = String(ip).toLowerCase();
  // 含 zone ID（%eth0/%lo/%0 等）的地址不参与展开：调用方应视为不可信并拒绝
  if (text.includes('%')) return null;
  if (text.includes('.')) {
    // 末尾内嵌 IPv4（如 ::ffff:192.168.1.1）转为两个十六进制分组
    const lastColon = text.lastIndexOf(':');
    const v4 = text.slice(lastColon + 1);
    if (net.isIP(v4) !== 4) return null;
    const parts = v4.split('.').map(Number);
    text = `${text.slice(0, lastColon + 1)}${((parts[0] << 8) | parts[1]).toString(16)}:${(
      (parts[2] << 8) |
      parts[3]
    ).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = 8 - head.length - tail.length;
  if (halves.length === 1 && fill !== 0) return null;
  if (halves.length === 2 && fill < 0) return null;
  const groups = [...head, ...Array(fill > 0 ? fill : 0).fill('0'), ...tail];
  if (groups.length !== 8) return null;
  const nums = groups.map((group) => Number.parseInt(group, 16));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null;
  return nums;
}

function isPrivateIPv6(ip) {
  const raw = String(ip == null ? '' : ip).trim().toLowerCase();
  // 含 % 的 IPv6 zone ID 视为不可信/私网，避免剥离作用域后绕过私网校验
  if (raw.includes('%')) return true;
  const groups = expandIPv6(raw);
  if (!groups) return false;
  const v4From = (hi, lo) => `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  // ::1 环回 / :: 未指定地址
  if (groups.slice(0, 7).every((g) => g === 0) && (groups[7] === 0 || groups[7] === 1)) return true;
  // fe80::/10 链路本地、fec0::/10 站点本地（已废弃）
  if ((groups[0] & 0xffc0) === 0xfe80) return true;
  if ((groups[0] & 0xffc0) === 0xfec0) return true;
  // fc00::/7 唯一本地
  if ((groups[0] & 0xfe00) === 0xfc00) return true;
  // ff00::/8 组播
  if ((groups[0] & 0xff00) === 0xff00) return true;
  // ::ffff:a.b.c.d（IPv4-mapped）与 ::a.b.c.d（IPv4-compatible）
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0) {
    if (groups[5] === 0 || groups[5] === 0xffff) {
      return isPrivateIPv4(v4From(groups[6], groups[7]));
    }
  }
  // ::ffff:0:a.b.c.d（IPv4-translated，RFC 2765）
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0xffff &&
    groups[5] === 0
  ) {
    return isPrivateIPv4(v4From(groups[6], groups[7]));
  }
  // 64:ff9b::/96（NAT64 内嵌 IPv4）
  if (
    groups[0] === 0x0064 &&
    groups[1] === 0xff9b &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0
  ) {
    return isPrivateIPv4(v4From(groups[6], groups[7]));
  }
  // 2002::/16（6to4：内嵌 IPv4 位于第 2、3 组）
  if (groups[0] === 0x2002) {
    return isPrivateIPv4(v4From(groups[1], groups[2]));
  }
  // 2001:0::/32（Teredo：末 32 位按位取反即客户端 IPv4）
  if (groups[0] === 0x2001 && groups[1] === 0) {
    return isPrivateIPv4(v4From((~groups[6]) & 0xffff, (~groups[7]) & 0xffff));
  }
  return false;
}

// 目标地址安全校验：仅 http/https 且有 host；未显式允许时拒绝本机/私网字面量（SSRF 防护）
function isSafeTarget(urlString, allowPrivate = false) {
  const raw = typeof urlString === 'string' ? urlString.trim() : '';
  if (!raw) return { ok: false, error: '目标地址为空' };
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, error: '目标地址格式无效' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: '目标地址仅支持 http/https' };
  }
  if (!parsed.hostname) {
    return { ok: false, error: '目标地址缺少主机名' };
  }

  let host = parsed.hostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  host = host.replace(/\.+$/, '');
  if (!host) return { ok: false, error: '目标地址缺少主机名' };
  // URL 主机若被解析为 %25 zone ID 或直接含 %，一律拒绝（即使 allowPrivate）
  if (host.includes('%')) {
    return { ok: false, error: '目标地址主机不能包含 IPv6 区域标识（%）' };
  }
  if (allowPrivate === true) return { ok: true };
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    return { ok: false, error: PRIVATE_TARGET_ERROR };
  }
  const ipType = net.isIP(host);
  if (ipType === 4 && isPrivateIPv4(host)) {
    return { ok: false, error: PRIVATE_TARGET_ERROR };
  }
  if (ipType === 6 && isPrivateIPv6(host)) {
    return { ok: false, error: PRIVATE_TARGET_ERROR };
  }
  return { ok: true };
}

function hostOfUrl(urlString) {
  const parsed = new URL(String(urlString).trim());
  let host = parsed.hostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  return host.replace(/\.+$/, '');
}

function lookupAll(host) {
  return new Promise((resolve, reject) => {
    dns.lookup(host, { all: true, verbatim: true }, (error, addresses) => {
      if (error) reject(error);
      else resolve(addresses);
    });
  });
}

// 异步目标校验 + 解析结果固定：
// 先做字面量检查，再只解析一次 DNS；任一解析结果为私网/回环/链路本地/保留地址立即拒绝；
// 返回的 pinned 地址用于连接层 lookup，避免 fetch 二次解析造成 DNS rebinding（A4）。
// allowPrivate=true 时跳过 DNS 校验，仅保留 http/https 检查（字面量 IP 仍可被固定）。
async function resolveTargetForRequest(urlString, allowPrivate = false) {
  const literal = isSafeTarget(urlString, allowPrivate);
  if (!literal.ok) return literal;
  let host;
  try {
    host = hostOfUrl(urlString);
  } catch {
    return { ok: false, error: '目标地址格式无效' };
  }
  const literalType = net.isIP(host);
  if (literalType === 4 || literalType === 6) {
    if (!allowPrivate) {
      if (literalType === 4 && isPrivateIPv4(host)) {
        return { ok: false, error: PRIVATE_TARGET_ERROR };
      }
      if (literalType === 6 && isPrivateIPv6(host)) {
        return { ok: false, error: PRIVATE_TARGET_ERROR };
      }
    }
    return {
      ok: true,
      host,
      address: host,
      family: literalType,
      pinned: { address: host, family: literalType },
    };
  }
  if (allowPrivate === true) {
    return { ok: true, host, pinned: null };
  }
  let addresses;
  try {
    addresses = await lookupAll(host);
  } catch {
    return { ok: false, error: '目标域名解析失败' };
  }
  if (!Array.isArray(addresses) || addresses.length === 0) {
    return { ok: false, error: '目标域名解析失败' };
  }
  let chosen = null;
  for (const entry of addresses) {
    const address = typeof entry === 'string' ? entry : entry && entry.address;
    if (typeof address !== 'string' || !address) continue;
    const ipType = net.isIP(address);
    if (ipType !== 4 && ipType !== 6) continue;
    if (ipType === 4 && isPrivateIPv4(address)) return { ok: false, error: PRIVATE_TARGET_ERROR };
    if (ipType === 6 && isPrivateIPv6(address)) return { ok: false, error: PRIVATE_TARGET_ERROR };
    if (!chosen) {
      const entryFamily = entry && Number(entry.family);
      const family = entryFamily === 4 || entryFamily === 6 ? entryFamily : ipType;
      chosen = { address, family };
    }
  }
  if (!chosen) return { ok: false, error: '目标域名解析失败' };
  return {
    ok: true,
    host,
    address: chosen.address,
    family: chosen.family,
    pinned: { address: chosen.address, family: chosen.family },
  };
}

// 兼容旧调用：仅返回 ok/error
async function isSafeTargetResolved(urlString, allowPrivate = false) {
  const resolved = await resolveTargetForRequest(urlString, allowPrivate);
  return resolved.ok ? { ok: true } : { ok: false, error: resolved.error };
}

// 连接层固定 DNS 结果：node:http/https 的 lookup 回调直接返回校验过的地址，不再二次解析
function createPinnedLookup(address, family) {
  const fallbackFamily = net.isIP(address);
  const pinnedFamily = family === 4 || family === 6 ? family : fallbackFamily || 4;
  return function pinnedLookup(hostname, options, callback) {
    let opts = options;
    let cb = callback;
    if (typeof opts === 'function') {
      cb = opts;
      opts = {};
    }
    if (typeof cb !== 'function') return;
    const all = !!(opts && opts.all);
    process.nextTick(() => {
      if (all) cb(null, [{ address, family: pinnedFamily }]);
      else cb(null, address, pinnedFamily);
    });
  };
}

function isMockFetchActive() {
  const current = globalThis.fetch;
  if (typeof current !== 'function') return false;
  if (current !== NATIVE_FETCH) return true;
  let source = '';
  try {
    source = Function.prototype.toString.call(current);
  } catch {
    return false;
  }
  // Node 原生 fetch（undici）源码或原生绑定；其余均视为测试/环境注入的 mock
  return !/(\[native code\]|fetchImpl|undici)/i.test(source);
}

// 连接层固定 IP 的原始 HTTP(S) 请求：不跟随重定向、校验 socket 对端地址、超时可控。
// 返回 { ok, status?, error? }；供真实运行路径使用（测试 mock fetch 时保留 mock 路径）。
function _requestPinned(targetUrl, options = {}) {
  return new Promise((resolve) => {
    const allowPrivate = options.allowPrivate === true;
    const literal = isSafeTarget(targetUrl, allowPrivate);
    if (!literal.ok) {
      resolve({ ok: false, error: literal.error });
      return;
    }
    let parsed;
    try {
      parsed = new URL(String(targetUrl).trim());
    } catch {
      resolve({ ok: false, error: '目标地址格式无效' });
      return;
    }
    const isHttps = parsed.protocol === 'https:';
    const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
    const pinned = options.pinned && options.pinned.address ? options.pinned : null;
    if (pinned) {
      if (String(pinned.address).includes('%')) {
        resolve({ ok: false, error: '目标地址主机不能包含 IPv6 区域标识（%）' });
        return;
      }
      const pinType = net.isIP(pinned.address);
      if (
        !allowPrivate &&
        ((pinType === 4 && isPrivateIPv4(pinned.address)) ||
          (pinType === 6 && isPrivateIPv6(pinned.address)))
      ) {
        resolve({ ok: false, error: PRIVATE_TARGET_ERROR });
        return;
      }
    }
    const timeoutMs =
      Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
        ? Number(options.timeoutMs)
        : NOTIFY_TIMEOUT_MS;
    const headers = { ...(options.headers || {}) };
    // 依据请求体补齐 Content-Length：未设置时 node:http 会对 req.write(body) 退化为 chunked，
    // 严格要求的 WebDAV/S3 网关会返回 411。已有 content-length（大小写无关）时不得覆盖或重复添加。
    if (options.body !== undefined && options.body !== null) {
      const hasContentLength = Object.keys(headers).some(
        (key) => String(key).toLowerCase() === 'content-length',
      );
      if (!hasContentLength) {
        const body = options.body;
        let length;
        if (typeof body === 'string') {
          length = Buffer.byteLength(body, 'utf8');
        } else if (Buffer.isBuffer(body)) {
          length = body.length;
        } else if (ArrayBuffer.isView(body)) {
          length = body.byteLength;
        } else if (
          body instanceof ArrayBuffer ||
          Object.prototype.toString.call(body) === '[object ArrayBuffer]'
        ) {
          length = body.byteLength;
        } else if (body && typeof body.byteLength === 'number') {
          length = body.byteLength;
        } else {
          length = Buffer.byteLength(String(body), 'utf8');
        }
        headers['Content-Length'] = String(length);
      }
    }
    const requestOptions = {
      protocol: parsed.protocol,
      hostname,
      port: parsed.port || (isHttps ? 443 : 80),
      path: `${parsed.pathname || '/'}${parsed.search || ''}`,
      method: options.method || 'POST',
      headers,
      agent: false,
    };
    if (pinned) {
      requestOptions.lookup = createPinnedLookup(pinned.address, Number(pinned.family));
    } else if (typeof options.lookup === 'function') {
      requestOptions.lookup = options.lookup;
    }
    const transport = isHttps ? https : http;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let req;
    try {
      req = transport.request(requestOptions, (res) => {
        const status = typeof res.statusCode === 'number' ? res.statusCode : undefined;
        const remoteAddress =
          (res.socket && res.socket.remoteAddress) || (req.socket && req.socket.remoteAddress) || '';
        res.resume();
        if (!allowPrivate && remoteAddress) {
          const remoteType = net.isIP(String(remoteAddress).replace(/^::ffff:/i, ''));
          const remoteIsV6Mapped = /^::ffff:/i.test(String(remoteAddress));
          const remotePrivate =
            remoteIsV6Mapped
              ? isPrivateIPv6(String(remoteAddress))
              : remoteType === 4
                ? isPrivateIPv4(remoteAddress)
                : remoteType === 6
                  ? isPrivateIPv6(remoteAddress)
                  : false;
          if (remotePrivate) {
            finish({ ok: false, status, error: PRIVATE_TARGET_ERROR });
            return;
          }
        }
        if (status !== undefined && status >= 300 && status < 400) {
          finish({ ok: false, status, error: `HTTP ${status}（重定向已拒绝）` });
          return;
        }
        if (status === undefined || status < 200 || status >= 300) {
          finish({ ok: false, status, error: status !== undefined ? `HTTP ${status}` : '发送失败' });
          return;
        }
        finish({ ok: true, status });
      });
    } catch {
      finish({ ok: false, error: '网络请求失败' });
      return;
    }
    req.setTimeout(timeoutMs, () => {
      const timeoutError = new Error('timeout');
      timeoutError.code = 'ETIMEDOUT';
      req.destroy(timeoutError);
    });
    req.on('error', (error) => {
      if (error && (error.code === 'ETIMEDOUT' || error.name === 'TimeoutError')) {
        finish({ ok: false, error: '发送超时' });
        return;
      }
      finish({ ok: false, error: '网络请求失败' });
    });
    try {
      if (options.body !== undefined && options.body !== null) req.write(options.body);
      req.end();
    } catch {
      finish({ ok: false, error: '网络请求失败' });
    }
  });
}

function channelTargetUrl(channel) {
  const ch = channel && typeof channel === 'object' ? channel : {};
  const type = typeof ch.type === 'string' ? ch.type.trim() : '';
  const rawUrl = typeof ch.url === 'string' ? ch.url.trim() : '';
  const base = rawUrl.replace(/\/+$/, '');
  const token = typeof ch.token === 'string' ? ch.token.trim() : '';
  if (type === 'webhook') return rawUrl;
  if (type === 'wecom' || type === 'dingtalk' || type === 'feishu') return rawUrl;
  if (type === 'bark') return `${base || 'https://api.day.app'}/push`;
  if (type === 'telegram') return `${base || 'https://api.telegram.org'}/bot${token}/sendMessage`;
  if (type === 'serverchan') return `${base || 'https://sctapi.ftqq.com'}/${token}.send`;
  return '';
}

// ---------------- 加签：钉钉（timestamp 毫秒 + sign 查询参数）与飞书（官方自定义机器人规范） ----------------

// 钉钉自定义机器人加签：Base64(HMAC-SHA256(secret, `${timestamp}\n${secret}`))，timestamp 为毫秒字符串
function signDingtalk(secret, timestamp) {
  const key = secret == null ? '' : String(secret);
  const ts = timestamp == null ? '' : String(timestamp);
  return crypto.createHmac('sha256', key).update(`${ts}\n${key}`, 'utf8').digest('base64');
}

function buildDingtalkUrl(urlString, secret, timestamp) {
  const raw = String(urlString || '').trim();
  if (!secret) return raw;
  const ts = timestamp == null ? String(Date.now()) : String(timestamp);
  const sign = signDingtalk(secret, ts);
  try {
    const parsed = new URL(raw);
    parsed.searchParams.set('timestamp', ts);
    parsed.searchParams.set('sign', sign);
    return parsed.toString();
  } catch {
    // 非法 URL 交给后续安全校验拒绝
    return raw;
  }
}

// 飞书自定义机器人官方加签规范（与钉钉不同，按飞书开放平台文档实现）：
// timestamp 为秒级时间戳字符串；sign = Base64(HMAC-SHA256(key=`${timestamp}\n${secret}`, data=''))；
// 请求体同时携带 timestamp 与 sign 字段（不使用查询参数）。
function signFeishu(secret, timestamp) {
  const key = `${String(timestamp == null ? '' : timestamp)}\n${String(secret == null ? '' : secret)}`;
  return crypto.createHmac('sha256', key).update('', 'utf8').digest('base64');
}

// ---------------- SMTP 渠道校验辅助 ----------------

const SMTP_EMAIL_RE =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

function validateSmtpEmail(value) {
  const raw = typeof value === 'string' ? value.trim() : value == null ? '' : String(value).trim();
  if (!raw || raw.length > 254 || /[\r\n]/.test(raw)) return { ok: false, value: raw };
  if (!SMTP_EMAIL_RE.test(raw)) return { ok: false, value: raw };
  return { ok: true, value: raw };
}

// 收件人可为字符串（支持逗号/分号分隔）或数组，统一解析为去重后的地址数组
function parseSmtpRecipients(value) {
  let list;
  if (Array.isArray(value)) list = value;
  else if (typeof value === 'string') list = value.split(/[,;]+/);
  else if (value == null) list = [];
  else list = [value];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const raw = typeof item === 'string' ? item.trim() : item == null ? '' : String(item).trim();
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
  }
  return out;
}

function stripSmtpHost(host) {
  let h = typeof host === 'string' ? host.trim() : host == null ? '' : String(host).trim();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  return h.replace(/\.+$/, '');
}

function normalizeSmtpPort(rawPort, secure) {
  const defaultPort = secure === true ? 465 : 587;
  if (rawPort === undefined || rawPort === null || rawPort === '') {
    return { ok: true, port: defaultPort };
  }
  let num;
  if (typeof rawPort === 'number') {
    num = rawPort;
  } else if (typeof rawPort === 'string' && /^\d+$/.test(rawPort.trim())) {
    num = Number(rawPort.trim());
  } else {
    return { ok: false, error: 'SMTP 端口无效（应为 1-65535）' };
  }
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    return { ok: false, error: 'SMTP 端口无效（应为 1-65535）' };
  }
  return { ok: true, port: num };
}

// 校验 SMTP 主机语法（不解析 DNS；DNS 私网校验在 resolveSmtpHost 中异步完成）
function checkSmtpHostSyntax(rawHost) {
  const raw = typeof rawHost === 'string' ? rawHost.trim() : rawHost == null ? '' : String(rawHost).trim();
  if (!raw) return { ok: false, error: 'SMTP 渠道需要填写主机' };
  if (/[\s/\\@]/.test(raw) || raw.includes('://')) {
    return { ok: false, error: 'SMTP 主机格式无效' };
  }
  // IPv6 zone ID（%eth0/%lo/%0 等）显式拒绝（裸地址与方括号形式都拒绝），不得静默剥离后放行
  if (raw.includes('%')) {
    return { ok: false, error: 'SMTP 主机格式无效（不允许包含 IPv6 区域标识 %）' };
  }
  const host = stripSmtpHost(raw).toLowerCase();
  if (!host) return { ok: false, error: 'SMTP 渠道需要填写主机' };
  if (host.includes('%')) {
    return { ok: false, error: 'SMTP 主机格式无效（不允许包含 IPv6 区域标识 %）' };
  }
  const literalType = net.isIP(host);
  if (literalType === 4 || literalType === 6) {
    return { ok: true, host, ipType: literalType };
  }
  // 括号仅允许包裹 IPv6 字面量
  if (raw.startsWith('[') || raw.endsWith(']')) return { ok: false, error: 'SMTP 主机格式无效' };
  // 类似 IPv4 但非法（如 999.999.999.999）不能当作普通主机名
  if (/^\d+(?:\.\d+)+$/.test(host)) return { ok: false, error: 'SMTP 主机格式无效' };
  if (host.length > 253) return { ok: false, error: 'SMTP 主机格式无效' };
  const label = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?';
  if (!new RegExp(`^${label}(?:\\.${label})*$`).test(host)) {
    return { ok: false, error: 'SMTP 主机格式无效' };
  }
  return { ok: true, host, ipType: 0 };
}

function isPrivateSmtpHostLiteral(host) {
  const raw = typeof host === 'string' ? host.trim() : host == null ? '' : String(host).trim();
  if (raw.includes('%')) return true;
  const h = stripSmtpHost(raw).toLowerCase();
  if (!h) return false;
  if (h.includes('%')) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return true;
  const ipType = net.isIP(h);
  if (ipType === 4) return isPrivateIPv4(h);
  if (ipType === 6) return isPrivateIPv6(h);
  return false;
}

function validateSmtpChannel(channel, allowPrivate) {
  const hostCheck = checkSmtpHostSyntax(channel.host);
  if (!hostCheck.ok) return { ok: false, error: hostCheck.error };
  if (!allowPrivate && isPrivateSmtpHostLiteral(hostCheck.host)) {
    return { ok: false, error: PRIVATE_TARGET_ERROR };
  }
  const secure = channel.secure === true;
  const portCheck = normalizeSmtpPort(channel.port, secure);
  if (!portCheck.ok) return portCheck;

  const fromCheck = validateSmtpEmail(channel.from);
  if (!fromCheck.value) return { ok: false, error: 'SMTP 渠道需要填写发件人' };
  if (!fromCheck.ok) return { ok: false, error: 'SMTP 发件人邮箱格式无效' };

  const recipients = parseSmtpRecipients(channel.to);
  if (recipients.length === 0) return { ok: false, error: 'SMTP 渠道需要填写收件人' };
  for (const recipient of recipients) {
    if (!validateSmtpEmail(recipient).ok) {
      return { ok: false, error: 'SMTP 收件人邮箱格式无效' };
    }
  }
  const user = typeof channel.user === 'string' ? channel.user.trim() : channel.user == null ? '' : String(channel.user).trim();
  if (/[\r\n]/.test(user)) return { ok: false, error: 'SMTP 用户名格式无效' };
  return { ok: true };
}

const CHANNEL_LABELS = {
  wecom: '企业微信',
  dingtalk: '钉钉',
  feishu: '飞书',
};

function validateChannel(channel, config) {
  if (!channel || typeof channel !== 'object' || Array.isArray(channel)) {
    return { ok: false, error: '通知渠道配置无效' };
  }
  const type = typeof channel.type === 'string' ? channel.type.trim() : '';
  if (!CHANNEL_TYPES.has(type)) {
    return { ok: false, error: '不支持的渠道类型' };
  }
  const allowPrivate =
    config && config.notifications && config.notifications.allowPrivateTargets === true;

  if (type === 'smtp') {
    return validateSmtpChannel(channel, allowPrivate);
  }
  if (type === 'wecom' || type === 'dingtalk' || type === 'feishu') {
    const rawUrl = typeof channel.url === 'string' ? channel.url.trim() : '';
    if (!rawUrl) return { ok: false, error: `${CHANNEL_LABELS[type]} 渠道需要填写 URL` };
    return isSafeTarget(rawUrl, allowPrivate);
  }
  if (type === 'webhook' && !String(channel.url || '').trim()) {
    return { ok: false, error: 'Webhook 渠道需要填写 URL' };
  }
  if (type !== 'webhook' && !String(channel.token || '').trim()) {
    return { ok: false, error: `${type} 渠道需要填写 Token` };
  }
  if (type === 'telegram' && !String(channel.chatId || '').trim()) {
    return { ok: false, error: 'Telegram 渠道需要填写 Chat ID' };
  }
  const safe = isSafeTarget(channelTargetUrl(channel), allowPrivate);
  if (!safe.ok) return { ok: false, error: safe.error };
  return { ok: true };
}

// ---------------- 通知请求构造 ----------------

// 统一构造渠道请求：返回 { url, body }；SMTP 由独立会话处理（返回 null）。
// options.now 可用于钉钉/飞书加签固定时间（毫秒），未提供时取当前时间。
function buildChannelRequest(channel, payload, options = {}) {
  const ch = channel && typeof channel === 'object' ? channel : {};
  const type = typeof ch.type === 'string' ? ch.type.trim() : '';
  const data = payload && typeof payload === 'object' ? payload : {};
  const event = data.event == null ? '' : String(data.event);
  const title = data.title == null ? '' : String(data.title);
  const message = data.message == null ? '' : String(data.message);
  const target = data.target == null ? '' : String(data.target);
  const level = data.level == null ? 'info' : String(data.level);
  const nowMs =
    options && Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const time = data.time == null ? new Date(nowMs).toISOString() : String(data.time);
  const text = `${title}\n${message}`;

  if (type === 'webhook') {
    return { url: channelTargetUrl(ch), body: { event, title, message, target, level, time } };
  }
  if (type === 'bark') {
    return {
      url: channelTargetUrl(ch),
      body: {
        device_key: String(ch.token || '').trim(),
        title,
        body: message,
        group: 'EdgeLink',
      },
    };
  }
  if (type === 'telegram') {
    return {
      url: channelTargetUrl(ch),
      body: {
        chat_id: String(ch.chatId || '').trim(),
        text,
        disable_web_page_preview: true,
      },
    };
  }
  if (type === 'serverchan') {
    return { url: channelTargetUrl(ch), body: { title, desp: message } };
  }
  if (type === 'wecom') {
    return {
      url: channelTargetUrl(ch),
      body: { msgtype: 'text', text: { content: text } },
    };
  }
  if (type === 'dingtalk') {
    const rawUrl = channelTargetUrl(ch);
    const secret = typeof ch.secret === 'string' ? ch.secret.trim() : '';
    const timestamp = String(nowMs);
    const url = secret ? buildDingtalkUrl(rawUrl, secret, timestamp) : rawUrl;
    return {
      url,
      body: { msgtype: 'text', text: { content: text } },
    };
  }
  if (type === 'feishu') {
    const rawUrl = channelTargetUrl(ch);
    const secret = typeof ch.secret === 'string' ? ch.secret.trim() : '';
    // 飞书官方自定义机器人签名：timestamp 使用秒级时间戳字符串；secret 为空时不携带签名字段
    const timestamp = String(Math.floor(nowMs / 1000));
    const body = { msg_type: 'text', content: { text } };
    if (secret) {
      body.timestamp = timestamp;
      body.sign = signFeishu(secret, timestamp);
    }
    return { url: rawUrl, body };
  }
  if (type === 'smtp') return null;
  return null;
}

// ---------------- SMTP 最小客户端：主机解析、MIME 构造、会话（EHLO/STARTTLS/AUTH LOGIN/MAIL/RCPT/DATA） ----------------

// 解析 SMTP 主机并做私网校验：字面量 IP、localhost/.local 直接判定；域名解析结果任一为私网/保留段即拒绝；
// allowPrivate=true 时跳过私网校验（与 HTTP 通知 allowPrivateTargets 语义一致）。
async function resolveSmtpHost(host, allowPrivate = false) {
  const rawText = typeof host === 'string' ? host.trim() : host == null ? '' : String(host).trim();
  if (rawText.includes('%')) {
    return { ok: false, error: 'SMTP 主机格式无效（不允许包含 IPv6 区域标识 %）' };
  }
  const check = checkSmtpHostSyntax(host);
  if (!check.ok) return { ok: false, error: check.error };
  const clean = check.host;
  if (clean.includes('%')) {
    return { ok: false, error: 'SMTP 主机格式无效（不允许包含 IPv6 区域标识 %）' };
  }
  const literalType = net.isIP(clean);
  if (literalType === 4 || literalType === 6) {
    if (!allowPrivate) {
      if (literalType === 4 && isPrivateIPv4(clean)) return { ok: false, error: PRIVATE_TARGET_ERROR };
      if (literalType === 6 && isPrivateIPv6(clean)) return { ok: false, error: PRIVATE_TARGET_ERROR };
    }
    return {
      ok: true,
      host: clean,
      address: clean,
      family: literalType,
      pinned: { address: clean, family: literalType },
    };
  }
  if (!allowPrivate && isPrivateSmtpHostLiteral(clean)) {
    return { ok: false, error: PRIVATE_TARGET_ERROR };
  }
  if (allowPrivate === true) {
    return { ok: true, host: clean, pinned: null };
  }
  let addresses;
  try {
    addresses = await lookupAll(clean);
  } catch {
    return { ok: false, error: 'SMTP 主机域名解析失败' };
  }
  if (!Array.isArray(addresses) || addresses.length === 0) {
    return { ok: false, error: 'SMTP 主机域名解析失败' };
  }
  let chosen = null;
  for (const entry of addresses) {
    const address = typeof entry === 'string' ? entry : entry && entry.address;
    if (typeof address !== 'string' || !address) continue;
    const ipType = net.isIP(address);
    if (ipType !== 4 && ipType !== 6) continue;
    if (ipType === 4 && isPrivateIPv4(address)) return { ok: false, error: PRIVATE_TARGET_ERROR };
    if (ipType === 6 && isPrivateIPv6(address)) return { ok: false, error: PRIVATE_TARGET_ERROR };
    if (!chosen) {
      const entryFamily = entry && Number(entry.family);
      const family = entryFamily === 4 || entryFamily === 6 ? entryFamily : ipType;
      chosen = { address, family };
    }
  }
  if (!chosen) return { ok: false, error: 'SMTP 主机域名解析失败' };
  return {
    ok: true,
    host: clean,
    address: chosen.address,
    family: chosen.family,
    pinned: { address: chosen.address, family: chosen.family },
  };
}

function sanitizeMailHeader(value) {
  return String(value == null ? '' : value)
    .replace(/[\r\n]+/g, ' ')
    .trim();
}

// 构造 MIME 文本邮件（UTF-8 base64 正文）；支持 to 为字符串或数组，也兼容 (from, to, subject, text) 位置参数
function buildSmtpMessage(input, maybeTo, maybeSubject, maybeText) {
  let data;
  if (typeof input === 'string') {
    data = { from: input, to: maybeTo, subject: maybeSubject, text: maybeText };
  } else {
    data = input && typeof input === 'object' ? input : {};
  }
  const from = sanitizeMailHeader(data.from);
  const recipients = parseSmtpRecipients(data.to);
  const to = recipients.join(', ');
  const subject = sanitizeMailHeader(data.subject);
  let rawText = '';
  if (data.text !== undefined) rawText = data.text;
  else if (data.body !== undefined) rawText = data.body;
  else if (data.message !== undefined) rawText = data.message;
  else if (data.content !== undefined) rawText = data.content;
  const bodyText = rawText == null ? '' : String(rawText);
  const encodedBody = Buffer.from(bodyText, 'utf8').toString('base64');
  const lines = [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    encodedBody,
  ];
  return `${lines.join('\r\n')}\r\n`;
}

function dotStuffSmtpData(message) {
  const normalized = String(message == null ? '' : message).replace(/\r?\n/g, '\r\n');
  const withEnd = normalized.endsWith('\r\n') ? normalized : `${normalized}\r\n`;
  return withEnd
    .split('\r\n')
    .map((line) => (line.startsWith('.') ? `.${line}` : line))
    .join('\r\n');
}

// SMTP 行读取器：支持多行响应（250-... 直到 250 ...），响应先到会入队，避免同步 mock socket 丢数据
function createSmtpLineReader(socket) {
  let buffer = '';
  const queue = [];
  let pending = null;
  let failure = null;
  let partial = null;

  const pushResponse = (response) => {
    if (pending) {
      const waiter = pending;
      pending = null;
      waiter.resolve(response);
    } else {
      queue.push(response);
    }
  };

  const parseLine = (line) => {
    const match = /^(\d{3})([ -])(.*)$/.exec(line);
    if (!match) {
      partial = null;
      pushResponse({ code: 0, lines: [line], text: line });
      return;
    }
    const code = Number(match[1]);
    const separator = match[2];
    const fullLine = `${match[1]}${match[2]}${match[3]}`;
    if (!partial || partial.code !== code) {
      partial = { code, lines: [fullLine] };
    } else {
      partial.lines.push(fullLine);
    }
    if (separator === ' ') {
      const response = { code, lines: partial.lines, text: partial.lines.join('\n') };
      partial = null;
      pushResponse(response);
    }
  };

  const processBuffer = () => {
    while (true) {
      const match = /\r?\n/.exec(buffer);
      if (!match) break;
      const line = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      parseLine(line);
    }
  };

  const onData = (chunk) => {
    buffer += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    processBuffer();
  };
  const fail = (error) => {
    const err = error instanceof Error ? error : new Error(String(error || 'connection error'));
    if (!failure) failure = err;
    if (pending) {
      const waiter = pending;
      pending = null;
      waiter.reject(err);
    }
  };
  const onError = (error) => fail(error);
  const onClose = () => {
    if (!failure) {
      const err = new Error('connection closed');
      err.code = 'ECONNRESET';
      fail(err);
    }
  };

  socket.on('data', onData);
  socket.on('error', onError);
  socket.on('close', onClose);

  const readResponse = () => {
    if (queue.length > 0) return Promise.resolve(queue.shift());
    if (failure) return Promise.reject(failure);
    if (pending) pending.reject(Object.assign(new Error('reader busy'), { code: 'EBUSY' }));
    return new Promise((resolve, reject) => {
      pending = { resolve, reject };
    });
  };

  const detach = () => {
    if (typeof socket.removeListener === 'function') {
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
    }
  };

  return { readResponse, detach };
}

function smtpSocketFailure(error) {
  const code = error && error.code;
  const name = error && error.name;
  if (code === 'ETIMEDOUT' || name === 'TimeoutError' || name === 'AbortError') {
    return { ok: false, error: 'SMTP 发送超时', retryable: true };
  }
  return { ok: false, error: 'SMTP 连接失败', retryable: true };
}

function smtpResponseFailure(response, kind = 'command') {
  const code = response && typeof response.code === 'number' ? response.code : 0;
  if (kind === 'auth') return { ok: false, error: 'SMTP 认证失败', retryable: false, code };
  const retryable = code >= 400 && code < 500;
  return { ok: false, error: `SMTP 服务响应异常（${code || '无响应'}）`, retryable, code };
}

async function sendSmtpCommand(reader, socket, command, expectedCodes, kind = 'command') {
  let responsePromise;
  try {
    responsePromise = reader.readResponse();
    socket.write(`${command}\r\n`);
  } catch (error) {
    return smtpSocketFailure(error);
  }
  let response;
  try {
    response = await responsePromise;
  } catch (error) {
    return smtpSocketFailure(error);
  }
  const code = response && response.code;
  if (!Array.isArray(expectedCodes) || !expectedCodes.includes(code)) {
    return smtpResponseFailure(response, kind);
  }
  return { ok: true, code, response };
}

function responseAdvertises(response, keyword) {
  const lines = response && Array.isArray(response.lines) ? response.lines : [];
  const pattern = new RegExp(`\\b${String(keyword).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
  return lines.some((line) => pattern.test(String(line).replace(/^\d{3}[ -]?/, '')));
}

function waitForTlsConnect(socket, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (error) reject(error);
      else resolve(socket);
    };
    socket.once('secureConnect', () => finish());
    socket.once('error', (error) => finish(error));
    if (Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0) {
      timer = setTimeout(() => {
        const error = new Error('timeout');
        error.code = 'ETIMEDOUT';
        try {
          socket.destroy(error);
        } catch {
          // ignore
        }
        finish(error);
      }, Number(timeoutMs));
      if (typeof timer.unref === 'function') timer.unref();
    }
  });
}

function connectSmtpSocket(options) {
  return new Promise((resolve, reject) => {
    const host = options.host;
    const port = options.port;
    const secure = options.secure === true;
    const lookup =
      typeof options.lookup === 'function'
        ? options.lookup
        : options.pinned && options.pinned.address
          ? createPinnedLookup(options.pinned.address, options.pinned.family)
          : undefined;
    const base = { host, port };
    if (lookup) base.lookup = lookup;
    const timeoutMs =
      Number.isFinite(Number(options.connectTimeoutMs)) && Number(options.connectTimeoutMs) > 0
        ? Number(options.connectTimeoutMs)
        : SMTP_TIMEOUT_MS;
    let socket;
    let settled = false;
    let timer = null;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (error) {
        try {
          if (socket) socket.destroy();
        } catch {
          // ignore
        }
        reject(error);
      } else {
        resolve(socket);
      }
    };
    try {
      if (secure) {
        const tlsOptions = {
          ...base,
          servername: net.isIP(host) ? undefined : host,
          rejectUnauthorized: options.rejectUnauthorized !== false,
          ...(options.tlsOptions && typeof options.tlsOptions === 'object' ? options.tlsOptions : {}),
        };
        socket = tls.connect(tlsOptions);
        socket.once('secureConnect', () => finish());
      } else {
        socket = net.createConnection(base);
        socket.once('connect', () => finish());
      }
      socket.once('error', (error) => finish(error));
      timer = setTimeout(() => {
        const error = new Error('timeout');
        error.code = 'ETIMEDOUT';
        finish(error);
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    } catch (error) {
      finish(error);
    }
  });
}

async function upgradeSmtpSocket(socket, options) {
  if (typeof options.upgradeToTls === 'function') {
    return options.upgradeToTls(socket, {
      host: options.host,
      port: options.port,
      servername: net.isIP(options.host) ? undefined : options.host,
      rejectUnauthorized: options.rejectUnauthorized !== false,
    });
  }
  const tlsSocket = tls.connect({
    socket,
    servername: net.isIP(options.host) ? undefined : options.host,
    rejectUnauthorized: options.rejectUnauthorized !== false,
    ...(options.tlsOptions && typeof options.tlsOptions === 'object' ? options.tlsOptions : {}),
  });
  return waitForTlsConnect(tlsSocket, options.timeoutMs || SMTP_TIMEOUT_MS);
}

// 运行 SMTP 会话：支持 runSmtpSession(options) 与 runSmtpSession(socket, options) 两种调用方式；
// 可注入 socket / createConnection / upgradeToTls 便于离线测试；真实场景使用 node:net / node:tls。
async function runSmtpSession(socketOrOptions, maybeOptions) {
  let options;
  let initialSocket = null;
  if (socketOrOptions && typeof socketOrOptions.write === 'function' && typeof socketOrOptions.on === 'function') {
    initialSocket = socketOrOptions;
    options = { ...(maybeOptions && typeof maybeOptions === 'object' ? maybeOptions : {}), socket: socketOrOptions };
  } else {
    options = socketOrOptions && typeof socketOrOptions === 'object' ? socketOrOptions : {};
    initialSocket = options.socket || null;
  }

  const secure = options.secure === true;
  const portCheck = normalizeSmtpPort(options.port, secure);
  const host = stripSmtpHost(options.host);
  const opts = {
    ...options,
    host,
    port: portCheck.ok ? portCheck.port : secure ? 465 : 587,
    secure,
  };

  let socket = initialSocket;
  if (!socket) {
    try {
      if (typeof opts.createConnection === 'function') {
        socket = await opts.createConnection({
          host: opts.host,
          port: opts.port,
          secure: opts.secure,
          lookup: opts.lookup,
          pinned: opts.pinned || null,
          tlsOptions: opts.tlsOptions || {},
        });
      } else {
        socket = await connectSmtpSocket(opts);
      }
    } catch (error) {
      return smtpSocketFailure(error);
    }
  }
  if (!socket || typeof socket.write !== 'function' || typeof socket.on !== 'function') {
    return { ok: false, error: 'SMTP 连接失败', retryable: false };
  }

  let reader = createSmtpLineReader(socket);
  let success = false;
  const timeoutMs =
    Number.isFinite(Number(opts.timeoutMs)) && Number(opts.timeoutMs) > 0
      ? Number(opts.timeoutMs)
      : SMTP_TIMEOUT_MS;
  if (typeof socket.setTimeout === 'function') {
    socket.setTimeout(timeoutMs, () => {
      try {
        const error = new Error('timeout');
        error.code = 'ETIMEDOUT';
        socket.destroy(error);
      } catch {
        // ignore
      }
    });
  }

  try {
    let greeting;
    try {
      greeting = await reader.readResponse();
    } catch (error) {
      return smtpSocketFailure(error);
    }
    if (!greeting || greeting.code !== 220) return smtpResponseFailure(greeting);

    const ehloName = opts.ehloName || 'edgelink.local';
    let ehlo = await sendSmtpCommand(reader, socket, `EHLO ${ehloName}`, [250]);
    if (!ehlo.ok) return ehlo;

    const advertisesStartTls = responseAdvertises(ehlo.response, 'STARTTLS');
    // 非 secure 连接默认强制 STARTTLS（587 等明文端口遭降级或服务器未通告时拒绝发送凭据）
    const requireStartTls =
      !secure && opts.requireStartTls !== false && opts.disableStartTls !== true;
    let tlsUpgraded = false;
    if (!opts.secure && advertisesStartTls && opts.disableStartTls !== true) {
      const startTls = await sendSmtpCommand(reader, socket, 'STARTTLS', [220]);
      if (!startTls.ok) return startTls;
      reader.detach();
      reader = null;
      let upgraded;
      try {
        upgraded = await upgradeSmtpSocket(socket, opts);
      } catch {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
        return { ok: false, error: 'SMTP STARTTLS 升级失败', retryable: true };
      }
      if (!upgraded || typeof upgraded.write !== 'function' || typeof upgraded.on !== 'function') {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
        return { ok: false, error: 'SMTP STARTTLS 升级失败', retryable: true };
      }
      socket = upgraded;
      tlsUpgraded = true;
      reader = createSmtpLineReader(socket);
      if (typeof socket.setTimeout === 'function') {
        socket.setTimeout(timeoutMs, () => {
          try {
            const error = new Error('timeout');
            error.code = 'ETIMEDOUT';
            socket.destroy(error);
          } catch {
            // ignore
          }
        });
      }
      ehlo = await sendSmtpCommand(reader, socket, `EHLO ${ehloName}`, [250]);
      if (!ehlo.ok) return ehlo;
    } else if (requireStartTls) {
      return { ok: false, error: 'SMTP 服务器不支持 STARTTLS，已拒绝明文发送凭据', retryable: false };
    }
    // 纵深防御：强制 STARTTLS 的明文连接未完成 TLS 升级时绝不进入 AUTH LOGIN
    if (requireStartTls && !tlsUpgraded) {
      return { ok: false, error: 'SMTP 服务器未完成 STARTTLS 升级，已拒绝明文发送凭据', retryable: false };
    }

    const user =
      opts.user != null
        ? String(opts.user).trim()
        : opts.username != null
          ? String(opts.username).trim()
          : '';
    const password =
      opts[SMTP_PASSWORD_FIELD] != null
        ? String(opts[SMTP_PASSWORD_FIELD])
        : opts.password != null
          ? String(opts.password)
          : opts.pass != null
            ? String(opts.pass)
            : opts.password != null
              ? String(opts.password)
              : '';
    if (user || password) {
      let auth = await sendSmtpCommand(reader, socket, 'AUTH LOGIN', [334], 'auth');
      if (!auth.ok) return auth;
      auth = await sendSmtpCommand(
        reader,
        socket,
        Buffer.from(user, 'utf8').toString('base64'),
        [334],
        'auth',
      );
      if (!auth.ok) return auth;
      auth = await sendSmtpCommand(
        reader,
        socket,
        Buffer.from(password, 'utf8').toString('base64'),
        [235],
        'auth',
      );
      if (!auth.ok) return auth;
    }

    const from = opts.from == null ? '' : String(opts.from).trim();
    const recipients = parseSmtpRecipients(opts.to);
    let command = await sendSmtpCommand(reader, socket, `MAIL FROM:<${from}>`, [250]);
    if (!command.ok) return command;
    for (const recipient of recipients) {
      command = await sendSmtpCommand(reader, socket, `RCPT TO:<${recipient}>`, [250, 251]);
      if (!command.ok) return command;
    }
    command = await sendSmtpCommand(reader, socket, 'DATA', [354]);
    if (!command.ok) return command;

    let rawText = '';
    if (opts.text !== undefined) rawText = opts.text;
    else if (opts.body !== undefined) rawText = opts.body;
    else if (opts.message !== undefined) rawText = opts.message;
    let message;
    try {
      message =
        typeof opts.rawMessage === 'string'
          ? opts.rawMessage
          : buildSmtpMessage({ from, to: opts.to, subject: opts.subject, text: rawText });
    } catch {
      return { ok: false, error: 'SMTP 邮件构造失败', retryable: false };
    }
    const stuffed = dotStuffSmtpData(message);
    let dataPromise;
    try {
      dataPromise = reader.readResponse();
      socket.write(`${stuffed}.\r\n`);
    } catch (error) {
      return smtpSocketFailure(error);
    }
    let dataResponse;
    try {
      dataResponse = await dataPromise;
    } catch (error) {
      return smtpSocketFailure(error);
    }
    if (!dataResponse || dataResponse.code !== 250) return smtpResponseFailure(dataResponse);

    success = true;
    try {
      if (typeof socket.setTimeout === 'function') socket.setTimeout(0);
      socket.write('QUIT\r\n');
    } catch {
      // QUIT 失败不影响已投递结果
    }
    try {
      if (typeof socket.end === 'function') socket.end();
    } catch {
      // ignore
    }
    return { ok: true };
  } finally {
    if (reader) {
      try {
        reader.detach();
      } catch {
        // ignore
      }
    }
    if (!success) {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
  }
}

async function sendSmtpChannel(channel, payload, config, options = {}) {
  const allowPrivate =
    config && config.notifications && config.notifications.allowPrivateTargets === true;
  const resolved = await resolveSmtpHost(channel.host, allowPrivate);
  if (!resolved.ok) return { ok: false, error: resolved.error, retryable: false };
  const secure = channel.secure === true;
  const portCheck = normalizeSmtpPort(channel.port, secure);
  const data = payload && typeof payload === 'object' ? payload : {};
  const title = data.title == null ? '' : String(data.title);
  const message = data.message == null ? '' : String(data.message);
  const text = message || title;
  const password = channel[SMTP_PASSWORD_FIELD] == null ? '' : String(channel[SMTP_PASSWORD_FIELD]);
  const sessionOptions = {
    host: resolved.host,
    port: portCheck.ok ? portCheck.port : secure ? 465 : 587,
    secure,
    // 非 secure 连接一律强制 STARTTLS，服务器不支持或升级失败时不发送任何凭据
    requireStartTls: !secure,
    user: channel.user == null ? '' : String(channel.user).trim(),
    [SMTP_PASSWORD_FIELD]: password,
    from: channel.from == null ? '' : String(channel.from).trim(),
    to: channel.to,
    subject: title || 'EdgeLink 通知',
    text,
    lookup: resolved.pinned
      ? createPinnedLookup(resolved.pinned.address, resolved.pinned.family)
      : undefined,
    timeoutMs:
      Number.isFinite(Number(options.smtpTimeoutMs)) && Number(options.smtpTimeoutMs) > 0
        ? Number(options.smtpTimeoutMs)
        : SMTP_TIMEOUT_MS,
  };
  return runSmtpSession(sessionOptions);
}

async function sendToChannelDetailed(channel, payload, config, options = {}) {
  const check = validateChannel(channel, config);
  if (!check.ok) return { ok: false, error: check.error, retryable: false };

  const type = String(channel.type || '').trim();
  if (type === 'smtp') {
    return sendSmtpChannel(channel, payload, config, options);
  }

  const targetUrl = channelTargetUrl(channel);
  const allowPrivate =
    config && config.notifications && config.notifications.allowPrivateTargets === true;
  // DNS 解析兜底并固定解析结果：域名解析到本机/内网/保留段一律拒绝；真实连接层复用该结果防 rebinding（A4）
  const resolved = await resolveTargetForRequest(targetUrl, allowPrivate);
  if (!resolved.ok) return { ok: false, error: resolved.error, retryable: false };

  const request = buildChannelRequest(channel, payload, options);
  if (!request || !request.url) {
    return { ok: false, error: '不支持的渠道类型', retryable: false };
  }
  const requestUrl = request.url;
  const body = request.body;

  // 真实运行路径：使用连接层固定 IP 的 http/https 请求，避免二次 DNS 解析与自动重定向（A4）；
  // 测试/环境替换了 global.fetch 时保留原 mock 路径以兼容离线测试。
  if (!isMockFetchActive()) {
    const pinnedResult = await _requestPinned(requestUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      pinned: resolved.pinned || null,
      allowPrivate,
      timeoutMs: NOTIFY_TIMEOUT_MS,
    });
    if (!pinnedResult.ok) {
      const status = pinnedResult.status;
      const retryable =
        pinnedResult.retryable !== undefined
          ? pinnedResult.retryable === true
          : status === undefined || status >= 500;
      return {
        ok: false,
        error: pinnedResult.error || '发送失败',
        retryable,
        status,
        code: status,
      };
    }
    return { ok: true };
  }

  let response;
  try {
    response = await fetch(requestUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      // 禁止自动跟随重定向：3xx 一律按失败处理，避免重定向到内网目标绕过 SSRF 防护
      redirect: 'manual',
      signal: AbortSignal.timeout(NOTIFY_TIMEOUT_MS),
    });
  } catch (error) {
    const name = error && error.name;
    if (name === 'TimeoutError' || name === 'AbortError') {
      return { ok: false, error: '发送超时', retryable: true };
    }
    return { ok: false, error: '网络请求失败', retryable: true };
  }

  const status = response && typeof response.status === 'number' ? response.status : undefined;
  const failed =
    !response ||
    response.ok === false ||
    (status !== undefined && (status < 200 || status >= 300));
  if (failed) {
    let error = status !== undefined ? `HTTP ${status}` : '发送失败';
    if (status !== undefined && status >= 300 && status < 400) {
      error = `HTTP ${status}（重定向已拒绝）`;
    }
    const retryable = status === undefined || status >= 500;
    return { ok: false, error, retryable, status, code: status };
  }
  return { ok: true };
}

async function sendToChannel(channel, payload, config) {
  const outcome = await sendToChannelDetailed(channel, payload, config);
  if (outcome.ok) return { ok: true };
  return { ok: false, error: outcome.error || '发送失败' };
}

function readState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    // 状态文件缺失或损坏按空状态处理
  }
  return {};
}

function chmodBestEffort(target, mode) {
  try {
    fs.chmodSync(target, mode);
  } catch {
    // 忽略：Windows 等平台不支持 POSIX mode 位
  }
}

function writeState(state) {
  try {
    const dir = path.dirname(STATE_FILE);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodBestEffort(dir, 0o700);
    const tmp = `${STATE_FILE}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, STATE_FILE);
    chmodBestEffort(STATE_FILE, 0o600);
  } catch {
    // 状态写入失败不得阻断通知主流程
  }
}

function clearNotificationState() {
  try {
    fs.unlinkSync(STATE_FILE);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.warn(`通知状态清理失败: ${error.message}`);
    }
  }
}

// ---------------- 投递历史：脱敏、环形缓冲（100 条）与原子写 ----------------

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 错误信息脱敏：去除 URL 路径/查询串/用户凭据、常见 token/secret/password 字段值与已知渠道凭据原文
function sanitizeHistoryError(message, context) {
  let text = message == null ? '' : String(message);
  // URL 仅保留协议与主机名（可选端口），路径与查询参数（常含 access_token/sign/key）全部移除
  text = text.replace(/\b(?:https?|smtps?):\/\/[^\s"'<>]+/gi, (match) => {
    try {
      const parsed = new URL(match);
      return `${parsed.protocol}//${parsed.hostname}${parsed.port ? `:${parsed.port}` : ''}`;
    } catch {
      return '[url]';
    }
  });
  // 凭据字段（query/键值形式）
  text = text.replace(
    /\b(access[_-]?token|token|secret|password|passwd|{{PASSWORD_qfblaubpa}}|sign|key|api[_-]?key|authorization|auth)=([^\s&;,'"<>]+)/gi,
    '$1=[REDACTED]',
  );
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
  text = text.replace(/\?[^\s"'<>]+/g, '');
  // 已知渠道凭据原文（含 URL 编码形式）
  const secrets = [];
  if (typeof context === 'string') {
    secrets.push(context);
  } else if (context && typeof context === 'object') {
    if (Array.isArray(context.secrets)) {
      for (const item of context.secrets) {
        if (typeof item === 'string') secrets.push(item);
      }
    }
    for (const key of ['token', 'secret', SMTP_PASSWORD_FIELD, 'pass', '{{PASSWORD_qfblaubpa}}', 'accessKeySecret']) {
      if (typeof context[key] === 'string') secrets.push(context[key]);
    }
  }
  const uniqueSecrets = [...new Set(secrets.map((item) => item.trim()).filter((item) => item.length >= 3))];
  for (const secret of uniqueSecrets) {
    text = text.split(secret).join('[REDACTED]');
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) text = text.split(encoded).join('[REDACTED]');
  }
  // 清理控制字符并限制长度
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ').replace(/\s+/g, ' ').trim();
  return text.slice(0, 500);
}

function normalizeHistoryEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  let time;
  if (typeof raw.time === 'string' && raw.time.trim()) time = raw.time.trim();
  else if (typeof raw.time === 'number' && Number.isFinite(raw.time)) time = new Date(raw.time).toISOString();
  else time = new Date().toISOString();
  const ok = raw.ok === true;
  const rawError = raw.error == null ? '' : String(raw.error);
  return {
    time,
    event: raw.event == null ? '' : String(raw.event),
    channelId: raw.channelId == null ? '' : String(raw.channelId),
    channelType: raw.channelType == null ? '' : String(raw.channelType),
    ok,
    error: ok ? '' : sanitizeHistoryError(rawError, raw),
  };
}

function readNotificationHistory() {
  try {
    const parsed = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item) => normalizeHistoryEntry(item))
      .filter(Boolean)
      .slice(-HISTORY_LIMIT);
  } catch {
    return [];
  }
}

function writeNotificationHistory(list) {
  try {
    const dir = path.dirname(HISTORY_FILE);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodBestEffort(dir, 0o700);
    const tmp = `${HISTORY_FILE}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, HISTORY_FILE);
    chmodBestEffort(HISTORY_FILE, 0o600);
  } catch {
    // 历史写入失败不得阻断通知主流程
  }
}

// 追加投递历史：保留最新 100 条（按时间追加顺序，读取路由返回时再倒序最新在前）
function appendNotificationHistory(entries) {
  const list = Array.isArray(entries) ? entries : [entries];
  const normalized = list.map((item) => normalizeHistoryEntry(item)).filter(Boolean);
  const existing = readNotificationHistory();
  if (normalized.length === 0) return existing;
  const next = [...existing, ...normalized];
  while (next.length > HISTORY_LIMIT) next.shift();
  writeNotificationHistory(next);
  return next;
}

function clearNotificationHistory() {
  try {
    fs.unlinkSync(HISTORY_FILE);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.warn(`通知历史清理失败: ${error.message}`);
    }
  }
}

// ---------------- 失败重试：网络错误/5xx/可重试异常指数退避 200ms→600ms，4xx 不重试 ----------------

function defaultRetrySleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function sendChannelWithRetry(channel, payload, config, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const maxRetries =
    Number.isInteger(opts.maxRetries) && opts.maxRetries >= 0 ? opts.maxRetries : RETRY_MAX;
  const delays =
    Array.isArray(opts.retryDelays) && opts.retryDelays.length > 0
      ? opts.retryDelays
      : RETRY_DELAYS_MS;
  const sleep = typeof opts.sleep === 'function' ? opts.sleep : defaultRetrySleep;
  const budgetRaw = opts.totalBudgetMs;
  const budgetMs =
    budgetRaw !== undefined && Number.isFinite(Number(budgetRaw)) && Number(budgetRaw) >= 0
      ? Number(budgetRaw)
      : RETRY_TOTAL_BUDGET_MS;
  const startedReal = Date.now();
  let scheduledElapsed = 0;
  let last = null;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      last = await sendToChannelDetailed(channel, payload, config, opts);
    } catch {
      last = { ok: false, error: '发送失败', retryable: false };
    }
    if (last && last.ok) return last;
    if (!last || last.retryable !== true) return last || { ok: false, error: '发送失败', retryable: false };
    if (attempt >= maxRetries) break;
    const delayRaw = delays[Math.min(attempt, delays.length - 1)];
    const delay = Number.isFinite(Number(delayRaw)) && Number(delayRaw) >= 0 ? Number(delayRaw) : 0;
    const spent = Math.max(scheduledElapsed, Date.now() - startedReal);
    if (spent + delay > budgetMs) break;
    if (delay > 0) await sleep(delay);
    scheduledElapsed += delay;
  }
  return last || { ok: false, error: '发送失败', retryable: false };
}

async function runEmit(event, payload, options = {}) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const config = readConfig();
  const cfg = config.notifications || {};
  if (!cfg.enabled) {
    return { skipped: 'disabled', results: [] };
  }

  const channels = Array.isArray(cfg.channels) ? cfg.channels : [];
  const matched = channels.filter((channel) => {
    if (!channel || typeof channel !== 'object') return false;
    if (channel.enabled === false) return false;
    const events = Array.isArray(channel.events) ? channel.events : [];
    return events.length === 0 || events.includes(event);
  });
  if (matched.length === 0) {
    return { skipped: 'no-channels', results: [] };
  }

  const eventText = event == null ? '' : String(event);
  const key = p.key ? String(p.key) : `${eventText}:${p.target ? String(p.target) : ''}`;
  const now = Date.now();
  const cooldownRaw = Number(cfg.cooldownSec);
  const cooldownSec = Number.isFinite(cooldownRaw) && cooldownRaw >= 0 ? cooldownRaw : 300;
  const state = readState();
  if (
    Object.prototype.hasOwnProperty.call(state, key) &&
    typeof state[key] === 'number' &&
    Number.isFinite(state[key]) &&
    now - state[key] < cooldownSec * 1000
  ) {
    return { skipped: 'cooldown', results: [] };
  }

  const results = [];
  const defaults = EVENT_DEFAULTS[eventText] || {};
  const sendPayload = { ...p, event };
  if ((sendPayload.title === undefined || sendPayload.title === null || sendPayload.title === '') && defaults.title) {
    sendPayload.title = defaults.title;
  }
  if (
    (sendPayload.message === undefined || sendPayload.message === null || sendPayload.message === '') &&
    defaults.message
  ) {
    sendPayload.message = defaults.message;
  }
  for (const channel of matched) {
    const outcome = await sendChannelWithRetry(channel, sendPayload, config, options);
    const item = {
      channelId: channel.id,
      name: channel.name || '',
      ok: !!outcome.ok,
    };
    if (!outcome.ok) item.error = outcome.error || '发送失败';
    results.push(item);
    // 每个渠道记录一条最终投递结果（重试过程不逐次记录）；错误脱敏后落盘
    appendNotificationHistory({
      time: new Date().toISOString(),
      event: eventText,
      channelId: channel.id == null ? '' : String(channel.id),
      channelType: channel.type == null ? '' : String(channel.type).trim(),
      ok: !!outcome.ok,
      error: outcome.ok ? '' : sanitizeHistoryError(outcome.error || '发送失败', channel),
    });
  }

  const okCount = results.filter((item) => item.ok).length;
  const total = results.length;
  // 仅当至少一个渠道成功时才记录冷却时间：全部失败不消耗冷却窗口，避免失败事件被静默吞掉且无法重试
  if (okCount > 0) {
    state[key] = now;
    writeState(state);
  }

  const title = p.title ? String(p.title) : '';
  pushServerLog(
    '通知',
    okCount > 0 ? 'ok' : 'error',
    `${eventText}${title ? `：${title}` : ''}（成功${okCount}/${total} 渠道）`,
  );
  if (okCount === 0) {
    appendOperation({
      action: 'notify',
      status: 'failed',
      summary: `${eventText} 通知发送失败`,
    });
  }
  return { results };
}

// 串行队列：内部 promise 链永不 reject，避免单次失败阻断后续通知
let emitChain = Promise.resolve();

function emit(event, payload = {}, options = {}) {
  const job = emitChain.then(() => runEmit(event, payload, options));
  emitChain = job.then(
    () => undefined,
    () => undefined,
  );
  return job.then(
    (result) => result,
    () => ({ skipped: 'error', results: [] }),
  );
}

module.exports = {
  NOTIFY_EVENTS,
  EVENT_DEFAULTS,
  CHANNEL_TYPES,
  STATE_FILE,
  HISTORY_FILE,
  HISTORY_LIMIT,
  isSafeTarget,
  isPrivateIPv4,
  isPrivateIPv6,
  isMockFetchActive,
  resolveTargetForRequest,
  isSafeTargetResolved,
  createPinnedLookup,
  _requestPinned,
  channelTargetUrl,
  validateChannel,
  signDingtalk,
  buildDingtalkUrl,
  signFeishu,
  buildChannelRequest,
  buildSmtpMessage,
  resolveSmtpHost,
  runSmtpSession,
  sendToChannelDetailed,
  sendToChannel,
  appendNotificationHistory,
  readNotificationHistory,
  clearNotificationHistory,
  sanitizeHistoryError,
  sendChannelWithRetry,
  runEmit,
  emit,
  emitNotification: emit,
  clearNotificationState,
};
