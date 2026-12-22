const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const pkg = require('./package.json');
const {
  default: EsaClient,
  ListSitesRequest,
  ListOriginRulesRequest,
  ListRecordsRequest,
  ListCertificatesRequest,
  CreateRecordRequest,
  UpdateRecordRequest,
  DeleteRecordRequest,
} = require('@alicloud/esa20240910');
const {
  default: AlidnsClient,
  DescribeDomainRecordsRequest,
  DeleteDomainRecordRequest,
} = require('@alicloud/alidns20150109');
// 业务模块（lib/）—— 单一职责；server.js 仅负责启动 + 路由注册
const {
  GATEWAY_RULE_NAME,
  PROXY_KEY_PREFIX,
  ESA_RULE_PREFIX,
  MASK,
  DOMAIN_RE,
  SNAPSHOT_LIMIT,
  HEALTH_H_MAX_POINTS,
  LIVE_CHECK_INTERVAL_MS,
  LIVE_CHECK_MAX_ATTEMPTS,
  DOH_CACHE_TTL_MS,
  PANEL_THEMES,
} = require('./lib/constants');

const {
  normalizeDomain,
  certificateCoversDomain,
  assertDomain,
  normalizeTarget,
  normalizeBaseUrl,
  normalizeApiPrefix,
  luckyApiBase,
  normalizeCustomDomain,
  normalizePathPrefix,
  normalizeApp,
  rootDomainOf,
  nasDomainOf,
  cdnDomainOf,
  nativeDomainOf,
  frontHostsOf,
  isCustomDomainManaged,
  originHostOf,
  assertNoHostConflicts,
  validateLuckySelfReference,
  validateDeployConfig,
} = require('./lib/normalize');

const config = require('./lib/config');
const {
  CONFIG_PATH,
  defaultConfig,
  readConfig,
  writeConfig,
  mergeConfig,
  sanitizeConfig,
} = config;
const scheduler = require('./lib/scheduler');


const logs = require('./lib/logs');
const { pushServerLog, subscribeLogClient, unsubscribeLogClient } = logs;

const snapshots = require('./lib/snapshots');
const { saveSnapshot, listSnapshots, loadSnapshot } = snapshots;

const lucky = require('./lib/lucky');
const {
  luckyLogin,
  luckyRequest,
  getLuckyRules,
  isManagedProxyKey,
  managedProxyKey,
  buildOtherParams,
  buildLuckyProxy,
  buildLuckyRule,
  keepExistingProxies,
} = lucky;

const esa = require('./lib/esa');
const {
  getEsaClient,
  esaErrorMessage,
  esaListSites,
  esaListOriginRules,
  extractEsaDomain,
  esaListDomains,
  esaListCertificates,
} = esa;

const alidns = require('./lib/alidns');
const { alidnsListRecords, alidnsDeleteRecord } = alidns;

const ddns = require('./lib/ddns');
const {
  getLuckyDdnsTasks,
  findEsaDdnsTask,
  findDdnsTaskByType,
  parseSyncRecord,
  readRecordDetail,
  recordMatches,
  readRecordContent,
  generateRecordKey,
  recordMatchesCname,
  addDdnsRecord,
  addDdnsCnameRecord,
  addDdnsAaaaRecord,
  findNasDdnsTask,
  hasNasDdnsRecords,
  createNasDdnsTask,
} = ddns;

const health = require('./lib/health');
const {
  HEALTH_HISTORY_FILE,
  liveCheckState,
  readHealthHistory,
  writeHealthHistory,
  appendHealthHistory,
  probeUrl,
  dohLookup,
  pooled,
  setAppStatus,
  scheduleLiveCheck,
} = health;

const deploy = require('./lib/deploy');
const {
  applyLucky,
  deploy: deployFn,
  disableEsaDomain,
  deleteDdnsRecords,
  enableEsaDomain,
} = deploy;







const app = express();
// 反向代理信任策略：默认关闭（不信任可伪造的 X-Forwarded-For），仅显式设置 EDGELINK_TRUST_PROXY=1 时启用
const trustProxyFlag = String(process.env.EDGELINK_TRUST_PROXY || '').trim().toLowerCase();
if (trustProxyFlag === '1' || trustProxyFlag === 'true' || trustProxyFlag === 'yes' || trustProxyFlag === 'on') {
  app.set('trust proxy', true);
}
// A6：统一安全响应头，覆盖静态资源与 /api。
// CSP 允许主题 theme.css 引用的 Google Fonts（style-src/font-src 放宽），脚本仍仅允许同源；
// index.html 无内联脚本/内联事件处理，内联 style 属性由 style-src 'unsafe-inline' 允许。
const SECURITY_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "img-src 'self' data:",
  "font-src 'self' https://fonts.gstatic.com",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "base-uri 'none'",
].join('; ');
const SECURITY_HEADERS = {
  'Content-Security-Policy': SECURITY_CSP,
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};
app.use((req, res, next) => {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    res.setHeader(name, value);
  }
  next();
});
// E7：轻量访问日志（响应 finish 时输出单行 JSON；测试环境默认静默）
app.use(logs.createAccessLogMiddleware());
// JSON 解析：全局 1MB；/api/backup/import 跳过全局解析，改在 apiAuth 之后按大上限解析，
// 避免未认证请求触发大体积 JSON 解析（body-parser 会跳过已解析请求）。
const { MAX_IMPORT_BODY_BYTES } = require('./lib/backup');
const BACKUP_IMPORT_LIMIT_MB = Math.floor(MAX_IMPORT_BODY_BYTES / (1024 * 1024));
const jsonSmall = express.json({ limit: '1mb' });
const jsonBackupImport = express.json({ limit: `${BACKUP_IMPORT_LIMIT_MB}mb` });
app.use((req, res, next) => {
  if (req.method === 'POST' && req.path === '/api/backup/import') return next();
  return jsonSmall(req, res, next);
});
app.use(express.static(path.join(__dirname, 'public')));

// 安全：所有 /api 响应禁止缓存（避免凭据导出、配置与健康数据被浏览器/代理缓存）
app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

// 访问口令（可选）：config.panel.token 非空时，/api/* 除 /api/health 外校验 X-Panel-Token
app.use('/api', require('./middleware/auth').apiAuth);

// 备份导入专用 JSON 解析器：仅在鉴权通过后解析大体积请求体（上限覆盖 50MB 导出包 + 加密 base64 膨胀）
app.use('/api/backup/import', (req, res, next) => {
  if (req.method !== 'POST') return next();
  return jsonBackupImport(req, res, next);
});
app.use('/api/backup/import', (err, req, res, next) => {
  if (err && (err.type === 'entity.too.large' || err.status === 413)) {
    res.status(400).json({ ok: false, error: `备份包过大（上限 ${BACKUP_IMPORT_LIMIT_MB}MB），无法导入` });
    return;
  }
  if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
    res.status(400).json({ ok: false, error: '请求体不是合法 JSON' });
    return;
  }
  next(err);
});

require('./routes/config').register(app);
require('./routes/alerts').register(app);
require('./routes/history').register(app);
require('./routes/notify').register(app);
require('./routes/scheduler').register(app);
require('./routes/panel').register(app);
require('./routes/snapshots').register(app);
require('./routes/summary').register(app);
require('./routes/status').register(app);
require('./routes/logs').register(app);
require('./routes/health').register(app);
require('./routes/maintenance').register(app);
require('./routes/lucky').register(app);
require('./routes/ddns').register(app);
require('./routes/esa').register(app);
require('./routes/audit').register(app);
require('./routes/audit-sink').register(app);
require('./routes/deploy').register(app);
require('./routes/apps').register(app);
require('./routes/templates').register(app);
require('./routes/diagnostics').register(app);
require('./routes/metrics').register(app);
require('./routes/backup').register(app);

// 统一 JSON error 处理：放在所有路由注册之后，4 个参数签名 Express 才会识别为 error middleware。
// asyncHandler 已经把异常 next(err) 抛到这里；同步 throw 也被 express 直接转 next(err)。
app.use(require('./utils/http').errorMiddleware);

const port = Number(process.env.PORT) || 8787;
const host = process.env.HOST || '0.0.0.0';
if (require.main === module) {
  const httpServer = app.listen(port, host, () => {
    // E7：启动日志补充版本、仅配置路径与调度器状态（单行 JSON，不输出配置内容）
    console.log(
      JSON.stringify(
        logs.buildStartupLog({
          version: pkg.version,
          configPath: CONFIG_PATH,
          schedulerState: scheduler.getState(),
          port,
          host,
        }),
      ),
    );
  });
  // 仅主进程启动后台定时巡检；测试 require('../server.js').app 时不启动定时器
  scheduler.start();
  // E5：优雅退出——先等待调度器在途任务，再关闭 HTTP 服务与 SSE 连接；10s 兜底强制退出
  const FORCE_EXIT_TIMEOUT_MS = 10000;
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const forceTimer = setTimeout(() => {
      console.error(`优雅退出超时（${FORCE_EXIT_TIMEOUT_MS}ms），强制退出`);
      process.exit(1);
    }, FORCE_EXIT_TIMEOUT_MS);
    if (forceTimer && typeof forceTimer.unref === 'function') forceTimer.unref();
    Promise.resolve()
      .then(() => scheduler.stopAndWait(8000))
      .then(
        () =>
          new Promise(() => {
            logs.closeAllLogClients();
            httpServer.close(() => {
              clearTimeout(forceTimer);
              process.exit(0);
            });
            if (typeof httpServer.closeIdleConnections === 'function') {
              httpServer.closeIdleConnections();
            }
          }),
      )
      .catch((error) => {
        clearTimeout(forceTimer);
        console.error('优雅退出失败：', (error && error.message) || String(error));
        process.exit(1);
      });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

module.exports = {
  defaultConfig,
  mergeConfig,
  sanitizeConfig,
  readConfig,
  writeConfig,
  normalizeApp,
  normalizeCustomDomain,
  normalizePathPrefix,
  normalizeDomain,
  normalizeTarget,
  normalizeBaseUrl,
  normalizeApiPrefix,
  luckyApiBase,
  rootDomainOf,
  nasDomainOf,
  cdnDomainOf,
  nativeDomainOf,
  frontHostsOf,
  isCustomDomainManaged,
  originHostOf,
  assertNoHostConflicts,
  buildLuckyRule,
  buildLuckyProxy,
  validateDeployConfig,
  validateLuckySelfReference,
  certificateCoversDomain,
  findEsaDdnsTask,
  findDdnsTaskByType,
  recordMatchesCname,
  recordMatches,
  readRecordDetail,
  readRecordContent,
  generateRecordKey,
  addDdnsRecord,
  addDdnsCnameRecord,
  addDdnsAaaaRecord,
  disableEsaDomain,
  deleteDdnsRecords,
  scheduleLiveCheck,
  setAppStatus,
  liveCheckState,
  app,
};
