// 主动通知渠道（Webhook / Bark / Telegram / ServerChan）：
// 目标地址安全校验、渠道校验与请求构造、冷却去重与串行发送队列。
// 依赖：node:fs、node:path、node:crypto、node:net、./config（CONFIG_PATH/readConfig）、
//       ./logs（pushServerLog）、./oplog（appendOperation）。
// 安全约束：返回结果与服务日志中不得包含渠道 token 或目标 URL 原文。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const dns = require('node:dns');
const { CONFIG_PATH, readConfig } = require('./config');
const { pushServerLog } = require('./logs');
const { appendOperation } = require('./oplog');

const NOTIFY_EVENTS = [
  'app_down',
  'app_up',
  'deploy_failed',
  'deploy_partial',
  'cert_expiring',
  'audit_issue',
  'ddns_error',
];

const CHANNEL_TYPES = new Set(['webhook', 'bark', 'telegram', 'serverchan']);
const STATE_FILE = path.join(path.dirname(CONFIG_PATH), 'notifications-state.json');
const NOTIFY_TIMEOUT_MS = 5000;
const PRIVATE_TARGET_ERROR = '不允许向本机或内网地址发送通知（可在设置中显式允许内网目标）';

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
  const groups = expandIPv6(ip);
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
  if (allowPrivate === true) return { ok: true };

  let host = parsed.hostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  host = host.replace(/\.+$/, '');
  if (!host) return { ok: false, error: '目标地址缺少主机名' };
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

// 异步目标校验：先做字面量检查，再解析 DNS 并拒绝任一私网/回环/链路本地/保留地址解析结果
// （allowPrivate=true 时跳过 DNS 校验，仅保留 http/https 检查）。用于发送前兜底，防 DNS 绕过。
async function isSafeTargetResolved(urlString, allowPrivate = false) {
  const literal = isSafeTarget(urlString, allowPrivate);
  if (!literal.ok) return literal;
  if (allowPrivate === true) return { ok: true };
  let host;
  try {
    host = hostOfUrl(urlString);
  } catch {
    return { ok: false, error: '目标地址格式无效' };
  }
  if (net.isIP(host)) return { ok: true };
  let addresses;
  try {
    addresses = await lookupAll(host);
  } catch {
    return { ok: false, error: '目标域名解析失败' };
  }
  if (!Array.isArray(addresses) || addresses.length === 0) {
    return { ok: false, error: '目标域名解析失败' };
  }
  for (const entry of addresses) {
    const address = typeof entry === 'string' ? entry : entry && entry.address;
    if (typeof address !== 'string' || !address) continue;
    const ipType = net.isIP(address);
    if (ipType === 4 && isPrivateIPv4(address)) return { ok: false, error: PRIVATE_TARGET_ERROR };
    if (ipType === 6 && isPrivateIPv6(address)) return { ok: false, error: PRIVATE_TARGET_ERROR };
  }
  return { ok: true };
}

function channelTargetUrl(channel) {
  const ch = channel && typeof channel === 'object' ? channel : {};
  const type = typeof ch.type === 'string' ? ch.type.trim() : '';
  const rawUrl = typeof ch.url === 'string' ? ch.url.trim() : '';
  const base = rawUrl.replace(/\/+$/, '');
  const token = typeof ch.token === 'string' ? ch.token.trim() : '';
  if (type === 'webhook') return rawUrl;
  if (type === 'bark') return `${base || 'https://api.day.app'}/push`;
  if (type === 'telegram') return `${base || 'https://api.telegram.org'}/bot${token}/sendMessage`;
  if (type === 'serverchan') return `${base || 'https://sctapi.ftqq.com'}/${token}.send`;
  return '';
}

function validateChannel(channel, config) {
  if (!channel || typeof channel !== 'object' || Array.isArray(channel)) {
    return { ok: false, error: '通知渠道配置无效' };
  }
  const type = typeof channel.type === 'string' ? channel.type.trim() : '';
  if (!CHANNEL_TYPES.has(type)) {
    return { ok: false, error: '不支持的渠道类型' };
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
  const allowPrivate =
    config && config.notifications && config.notifications.allowPrivateTargets === true;
  const safe = isSafeTarget(channelTargetUrl(channel), allowPrivate);
  if (!safe.ok) return { ok: false, error: safe.error };
  return { ok: true };
}

async function sendToChannel(channel, payload, config) {
  const check = validateChannel(channel, config);
  if (!check.ok) return { ok: false, error: check.error };

  const type = String(channel.type || '').trim();
  const targetUrl = channelTargetUrl(channel);
  const allowPrivate =
    config && config.notifications && config.notifications.allowPrivateTargets === true;
  // DNS 解析兜底：域名解析到本机/内网/保留段一律拒绝，避免只校验字面量被绕过
  const resolved = await isSafeTargetResolved(targetUrl, allowPrivate);
  if (!resolved.ok) return { ok: false, error: resolved.error };
  const data = payload && typeof payload === 'object' ? payload : {};
  const event = data.event == null ? '' : String(data.event);
  const title = data.title == null ? '' : String(data.title);
  const message = data.message == null ? '' : String(data.message);
  const target = data.target == null ? '' : String(data.target);
  const level = data.level == null ? 'info' : String(data.level);
  const time = data.time == null ? new Date().toISOString() : String(data.time);

  let body;
  if (type === 'webhook') {
    body = { event, title, message, target, level, time };
  } else if (type === 'bark') {
    body = {
      device_key: String(channel.token || '').trim(),
      title,
      body: message,
      group: 'EdgeLink',
    };
  } else if (type === 'telegram') {
    body = {
      chat_id: String(channel.chatId || '').trim(),
      text: `${title}\n${message}`,
      disable_web_page_preview: true,
    };
  } else if (type === 'serverchan') {
    body = { title, desp: message };
  } else {
    return { ok: false, error: '不支持的渠道类型' };
  }

  let response;
  try {
    response = await fetch(targetUrl, {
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
      return { ok: false, error: '发送超时' };
    }
    return { ok: false, error: '网络请求失败' };
  }

  const status = response && typeof response.status === 'number' ? response.status : undefined;
  const failed =
    !response ||
    response.ok === false ||
    (status !== undefined && (status < 200 || status >= 300));
  if (failed) {
    return { ok: false, error: status !== undefined ? `HTTP ${status}` : '发送失败' };
  }
  return { ok: true };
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

async function runEmit(event, payload) {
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
  const sendPayload = { ...p, event };
  for (const channel of matched) {
    const outcome = await sendToChannel(channel, sendPayload, config);
    const item = {
      channelId: channel.id,
      name: channel.name || '',
      ok: !!outcome.ok,
    };
    if (!outcome.ok) item.error = outcome.error || '发送失败';
    results.push(item);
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

function emit(event, payload = {}) {
  const job = emitChain.then(() => runEmit(event, payload));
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
  STATE_FILE,
  isSafeTarget,
  isSafeTargetResolved,
  channelTargetUrl,
  validateChannel,
  sendToChannel,
  emit,
  clearNotificationState,
};
