// 访问口令 + 分权 API Token（可选）：config.panel.token 或 config.panel.tokens 存在时，
// /api/* 除 /api/health 外校验 X-Panel-Token（优先）或 Authorization: Bearer <token>。
// 只接受请求头，不接受 query ?token=（避免日志/Referer 泄漏）。
// 旧口令采用 SHA-256 + timingSafeEqual 常量时间比较；API Token 以 sha256(salt + 明文) hex 等长缓冲比较。
// 命中后写入 req.auth（{ via, id, label, scopes }）并按作用域表强制（见 middleware/scopes.js）。
// 失败记录按滑动窗口限速并写审计日志；权限不足返回 403 且不计入失败限速。
// 限速仅作用于无效凭据：先校验凭据再查限速，正确口令/有效 Token 不受全局失败窗口阻断（A5）。
// 默认不信任 X-Forwarded-For；仅当显式设置 EDGELINK_TRUST_PROXY=1 时才使用 Express trust proxy 解析出的 req.ip。
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  readConfig,
  CONFIG_PATH,
  normalizeTokenAppIds,
  normalizeTokenRateLimit,
} = require('../lib/config');
const { pushServerLog } = require('../lib/logs');
const { recordAuthFailure } = require('../lib/audit');
const { resolveRequiredScope, hasScope, getFullPath } = require('./scopes');

// 认证失败限速：每 IP 60 秒窗口最多 10 次失败，全局 60 秒窗口最多 100 次失败
const AUTH_WINDOW_MS = 60 * 1000;
const IP_FAILURE_LIMIT = 10;
const GLOBAL_FAILURE_LIMIT = 100;

// 每令牌限流：同一 Token 60 秒滑动窗口最多 rateLimitPerMin 次（0 表示不限流）
const TOKEN_RATE_WINDOW_MS = 60 * 1000;

// token 使用审计节流：同 id 同路径同来源 IP 60 秒内最多写一次 token-usage.json；
// 路径或来源 IP 变化时立即落盘，计数与最近路径在内存中实时更新
const TOKEN_USAGE_INTERVAL_MS = 60 * 1000;
const TOKEN_USAGE_FILE = path.join(path.dirname(CONFIG_PATH), 'token-usage.json');

const ipFailures = new Map(); // IP -> 失败时间戳数组（滑动窗口）
let globalFailures = []; // 全局失败时间戳数组（滑动窗口）
const tokenUsageThrottle = new Map(); // token id -> 上次写入毫秒时间戳
const tokenUsageLastPersisted = new Map(); // token id -> { lastIp, lastPath }
const tokenUsageCache = new Map(); // token id -> 最新 usage 对象（即使文件尚未重写）
const tokenRateLimits = new Map(); // token id -> 已放行请求时间戳数组（60 秒滑动窗口）
let tokenRateLimitSweepCounter = 0;

// 丢弃滑出 60 秒窗口的失败时间戳（数组按时间递增）
function pruneWindow(timestamps, now) {
  while (timestamps.length > 0 && now - timestamps[0] >= AUTH_WINDOW_MS) {
    timestamps.shift();
  }
  return timestamps;
}

// 反向代理策略：默认只信任 TCP 对端地址（socket.remoteAddress），忽略可伪造的 X-Forwarded-For；
// 仅当显式设置 EDGELINK_TRUST_PROXY=1（或 true/yes/on）时才采用 Express trust proxy 解析后的 req.ip。
function isTrustProxyEnabled() {
  const raw = String(process.env.EDGELINK_TRUST_PROXY || '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

function getClientIp(req) {
  if (isTrustProxyEnabled() && req.ip) return req.ip;
  return req.socket?.remoteAddress || req.ip || '';
}

// 最早一条失败记录滑出窗口后即可恢复，Retry-After 向上取整且至少 1 秒
function getRetryAfterSeconds(timestamps, now) {
  if (timestamps.length === 0) return 1;
  return Math.max(1, Math.ceil((timestamps[0] + AUTH_WINDOW_MS - now) / 1000));
}

// 返回 0 表示未限速；否则返回建议的 Retry-After 秒数
function checkRateLimit(ip, now) {
  let ipTimestamps = ipFailures.get(ip) || [];
  pruneWindow(ipTimestamps, now);
  if (ipTimestamps.length === 0 && ipFailures.has(ip)) {
    ipFailures.delete(ip);
  }
  pruneWindow(globalFailures, now);

  const ipBlocked = ipTimestamps.length >= IP_FAILURE_LIMIT;
  const globalBlocked = globalFailures.length >= GLOBAL_FAILURE_LIMIT;
  if (!ipBlocked && !globalBlocked) return 0;

  const waitIp = ipBlocked ? getRetryAfterSeconds(ipTimestamps, now) : 0;
  const waitGlobal = globalBlocked ? getRetryAfterSeconds(globalFailures, now) : 0;
  return Math.max(waitIp, waitGlobal, 1);
}

function recordFailure(ip, now) {
  pruneWindow(globalFailures, now);
  let ipTimestamps = ipFailures.get(ip);
  if (!ipTimestamps) {
    ipTimestamps = [];
    ipFailures.set(ip, ipTimestamps);
  }
  pruneWindow(ipTimestamps, now);
  ipTimestamps.push(now);
  globalFailures.push(now);

  // 顺带清理已过期的 IP 条目，避免 Map 无限增长
  for (const [key, timestamps] of ipFailures) {
    pruneWindow(timestamps, now);
    if (timestamps.length === 0) ipFailures.delete(key);
  }
}

// 清理已过期的每令牌滑动窗口条目，避免 Map 无限增长
function sweepTokenRateLimits(now) {
  for (const [key, timestamps] of tokenRateLimits) {
    while (timestamps.length > 0 && now - timestamps[0] >= TOKEN_RATE_WINDOW_MS) {
      timestamps.shift();
    }
    if (timestamps.length === 0) tokenRateLimits.delete(key);
  }
}

// 每令牌限流检查：返回 0 表示放行并计入窗口；否则返回建议的 Retry-After 秒数（不消费配额）。
// 只对 rateLimitPerMin > 0 的 Token 生效；panel 口令路径不会调用本函数。
function checkTokenRateLimit(id, limit, now) {
  if (!id || !Number.isFinite(limit) || limit <= 0) return 0;
  tokenRateLimitSweepCounter += 1;
  if (tokenRateLimitSweepCounter % 256 === 0) sweepTokenRateLimits(now);
  let timestamps = tokenRateLimits.get(id);
  if (!timestamps) {
    timestamps = [];
    tokenRateLimits.set(id, timestamps);
  }
  while (timestamps.length > 0 && now - timestamps[0] >= TOKEN_RATE_WINDOW_MS) {
    timestamps.shift();
  }
  if (timestamps.length >= limit) {
    const waitSeconds = Math.max(
      1,
      Math.ceil((timestamps[0] + TOKEN_RATE_WINDOW_MS - now) / 1000),
    );
    return waitSeconds;
  }
  timestamps.push(now);
  return 0;
}

// 常量时间口令比较：两侧先做 SHA-256 得到等长 32 字节缓冲，避免长度/逐字节时序泄漏
function tokensEqual(provided, token) {
  if (typeof provided !== 'string' || provided.length === 0) {
    return false;
  }
  // 损坏配置（如口令被写成数字）按不匹配处理，避免 createHash 抛错导致全局 500
  if (typeof token !== 'string' || token.length === 0) {
    return false;
  }
  const providedHash = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const tokenHash = crypto.createHash('sha256').update(token, 'utf8').digest();
  return crypto.timingSafeEqual(providedHash, tokenHash);
}

// 等长 hex 常量时间比较：先校验长度与 hex 格式，再用 Buffer.from(hex) + timingSafeEqual
function hexEqual(actualHex, expectedHex) {
  if (typeof actualHex !== 'string' || typeof expectedHex !== 'string') return false;
  if (actualHex.length === 0 || actualHex.length !== expectedHex.length) return false;
  if (!/^[0-9a-f]+$/i.test(actualHex) || !/^[0-9a-f]+$/i.test(expectedHex)) return false;
  const a = Buffer.from(actualHex, 'hex');
  const b = Buffer.from(expectedHex, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// 校验 API Token 明文：遍历记录，跳过已吊销/已过期/缺 hash 或 salt 的条目；
// 命中返回 { via:'token', id, label, scopes, appIds, rateLimitPerMin }，否则返回 null
function matchApiToken(plain, tokenRecords, now) {
  if (typeof plain !== 'string' || plain.length === 0) return null;
  if (!Array.isArray(tokenRecords)) return null;
  for (const record of tokenRecords) {
    if (!record || typeof record !== 'object') continue;
    if (record.revokedAt) continue; // 已吊销
    if (record.expiresAt) {
      const expiresMs = Date.parse(record.expiresAt);
      // 仅当 expiresAt 可解析且早于当前时间时视为过期；无法解析视为永不过期
      if (Number.isFinite(expiresMs) && expiresMs < now) continue;
    }
    if (typeof record.hash !== 'string' || !record.hash) continue;
    if (typeof record.salt !== 'string' || !record.salt) continue;
    const computed = crypto
      .createHash('sha256')
      .update(record.salt + plain, 'utf8')
      .digest('hex');
    if (hexEqual(computed, record.hash)) {
      return {
        via: 'token',
        id: String(record.id || ''),
        label: String(record.label || ''),
        scopes: Array.isArray(record.scopes) ? [...record.scopes] : [],
        appIds: normalizeTokenAppIds(record.appIds),
        rateLimitPerMin: normalizeTokenRateLimit(record.rateLimitPerMin),
      };
    }
  }
  return null;
}

// 读取 token-usage.json 原始对象（保留旧字符串条目与其它条目）；文件缺失/损坏返回 {}
function readRawTokenUsage() {
  try {
    const raw = fs.readFileSync(TOKEN_USAGE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed;
  } catch {
    return {};
  }
}

// 规整单条 usage：旧格式为 ISO 字符串，视为 { lastUsedAt }；新格式为 { lastUsedAt, lastIp, count, lastPath }
function normalizeUsageEntry(value) {
  if (typeof value === 'string' && value) return { lastUsedAt: value };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const lastUsedAt = typeof value.lastUsedAt === 'string' ? value.lastUsedAt : '';
  const lastIp = typeof value.lastIp === 'string' ? value.lastIp : '';
  const lastPath = typeof value.lastPath === 'string' ? value.lastPath : '';
  const countNum = typeof value.count === 'number' ? value.count : Number(value.count);
  const count = Number.isFinite(countNum) && countNum > 0 ? Math.floor(countNum) : 0;
  if (!lastUsedAt && !lastIp && !lastPath && !Number.isFinite(countNum)) return null;
  return { lastUsedAt, lastIp, count, lastPath };
}

// 读取 token-usage.json 并叠加进程内最新缓存（磁盘写盘有 60 秒节流，面板应看到实时计数/路径）
function readTokenUsage() {
  const raw = readRawTokenUsage();
  const out = {};
  for (const [id, value] of Object.entries(raw)) {
    const normalized = normalizeUsageEntry(value);
    if (normalized) out[id] = normalized;
  }
  for (const [id, entry] of tokenUsageCache) {
    if (!entry) continue;
    out[id] = {
      lastUsedAt: entry.lastUsedAt || '',
      lastIp: entry.lastIp || '',
      count: Number.isFinite(entry.count) ? entry.count : 0,
      lastPath: entry.lastPath || '',
    };
  }
  return out;
}

// 记录 Token 使用：内存计数/路径/来源 IP 实时更新；写盘按 id 节流 60 秒，
// 但来源 IP 或路径变化时立即落盘。原子 tmp + rename；失败只 warn 不阻断请求。
function touchTokenUsage(id, now = Date.now(), meta = {}) {
  if (!id) return;
  const ip = meta && typeof meta.ip === 'string' ? meta.ip : '';
  const lastPath = meta && typeof meta.lastPath === 'string' ? meta.lastPath : '';
  let previous = tokenUsageCache.get(id);
  if (!previous) {
    const raw = readRawTokenUsage();
    const stored = normalizeUsageEntry(raw[id]);
    previous = stored
      ? {
          lastUsedAt: stored.lastUsedAt || '',
          lastIp: stored.lastIp || '',
          count: Number.isFinite(stored.count) ? stored.count : 0,
          lastPath: stored.lastPath || '',
        }
      : { lastUsedAt: '', lastIp: '', count: 0, lastPath: '' };
  }
  const entry = {
    lastUsedAt: new Date(now).toISOString(),
    lastIp: ip || previous.lastIp || '',
    count: (Number.isFinite(previous.count) ? previous.count : 0) + 1,
    lastPath: lastPath || previous.lastPath || '',
  };
  tokenUsageCache.set(id, entry);

  const lastWrite = tokenUsageThrottle.get(id);
  const lastPersisted = tokenUsageLastPersisted.get(id);
  const withinInterval = lastWrite !== undefined && now - lastWrite < TOKEN_USAGE_INTERVAL_MS;
  const locationChanged =
    !lastPersisted ||
    lastPersisted.lastIp !== entry.lastIp ||
    lastPersisted.lastPath !== entry.lastPath;
  if (withinInterval && !locationChanged) return;

  tokenUsageThrottle.set(id, now);
  tokenUsageLastPersisted.set(id, { lastIp: entry.lastIp, lastPath: entry.lastPath });
  let tmp = '';
  try {
    const usage = readRawTokenUsage();
    // 只替换当前 id；其它 id 的旧字符串条目原样保留
    usage[id] = {
      lastUsedAt: entry.lastUsedAt,
      lastIp: entry.lastIp,
      count: entry.count,
      lastPath: entry.lastPath,
    };
    fs.mkdirSync(path.dirname(TOKEN_USAGE_FILE), { recursive: true, mode: 0o700 });
    tmp = `${TOKEN_USAGE_FILE}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(usage, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, TOKEN_USAGE_FILE);
  } catch (error) {
    if (tmp) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // 清理临时文件失败忽略
      }
    }
    console.warn('token-usage 写入失败:', error && error.message ? error.message : String(error));
  }
}

// 从请求头提取候选凭据：X-Panel-Token 优先；否则 Authorization: Bearer <token>
function extractProvidedToken(req) {
  const headerToken = req.get('X-Panel-Token');
  if (typeof headerToken === 'string' && headerToken.length > 0) {
    return { value: headerToken, viaBearer: false };
  }
  const authHeader = req.get('Authorization');
  if (typeof authHeader === 'string') {
    const match = authHeader.match(/^\s*Bearer\s+(.+?)\s*$/i);
    if (match && match[1]) {
      return { value: match[1], viaBearer: true };
    }
  }
  return { value: '', viaBearer: false };
}

function _resetAuthRateLimit() {
  ipFailures.clear();
  globalFailures = [];
  tokenUsageThrottle.clear();
  tokenUsageLastPersisted.clear();
  tokenUsageCache.clear();
  tokenRateLimits.clear();
  tokenRateLimitSweepCounter = 0;
}

function _resetTokenUsageThrottle() {
  tokenUsageThrottle.clear();
  tokenUsageLastPersisted.clear();
  tokenUsageCache.clear();
}

function _resetTokenRateLimitsForTests() {
  tokenRateLimits.clear();
  tokenRateLimitSweepCounter = 0;
}

function apiAuth(req, res, next) {
  if (req.path === '/health' || req.path === '/api/health') {
    next();
    return;
  }
  let config;
  try {
    config = readConfig();
  } catch (error) {
    // 配置损坏时给出 JSON 错误（而非 Express 默认 HTML 500），避免泄露堆栈且前端可读
    res.status(500).json({ ok: false, error: error.message || String(error) });
    return;
  }
  const panelToken = config.panel?.token || '';
  const tokenRecords = Array.isArray(config.panel?.tokens) ? config.panel.tokens : [];
  // 仅当存在面板口令或至少一条「未吊销、未过期、hash/salt 完整」的 Token 时才强制认证；
  // 只剩已吊销/过期记录时按未配置处理，避免无任何可用凭据导致面板锁死。
  const nowMs = Date.now();
  const hasActiveToken = tokenRecords.some((record) => {
    if (!record || typeof record !== 'object') return false;
    if (record.revokedAt) return false;
    if (record.expiresAt) {
      const expiresMs = Date.parse(record.expiresAt);
      if (Number.isFinite(expiresMs) && expiresMs < nowMs) return false;
    }
    return (
      typeof record.hash === 'string' &&
      record.hash.length > 0 &&
      typeof record.salt === 'string' &&
      record.salt.length > 0
    );
  });
  if (!panelToken && !hasActiveToken) {
    // 未配置访问口令且无可用 API Token 时直接放行，不参与失败限速、不做作用域检查
    next();
    return;
  }

  const ip = getClientIp(req);
  const now = Date.now();
  // 先校验凭据：正确口令/有效 Token 直接放行，避免全局失败窗口把合法用户挡在认证之前（A5）
  const provided = extractProvidedToken(req);
  let auth = null;
  if (panelToken && tokensEqual(provided.value, panelToken)) {
    // 旧口令命中：始终视为 admin，兼容既有前端与调用方
    auth = {
      via: 'panel',
      id: 'panel',
      label: '面板口令',
      scopes: ['read', 'ops', 'admin'],
      appIds: [],
      rateLimitPerMin: 0,
    };
  } else if (provided.value) {
    auth = matchApiToken(provided.value, tokenRecords, now);
  }
  if (auth) {
    // 认证成功仅清除该 IP 的失败记录；全局失败窗口约束无效凭据尝试，但不影响有效凭据
    ipFailures.delete(ip);
    if (auth.via === 'token') {
      // 每令牌滑动窗口限流：仅对 rateLimitPerMin > 0 且鉴权来源为 Token 的请求生效；
      // 面板口令路径不经过此分支，不消耗也不影响配额
      const tokenRetryAfter = checkTokenRateLimit(auth.id, auth.rateLimitPerMin, now);
      if (tokenRetryAfter > 0) {
        res.setHeader('Retry-After', String(tokenRetryAfter));
        res.status(429).json({ ok: false, error: 'API Token 请求过于频繁，已触发限流，请稍后再试' });
        return;
      }
    }
    req.auth = auth;
    // 作用域强制：按「方法 + 完整路径」查表，未登记路由默认 admin；权限不足 403 且不记失败限速
    const { method, path: fullPath } = getFullPath(req);
    if (auth.via === 'token') {
      touchTokenUsage(auth.id, now, { ip, lastPath: fullPath });
    }
    const requiredScope = resolveRequiredScope(method, fullPath);
    if (!hasScope(auth.scopes, requiredScope)) {
      try {
        recordAuthFailure(req, { reason: '权限不足', status: 403, path: fullPath });
      } catch {
        // 鉴权失败持久化/外送异常不得影响 403 响应
      }
      res.status(403).json({ ok: false, error: '权限不足' });
      return;
    }
    next();
    return;
  }

  // 无效凭据才进入限速判断：IP 达上限或全局失败达阈值时返回 429（带 Retry-After）
  const retryAfter = checkRateLimit(ip, now);
  if (retryAfter > 0) {
    res.setHeader('Retry-After', String(retryAfter));
    res.status(429).json({ ok: false, error: '访问口令失败次数过多，请稍后再试' });
    return;
  }

  recordFailure(ip, now);
  try {
    recordAuthFailure(req, { reason: '访问口令无效或未提供', status: 401, ip });
  } catch {
    // 鉴权失败持久化/外送异常不得影响 401 响应
  }
  try {
    pushServerLog('访问口令', 'warn', '鉴权失败：IP ' + ip + '，' + req.method + ' ' + req.path);
    // 全局失败达到阈值只做告警与无效凭据熔断，不阻断正确凭据（见上方先校验逻辑）
    if (globalFailures.length >= GLOBAL_FAILURE_LIMIT) {
      pushServerLog(
        '访问口令',
        'warn',
        `全局认证失败达到阈值（${GLOBAL_FAILURE_LIMIT} 次/60 秒），已限制无效凭据尝试`,
      );
    }
  } catch {
    // 日志写入失败不影响认证响应
  }
  res.status(401).json({ ok: false, error: '访问口令无效或未提供' });
}

module.exports = {
  apiAuth,
  _resetAuthRateLimit,
  _resetTokenUsageThrottle,
  _resetTokenRateLimitsForTests,
  _resetTokenRateLimits: _resetTokenRateLimitsForTests,
  _tokensEqual: tokensEqual,
  readTokenUsage,
  touchTokenUsage,
  matchApiToken,
  getClientIp,
  TOKEN_USAGE_FILE,
};
