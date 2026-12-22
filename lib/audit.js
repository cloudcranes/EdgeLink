// 审计/安全事件外送（Webhook / Syslog）与鉴权失败持久化审计。
// 依赖：node:fs、node:path、node:crypto、node:os、node:net、node:dgram、
//       ./config（CONFIG_PATH/readConfig）、./logs（pushServerLog/sanitizeLogPath）、
//       ./notify（SSRF 安全解析与固定 IP 请求；仅复用纯函数，不反向依赖 oplog 以避免循环）。
// 安全约束：hmacSecret、凭据、原始请求头与完整 URL 不得进入日志/响应/事件摘要；
// 外送失败仅记录安全错误文本。测试环境默认不自动发起真实网络请求（mock fetch 或注入 transport 除外）。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const net = require('net');
const dgram = require('dgram');
const { CONFIG_PATH, readConfig } = require('./config');
const { pushServerLog, sanitizeLogPath } = require('./logs');
const {
  resolveTargetForRequest,
  _requestPinned,
  isMockFetchActive,
  isPrivateIPv4,
  isPrivateIPv6,
} = require('./notify');

const AUDIT_QUEUE_LIMIT = 500;
const WEBHOOK_TIMEOUT_MS = 5000;
const SYSLOG_TIMEOUT_MS = 3000;
const RETRY_DELAY_MS = 50;
const SUMMARY_MAX = 500;
const AUTH_FAILURES_FILE = path.join(path.dirname(CONFIG_PATH), 'auth-failures.jsonl');
const AUTH_FAILURES_KEEP_FILES = 3;
const AUTH_FAILURES_MAX_BYTES = (() => {
  const raw = process.env.AUTH_FAILURES_MAX_BYTES || process.env.EDGELINK_AUTH_FAILURES_MAX_BYTES;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 2 * 1024 * 1024;
})();

const PRIVATE_AUDIT_ERROR =
  '不允许向本机或内网地址发送审计事件（可在设置中显式允许内网目标）';

function freshStats() {
  return {
    enqueued: 0,
    sent: 0,
    failed: 0,
    dropped: 0,
    skipped: 0,
    retried: 0,
  };
}

const queue = [];
let stats = freshStats();
let pumpPromise = null;
let immediateHandle = null;
let forceFlush = false;
let testTransport = null;

function safeText(value, maxLen) {
  let text = '';
  try {
    if (typeof value === 'string') text = value;
    else if (value === undefined || value === null) text = '';
    else text = String(value);
  } catch {
    text = '';
  }
  if (typeof maxLen === 'number' && maxLen >= 0) return text.slice(0, maxLen);
  return text;
}

function safeTrim(value, maxLen) {
  return safeText(value, maxLen).trim();
}

// 严格字符串化：不可字符串化的畸形值向上抛出，由 normalizeAuditEvent 统一判定为无效事件
function strictText(value, maxLen) {
  let text;
  if (typeof value === 'string') text = value;
  else if (value === undefined || value === null) text = '';
  else text = String(value);
  if (typeof maxLen === 'number' && maxLen >= 0) return text.slice(0, maxLen);
  return text;
}

function isTestEnv() {
  return !!process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV === 'test';
}

function authFailuresMaxBytes() {
  const raw = process.env.AUTH_FAILURES_MAX_BYTES || process.env.EDGELINK_AUTH_FAILURES_MAX_BYTES;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : AUTH_FAILURES_MAX_BYTES;
}

function chmodBestEffort(target, mode) {
  try {
    fs.chmodSync(target, mode);
  } catch {
    // Windows 等平台不支持 POSIX mode 位，忽略
  }
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
}

// ======================== 事件规范化与签名 ========================

function normalizeLevel(raw, status, action) {
  if (typeof raw === 'string') {
    const lv = raw.trim().toLowerCase();
    if (lv === 'warning') return 'warn';
    if (lv === 'critical' || lv === 'fatal') return 'error';
    if (lv === 'info' || lv === 'warn' || lv === 'error') return lv;
  }
  const statusText = safeTrim(status, 32).toLowerCase();
  if (statusText === 'failed' || statusText === 'error' || statusText === 'failure') return 'error';
  if (statusText === 'partial' || statusText === 'warn' || statusText === 'warning') return 'warn';
  const actionText = safeTrim(action, 80).toLowerCase();
  if (actionText === 'auth_failed' || actionText === 'forbidden') return 'warn';
  return 'info';
}

function normalizeActor(actor) {
  const src = actor && typeof actor === 'object' ? actor : {};
  const ip = strictText(src.ip, 100).trim();
  const via = strictText(src.via, 100).trim();
  let label =
    src.label !== undefined && src.label !== null ? strictText(src.label, 100).trim() : '';
  if (!label && via.startsWith('token:')) label = via.slice('token:'.length, 106);
  return { ip, via, label };
}

function normalizeTime(value) {
  if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 64);
  if (typeof value === 'number' && Number.isFinite(value)) {
    try {
      return new Date(value).toISOString();
    } catch {
      return new Date().toISOString();
    }
  }
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString();
  return new Date().toISOString();
}

function normalizeStatus(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return safeTrim(value, 50);
}

function normalizeAuditEvent(event) {
  try {
    if (!event || typeof event !== 'object') return null;
    const action = safeTrim(event.action, 80) || 'unknown';
    const status = normalizeStatus(event.status);
    const level = normalizeLevel(event.level, event.status, event.action);
    return {
      time: normalizeTime(event.time),
      level,
      action,
      status,
      actor: normalizeActor(event.actor),
      summary: safeText(event.summary, SUMMARY_MAX),
    };
  } catch {
    // 畸形/不可序列化事件（如属性 getter 抛错）直接判为无效，不抛给调用方
    return null;
  }
}

function buildAuditPayload(event) {
  return normalizeAuditEvent(event);
}

function signAuditWebhook(timestamp, body, secret) {
  const ts = safeText(timestamp);
  const text = safeText(body);
  const key = safeText(secret);
  const hex = crypto.createHmac('sha256', key).update(`${ts}.${text}`, 'utf8').digest('hex');
  return `sha256=${hex}`;
}

// ======================== 队列与外送 ========================

function getAuditStats() {
  return {
    ...stats,
    queued: queue.length,
    processing: !!pumpPromise,
  };
}

function resetAuditStats() {
  stats = freshStats();
  // 测试重置接口同时清空待处理队列与已排期的泵，避免上一用例遗留事件串入下一用例
  queue.length = 0;
  if (immediateHandle) {
    clearImmediate(immediateHandle);
    immediateHandle = null;
  }
}

function _setAuditTransportForTests(transport) {
  testTransport = typeof transport === 'function' ? transport : null;
}

function _resetAuditForTests() {
  resetAuditStats();
  queue.length = 0;
  if (immediateHandle) {
    clearImmediate(immediateHandle);
    immediateHandle = null;
  }
  testTransport = null;
}

function schedulePump() {
  if (pumpPromise || immediateHandle) return;
  immediateHandle = setImmediate(() => {
    immediateHandle = null;
    startPump();
  });
  if (immediateHandle && typeof immediateHandle.unref === 'function') immediateHandle.unref();
}

function emitAuditEvent(event) {
  try {
    const normalized = normalizeAuditEvent(event);
    if (!normalized) return false;
    stats.enqueued += 1;
    if (queue.length >= AUDIT_QUEUE_LIMIT) {
      const overflow = queue.length - AUDIT_QUEUE_LIMIT + 1;
      queue.splice(0, overflow);
      stats.dropped += overflow;
    }
    queue.push(normalized);
    schedulePump();
    return true;
  } catch {
    // 非阻塞：任何异常都不得抛给业务调用方
    return false;
  }
}

// 解析配置中的 sink；仅在 enabled 由调用方判断。不完整或非法目标视为未配置。
function resolveAuditSink(auditCfg) {
  const audit = auditCfg && typeof auditCfg === 'object' ? auditCfg : {};
  const raw = audit.sink && typeof audit.sink === 'object' && !Array.isArray(audit.sink) ? audit.sink : {};
  const type = raw.type === 'syslog' ? 'syslog' : 'webhook';
  if (type === 'webhook') {
    const url = safeTrim(raw.url, 2048);
    if (!url) return { configured: false, type: 'webhook', error: 'Webhook URL 不能为空' };
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return { configured: false, type: 'webhook', error: 'Webhook 地址格式无效' };
    }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
      return { configured: false, type: 'webhook', error: 'Webhook 地址仅支持 http/https' };
    }
    return {
      configured: true,
      type: 'webhook',
      url,
      host: '',
      port: 0,
      protocol: '',
      hmacSecret: raw.hmacSecret == null ? '' : String(raw.hmacSecret),
    };
  }
  const host = safeTrim(raw.host, 255).replace(/^\[|\]$/g, '');
  if (!host) return { configured: false, type: 'syslog', error: 'Syslog 主机不能为空' };
  const portNum = Number(raw.port);
  const port = Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535 ? portNum : 0;
  if (!port) return { configured: false, type: 'syslog', error: 'Syslog 端口无效' };
  const protocol = safeTrim(raw.protocol, 16).toLowerCase();
  if (protocol !== 'udp' && protocol !== 'tcp') {
    return { configured: false, type: 'syslog', error: 'Syslog 协议无效' };
  }
  return {
    configured: true,
    type: 'syslog',
    url: '',
    host,
    port,
    protocol,
    hmacSecret: raw.hmacSecret == null ? '' : String(raw.hmacSecret),
  };
}

function canAutoDeliver(sink) {
  if (!isTestEnv()) return true;
  if (testTransport) return true;
  if (sink.type === 'webhook') return isMockFetchActive();
  // syslog 在测试环境默认延后，避免自动向真实网络发包；可通过注入 transport 或 flushAuditQueue 驱动
  return process.env.EDGELINK_AUDIT_TEST_NETWORK === '1';
}

async function sendWebhookOnce(event, sink, config, transport) {
  const payload = event;
  const body = JSON.stringify(payload);
  const timestamp = new Date().toISOString();
  const signature = signAuditWebhook(timestamp, body, sink.hmacSecret || '');
  const headers = {
    'Content-Type': 'application/json',
    'X-Edgelink-Timestamp': timestamp,
    'X-Edgelink-Signature': signature,
  };
  const auditCfg = config && config.audit ? config.audit : {};
  const allowPrivate = auditCfg.allowPrivateTargets === true;

  if (transport) {
    try {
      const res = await transport({ type: 'webhook', event: payload, body, headers, url: sink.url, allowPrivate });
      return res && res.ok === true
        ? { ok: true, status: res.status }
        : { ok: false, status: res && res.status, error: (res && res.error) || '发送失败' };
    } catch {
      return { ok: false, error: '发送失败' };
    }
  }

  let resolved;
  try {
    resolved = await resolveTargetForRequest(sink.url, allowPrivate);
  } catch {
    return { ok: false, error: '目标地址校验失败' };
  }
  if (!resolved || !resolved.ok) {
    return { ok: false, error: (resolved && resolved.error) || '目标地址无效' };
  }

  // 真实运行路径：连接层固定 DNS 解析结果，禁止重定向跟随，避免二次解析与 SSRF 绕过
  if (!isMockFetchActive()) {
    const result = await _requestPinned(sink.url, {
      method: 'POST',
      headers,
      body,
      pinned: resolved.pinned || null,
      allowPrivate,
      timeoutMs: WEBHOOK_TIMEOUT_MS,
    });
    if (!result || !result.ok) {
      const out = { ok: false, error: (result && result.error) || '发送失败' };
      if (result && result.status !== undefined) out.status = result.status;
      return out;
    }
    return { ok: true, status: result.status };
  }

  // 测试/环境替换了 global.fetch：沿用 mock fetch 路径
  try {
    const response = await fetch(sink.url, {
      method: 'POST',
      headers,
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    const status = response && typeof response.status === 'number' ? response.status : undefined;
    const failed =
      !response ||
      response.ok === false ||
      (status !== undefined && (status < 200 || status >= 300));
    if (failed) {
      return { ok: false, status, error: status !== undefined ? `HTTP ${status}` : '发送失败' };
    }
    return { ok: true, status };
  } catch (error) {
    const name = error && error.name;
    if (name === 'TimeoutError' || name === 'AbortError') {
      return { ok: false, error: '发送超时' };
    }
    return { ok: false, error: '网络请求失败' };
  }
}

async function resolveSyslogTarget(sink, auditCfg) {
  const allowPrivate = auditCfg && auditCfg.allowPrivateTargets === true;
  const host = safeTrim(sink.host, 255);
  const port = sink.port;
  const protocol = sink.protocol;
  if (!host) return { ok: false, error: 'Syslog 主机未配置' };
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, error: 'Syslog 端口无效' };
  if (protocol !== 'udp' && protocol !== 'tcp') return { ok: false, error: 'Syslog 协议无效' };
  const ipType = net.isIP(host);
  if (!allowPrivate) {
    const lower = host.toLowerCase();
    if (lower === 'localhost' || lower.endsWith('.localhost') || lower.endsWith('.local')) {
      return { ok: false, error: PRIVATE_AUDIT_ERROR };
    }
    if (ipType === 4 && isPrivateIPv4(host)) return { ok: false, error: PRIVATE_AUDIT_ERROR };
    if (ipType === 6 && isPrivateIPv6(host)) return { ok: false, error: PRIVATE_AUDIT_ERROR };
    if (ipType === 0) {
      const wrapped = host.includes(':') ? `http://[${host}:${port}]/` : `http://${host}:${port}/`;
      let resolved;
      try {
        resolved = await resolveTargetForRequest(wrapped, false);
      } catch {
        return { ok: false, error: '目标域名解析失败' };
      }
      if (!resolved || !resolved.ok) {
        return { ok: false, error: (resolved && resolved.error) || '目标域名解析失败' };
      }
      const address = resolved.pinned ? resolved.pinned.address : resolved.address || host;
      return {
        ok: true,
        host,
        address,
        family: resolved.family || net.isIP(address) || 0,
        port,
        protocol,
      };
    }
    return { ok: true, host, address: host, family: ipType, port, protocol };
  }
  return {
    ok: true,
    host,
    address: host,
    family: ipType || (host.includes(':') ? 6 : 4),
    port,
    protocol,
  };
}

function sendUdpPacket(host, port, buffer, family, timeoutMs) {
  return new Promise((resolve) => {
    let socket;
    let settled = false;
    let timer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (socket) {
        try {
          socket.close();
        } catch {
          // 已关闭
        }
      }
      resolve(result);
    };
    try {
      const socketType = family === 6 || (family !== 4 && host.includes(':')) ? 'udp6' : 'udp4';
      socket = dgram.createSocket(socketType);
    } catch {
      resolve({ ok: false, error: 'Syslog 发送失败' });
      return;
    }
    socket.on('error', (error) => {
      const timeout = error && (error.code === 'ETIMEDOUT' || error.name === 'TimeoutError');
      finish({ ok: false, error: timeout ? '发送超时' : 'Syslog 发送失败' });
    });
    timer = setTimeout(() => finish({ ok: false, error: '发送超时' }), timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    try {
      socket.send(buffer, port, host, (error) => {
        if (error) finish({ ok: false, error: 'Syslog 发送失败' });
        else finish({ ok: true });
      });
    } catch {
      finish({ ok: false, error: 'Syslog 发送失败' });
    }
  });
}

function sendTcpPacket(host, port, buffer, timeoutMs) {
  return new Promise((resolve) => {
    let socket = null;
    let settled = false;
    let timer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (socket) {
        try {
          socket.destroy();
        } catch {
          // 已关闭
        }
      }
      resolve(result);
    };
    try {
      socket = net.createConnection({ host, port });
    } catch {
      resolve({ ok: false, error: 'Syslog 发送失败' });
      return;
    }
    timer = setTimeout(() => finish({ ok: false, error: '发送超时' }), timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    socket.on('connect', () => {
      try {
        socket.write(buffer, (error) => {
          if (error) {
            finish({ ok: false, error: 'Syslog 发送失败' });
            return;
          }
          try {
            socket.end();
          } catch {
            // 忽略关闭异常
          }
          finish({ ok: true });
        });
      } catch {
        finish({ ok: false, error: 'Syslog 发送失败' });
      }
    });
    socket.on('error', (error) => {
      const timeout = error && (error.code === 'ETIMEDOUT' || error.name === 'TimeoutError');
      finish({ ok: false, error: timeout ? '发送超时' : 'Syslog 发送失败' });
    });
    socket.on('timeout', () => finish({ ok: false, error: '发送超时' }));
  });
}

function buildSyslogMessage(event) {
  const payload = normalizeAuditEvent(event) || {
    time: new Date().toISOString(),
    level: 'info',
    action: 'unknown',
    status: '',
    actor: { ip: '', via: '', label: '' },
    summary: '',
  };
  const pri = payload.level === 'error' ? 11 : payload.level === 'warn' ? 12 : 14;
  const hostname =
    safeText(os.hostname(), 255).replace(/[^A-Za-z0-9._-]/g, '') || 'edgelink';
  const msgid =
    payload.action.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 32) || 'audit';
  return `<${pri}>1 ${payload.time} ${hostname} edgelink ${process.pid} ${msgid} - ${JSON.stringify(payload)}`;
}

async function sendSyslogOnce(event, sink, config, transport) {
  const payload = event;
  const message = buildSyslogMessage(payload);
  const auditCfg = config && config.audit ? config.audit : {};

  if (transport) {
    try {
      const res = await transport({ type: 'syslog', event: payload, message, host: sink.host, port: sink.port, protocol: sink.protocol, allowPrivate: auditCfg.allowPrivateTargets === true });
      return res && res.ok === true
        ? { ok: true, status: res.status }
        : { ok: false, status: res && res.status, error: (res && res.error) || '发送失败' };
    } catch {
      return { ok: false, error: '发送失败' };
    }
  }

  const target = await resolveSyslogTarget(sink, auditCfg);
  if (!target.ok) return { ok: false, error: target.error || 'Syslog 目标无效' };
  const frame = `${message}${target.protocol === 'tcp' ? '\n' : ''}`;
  const buffer = Buffer.from(frame, 'utf8');
  const address = target.address || target.host;
  const result =
    target.protocol === 'tcp'
      ? await sendTcpPacket(address, target.port, buffer, SYSLOG_TIMEOUT_MS)
      : await sendUdpPacket(address, target.port, buffer, target.family, SYSLOG_TIMEOUT_MS);
  return result && result.ok ? { ok: true } : { ok: false, error: (result && result.error) || 'Syslog 发送失败' };
}

async function sendOnce(event, sink, config, transport) {
  if (sink.type === 'syslog') return sendSyslogOnce(event, sink, config, transport);
  return sendWebhookOnce(event, sink, config, transport);
}

async function deliverWithRetry(event, sink, config, transport) {
  let attempts = 0;
  let lastError = '';
  let lastStatus;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    attempts = attempt;
    let result;
    try {
      result = await sendOnce(event, sink, config, transport);
    } catch {
      result = { ok: false, error: '发送失败' };
    }
    if (result && result.ok === true) {
      return { ok: true, sink: sink.type, attempts, status: result.status };
    }
    lastError = (result && result.error) || '发送失败';
    if (result && result.status !== undefined) lastStatus = result.status;
    if (attempt < 2) await sleep(RETRY_DELAY_MS);
  }
  try {
    pushServerLog('审计外送', 'error', `审计外送失败（${sink.type}）：${lastError}`);
  } catch {
    // 服务端日志写入失败不得影响外送流程
  }
  const out = { ok: false, sink: sink.type, attempts, error: lastError };
  if (lastStatus !== undefined) out.status = lastStatus;
  return out;
}

// 直接投递一条审计事件（供 /api/audit/test 与测试使用）：绕过 enabled 开关，但仍校验目标完整性
async function sendAuditEvent(event, configArg, options = {}) {
  let cfg = configArg;
  if (cfg && typeof cfg === 'object' && !Object.prototype.hasOwnProperty.call(cfg, 'audit')) {
    if (Object.prototype.hasOwnProperty.call(cfg, 'sink') || Object.prototype.hasOwnProperty.call(cfg, 'enabled')) {
      cfg = { audit: cfg };
    }
  }
  let config = cfg;
  if (!config || typeof config !== 'object') {
    try {
      config = readConfig();
    } catch {
      config = { audit: {} };
    }
  }
  const auditCfg = config.audit && typeof config.audit === 'object' ? config.audit : {};
  const sink = resolveAuditSink(auditCfg);
  if (!sink.configured) {
    return { ok: false, sink: sink.type, attempts: 0, error: sink.error || '审计外送目标未配置' };
  }
  const normalized = normalizeAuditEvent(event);
  if (!normalized) {
    return { ok: false, sink: sink.type, attempts: 0, error: '审计事件格式无效' };
  }
  const transport = (options && options.transport) || testTransport || null;
  return deliverWithRetry(normalized, sink, config, transport);
}

async function pumpLoop() {
  if (queue.length === 0) return;
  let config;
  try {
    config = readConfig();
  } catch {
    config = null;
  }
  const auditCfg = config && config.audit && typeof config.audit === 'object' ? config.audit : null;
  const sink = auditCfg ? resolveAuditSink(auditCfg) : { configured: false, type: 'webhook' };
  if (!auditCfg || auditCfg.enabled !== true || !sink.configured) {
    // 未启用或目标不完整：静默丢弃（不计错误）
    stats.skipped += queue.length;
    queue.length = 0;
    return;
  }
  if (!forceFlush && !canAutoDeliver(sink)) return;
  while (queue.length > 0) {
    const event = queue.shift();
    let result;
    try {
      result = await deliverWithRetry(event, sink, config, testTransport || null);
    } catch {
      result = { ok: false };
    }
    if (result && result.ok) stats.sent += 1;
    else stats.failed += 1;
  }
}

function startPump() {
  if (pumpPromise) return pumpPromise;
  pumpPromise = (async () => {
    try {
      await pumpLoop();
    } catch {
      // 后台外送异常不得成为未捕获拒绝
    }
  })().finally(() => {
    pumpPromise = null;
    if (queue.length > 0) {
      if (forceFlush) {
        schedulePump();
        return;
      }
      try {
        const cfg = readConfig();
        const auditCfg = cfg && cfg.audit;
        if (!auditCfg || auditCfg.enabled !== true) {
          schedulePump();
          return;
        }
        const sink = resolveAuditSink(auditCfg);
        if (!sink.configured || canAutoDeliver(sink)) schedulePump();
      } catch {
        // 配置读取失败时保持队列等待下一次触发
      }
    }
  });
  return pumpPromise;
}

async function flushAuditQueue() {
  forceFlush = true;
  try {
    if (immediateHandle) {
      clearImmediate(immediateHandle);
      immediateHandle = null;
    }
    let guard = 0;
    while ((queue.length > 0 || pumpPromise) && guard < 1000) {
      guard += 1;
      if (!pumpPromise) startPump();
      const active = pumpPromise;
      if (active) {
        try {
          await active;
        } catch {
          // 忽略
        }
      }
    }
  } finally {
    forceFlush = false;
  }
}

function getAuditQueueStats() {
  return getAuditStats();
}

function resetAuditQueue() {
  queue.length = 0;
  if (immediateHandle) {
    clearImmediate(immediateHandle);
    immediateHandle = null;
  }
}

function waitForAuditIdle() {
  return flushAuditQueue();
}

// ======================== 鉴权失败持久化审计 ========================

function normalizeIp(value) {
  const raw = safeTrim(value, 100);
  return raw.replace(/^::ffff:/i, '');
}

function clientIpOfRequest(req) {
  try {
    if (!req || typeof req !== 'object') return '';
    const trustRaw = String(process.env.EDGELINK_TRUST_PROXY || '').trim().toLowerCase();
    const trustProxy = trustRaw === '1' || trustRaw === 'true' || trustRaw === 'yes' || trustRaw === 'on';
    const rawIp = trustProxy && req.ip ? req.ip : (req.socket && req.socket.remoteAddress) || req.ip || '';
    return normalizeIp(rawIp);
  } catch {
    return '';
  }
}

// 从 Express 请求（或测试 fake req）推导安全 actor：不包含任何凭据原文
function actorFromRequest(req) {
  const ip = clientIpOfRequest(req);
  let auth = null;
  try {
    auth = req && req.auth;
  } catch {
    auth = null;
  }
  if (!auth || typeof auth !== 'object' || auth.via === 'panel') {
    return { ip, via: 'panel', label: auth && auth.label ? safeTrim(auth.label, 100) : '' };
  }
  const label = safeTrim(auth.label, 100);
  return {
    ip,
    via: label ? `token:${label}` : 'panel',
    label,
  };
}

function rotateAuthFailureFiles() {
  try {
    fs.unlinkSync(`${AUTH_FAILURES_FILE}.${AUTH_FAILURES_KEEP_FILES}`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  for (let i = AUTH_FAILURES_KEEP_FILES - 1; i >= 1; i -= 1) {
    const from = `${AUTH_FAILURES_FILE}.${i}`;
    if (fs.existsSync(from)) fs.renameSync(from, `${AUTH_FAILURES_FILE}.${i + 1}`);
  }
  if (fs.existsSync(AUTH_FAILURES_FILE)) fs.renameSync(AUTH_FAILURES_FILE, `${AUTH_FAILURES_FILE}.1`);
}

function appendAuthFailureRecord(record) {
  try {
    const dir = path.dirname(AUTH_FAILURES_FILE);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodBestEffort(dir, 0o700);
    try {
      if (fs.existsSync(AUTH_FAILURES_FILE) && fs.statSync(AUTH_FAILURES_FILE).size > authFailuresMaxBytes()) {
        rotateAuthFailureFiles();
      }
    } catch {
      // 轮转失败不阻断写入
    }
    fs.appendFileSync(AUTH_FAILURES_FILE, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
    chmodBestEffort(AUTH_FAILURES_FILE, 0o600);
  } catch {
    // 持久化失败不得影响鉴权响应
  }
}

function sanitizeFailureRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const time = safeTrim(raw.time, 64);
  if (!time) return null;
  const method = safeTrim(raw.method, 16).toUpperCase() || 'GET';
  const rawPath = raw.path !== undefined ? raw.path : '/';
  const failurePath = sanitizeLogPath(safeText(rawPath, 300)).slice(0, 300);
  return {
    time,
    ip: normalizeIp(raw.ip),
    method,
    path: failurePath,
    reason: safeText(raw.reason, 200),
  };
}

// 记录一条鉴权失败：白名单字段（time/ip/method/path/reason）+ 轮转 + 按配置外送审计事件
function recordAuthFailure(req, info = {}) {
  const meta = info && typeof info === 'object' ? info : {};
  const statusNum = Number(meta.status);
  const status = Number.isInteger(statusNum) && statusNum >= 100 && statusNum <= 599 ? statusNum : 401;
  const request = req && typeof req === 'object' ? req : {};
  let rawPath;
  try {
    if (meta.path !== undefined && meta.path !== null) rawPath = meta.path;
    else if (request.originalUrl !== undefined && request.originalUrl !== null) rawPath = request.originalUrl;
    else if (request.url !== undefined && request.url !== null) rawPath = request.url;
    else rawPath = request.path || '/';
  } catch {
    rawPath = '/';
  }
  const method = safeTrim(request.method, 16).toUpperCase() || 'GET';
  const reason =
    safeTrim(meta.reason, 200) || (status === 403 ? '权限不足' : '访问口令无效或未提供');
  const time = typeof meta.time === 'string' && meta.time.trim()
    ? meta.time.trim().slice(0, 64)
    : new Date().toISOString();
  const record = {
    time,
    ip: meta.ip !== undefined ? normalizeIp(meta.ip) : clientIpOfRequest(request),
    method,
    path: sanitizeLogPath(safeText(rawPath, 300)).slice(0, 300),
    reason,
  };
  appendAuthFailureRecord(record);

  try {
    const actor =
      meta.actor && typeof meta.actor === 'object' ? meta.actor : actorFromRequest(request);
    emitAuditEvent({
      time: record.time,
      level: 'warn',
      action: status === 403 ? 'forbidden' : 'auth_failed',
      status,
      actor,
      summary: `${record.reason}：${record.method} ${record.path}`,
    });
  } catch {
    // 外送入队失败不得影响主流程
  }
  return record;
}

function normalizeFailureLimit(limit) {
  if (limit === undefined || limit === null || limit === '') return 50;
  const n = Number(limit);
  if (!Number.isFinite(n)) return 50;
  return Math.max(0, Math.min(200, Math.floor(n)));
}

// 读取最近鉴权失败记录（最新在前）；仅返回白名单字段，附带不可枚举 total 总数
function readAuthFailures(options) {
  let limit;
  if (typeof options === 'object' && options !== null) limit = normalizeFailureLimit(options.limit);
  else limit = normalizeFailureLimit(options);
  const files = [AUTH_FAILURES_FILE];
  for (let i = 1; i <= AUTH_FAILURES_KEEP_FILES; i += 1) files.push(`${AUTH_FAILURES_FILE}.${i}`);
  const collected = [];
  let order = 0;
  for (const file of files) {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const lines = raw.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const text = lines[i].trim();
      if (!text) continue;
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        continue;
      }
      const record = sanitizeFailureRecord(parsed);
      if (!record) continue;
      collected.push({ record, order: order++ });
    }
  }
  collected.sort((a, b) => {
    const ta = Date.parse(a.record.time);
    const tb = Date.parse(b.record.time);
    const va = Number.isFinite(ta) ? ta : 0;
    const vb = Number.isFinite(tb) ? tb : 0;
    if (vb !== va) return vb - va;
    return a.order - b.order;
  });
  const total = collected.length;
  const failures = collected.slice(0, limit).map((item) => item.record);
  Object.defineProperty(failures, 'total', {
    value: total,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return failures;
}

function clearAuthFailures() {
  const files = [AUTH_FAILURES_FILE];
  for (let i = 1; i <= AUTH_FAILURES_KEEP_FILES; i += 1) files.push(`${AUTH_FAILURES_FILE}.${i}`);
  for (const file of files) {
    try {
      fs.unlinkSync(file);
    } catch {
      // 文件不存在或删除失败忽略
    }
  }
}

module.exports = {
  AUDIT_QUEUE_LIMIT,
  WEBHOOK_TIMEOUT_MS,
  SYSLOG_TIMEOUT_MS,
  AUTH_FAILURES_FILE,
  AUTH_FAILURES_MAX_BYTES,
  AUTH_FAILURES_KEEP_FILES,
  emitAuditEvent,
  sendAuditEvent,
  deliverAuditEvent: sendAuditEvent,
  getAuditStats,
  resetAuditStats,
  getAuditQueueStats,
  resetAuditQueue,
  flushAuditQueue,
  _flushAuditQueueForTests: flushAuditQueue,
  waitForAuditIdle,
  signAuditWebhook,
  buildAuditPayload,
  normalizeAuditEvent,
  buildSyslogMessage,
  resolveAuditSink,
  actorFromRequest,
  recordAuthFailure,
  readAuthFailures,
  clearAuthFailures,
  _getAuditStats: getAuditStats,
  _resetAuditStats: resetAuditStats,
  _resetAuditForTests,
  _setAuditTransportForTests,
};
