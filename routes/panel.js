// 面板：访问口令 + 主题切换 + 分权 API Token 管理（read / ops / admin / metrics，过期与吊销）
const crypto = require('crypto');
const { PANEL_THEMES } = require('../lib/constants');
const {
  readConfig,
  writeConfig,
  updateConfig,
  normalizeTokenAppIds,
  normalizeTokenRateLimit,
} = require('../lib/config');
const { readTokenUsage } = require('../middleware/auth');
const { asyncHandler } = require('../utils/http');
const { pushServerLog } = require('../lib/logs');
const { appendOperation, actorOf } = require('../lib/oplog');

// 合法作用域与过期天数边界（与 middleware/scopes.js、任务规格保持一致）
const VALID_SCOPES = ['read', 'ops', 'admin', 'metrics'];
const MAX_LABEL_LENGTH = 80;
const EXPIRES_MIN_DAYS = 1;
const EXPIRES_MAX_DAYS = 3650;
const RATE_LIMIT_MAX = 600;
const DAY_MS = 24 * 60 * 60 * 1000;

function badRequest(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

function notFound(message) {
  const error = new Error(message);
  error.status = 404;
  return error;
}

// 脱敏记录：只暴露 id/label/prefix/scopes/appIds/rateLimitPerMin/时间字段与合并后的 usage，
// 绝不含 hash/salt/明文
function toPublicToken(record, usage = {}) {
  const id = String(record.id || '');
  const rawUsage = id && usage && typeof usage[id] === 'object' && !Array.isArray(usage[id])
    ? usage[id]
    : null;
  const lastUsedAt =
    rawUsage && typeof rawUsage.lastUsedAt === 'string' && rawUsage.lastUsedAt
      ? rawUsage.lastUsedAt
      : null;
  const publicUsage = rawUsage
    ? {
        lastIp: typeof rawUsage.lastIp === 'string' ? rawUsage.lastIp : '',
        count: Number.isFinite(rawUsage.count) ? rawUsage.count : 0,
        lastPath: typeof rawUsage.lastPath === 'string' ? rawUsage.lastPath : '',
      }
    : null;
  return {
    id,
    label: String(record.label || ''),
    prefix: String(record.prefix || ''),
    scopes: Array.isArray(record.scopes) ? [...record.scopes] : [],
    appIds: normalizeTokenAppIds(record.appIds),
    rateLimitPerMin: normalizeTokenRateLimit(record.rateLimitPerMin),
    createdAt: record.createdAt || '',
    expiresAt: record.expiresAt || null,
    revokedAt: record.revokedAt || null,
    lastUsedAt,
    usage: publicUsage,
  };
}

// 校验创建请求体：label 非空字符串 ≤80；scopes 合法非空数组去重；expiresInDays 可选 1..3650 整数；
// appIds 可选字符串数组（空=全部应用，非空每项须存在于当前 config.apps）；rateLimitPerMin 可选 0..600 整数
function validateCreateBody(body, config) {
  const src = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  if (typeof src.label !== 'string') {
    throw badRequest('label 必须为非空字符串');
  }
  const label = src.label.trim();
  if (!label) {
    throw badRequest('label 不能为空');
  }
  if (label.length > MAX_LABEL_LENGTH) {
    throw badRequest(`label 长度不能超过 ${MAX_LABEL_LENGTH} 个字符`);
  }
  if (!Array.isArray(src.scopes)) {
    throw badRequest('scopes 必须为数组');
  }
  if (src.scopes.length === 0) {
    throw badRequest('scopes 不能为空');
  }
  for (const scope of src.scopes) {
    if (typeof scope !== 'string' || !VALID_SCOPES.includes(scope)) {
      throw badRequest(`未知作用域: ${String(scope)}（允许：${VALID_SCOPES.join('、')}）`);
    }
  }
  const scopes = [...new Set(src.scopes)];
  let expiresInDays = null;
  if (src.expiresInDays !== undefined && src.expiresInDays !== null) {
    const days = src.expiresInDays;
    if (typeof days !== 'number' || !Number.isFinite(days) || !Number.isInteger(days)) {
      throw badRequest('expiresInDays 必须为整数');
    }
    if (days < EXPIRES_MIN_DAYS || days > EXPIRES_MAX_DAYS) {
      throw badRequest(`expiresInDays 必须在 ${EXPIRES_MIN_DAYS}~${EXPIRES_MAX_DAYS} 之间`);
    }
    expiresInDays = days;
  }
  let appIds = [];
  if (src.appIds !== undefined) {
    if (!Array.isArray(src.appIds)) {
      throw badRequest('appIds 必须为字符串数组');
    }
    const seen = new Set();
    const normalized = [];
    for (const item of src.appIds) {
      if (typeof item !== 'string') {
        throw badRequest('appIds 必须为字符串数组');
      }
      const id = item.trim();
      if (!id) {
        throw badRequest('appIds 包含无效的应用 ID');
      }
      if (!seen.has(id)) {
        seen.add(id);
        normalized.push(id);
      }
    }
    const known = new Set(
      (Array.isArray(config?.apps) ? config.apps : [])
        .filter((app) => app && app.id != null)
        .map((app) => String(app.id)),
    );
    const missing = normalized.filter((id) => !known.has(id));
    if (missing.length > 0) {
      throw badRequest(`appIds 包含不存在的应用: ${missing.join('、')}`);
    }
    appIds = normalized;
  }
  let rateLimitPerMin = 0;
  if (src.rateLimitPerMin !== undefined) {
    const limit = src.rateLimitPerMin;
    if (
      typeof limit !== 'number' ||
      !Number.isFinite(limit) ||
      !Number.isInteger(limit) ||
      limit < 0 ||
      limit > RATE_LIMIT_MAX
    ) {
      throw badRequest(`rateLimitPerMin 必须为 0~${RATE_LIMIT_MAX} 的整数`);
    }
    rateLimitPerMin = limit === 0 ? 0 : limit;
  }
  return { label, scopes, expiresInDays, appIds, rateLimitPerMin };
}

function register(app) {
  app.post('/api/panel/token', (req, res) => {
    const config = readConfig();
    if (req.body?.clear) {
      config.panel = { ...config.panel, token: '' };
      writeConfig(config);
      res.json({ ok: true, token: '', message: '已关闭访问口令' });
      return;
    }
    const token = crypto.randomBytes(16).toString('base64url');
    config.panel = { ...config.panel, token };
    writeConfig(config);
    res.json({ ok: true, token, message: '已生成新口令，请用新口令重新访问' });
  });

  // 主题切换：6 套主题持久化到 config.panel.theme（白名单见 lib/constants.js）
  app.patch(
    '/api/panel/theme',
    asyncHandler(async (req, res) => {
      const theme = String(req.body?.theme || '').trim();
      if (!PANEL_THEMES.has(theme)) {
        throw new Error(`未知主题: ${theme}（允许：${[...PANEL_THEMES].join('、')}）`);
      }
      const config = readConfig();
      config.panel = { ...config.panel, theme };
      writeConfig(config);
      res.json({ ok: true, theme, message: `已切换到 ${theme}` });
    }),
  );

  // 分权 API Token 列表：返回脱敏记录并合并 token-usage.json 的 lastUsedAt
  app.get('/api/panel/tokens', (req, res) => {
    const config = readConfig();
    const records = Array.isArray(config.panel?.tokens) ? config.panel.tokens : [];
    const usage = readTokenUsage();
    res.json({ ok: true, tokens: records.map((record) => toPublicToken(record, usage)) });
  });

  // 分权 API Token 创建：明文仅此一次返回（不写日志/oplog/文件），记录只存 salt + hash
  app.post(
    '/api/panel/tokens',
    asyncHandler(async (req, res) => {
      const startedAt = Date.now();
      const actor = actorOf(req);
      const now = new Date(startedAt);
      const plain = crypto.randomBytes(24).toString('base64url');
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = crypto.createHash('sha256').update(salt + plain, 'utf8').digest('hex');
      const id = crypto.randomBytes(6).toString('hex');
      let record = null;
      // 在配置写锁内基于最新配置校验 appIds 并追加，避免并发写入覆盖 Token 表
      await updateConfig((latest) => {
        const { label, scopes, expiresInDays, appIds, rateLimitPerMin } = validateCreateBody(
          req.body,
          latest,
        );
        record = {
          id,
          label,
          hash,
          salt,
          scopes,
          createdAt: now.toISOString(),
          expiresAt: expiresInDays
            ? new Date(startedAt + expiresInDays * DAY_MS).toISOString()
            : null,
          revokedAt: null,
          prefix: plain.slice(0, 8),
          appIds,
          rateLimitPerMin,
        };
        const tokens = Array.isArray(latest.panel?.tokens) ? latest.panel.tokens : [];
        latest.panel = { ...latest.panel, tokens: [...tokens, record] };
        return latest;
      });
      // 只记录动作与结果，绝不写明文/哈希/salt
      pushServerLog('API Token', 'ok', `已创建 API Token「${record.label}」（${record.scopes.join(',')}）`);
      appendOperation({
        action: 'token_create',
        target: record.id,
        status: 'ok',
        durationMs: Date.now() - startedAt,
        summary: `创建 API Token「${record.label}」（${record.scopes.join(',')}）`,
        steps: [],
        actor,
      });
      res.json({ ok: true, token: plain, record: toPublicToken(record, {}) });
    }),
  );

  // 分权 API Token 吊销：置 revokedAt=now，保留记录用于审计；找不到返回 404
  app.delete(
    '/api/panel/tokens/:id',
    asyncHandler(async (req, res) => {
      const id = String(req.params.id || '');
      const startedAt = Date.now();
      const actor = actorOf(req);
      let updated = null;
      await updateConfig((latest) => {
        const tokens = Array.isArray(latest.panel?.tokens) ? latest.panel.tokens : [];
        const idx = tokens.findIndex((item) => item && item.id === id);
        if (idx < 0) {
          throw notFound(`找不到 API Token: ${id}`);
        }
        const revokedAt = new Date(startedAt).toISOString();
        updated = { ...tokens[idx], revokedAt };
        const nextTokens = tokens.slice();
        nextTokens[idx] = updated;
        latest.panel = { ...latest.panel, tokens: nextTokens };
        return latest;
      });
      pushServerLog('API Token', 'ok', `已吊销 API Token「${updated.label || id}」`);
      appendOperation({
        action: 'token_revoke',
        target: id,
        status: 'ok',
        durationMs: Date.now() - startedAt,
        summary: `吊销 API Token「${updated.label || id}」`,
        steps: [],
        actor,
      });
      res.json({ ok: true, record: toPublicToken(updated, readTokenUsage()) });
    }),
  );
}

module.exports = { register };
