// 分权 API Token 作用域表：按「方法 + 路径模式」集中声明每条路由所需最低作用域，默认拒绝。
// 层级：admin ⊇ ops ⊇ read；metrics 为独立只读指标作用域（仅可访问指标路由，read/ops/admin 兼容访问）。
// 未登记路由一律要求 admin。
// 说明：apiAuth 挂在 app.use('/api', ...)，真实 Express 下 req.path 已去掉 /api 前缀，
// 匹配前需用 (req.baseUrl || '') + req.path 还原完整路径；fake req 无 baseUrl 且 path 带 /api 时直接使用。
// 不依赖其他路由模块，可被 auth.js / 路由二次校验直接 require；仅复用 lib/normalize 的 normalizeApp。

const { normalizeApp } = require('../lib/normalize');
const SCOPES = ['read', 'ops', 'admin', 'metrics'];

// 配置 API 真实字面路径（与 routes/config.js、routes/status.js 保持一致）
const CONFIG_API = '/api/config';
const STATUS_API = '/api/status';

// 规格映射：key = `${METHOD} ${完整路径}` -> 最低作用域
// 注意：更具体的路径必须先于通用前缀匹配（如 /api/config/export 为 admin，不能被 /api/config 的 ops 规则吞掉）。
const ROUTE_SCOPES = {
  // ---- read（只读） ----
  [`GET ${STATUS_API}`]: 'read',
  'GET /api/summary': 'read',
  'GET /api/health': 'read',
  'GET /api/apps/health': 'read',
  'GET /api/health/history': 'read',
  'GET /api/history': 'read',
  'GET /api/history/export': 'read',
  'GET /api/alerts': 'read',
  'GET /api/alerts/settings': 'read',
  'GET /api/certs/status': 'read',
  'GET /api/lucky/rules': 'read',
  'GET /api/lucky/groups': 'read',
  'GET /api/lucky/ssl': 'read',
  'GET /api/lucky/ssl/nas-check': 'read',
  'GET /api/esa/rules': 'read',
  'POST /api/esa/sites': 'read',
  'GET /api/esa/certificates': 'read',
  'GET /api/app/precheck': 'read',
  'GET /api/audit': 'read',
  'GET /api/audit/failures': 'read',
  'GET /api/snapshots': 'read',
  'GET /api/snapshots/:file/diff': 'read',
  'GET /api/logs': 'read',
  'GET /api/logs/stream': 'read',
  'GET /api/apps/status': 'read',
  'GET /api/apps/presets': 'read',
  'POST /api/apps/export': 'read',
  'GET /api/apps/:id/export': 'read',
  [`GET ${CONFIG_API}`]: 'read',
  'GET /api/diagnostics/esa-cname': 'read',
  'GET /api/apps/:id/diagnose': 'read',
  'GET /api/apps/:id/history': 'read',
  'GET /api/lucky/ddns/tasks': 'read',
  'GET /api/scheduler/state': 'read',
  'GET /api/backup/auto': 'read',
  'GET /api/precheck/ports': 'read',
  'GET /api/notify/history': 'read',
  'GET /api/metrics': 'metrics',
  'GET /api/metrics/prometheus': 'metrics',

  // ---- ops（运维写） ----
  'POST /api/deploy/plan': 'ops',
  'POST /api/deploy/rollback': 'ops',
  'POST /api/deploy': 'ops',
  'PATCH /api/apps/:id': 'ops',
  'POST /api/apps/status/recheck': 'ops',
  'POST /api/apps/batch-patch': 'ops',
  'POST /api/apps/templates': 'ops',
  'PUT /api/apps/templates/:id': 'ops',
  'DELETE /api/apps/templates/:id': 'ops',
  'POST /api/apps/import': 'ops',
  'POST /api/audit/fix': 'ops',
  'POST /api/audit/test': 'ops',
  'POST /api/diagnostics/esa-cname/fix': 'ops',
  'PATCH /api/esa/record/:recordId': 'ops',
  'POST /api/esa/enable-domain': 'ops',
  'POST /api/esa/domain/toggle': 'ops',
  'POST /api/lucky/proxy/toggle': 'ops',
  'POST /api/lucky/test': 'ops',
  'POST /api/lucky/ddns/record-delete': 'ops',
  // DDNS 写入类（nas-task 创建任务 / txt 写公网 TXT）均为 ops，read 只读
  'POST /api/lucky/ddns/nas-task': 'ops',
  'POST /api/lucky/ddns/txt': 'ops',
  'POST /api/notify/test': 'ops',
  'POST /api/certs/refresh': 'ops',
  'POST /api/alerts/:id/ack': 'ops',
  'POST /api/alerts/ack-all': 'ops',
  'PUT /api/alerts/settings': 'ops',
  'PATCH /api/scheduler/config': 'ops',
  'POST /api/backup/auto/run': 'ops',
  'POST /api/backup/auto/test-remote': 'ops',
  'PATCH /api/panel/theme': 'ops',
  [`POST ${CONFIG_API}`]: 'ops',

  // ---- admin（管理） ----
  [`GET ${CONFIG_API}/export`]: 'admin',
  [`POST ${CONFIG_API}/import`]: 'admin',
  'POST /api/panel/token': 'admin',
  'GET /api/panel/tokens': 'admin',
  'POST /api/panel/tokens': 'admin',
  'DELETE /api/panel/tokens/:id': 'admin',
  'POST /api/snapshots/restore': 'admin',
  'DELETE /api/apps/:id': 'admin',
  'POST /api/apps/batch-delete': 'admin',
  'DELETE /api/esa/record/:recordId': 'admin',
  'POST /api/lucky/ddns/cleanup-residue': 'admin',
  'GET /api/backup/export': 'admin',
  'POST /api/backup/import': 'admin',
};

// 路径模式转正则：:param 匹配单段（不含 /），其余字符字面匹配；整串锚定
function compilePattern(pattern) {
  const source = pattern
    .split('/')
    .map((segment) => {
      if (/^:[A-Za-z0-9_]+$/.test(segment)) return '[^/]+';
      return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return new RegExp(`^${source}$`);
}

// 按注册顺序编译：表内保持「具体优先」，匹配第一条即返回
const COMPILED_ROUTES = Object.entries(ROUTE_SCOPES).map(([key, scope]) => {
  const space = key.indexOf(' ');
  return {
    method: key.slice(0, space),
    pattern: key.slice(space + 1),
    regex: compilePattern(key.slice(space + 1)),
    scope,
  };
});

// 还原完整请求路径：真实 Express 下 baseUrl='/api' + path='/summary'；fake req 可能自带 /api 前缀
function getFullPath(req) {
  if (!req) return '';
  const method = String(req.method || 'GET').toUpperCase();
  const rawPath = String(req.path || '');
  let fullPath;
  if (req.baseUrl) {
    fullPath = `${req.baseUrl}${rawPath}`;
  } else if (rawPath.startsWith('/api/') || rawPath === '/api') {
    fullPath = rawPath;
  } else if (req.originalUrl || req.url) {
    fullPath = String(req.originalUrl || req.url).split('?')[0];
  } else {
    fullPath = rawPath;
  }
  // 去重复斜杠与尾斜杠（根路径除外），并剥离查询串
  fullPath = fullPath.split('?')[0].replace(/\/{2,}/g, '/');
  if (fullPath.length > 1 && fullPath.endsWith('/')) fullPath = fullPath.slice(0, -1);
  return { method, path: fullPath };
}

// 解析某方法 + 路径所需的最低作用域；未登记一律 admin（默认拒绝）
function resolveRequiredScope(method, reqPath) {
  const upper = String(method || 'GET').toUpperCase();
  let pathname = String(reqPath || '').split('?')[0];
  if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.slice(0, -1);
  for (const route of COMPILED_ROUTES) {
    if (route.method === upper && route.regex.test(pathname)) return route.scope;
  }
  return 'admin';
}

// 作用域层级：admin ⊇ ops ⊇ read；metrics 为独立作用域：
// - 要求 metrics：持有 metrics 或任一 hierarchical 作用域（read/ops/admin）均可访问；
// - 要求 read/ops/admin：仅由 hierarchical 作用域按层级满足，metrics-only 令牌不可满足。
function hasScope(grantedScopes, requiredScope) {
  const list = Array.isArray(grantedScopes) ? grantedScopes.filter((s) => typeof s === 'string') : [];
  if (requiredScope === 'metrics') {
    return list.some((scope) => scope === 'metrics' || scope === 'read' || scope === 'ops' || scope === 'admin');
  }
  const hierarchical = ['read', 'ops', 'admin'];
  const required = hierarchical.indexOf(requiredScope);
  if (required < 0) return false;
  return list.some((scope) => {
    const rank = hierarchical.indexOf(scope);
    return rank >= 0 && rank >= required;
  });
}

// 当前请求的鉴权上下文是否满足某作用域（无 req.auth 时视为未鉴权，返回 false）
function requestHasScope(req, requiredScope) {
  const auth = req && req.auth;
  if (!auth) return false;
  return hasScope(auth.scopes, requiredScope);
}

// 是否为「按应用限制范围」的 API Token：仅当鉴权来源是 Token 且 appIds 为非空数组时生效。
// 面板口令、无鉴权上下文与旧令牌（appIds 为空/缺失）均不限制，保持向后兼容。
function isTokenAppRestricted(req) {
  const auth = req && req.auth;
  if (!auth) return false;
  // 面板口令/旧口令不按应用限制；Token（含测试中未写 via 的鉴权上下文）按 appIds 非空判定
  if (auth.via === 'panel') return false;
  if (auth.via !== undefined && auth.via !== 'token') return false;
  return Array.isArray(auth.appIds) && auth.appIds.length > 0;
}

// 当前请求是否有权访问指定应用：非受限令牌一律放行；受限令牌要求 appId 命中授权列表（空目标拒绝）
function tokenAllowsApp(req, appId) {
  if (!isTokenAppRestricted(req)) return true;
  const auth = req && req.auth;
  const granted = auth.appIds
    .filter((id) => typeof id === 'string')
    .map((id) => id.trim())
    .filter(Boolean);
  const target = appId == null ? '' : String(appId).trim();
  if (!target) return false;
  return granted.includes(target);
}

function tokenAppForbiddenError(appId) {
  const target = appId == null ? '' : String(appId).trim();
  const error = new Error(
    target
      ? `权限不足：该 API Token 未授权访问应用 ${target}`
      : '权限不足：该 API Token 未授权访问该应用',
  );
  error.status = 403;
  return error;
}

// 写路由二次校验：受限令牌访问未授权应用时抛 403 中文错误（由 asyncHandler/errorMiddleware 输出）
function assertTokenAppAccess(req, appId) {
  if (!tokenAllowsApp(req, appId)) {
    throw tokenAppForbiddenError(appId);
  }
}

// 受限 API Token 应用范围校验：按 id 比较规整后的 currentApps 与 nextApps，
// 授权列表之外的应用被新增、删除或任何字段变化即 403（与令牌 scopes 无关，admin 受限令牌同样受限）。
// 无鉴权上下文或非受限令牌直接放行，保持旧调用与旧测试兼容；重复 id 逐条比较（多重集语义）。
function assertTokenAppsAllowed(req, currentApps, nextApps) {
  if (!isTokenAppRestricted(req)) return;
  const auth = req && req.auth;
  const granted = new Set(
    (Array.isArray(auth && auth.appIds) ? auth.appIds : [])
      .filter((id) => typeof id === 'string')
      .map((id) => id.trim())
      .filter(Boolean),
  );
  const normalizeEntries = (list) =>
    (Array.isArray(list) ? list : [])
      .filter((app) => app && typeof app === 'object')
      .map((app) => {
        try {
          return normalizeApp(app);
        } catch {
          return app;
        }
      });
  const canonicalize = (value) => {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (value && typeof value === 'object') {
      const out = {};
      for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
      return out;
    }
    return value;
  };
  const signature = (app) => JSON.stringify(canonicalize(app));
  const groupById = (entries) => {
    const map = new Map();
    for (const app of entries) {
      const id = app && app.id != null ? String(app.id) : '';
      if (!map.has(id)) map.set(id, []);
      map.get(id).push(app);
    }
    return map;
  };
  const curById = groupById(normalizeEntries(currentApps));
  const nextById = groupById(normalizeEntries(nextApps));
  const violations = [];
  for (const id of new Set([...curById.keys(), ...nextById.keys()])) {
    if (id && granted.has(id)) continue;
    const curEntries = curById.get(id) || [];
    const nextEntries = nextById.get(id) || [];
    if (curEntries.length === 0) {
      violations.push(`新增 ${id || '(无 ID)'}`);
    } else if (nextEntries.length === 0) {
      violations.push(`删除 ${id || '(无 ID)'}`);
    } else {
      const curSigs = curEntries.map(signature).sort();
      const nextSigs = nextEntries.map(signature).sort();
      if (curSigs.length !== nextSigs.length || curSigs.some((sig, idx) => sig !== nextSigs[idx])) {
        violations.push(`修改 ${id || '(无 ID)'}`);
      }
    }
  }
  if (violations.length === 0) return;
  const scopeText = [...granted].join('、') || '(无)';
  const error = new Error(
    `权限不足：受限 API Token 仅授权应用范围 ${scopeText}，不得新增、删除或修改未授权应用（${violations.join('、')}）`,
  );
  error.status = 403;
  throw error;
}

// 路由内条件 admin 二次校验用：无鉴权上下文（未启用口令/旧测试）时放行，否则按作用域判定
function authHasScope(req, requiredScope) {
  const auth = req && req.auth;
  if (!auth) return true;
  return hasScope(auth.scopes, requiredScope);
}

// 条件 admin 失败时统一返回 403 权限不足（与 apiAuth 的响应格式一致）
function sendForbidden(res) {
  res.status(403).json({ ok: false, error: '权限不足' });
}

module.exports = {
  SCOPES,
  ROUTE_SCOPES,
  resolveRequiredScope,
  hasScope,
  requestHasScope,
  isTokenAppRestricted,
  tokenAllowsApp,
  assertTokenAppAccess,
  assertTokenAppsAllowed,
  tokenAppForbiddenError,
  authHasScope,
  sendForbidden,
  getFullPath,
};
