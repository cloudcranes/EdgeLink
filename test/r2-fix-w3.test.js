// R2 第二轮收尾复核（链 B / W3）离线回归：
// W3-A：配置导入校验顺序——先把 assertChangedAppsHaveDomainSource 从 buildImportedConfig 移出，
//   与保存路由一致按 token 范围 → 根域/host 冲突 → 域名来源顺序校验（dryRun 与正式导入共用，
//   均先于 dryRun 响应 / 快照创建 / writeConfig）：
//   受限令牌导入改未授权应用为空域名 → 403（非 400）；未授权且域名合法 → 403；
//   授权应用空域名 → 400 且不写盘不建快照；无受限令牌空域名 → 400；
//   旧异常应用未改动兼容，旧异常应用被修改 → 400。
// W3-B：POST /api/deploy 在合并出候选 config 后、任何 saveSnapshot/writeConfig 之前调用
//   assertChangedAppsHaveDomainSource(currentConfig.apps, config.apps)；withConfigLock 内
//   applyConfigDelta 得到 merged 后再按 currentConfig.apps 基线校验一次；失败 400 中文错误、
//   不写盘不建快照；正常配置合并部署 / 仅部署 parts 不受影响；受限令牌与未改动旧异常应用不回归。
// 离线：LUCKY_ESA_CONFIG_PATH 指向系统临时目录；Module._load 拦截两个阿里云 SDK；global.fetch
// （测试服务器自身请求走 realFetch）；收尾关闭 server、清定时器/调度器、恢复 Module._load/fetch/env、
// 删除临时目录，不触碰仓库 data/，不留下 deploy-rollback-pending.json。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-r2-fix-w3-'));
const CFG = path.join(tmpDir, 'config.json');
const SNAPSHOT_DIR = path.join(tmpDir, 'snapshots');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;
const origTrustProxy = process.env.EDGELINK_TRUST_PROXY;
delete process.env.EDGELINK_TRUST_PROXY;

const DAY = 86400000;
const X_HEADER = 'X-Panel-Token';
const CONFIG_API = '/api/config';
const PANEL_TOKEN = 'w3-panel-token-...';
const ADMIN_RESTRICTED = '{{SECRET_a3zq7v9m}}';
const OPS_RESTRICTED = '{{SECRET_n8r2k4xc}}';
const LUCKY_OPEN_TOKEN = '{{SECRET_j5b9w2pd}}';
const ESA_SECRET = '{{SECRET_h6t4n3qs}}';
const GATEWAY_KEY = '{{SECRET_v2c8r5ky}}';

const state = {
  rules: [],
  rulePuts: [],
  esaCerts: [],
  esaCertReached: 0,
  esaCertGate: null,
  fetchCalls: [],
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate, timeoutMs = 2000, stepMs = 5) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(stepMs);
  }
  return predicate();
}

function clone(value) {
  return value == null ? undefined : JSON.parse(JSON.stringify(value));
}

function jsonResponse(payload, status = 200) {
  const text = JSON.stringify(payload === undefined ? {} : payload);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers(),
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

class MockReq {
  constructor(opts = {}) {
    Object.assign(this, opts);
  }
}

class MockEsaClient {
  async listSites() {
    return { body: { sites: [] } };
  }
  async listOriginRules() {
    return { body: { configs: [] } };
  }
  async listRecords() {
    return { body: { records: [] } };
  }
  async listCertificates() {
    state.esaCertReached += 1;
    if (state.esaCertGate) await state.esaCertGate.promise;
    return { body: { result: clone(state.esaCerts) } };
  }
  async createRecord() {
    return { body: {} };
  }
  async updateRecord() {
    return { body: {} };
  }
  async deleteRecord() {
    return { body: {} };
  }
}

class MockAlidnsClient {
  async describeDomainRecords() {
    return { body: { domainRecords: { record: [] } } };
  }
  async deleteDomainRecord() {
    return { body: {} };
  }
}

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === '@alicloud/esa20240910') {
    return {
      default: MockEsaClient,
      ListSitesRequest: MockReq,
      ListOriginRulesRequest: MockReq,
      ListRecordsRequest: MockReq,
      ListCertificatesRequest: MockReq,
      CreateRecordRequest: MockReq,
      UpdateRecordRequest: MockReq,
      DeleteRecordRequest: MockReq,
    };
  }
  if (request === '@alicloud/alidns20150109') {
    return {
      default: MockAlidnsClient,
      DescribeDomainRecordsRequest: MockReq,
      DeleteDomainRecordRequest: MockReq,
    };
  }
  return origLoad.apply(this, arguments);
};

const server = require('../server.js');
const configMod = require('../lib/config');
const constants = require('../lib/constants');
const snapshotsLib = require('../lib/snapshots');
const notifyLib = require('../lib/notify');
const authMod = require('../middleware/auth');
const luckyLib = require('../lib/lucky');
const oplog = require('../lib/oplog');
const metricsApi = require('../lib/metrics');
const schedulerLib = require('../lib/scheduler');
const { getServerLogs } = require('../lib/logs');

const { CONFIG_PATH, defaultConfig, readConfig } = configMod;

const realFetch = global.fetch;
const origInterval = constants.LIVE_CHECK_INTERVAL_MS;
const origMaxAttempts = constants.LIVE_CHECK_MAX_ATTEMPTS;
let serverOrigin = null;
let httpServer = null;
let baseUrl = '';

function hashToken(salt, plain) {
  return crypto
    .createHash('sha256')
    .update(String(salt) + String(plain), 'utf8')
    .digest('hex');
}

function makeTokenRecord(plain, opts = {}) {
  const salt = opts.salt !== undefined ? opts.salt : crypto.randomBytes(16).toString('hex');
  const record = {
    id: opts.id || crypto.randomBytes(6).toString('hex'),
    label: opts.label || '测试令牌',
    hash: hashToken(salt, plain),
    salt,
    scopes: opts.scopes || ['read'],
    createdAt: '2026-01-01T00:00:00.000Z',
    expiresAt: null,
    revokedAt: null,
    prefix: String(plain).slice(0, 8),
  };
  if (opts.appIds !== undefined) record.appIds = opts.appIds;
  return record;
}

function makeApp(id, prefix, overrides = {}) {
  return {
    id,
    prefix,
    name: `App ${prefix || id}`,
    target: 'http://192.168.1.10:8080',
    group: '默认',
    luckyEnabled: true,
    esaEnabled: false,
    webAuth: false,
    status: 'live',
    ...overrides,
  };
}

function legacyBadApp() {
  return {
    id: 'legacy-bad',
    prefix: '',
    name: 'Legacy Bad',
    target: 'http://192.168.1.55:8080',
    group: '默认',
    luckyEnabled: false,
    esaEnabled: false,
    webAuth: false,
    status: 'live',
  };
}

function baseConfig(opts = {}) {
  const cfg = defaultConfig();
  cfg.panel.token = PANEL_TOKEN;
  cfg.panel.tokens = opts.tokens || [];
  cfg.lucky.baseUrl = 'http://192.168.1.107:16601';
  cfg.lucky.pathPrefix = '';
  cfg.lucky.openToken = LUCKY_OPEN_TOKEN;
  cfg.lucky.account = '';
  for (const key of Object.keys(cfg.lucky)) {
    if (key === 'basicAuth' || key === 'ddnsTasks') continue;
    if (
      typeof cfg.lucky[key] === 'string' &&
      !['baseUrl', 'pathPrefix', 'openToken', 'account', 'publicIPv6'].includes(key)
    ) {
      cfg.lucky[key] = '';
    }
  }
  cfg.lucky.ddnsTasks = { ipv6: 'T_AAAA', esa: 'T_CNAME', other: '' };
  cfg.esa.accessKeyId = 'mock-ak';
  cfg.esa.accessKeySecret = ESA_SECRET;
  cfg.esa.siteId = 123;
  cfg.esa.siteName = 'w3-site';
  cfg.esa.rootDomain = 'alanmaster.top';
  cfg.gateway.ruleKey = GATEWAY_KEY;
  cfg.scheduler = { ...cfg.scheduler, enabled: false, autoHeal: false };
  cfg.metrics = { ...cfg.metrics, enabled: false };
  cfg.notifications = {
    enabled: false,
    cooldownSec: 0,
    allowPrivateTargets: false,
    channels: [],
  };
  cfg.apps =
    opts.apps ||
    [
      makeApp('app-a', 'appa', { name: 'App appa' }),
      makeApp('app-b', 'appb', { name: 'App appb', luckyEnabled: false }),
    ];
  return cfg;
}

function gatewayRule(proxies = []) {
  return {
    RuleKey: GATEWAY_KEY,
    RuleName: constants.GATEWAY_RULE_NAME,
    ListenIp: '::',
    ListenPort: 8443,
    ProxyList: proxies,
  };
}

function certCover() {
  return [
    {
      id: 'cert-cover',
      commonName: '*.cdn.alanmaster.top',
      sans: ['*.cdn.alanmaster.top'],
      notAfter: new Date(Date.now() + 90 * DAY).toISOString(),
    },
  ];
}

function resetState() {
  state.rules = [gatewayRule([])];
  state.rulePuts = [];
  state.esaCerts = [];
  state.esaCertReached = 0;
  state.esaCertGate = null;
  state.fetchCalls = [];
}

async function mockFetch(url, opts = {}) {
  const target = new URL(String(url));
  if (serverOrigin && target.origin === serverOrigin) {
    return realFetch(url, opts);
  }
  const method = String(opts.method || 'GET').toUpperCase();
  let body;
  if (opts.body !== undefined && opts.body !== null) {
    try {
      body = typeof opts.body === 'string' ? JSON.parse(opts.body) : opts.body;
    } catch {
      body = opts.body;
    }
  }
  const api = target.pathname.includes('/api')
    ? target.pathname.slice(target.pathname.indexOf('/api'))
    : target.pathname;
  state.fetchCalls.push({ url: String(url), method, api, body });

  let payload = { ret: 0 };
  if (api === '/api/info') payload = { ret: 0 };
  else if (api === '/api/login') payload = { ret: 0, token: 'w3-fresh-token' };
  else if (api === '/api/webservice/rules' && method === 'GET') {
    payload = { ret: 0, ruleList: clone(state.rules) };
  } else if (api === '/api/webservice/rules' && method === 'POST') {
    const rule = { ...(body || {}) };
    rule.RuleKey = rule.RuleKey || `mock-rule-${state.rules.length + 1}`;
    state.rules.push(rule);
    payload = { ret: 0, ruleKey: rule.RuleKey };
  } else if (/^\/api\/webservice\/rule\//.test(api) && method === 'PUT') {
    const ruleKey = decodeURIComponent(api.slice('/api/webservice/rule/'.length));
    const idx = state.rules.findIndex((rule) => rule && rule.RuleKey === ruleKey);
    if (idx >= 0) state.rules[idx] = body;
    else state.rules.push(body);
    state.rulePuts.push(body);
    payload = { ret: 0 };
  } else if (api === '/api/ddnstasklist') {
    payload = { ret: 0, data: [] };
  } else if (api === '/api/ssl') {
    payload = { ret: 0, list: [] };
  } else if (api === '/api/webservice/groups') {
    payload = { ret: 0, list: [] };
  }
  return jsonResponse(payload);
}

function writeCfg(cfg) {
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2), 'utf8');
}

function readCfgFile() {
  return JSON.parse(fs.readFileSync(CFG, 'utf8'));
}

function clearTmpData() {
  for (const name of fs.readdirSync(tmpDir)) {
    try {
      fs.rmSync(path.join(tmpDir, name), { recursive: true, force: true });
    } catch {
      // 忽略清理失败
    }
  }
}

function snapshotFiles() {
  try {
    return fs
      .readdirSync(SNAPSHOT_DIR)
      .filter((n) => n.startsWith('snapshot-') && n.endsWith('.json'))
      .sort();
  } catch {
    return [];
  }
}

function configBackupFiles() {
  try {
    return fs
      .readdirSync(tmpDir)
      .filter((n) => n.startsWith('config.json.backup-') || n.startsWith('config.json.corrupt-'))
      .sort();
  } catch {
    return [];
  }
}

function clearLiveChecks() {
  for (const st of server.liveCheckState.values()) {
    if (st && st.timer) clearTimeout(st.timer);
  }
  server.liveCheckState.clear();
}

async function http(url, opts = {}, token = PANEL_TOKEN) {
  const headers = {
    'Content-Type': 'application/json',
    ...(token ? { [X_HEADER]: token } : {}),
    ...(opts.headers || {}),
  };
  const res = await realFetch(`${baseUrl}${url}`, {
    ...opts,
    headers,
    body:
      opts.body !== undefined && typeof opts.body !== 'string'
        ? JSON.stringify(opts.body)
        : opts.body,
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = {};
  }
  return { status: res.status, data, text };
}

function postJson(url, body, token = PANEL_TOKEN) {
  return http(url, { method: 'POST', body }, token);
}

before(async () => {
  global.fetch = mockFetch;
  await new Promise((resolve) => {
    httpServer = server.app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${httpServer.address().port}`;
      serverOrigin = baseUrl;
      resolve();
    });
  });
});

after(async () => {
  schedulerLib.stop();
  clearLiveChecks();
  constants.LIVE_CHECK_INTERVAL_MS = origInterval;
  constants.LIVE_CHECK_MAX_ATTEMPTS = origMaxAttempts;
  authMod._resetAuthRateLimit();
  if (typeof authMod._resetTokenRateLimitsForTests === 'function') {
    authMod._resetTokenRateLimitsForTests();
  }
  luckyLib.clearLuckyTokenCache();
  notifyLib.clearNotificationState();
  oplog.clearOperations();
  getServerLogs().length = 0;
  metricsApi.clearMetricsCache();
  global.fetch = realFetch;
  Module._load = origLoad;
  if (origTrustProxy === undefined) delete process.env.EDGELINK_TRUST_PROXY;
  else process.env.EDGELINK_TRUST_PROXY = origTrustProxy;
  if (httpServer) {
    await new Promise((resolve) => {
      httpServer.close(resolve);
      if (typeof httpServer.closeAllConnections === 'function') httpServer.closeAllConnections();
    });
  }
  try {
    delete require.cache[require.resolve('../server.js')];
  } catch {
    // ignore
  }
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // 忽略清理失败
  }
});

beforeEach(() => {
  schedulerLib.stop();
  constants.LIVE_CHECK_INTERVAL_MS = origInterval;
  constants.LIVE_CHECK_MAX_ATTEMPTS = origMaxAttempts;
  clearLiveChecks();
  authMod._resetAuthRateLimit();
  if (typeof authMod._resetTokenRateLimitsForTests === 'function') {
    authMod._resetTokenRateLimitsForTests();
  }
  luckyLib.clearLuckyTokenCache();
  notifyLib.clearNotificationState();
  oplog.clearOperations();
  getServerLogs().length = 0;
  metricsApi.clearMetricsCache();
  clearTmpData();
  resetState();
  assert.equal(CONFIG_PATH, path.resolve(CFG), '配置路径必须位于临时目录');
  assert.equal(snapshotsLib.SNAPSHOT_DIR, SNAPSHOT_DIR, '快照目录必须位于临时目录');
  writeCfg(baseConfig());
});

afterEach(() => {
  clearLiveChecks();
  constants.LIVE_CHECK_INTERVAL_MS = origInterval;
  constants.LIVE_CHECK_MAX_ATTEMPTS = origMaxAttempts;
  authMod._resetAuthRateLimit();
  if (typeof authMod._resetTokenRateLimitsForTests === 'function') {
    authMod._resetTokenRateLimitsForTests();
  }
  luckyLib.clearLuckyTokenCache();
  notifyLib.clearNotificationState();
});

// ============================================================
// W3-A：配置导入校验顺序（token 范围 → 根域/host → 域名来源）
// ============================================================

test('W3-A 配置导入顺序：受限令牌改未授权应用为空域名 403 而非 400；未授权合法改动 403；均不写盘不建快照', async () => {
  writeCfg(
    baseConfig({
      tokens: [
        makeTokenRecord(ADMIN_RESTRICTED, {
          id: 'admin-restricted',
          scopes: ['admin'],
          appIds: ['app-a'],
        }),
      ],
    }),
  );
  const current = readConfig();
  const beforeRaw = fs.readFileSync(CFG, 'utf8');
  const backupsBefore = configBackupFiles();
  const snapBefore = snapshotFiles();

  // 1) 未授权应用 app-b 清空 prefix 变为无域名应用：token 范围校验必须先返回 403
  const unauthorizedDomainless = clone(current);
  const appB = unauthorizedDomainless.apps.find((a) => a.id === 'app-b');
  appB.prefix = '';
  delete appB.customDomain;
  delete appB.externalDomain;
  delete appB.originDomain;
  for (const dryRun of [true, false]) {
    const r = await postJson(
      `${CONFIG_API}/import`,
      { config: clone(unauthorizedDomainless), dryRun },
      ADMIN_RESTRICTED,
    );
    assert.equal(r.status, 403, `${dryRun ? 'dryRun' : '正式'}导入应 403：${r.text}`);
    assert.equal(r.data.ok, false);
    assert.equal(r.data.diff, undefined, '403 不得返回 diff');
    assert.match(
      String(r.data.error),
      /权限不足|受限|应用范围|未授权/,
      '未授权改动应返回令牌范围 403 而非域名 400',
    );
    assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, '403 不得写盘');
    assert.deepEqual(snapshotFiles(), snapBefore, '403 不得创建快照');
    assert.deepEqual(configBackupFiles(), backupsBefore, '403 不得生成配置备份');
  }

  // 2) 未授权应用且域名合法（仅改 target）：同样 403
  const unauthorizedValid = clone(current);
  unauthorizedValid.apps.find((a) => a.id === 'app-b').target = 'http://10.0.0.99:8080';
  for (const dryRun of [true, false]) {
    const r = await postJson(
      `${CONFIG_API}/import`,
      { config: clone(unauthorizedValid), dryRun },
      ADMIN_RESTRICTED,
    );
    assert.equal(r.status, 403, `${dryRun ? 'dryRun' : '正式'}导入应 403：${r.text}`);
    assert.equal(r.data.ok, false);
    assert.equal(r.data.diff, undefined);
    assert.match(String(r.data.error), /权限不足|受限|应用范围|未授权/);
    assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, '403 不得写盘');
    assert.deepEqual(snapshotFiles(), snapBefore);
  }

  // 3) 未授权改动同时清空根域：token 范围校验先于根域/host 校验，仍返回 403
  const rootClearedAndUnauthorized = clone(unauthorizedValid);
  rootClearedAndUnauthorized.esa.rootDomain = '';
  for (const dryRun of [true, false]) {
    const r = await postJson(
      `${CONFIG_API}/import`,
      { config: clone(rootClearedAndUnauthorized), dryRun },
      ADMIN_RESTRICTED,
    );
    assert.equal(r.status, 403, `${dryRun ? 'dryRun' : '正式'}导入应 403：${r.text}`);
    assert.match(String(r.data.error), /权限不足|受限|应用范围|未授权/);
    assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, '403 不得写盘');
    assert.deepEqual(snapshotFiles(), snapBefore);
  }

  // 4) 受限令牌修改已授权应用 app-a 为空域名：token 放行，域名来源校验返回 400 且不写盘不建快照
  const authorizedDomainless = clone(current);
  const appA = authorizedDomainless.apps.find((a) => a.id === 'app-a');
  appA.prefix = '';
  delete appA.customDomain;
  delete appA.externalDomain;
  delete appA.originDomain;
  for (const dryRun of [true, false]) {
    const r = await postJson(
      `${CONFIG_API}/import`,
      { config: clone(authorizedDomainless), dryRun },
      ADMIN_RESTRICTED,
    );
    assert.equal(r.status, 400, `${dryRun ? 'dryRun' : '正式'}导入应 400：${r.text}`);
    assert.equal(r.data.ok, false);
    assert.equal(r.data.diff, undefined, '400 不得返回 diff');
    assert.match(String(r.data.error), /至少需要保留|不能保存没有任何域名|域名/);
    assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, '400 不得写盘');
    assert.deepEqual(snapshotFiles(), snapBefore, '400 不得创建快照');
    assert.deepEqual(configBackupFiles(), backupsBefore, '400 不得生成配置备份');
  }

  // 5) 无受限令牌（面板口令）导入空域名应用：400 且不写盘不建快照
  const panelDomainless = clone(current);
  panelDomainless.apps.push(
    makeApp('imp-no-domain', '', { name: 'Imported No Domain', luckyEnabled: false }),
  );
  for (const dryRun of [true, false]) {
    const r = await postJson(`${CONFIG_API}/import`, {
      config: clone(panelDomainless),
      dryRun,
    });
    assert.equal(r.status, 400, `${dryRun ? 'dryRun' : '正式'}导入应 400：${r.text}`);
    assert.equal(r.data.ok, false);
    assert.equal(r.data.diff, undefined);
    assert.match(String(r.data.error), /至少需要保留|不能保存没有任何域名|域名/);
    assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, '400 不得写盘');
    assert.deepEqual(snapshotFiles(), snapBefore, '400 不得创建快照');
    assert.deepEqual(configBackupFiles(), backupsBefore);
  }

  // 6) 授权应用合法导入仍放行（确保校验顺序调整不影响正常路径）
  const own = clone(current);
  own.apps.find((a) => a.id === 'app-a').target = 'http://192.168.1.77:8080';
  let r = await postJson(
    `${CONFIG_API}/import`,
    { config: clone(own), dryRun: true },
    ADMIN_RESTRICTED,
  );
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.dryRun, true);
  r = await postJson(`${CONFIG_API}/import`, { config: clone(own) }, ADMIN_RESTRICTED);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.equal(readCfgFile().apps.find((a) => a.id === 'app-a').target, 'http://192.168.1.77:8080');
});

test('W3-A 导入旧异常应用：未改动兼容放行（含受限令牌），修改后 400 不写盘', async () => {
  writeCfg(
    baseConfig({
      tokens: [
        makeTokenRecord(ADMIN_RESTRICTED, {
          id: 'admin-restricted',
          scopes: ['admin'],
          appIds: ['app-a'],
        }),
      ],
      apps: [
        legacyBadApp(),
        makeApp('app-a', 'appa', { name: 'App appa' }),
        makeApp('app-b', 'appb', { name: 'App appb', luckyEnabled: false }),
      ],
    }),
  );
  const current = readConfig();
  const beforeRaw = fs.readFileSync(CFG, 'utf8');

  // 1) 受限令牌仅修改授权应用，旧异常应用保持未改动：放行
  const own = clone(current);
  own.apps.find((a) => a.id === 'app-a').target = 'http://192.168.1.88:8080';
  let r = await postJson(
    `${CONFIG_API}/import`,
    { config: clone(own), dryRun: true },
    ADMIN_RESTRICTED,
  );
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.dryRun, true);
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, 'dryRun 不得写盘');

  r = await postJson(`${CONFIG_API}/import`, { config: clone(own) }, ADMIN_RESTRICTED);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  let disk = readCfgFile();
  assert.equal(disk.apps.find((a) => a.id === 'app-a').target, 'http://192.168.1.88:8080');
  assert.ok(
    disk.apps.some((a) => a.id === 'legacy-bad' && a.prefix === ''),
    '旧异常应用未改动导入后应保留',
  );

  // 2) 面板口令保存当前应用（旧异常应用未改动）仅改其它设置：放行
  const rawAfterOwn = fs.readFileSync(CFG, 'utf8');
  r = await http(CONFIG_API, {
    method: 'POST',
    body: { config: { gateway: { listenPort: 9443 }, apps: clone(readConfig().apps) } },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(readCfgFile().gateway.listenPort, 9443);
  assert.ok(readCfgFile().apps.some((a) => a.id === 'legacy-bad'));
  assert.ok(rawAfterOwn.length > 0);

  // 3) 面板口令导入修改旧异常应用其它字段：400 且不写盘
  const rawBeforeModify = fs.readFileSync(CFG, 'utf8');
  const snapBefore = snapshotFiles();
  const modified = clone(readConfig().apps);
  modified.find((a) => a.id === 'legacy-bad').name = 'Legacy Bad Renamed';
  for (const dryRun of [true, false]) {
    r = await postJson(`${CONFIG_API}/import`, {
      config: { esa: { rootDomain: 'alanmaster.top' }, apps: clone(modified) },
      dryRun,
    });
    assert.equal(r.status, 400, `${dryRun ? 'dryRun' : '正式'}导入应 400：${r.text}`);
    assert.equal(r.data.ok, false);
    assert.equal(r.data.diff, undefined);
    assert.match(String(r.data.error), /至少需要保留|不能保存没有任何域名|域名/);
    assert.equal(fs.readFileSync(CFG, 'utf8'), rawBeforeModify, '400 不得写盘');
    assert.deepEqual(snapshotFiles(), snapBefore, '400 不得创建快照');
  }

  // 4) 受限令牌修改未授权的旧异常应用：token 范围校验先返回 403
  const restrictedModify = clone(readConfig().apps);
  restrictedModify.find((a) => a.id === 'legacy-bad').name = 'Legacy Bad Forbidden';
  for (const dryRun of [true, false]) {
    r = await postJson(
      `${CONFIG_API}/import`,
      { config: { esa: { rootDomain: 'alanmaster.top' }, apps: clone(restrictedModify) }, dryRun },
      ADMIN_RESTRICTED,
    );
    assert.equal(r.status, 403, `${dryRun ? 'dryRun' : '正式'}导入应 403：${r.text}`);
    assert.match(String(r.data.error), /权限不足|受限|应用范围|未授权/);
    assert.equal(fs.readFileSync(CFG, 'utf8'), rawBeforeModify, '403 不得写盘');
    assert.deepEqual(snapshotFiles(), snapBefore);
  }
});

// ============================================================
// W3-B：POST /api/deploy 写盘前域名来源校验
// ============================================================

test('W3-B POST /api/deploy 新增无域名应用：400 中文错误，不写盘不建快照；修改现有应用为空域名同样 400', async () => {
  writeCfg(baseConfig());
  const current = readConfig();
  const beforeRaw = fs.readFileSync(CFG, 'utf8');
  const backupsBefore = configBackupFiles();
  const snapBefore = snapshotFiles();

  // 1) 新增无域名应用
  const bad = makeApp('dv-no-domain', '', {
    name: 'No Domain Deploy',
    luckyEnabled: false,
    esaEnabled: false,
  });
  let r = await postJson('/api/deploy', {
    appId: 'app-a',
    parts: ['lucky'],
    config: { apps: [...clone(current.apps), bad] },
  });
  assert.equal(r.status, 400, `新增无域名应用应 400：${r.text}`);
  assert.equal(r.data.ok, false);
  assert.match(String(r.data.error), /至少需要保留|不能保存没有任何域名|域名/);
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, '400 不得写盘');
  assert.deepEqual(snapshotFiles(), snapBefore, '400 不得创建部署前快照');
  assert.deepEqual(configBackupFiles(), backupsBefore, '400 不得生成配置备份');
  assert.equal(readCfgFile().apps.some((a) => a.id === 'dv-no-domain'), false);

  // 2) 修改现有应用 app-a 清空 prefix 变为无域名应用
  const modified = clone(current.apps);
  const appA = modified.find((a) => a.id === 'app-a');
  appA.prefix = '';
  delete appA.customDomain;
  delete appA.externalDomain;
  delete appA.originDomain;
  r = await postJson('/api/deploy', {
    appId: 'app-a',
    parts: ['lucky'],
    config: { apps: modified },
  });
  assert.equal(r.status, 400, `修改应用为空域名应 400：${r.text}`);
  assert.equal(r.data.ok, false);
  assert.match(String(r.data.error), /至少需要保留|不能保存没有任何域名|域名/);
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, '400 不得写盘');
  assert.deepEqual(snapshotFiles(), snapBefore, '400 不得创建部署前快照');
  assert.equal(
    readCfgFile().apps.find((a) => a.id === 'app-a').prefix,
    'appa',
    '磁盘应用不应被修改',
  );
});

test('W3-B POST /api/deploy 正常配置合并部署与仅部署 parts 不受影响', async () => {
  writeCfg(baseConfig());
  resetState();

  // 1) 仅部署 parts（不携带 config）：正常部署并同步 app-a 托管子规则
  let r = await postJson('/api/deploy', { appId: 'app-a', parts: ['lucky'] });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  let disk = readCfgFile();
  assert.deepEqual(disk.apps.map((a) => a.id), ['app-a', 'app-b']);
  const proxyKeys = state.rules.flatMap((rule) => (rule.ProxyList || []).map((p) => p.Key));
  assert.ok(
    proxyKeys.includes(luckyLib.managedProxyKey('app-a')),
    `应同步 app-a 托管子规则：${JSON.stringify(proxyKeys)}`,
  );

  // 2) 正常配置合并部署：更新 app-a 并新增合法应用
  const current = readConfig();
  const apps = clone(current.apps);
  const appA = apps.find((a) => a.id === 'app-a');
  appA.name = 'App Renamed';
  appA.target = 'http://192.168.1.11:8081';
  apps.push(makeApp('app-new', 'newp', { name: 'App newp', luckyEnabled: false }));
  const snapBefore = snapshotFiles().length;
  r = await postJson('/api/deploy', {
    appId: 'app-a',
    parts: ['lucky'],
    config: { apps },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  disk = readCfgFile();
  assert.equal(disk.apps.find((a) => a.id === 'app-a').name, 'App Renamed');
  assert.equal(disk.apps.find((a) => a.id === 'app-a').target, 'http://192.168.1.11:8081');
  assert.ok(disk.apps.some((a) => a.id === 'app-new' && a.prefix === 'newp'));
  assert.ok(snapshotFiles().length >= snapBefore + 1, '正常部署应保存部署前快照');
});

test('W3-B POST /api/deploy 受限令牌越权仍 403、授权应用空域名 400；旧异常应用未改动不拦截、改动 400', async () => {
  writeCfg(
    baseConfig({
      tokens: [
        makeTokenRecord(ADMIN_RESTRICTED, {
          id: 'admin-restricted',
          scopes: ['admin'],
          appIds: ['app-a'],
        }),
        makeTokenRecord(OPS_RESTRICTED, {
          id: 'ops-restricted',
          scopes: ['ops'],
          appIds: ['app-a'],
        }),
      ],
      apps: [
        legacyBadApp(),
        makeApp('app-a', 'appa', { name: 'App appa', luckyEnabled: false }),
        makeApp('app-b', 'appb', { name: 'App appb', luckyEnabled: false }),
      ],
    }),
  );
  const current = readConfig();
  const beforeRaw = fs.readFileSync(CFG, 'utf8');
  const snapBefore = snapshotFiles();

  // 1) 受限 ops 令牌借 deploy 修改未授权 app-b 为空域名：令牌范围校验先返回 403 而非域名 400
  const unauthorized = clone(current.apps);
  const appB = unauthorized.find((a) => a.id === 'app-b');
  appB.prefix = '';
  delete appB.customDomain;
  delete appB.externalDomain;
  delete appB.originDomain;
  let r = await postJson(
    '/api/deploy',
    {
      appIds: ['app-a'],
      parts: ['lucky'],
      confirm: true,
      planHash: 'deadbeef',
      config: { apps: clone(unauthorized) },
    },
    OPS_RESTRICTED,
  );
  assert.equal(r.status, 403, r.text);
  assert.equal(r.data.ok, false);
  assert.match(String(r.data.error), /权限不足|受限|应用范围|未授权/);
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, '403 不得写盘');
  assert.deepEqual(snapshotFiles(), snapBefore, '403 不得创建快照');

  // 2) 受限 admin 令牌修改已授权 app-a 为空域名：token 放行，域名来源校验 400 不写盘
  const authorized = clone(current.apps);
  const appA = authorized.find((a) => a.id === 'app-a');
  appA.prefix = '';
  delete appA.customDomain;
  delete appA.externalDomain;
  delete appA.originDomain;
  r = await postJson(
    '/api/deploy',
    {
      appIds: ['app-a'],
      parts: ['lucky'],
      confirm: true,
      planHash: 'deadbeef',
      config: { apps: clone(authorized) },
    },
    ADMIN_RESTRICTED,
  );
  assert.equal(r.status, 400, r.text);
  assert.equal(r.data.ok, false);
  assert.match(String(r.data.error), /至少需要保留|不能保存没有任何域名|域名/);
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, '400 不得写盘');
  assert.deepEqual(snapshotFiles(), snapBefore, '400 不得创建快照');

  // 3) 旧异常应用未改动：新校验不拦截，放行到计划复核返回 409；不写盘不建快照
  r = await postJson('/api/deploy', {
    appId: 'app-a',
    parts: ['lucky'],
    planHash: 'definitely-wrong-plan-hash',
    config: { apps: clone(current.apps) },
  });
  assert.equal(r.status, 409, `旧异常应用未改动不应被域名校验拦截为 400：${r.text}`);
  assert.equal(r.data.ok, false);
  assert.match(String(r.data.error), /计划已过期/);
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, '409 不得写盘');
  assert.deepEqual(snapshotFiles(), snapBefore, '409 不得创建快照');

  // 4) 旧异常应用被修改：按修改过的应用校验域名，400 且不写盘不建快照
  const modifiedLegacy = clone(current.apps);
  modifiedLegacy.find((a) => a.id === 'legacy-bad').name = 'Legacy Changed';
  r = await postJson('/api/deploy', {
    appId: 'app-a',
    parts: ['lucky'],
    config: { apps: modifiedLegacy },
  });
  assert.equal(r.status, 400, r.text);
  assert.equal(r.data.ok, false);
  assert.match(String(r.data.error), /至少需要保留|不能保存没有任何域名|域名/);
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, '400 不得写盘');
  assert.deepEqual(snapshotFiles(), snapBefore, '400 不得创建快照');
});

test('W3-B withConfigLock 二次校验：预检 await 期间并发写入使 merged 应用无域名 → 400 不写盘不建快照', async () => {
  const cfg = baseConfig({
    apps: [
      makeApp('app-a', 'appa', {
        name: 'App appa',
        target: 'http://192.168.1.10:8080',
        luckyEnabled: false,
        esaEnabled: true,
      }),
    ],
  });
  writeCfg(cfg);
  state.esaCerts = certCover();
  state.esaCertGate = deferred();
  state.esaCertReached = 0;

  const current = readConfig();
  const nextApps = clone(current.apps);
  nextApps[0].name = 'Renamed During Precheck';

  const deployPromise = postJson('/api/deploy', {
    appId: 'app-a',
    parts: ['esa'],
    config: { apps: nextApps },
  });
  assert.equal(
    await waitFor(() => state.esaCertReached >= 1, 2000),
    true,
    '应进入 ESA 证书预检 await',
  );

  // 预检等待期间并发写入：磁盘最新配置中的 app-a 已变为无域名应用
  const concurrent = readConfig();
  concurrent.apps[0] = {
    ...concurrent.apps[0],
    prefix: '',
    name: 'Concurrent Empty',
  };
  writeCfg(concurrent);
  const concurrentRaw = fs.readFileSync(CFG, 'utf8');
  const snapBefore = snapshotFiles();

  state.esaCertGate.resolve();
  const r = await deployPromise;
  assert.equal(r.status, 400, `锁内二次校验应返回 400：${r.text}`);
  assert.equal(r.data.ok, false);
  assert.match(String(r.data.error), /至少需要保留|不能保存没有任何域名|域名/);
  assert.equal(fs.readFileSync(CFG, 'utf8'), concurrentRaw, '锁内校验失败不得写盘');
  assert.deepEqual(snapshotFiles(), snapBefore, '锁内校验失败不得创建部署前快照');
  assert.equal(readCfgFile().apps[0].name, 'Concurrent Empty');
});
