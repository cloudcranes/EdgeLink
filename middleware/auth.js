// 访问口令 + 分权 API Token（可选）：config.panel.token 或 config.panel.tokens 存在时，
// /api/* 除 /api/health 外校验 X-Panel-Token（优先）或 Authorization: Bearer <token>。
// 只接受请求头，不接受 query ?token=（避免日志/Referer 泄漏）。
// 旧口令采用 SHA-256 + timingSafeEqual 常量时间比较；API Token 以 sha256(salt + 明文) hex 等长缓冲比较。
// 命中后写入 req.auth（{ via, id, label, scopes }）并按作用域表强制（见 middleware/scopes.js）。
// 失败记录按滑动窗口限速并写审计日志；权限不足返回 403 且不计入失败限速。
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { readConfig, CONFIG_PATH } = require('../lib/config');
const { pushServerLog } = require('../lib/logs');
const { resolveRequiredScope, hasScope, getFullPath } = require('./scopes');

// 认证失败限速：每 IP 60 秒窗口最多 10 次失败，全局 60 秒窗口最多 100 次失败
const AUTH_WINDOW_MS = 60 * 1000;
const IP_FAILURE_LIMIT = 10;
const GLOBAL_FAILURE_LIMIT = 100;

// token 最近使用时间节流：同 id 60 秒内最多写一次 token-usage.json
const TOKEN_USAGE_INTERVAL_MS = 60 * 1000;
const TOKEN_USAGE_FILE = path.join(path.dirname(CONFIG_PATH), 'token-usage.json');

const ipFailures = new Map(); // IP -> 失败时间戳数组（滑动窗口）
let globalFailures = []; // 全局失败时间戳数组（滑动窗口）
const tokenUsageThrottle = new Map(); // token id -> 上次写入毫秒时间戳

// 丢弃滑出 60 秒窗口的失败时间戳（数组按时间递增）
function pruneWindow(timestamps, now) {
  while (timestamps.length > 0 && now - timestamps[0] >= AUTH_WINDOW_MS) {
    timestamps.shift();
  }
  return timestamps;
}

function getClientIp(req) {
  return req.ip || req.socket?.remoteAddress || '';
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
// 命中返回 { via:'token', id, label, scopes }，否则返回 null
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
      };
    }
  }
  return null;
}

// 读取 token-usage.json（{ [id]: isoTime }）；文件缺失/损坏返回 {}
function readTokenUsage() {
  try {
    const raw = fs.readFileSync(TOKEN_USAGE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out = {};
    for (const [id, value] of Object.entries(parsed)) {
      if (typeof value === 'string' && value) out[id] = value;
    }
    return out;
  } catch {
    return {};
  }
}

// 节流写 lastUsedAt：同 id 60 秒内最多写一次；原子 tmp + rename；失败只 warn 不阻断请求
function touchTokenUsage(id, now) {
  if (!id) return;
  const last = tokenUsageThrottle.get(id);
  if (last !== undefined && now - last < TOKEN_USAGE_INTERVAL_MS) return;
  tokenUsageThrottle.set(id, now);
  try {
    const usage = readTokenUsage();
    usage[id] = new Date(now).toISOString();
    fs.mkdirSync(path.dirname(TOKEN_USAGE_FILE), { recursive: true, mode: 0o700 });
    const tmp = `${TOKEN_USAGE_FILE}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(usage, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, TOKEN_USAGE_FILE);
  } catch (error) {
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
}

function _resetTokenUsageThrottle() {
  tokenUsageThrottle.clear();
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
  const retryAfter = checkRateLimit(ip, now);
  if (retryAfter > 0) {
    res.setHeader('Retry-After', String(retryAfter));
    res.status(429).json({ ok: false, error: '访问口令失败次数过多，请稍后再试' });
    return;
  }

  const provided = extractProvidedToken(req);
  let auth = null;
  if (panelToken && tokensEqual(provided.value, panelToken)) {
    // 旧口令命中：始终视为 admin，兼容既有前端与调用方
    auth = { via: 'panel', id: 'panel', label: '面板口令', scopes: ['read', 'ops', 'admin'] };
  } else if (provided.value) {
    auth = matchApiToken(provided.value, tokenRecords, now);
  }
  if (auth) {
    // 认证成功清除该 IP 的失败记录
    ipFailures.delete(ip);
    req.auth = auth;
    if (auth.via === 'token') {
      touchTokenUsage(auth.id, now);
    }
    // 作用域强制：按「方法 + 完整路径」查表，未登记路由默认 admin；权限不足 403 且不记失败限速
    const { method, path: fullPath } = getFullPath(req);
    const requiredScope = resolveRequiredScope(method, fullPath);
    if (!hasScope(auth.scopes, requiredScope)) {
      res.status(403).json({ ok: false, error: '权限不足' });
      return;
    }
    next();
    return;
  }

  recordFailure(ip, now);
  try {
    pushServerLog('访问口令', 'warn', '鉴权失败：IP ' + ip + '，' + req.method + ' ' + req.path);
  } catch {
    // 日志写入失败不影响认证响应
  }
  res.status(401).json({ ok: false, error: '访问口令无效或未提供' });
}

module.exports = {
  apiAuth,
  _resetAuthRateLimit,
  _resetTokenUsageThrottle,
  _tokensEqual: tokensEqual,
  readTokenUsage,
  matchApiToken,
  TOKEN_USAGE_FILE,
};
