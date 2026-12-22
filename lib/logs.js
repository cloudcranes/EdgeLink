// 服务端日志环形缓冲 + SSE 实时广播 + 访问/启动日志格式化。
// 依赖：./constants
// 模块级单例：serverLogs[] 环形缓冲、sseClients Map（res -> 连接元数据/定时器）。

const { SERVER_LOG_LIMIT } = require('./constants');

const serverLogs = [];
const sseClients = new Map();

// SSE 防护默认上限（可通过环境变量或 subscribe/路由参数覆盖，便于测试）
const SSE_LIMITS = Object.freeze({
  maxClients: 32,
  maxClientsPerIp: 8,
  heartbeatMs: 15000,
  idleTimeoutMs: 10 * 60 * 1000,
});
const SSE_MAX_CLIENTS = SSE_LIMITS.maxClients;
const SSE_MAX_CLIENTS_PER_IP = SSE_LIMITS.maxClientsPerIp;
const SSE_HEARTBEAT_MS = SSE_LIMITS.heartbeatMs;
const SSE_IDLE_TIMEOUT_MS = SSE_LIMITS.idleTimeoutMs;

function positiveNumber(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : fallback;
}

function resolveSseOptions(overrides = {}) {
  const opts = overrides && typeof overrides === 'object' ? overrides : {};
  const env = process.env;
  const pick = (override, envName, fallback) => {
    if (override !== undefined && override !== null && override !== '') {
      return positiveNumber(override, fallback);
    }
    if (env[envName] !== undefined && env[envName] !== '') {
      return positiveNumber(env[envName], fallback);
    }
    return fallback;
  };
  return {
    maxClients: pick(opts.maxClients, 'EDGELINK_SSE_MAX_CLIENTS', SSE_LIMITS.maxClients),
    maxClientsPerIp: pick(
      opts.maxClientsPerIp,
      'EDGELINK_SSE_MAX_CLIENTS_PER_IP',
      SSE_LIMITS.maxClientsPerIp,
    ),
    heartbeatMs: pick(opts.heartbeatMs, 'EDGELINK_SSE_HEARTBEAT_MS', SSE_LIMITS.heartbeatMs),
    idleTimeoutMs: pick(
      opts.idleTimeoutMs,
      'EDGELINK_SSE_IDLE_TIMEOUT_MS',
      SSE_LIMITS.idleTimeoutMs,
    ),
  };
}

function countSseForIp(ip) {
  let count = 0;
  for (const meta of sseClients.values()) {
    if (meta.ip === ip) count += 1;
  }
  return count;
}

function getSseClientCount(ip) {
  if (ip === undefined) return sseClients.size;
  return countSseForIp(String(ip || ''));
}

function checkSseLimits(ip, options) {
  const resolved = resolveSseOptions(options);
  const total = sseClients.size;
  const perIp = countSseForIp(String(ip || ''));
  return {
    allowed: total < resolved.maxClients && perIp < resolved.maxClientsPerIp,
    total,
    perIp,
    maxClients: resolved.maxClients,
    maxClientsPerIp: resolved.maxClientsPerIp,
  };
}

function clearClientTimers(meta) {
  if (!meta) return;
  if (meta.heartbeatTimer) {
    clearInterval(meta.heartbeatTimer);
    meta.heartbeatTimer = null;
  }
  if (meta.idleTimer) {
    clearTimeout(meta.idleTimer);
    meta.idleTimer = null;
  }
}

function safeDestroyClient(res, destroy) {
  try {
    if (destroy && typeof res.destroy === 'function') {
      res.destroy();
    } else if (typeof res.end === 'function') {
      res.end();
    }
  } catch {
    // 客户端已断开，忽略关闭异常
  }
}

function dropSseClient(res, { destroy = true } = {}) {
  const meta = sseClients.get(res);
  if (!meta) return;
  meta.closed = true;
  clearClientTimers(meta);
  sseClients.delete(res);
  safeDestroyClient(res, destroy);
}

function armIdleTimer(res, meta, idleMs) {
  if (meta.idleTimer) clearTimeout(meta.idleTimer);
  meta.idleMs = idleMs;
  meta.idleTimer = setTimeout(() => {
    dropSseClient(res, { destroy: true });
  }, idleMs);
  if (meta.idleTimer && typeof meta.idleTimer.unref === 'function') meta.idleTimer.unref();
}

function touchSseClient(res, meta) {
  if (meta && !meta.closed && meta.idleMs) {
    armIdleTimer(res, meta, meta.idleMs);
  }
}

function startSseHeartbeat(res, meta, options) {
  meta.heartbeatTimer = setInterval(() => {
    if (meta.closed) return;
    try {
      const ok = res.write(': ping\n\n');
      if (ok === false) {
        // 写缓冲已满：慢客户端主动断开，避免内存持续增长
        dropSseClient(res, { destroy: true });
        return;
      }
      touchSseClient(res, meta);
    } catch {
      dropSseClient(res, { destroy: true });
    }
  }, options.heartbeatMs);
  if (meta.heartbeatTimer && typeof meta.heartbeatTimer.unref === 'function') {
    meta.heartbeatTimer.unref();
  }
}

function pushServerLog(step, status = 'ok', detail = '') {
  const entry = { step, status, detail, time: new Date().toISOString() };
  serverLogs.push(entry);
  if (serverLogs.length > SERVER_LOG_LIMIT) {
    serverLogs.splice(0, serverLogs.length - SERVER_LOG_LIMIT);
  }
  const payload = `data: ${JSON.stringify(entry)}\n\n`;
  for (const [client, meta] of sseClients) {
    if (meta.closed) continue;
    try {
      const ok = client.write(payload);
      if (ok === false) {
        dropSseClient(client, { destroy: true });
        continue;
      }
      touchSseClient(client, meta);
    } catch {
      dropSseClient(client, { destroy: true });
    }
  }
  return entry;
}

function getServerLogs() {
  return serverLogs;
}

// 订阅 SSE 客户端：执行全局/单 IP 上限校验并启动心跳/空闲定时器。
// options: { ip, maxClients, maxClientsPerIp, heartbeatMs, idleTimeoutMs }
function subscribeLogClient(res, options = {}) {
  if (!res) return false;
  if (sseClients.has(res)) return true;
  const opts = resolveSseOptions(options);
  const ip = String((options && options.ip) || '');
  if (sseClients.size >= opts.maxClients) return false;
  if (countSseForIp(ip) >= opts.maxClientsPerIp) return false;
  const meta = {
    ip,
    closed: false,
    heartbeatTimer: null,
    idleTimer: null,
    idleMs: opts.idleTimeoutMs,
  };
  sseClients.set(res, meta);
  armIdleTimer(res, meta, opts.idleTimeoutMs);
  startSseHeartbeat(res, meta, opts);
  return true;
}

function unsubscribeLogClient(res) {
  const meta = sseClients.get(res);
  if (!meta) return;
  meta.closed = true;
  clearClientTimers(meta);
  sseClients.delete(res);
}

function closeAllLogClients() {
  for (const res of [...sseClients.keys()]) {
    dropSseClient(res, { destroy: true });
  }
}

// ---------------- 访问日志 / 启动日志（E7） ----------------

// 去掉查询串与片段，避免 token/signature 等敏感 query 进入日志
function sanitizeLogPath(value) {
  let raw = String(value || '/');
  const queryIdx = raw.indexOf('?');
  if (queryIdx >= 0) raw = raw.slice(0, queryIdx);
  const hashIdx = raw.indexOf('#');
  if (hashIdx >= 0) raw = raw.slice(0, hashIdx);
  if (!raw) raw = '/';
  if (!raw.startsWith('/')) raw = `/${raw}`;
  return raw;
}

function isAccessLogEnabled(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (typeof opts.enabled === 'function') return !!opts.enabled();
  if (typeof opts.enabled === 'boolean') return opts.enabled;
  const flag = String(process.env.EDGELINK_ACCESS_LOG || '').trim().toLowerCase();
  if (flag === '0' || flag === 'false' || flag === 'off') return false;
  if (flag === '1' || flag === 'true' || flag === 'on') return true;
  // 测试环境默认静默，避免访问日志污染测试输出；显式 EDGELINK_ACCESS_LOG=1 可开启
  if (process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV === 'test') return false;
  return true;
}

function highestScope(scopes) {
  if (!Array.isArray(scopes) || scopes.length === 0) return '';
  for (const scope of ['admin', 'ops', 'read']) {
    if (scopes.includes(scope)) return scope;
  }
  return String(scopes[0] || '');
}

function buildAccessLogEntry({ method, path: reqPath, status, durationMs, auth, time } = {}) {
  const entry = {
    time: time || new Date().toISOString(),
    level: 'info',
    type: 'access',
    method: String(method || 'GET').toUpperCase(),
    path: sanitizeLogPath(reqPath || '/'),
    status: Number(status) || 0,
    durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
  };
  if (auth && typeof auth === 'object') {
    const scope = highestScope(auth.scopes);
    if (scope) entry.scope = scope;
    if (auth.via) entry.via = String(auth.via);
    if (auth.label) entry.tokenLabel = String(auth.label);
    if (Array.isArray(auth.scopes) && auth.scopes.length > 0) {
      entry.scopes = auth.scopes.map(String);
    }
  }
  return entry;
}

// 轻量访问日志中间件：响应 finish 时读取鉴权上下文（作用域/token 标签，不打印 token 原文），
// 单行 JSON 输出到 stdout；默认跳过 /api/health（EDGELINK_ACCESS_LOG_HEALTH=1 可打开）。
function createAccessLogMiddleware(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const skipHealth =
    opts.skipHealth !== false && String(process.env.EDGELINK_ACCESS_LOG_HEALTH || '') !== '1';
  const write = typeof opts.write === 'function' ? opts.write : (line) => console.log(line);
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  return (req, res, next) => {
    if (!isAccessLogEnabled(opts)) return next();
    const startedAt = now();
    let logged = false;
    const onFinish = () => {
      if (logged) return;
      logged = true;
      try {
        const rawPath = req && (req.originalUrl || req.url || req.path || '/');
        const logPath = sanitizeLogPath((req && req.path) || rawPath);
        if (skipHealth && logPath === '/api/health') return;
        const auth = req ? req.auth : null;
        const entry = buildAccessLogEntry({
          method: req && req.method,
          path: logPath,
          status: res && res.statusCode,
          durationMs: now() - startedAt,
          auth,
        });
        write(JSON.stringify(entry));
      } catch {
        // 访问日志失败不得影响响应
      }
    };
    if (res && typeof res.once === 'function') res.once('finish', onFinish);
    next();
  };
}

// 启动日志：仅包含版本、配置路径（不输出配置内容/凭据）与调度器状态
function buildStartupLog({ version, configPath, schedulerState, port, host, time } = {}) {
  const sched = schedulerState && typeof schedulerState === 'object' ? schedulerState : {};
  return {
    time: time || new Date().toISOString(),
    level: 'info',
    type: 'startup',
    message: `EdgeLink listening on http://${host || '0.0.0.0'}:${port || 8787}`,
    version: String(version || ''),
    configPath: String(configPath || ''),
    scheduler: {
      enabled: sched.enabled !== false,
      running: !!sched.running,
      disabled: !!sched.disabled,
      disabledReason: String(sched.disabledReason || ''),
    },
    port: Number(port) || null,
    host: String(host || ''),
  };
}

module.exports = {
  pushServerLog,
  getServerLogs,
  subscribeLogClient,
  unsubscribeLogClient,
  closeAllLogClients,
  getSseClientCount,
  checkSseLimits,
  resolveSseOptions,
  SSE_LIMITS,
  SSE_MAX_CLIENTS,
  SSE_MAX_CLIENTS_PER_IP,
  SSE_HEARTBEAT_MS,
  SSE_IDLE_TIMEOUT_MS,
  sanitizeLogPath,
  isAccessLogEnabled,
  buildAccessLogEntry,
  createAccessLogMiddleware,
  buildStartupLog,
};
