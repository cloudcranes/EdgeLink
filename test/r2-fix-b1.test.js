// R2 第二轮对抗审查修复（后端阶段 1）离线回归：
// SEC-1/FE-1：POST /api/deploy/rollback 非 admin 校验特权配置变更/仅允许部署前快照，成功与 500 响应补 config；
// SEC-2/CORE2-1：受限 API Token 不得借 /api/deploy、/api/deploy/plan、配置保存、应用导入越权改写 config.apps；
// CORE2-2：applyConfigDelta 不复活部署等待期间被并发删除的应用；
// SEC-4：backup.remote 目标变更时省略凭据字段不再复用旧凭据；
// SEC-6：DDNS subDomain 共享校验拒绝通配/空/空标签/非法字符，允许 _acme-challenge 与多级子域；
// META-4：调度器指标包含 backup 任务与 partial/failed 状态（保持受控枚举）。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；global.fetch mock；
// 收尾关闭 server、恢复 Module._load/fetch/env、清定时器、删临时目录；不触碰仓库 data/。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-r2-fix-b1-'));
const CFG = path.join(tmpDir, 'config.json');
const SNAPSHOT_DIR = path.join(tmpDir, 'snapshots');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;
const origTrustProxy = process.env.EDGELINK_TRUST_PROXY;
delete process.env.EDGELINK_TRUST_PROXY;

const X_HEADER = 'X-Panel-Token';
const CONFIG_API = '/api/config';
const MASK = '********';
const PRE_DEPLOY_LABEL = '部署前自动备份';
const BACKUP_PASSWORD_FIELD = 'password';

const PANEL_TOKEN = 'r2fixb1-panel-token-0001';
const OPS_FULL = 'r2fixb1-ops-full-token-0001';
const ADMIN_FULL = 'r2fixb1-admin-full-token-0001';
const OPS_RESTRICTED = 'r2fixb1-ops-restricted-token-0001';
const ADMIN_RESTRICTED = 'r2fixb1-admin-restricted-token-0001';
const METRICS_TOKEN = 'r2fixb1-metrics-token-0001';
const LUCKY_OPEN_TOKEN = 'fixb1-open-token-sentinel';
const ESA_SECRET = 'fixb1-esa-secret-sentinel';
const OLD_ESA_SECRET = 'fixb1-old-esa-secret-sentinel';

const state = {
  rules: [],
  rulePuts: [],
  rulePosts: [],
  tasks: [],
  taskDetailByKey: {},
  ddnsPuts: [],
  esaRecords: [],
  esaCalls: [],
  fetchCalls: [],
  failLuckyAll: false,
};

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
    state.esaCalls.push({ method: 'listRecords' });
    return { body: { records: clone(state.esaRecords) } };
  }
  async listCertificates() {
    return { body: { result: [] } };
  }
  async createRecord(req) {
    state.esaCalls.push({ method: 'createRecord', req });
    return { body: {} };
  }
  async updateRecord(req) {
    state.esaCalls.push({ method: 'updateRecord', req });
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
const ddnsLib = require('../lib/ddns');
const metricsApi = require('../lib/metrics');
const snapshotsLib = require('../lib/snapshots');
const authMod = require('../middleware/auth');
const luckyLib = require('../lib/lucky');
const oplog = require('../lib/oplog');
const { getServerLogs } = require('../lib/logs');
const { clearLiveChecks } = (() => ({
  clearLiveChecks() {
    for (const st of server.liveCheckState.values()) {
      if (st && st.timer) clearTimeout(st.timer);
    }
    server.liveCheckState.clear();
  },
}))();

const {
  CONFIG_PATH,
  defaultConfig,
  readConfig,
  applyConfigDelta,
  mergeConfig,
  sanitizeConfig,
} = configMod;

const realFetch = global.fetch;
let serverOrigin = null;
let httpServer = null;
let baseUrl = '';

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

async function mockFetch(url, opts = {}) {
  const u = new URL(String(url));
  if (serverOrigin && u.origin === serverOrigin) {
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
  const api = u.pathname.includes('/api') ? u.pathname.slice(u.pathname.indexOf('/api')) : u.pathname;
  state.fetchCalls.push({ url: String(url), method, api, body });
  if (state.failLuckyAll) {
    return jsonResponse({ ret: 1, msg: 'mock lucky unavailable' });
  }
  let payload = { ret: 0 };
  if (api === '/api/info') payload = { ret: 0 };
  else if (api === '/api/login') payload = { ret: 0, token: 'r2fixb1-lucky-fresh-token' };
  else if (api === '/api/webservice/rules' && method === 'GET') {
    payload = { ret: 0, ruleList: clone(state.rules) };
  } else if (api === '/api/webservice/rules' && method === 'POST') {
    const rule = { ...(body || {}) };
    rule.RuleKey = rule.RuleKey || `mock-rule-${state.rules.length + 1}`;
    state.rules.push(rule);
    state.rulePosts.push(rule);
    payload = { ret: 0, ruleKey: rule.RuleKey };
  } else if (/^\/api\/webservice\/rule\//.test(api) && method === 'PUT') {
    const ruleKey = decodeURIComponent(api.slice('/api/webservice/rule/'.length));
    const idx = state.rules.findIndex((rule) => rule && rule.RuleKey === ruleKey);
    if (idx >= 0) state.rules[idx] = body;
    else state.rules.push(body);
    state.rulePuts.push(body);
    payload = { ret: 0 };
  } else if (api === '/api/ddnstasklist') {
    payload = { ret: 0, data: clone(state.tasks) };
  } else if (/^\/api\/ddns\/task\//.test(api) && method === 'GET') {
    const key = decodeURIComponent(api.slice('/api/ddns/task/'.length));
    const detail = state.taskDetailByKey[key] || { TaskKey: key, DNS: { Name: 'alidns' }, Records: [] };
    payload = { ret: 0, task: clone(detail) };
  } else if (api === '/api/ddns' && method === 'PUT') {
    state.ddnsPuts.push({ key: u.searchParams.get('key') || '', body: clone(body) });
    payload = { ret: 0 };
  } else if (/^\/api\/ddns\/manualSync\//.test(api)) {
    payload = { ret: 0 };
  } else if (api === '/api/ssl') {
    payload = { ret: 0, list: [] };
  } else if (api === '/api/webservice/groups') {
    payload = { ret: 0, list: [] };
  }
  return jsonResponse(payload);
}

function hashToken(salt, plain) {
  return crypto.createHash('sha256').update(String(salt) + String(plain), 'utf8').digest('hex');
}

function makeTokenRecord(plain, opts = {}) {
  const salt = opts.salt !== undefined ? opts.salt : crypto.randomBytes(16).toString('hex');
  const record = {
    id: opts.id || crypto.randomBytes(6).toString('hex'),
    label: opts.label || '测试令牌',
    hash: opts.hash !== undefined ? opts.hash : hashToken(salt, plain),
    salt,
    scopes: opts.scopes || ['read'],
    createdAt: opts.createdAt || '2026-01-01T00:00:00.000Z',
    expiresAt: opts.expiresAt !== undefined ? opts.expiresAt : null,
    revokedAt: opts.revokedAt !== undefined ? opts.revokedAt : null,
    prefix: opts.prefix || String(plain).slice(0, 8),
  };
  if (opts.appIds !== undefined) record.appIds = opts.appIds;
  if (opts.rateLimitPerMin !== undefined) record.rateLimitPerMin = opts.rateLimitPerMin;
  return record;
}

function makeApp(id, prefix, overrides = {}) {
  return {
    id,
    prefix,
    name: `App ${prefix}`,
    target: 'http://192.168.1.10:8080',
    group: '默认',
    luckyEnabled: true,
    esaEnabled: false,
    webAuth: false,
    status: 'pending',
    ...overrides,
  };
}

function baseConfig(opts = {}) {
  const cfg = defaultConfig();
  cfg.panel.token = PANEL_TOKEN;
  cfg.lucky.baseUrl = 'http://192.168.1.107:16601';
  cfg.lucky.openToken = LUCKY_OPEN_TOKEN;
  cfg.lucky.account = '';
  cfg.lucky.password = '';
  cfg.esa.accessKeyId = 'fixb1-esa-access-id';
  cfg.esa.accessKeySecret = ESA_SECRET;
  cfg.esa.siteId = 123;
  cfg.esa.siteName = 'fixb1-site';
  cfg.esa.rootDomain = 'alanmaster.top';
  cfg.gateway.ruleKey = 'gw-rule-key';
  cfg.apps =
    opts.apps ||
    [
      makeApp('app-a', 'appa', { target: 'http://192.168.1.10:8080' }),
      makeApp('app-b', 'appb', { target: 'http://192.168.1.20:8080' }),
    ];
  cfg.panel.tokens =
    opts.tokens ||
    [
      makeTokenRecord(OPS_FULL, { id: 'ops-full', scopes: ['ops'] }),
      makeTokenRecord(ADMIN_FULL, { id: 'admin-full', scopes: ['admin'] }),
      makeTokenRecord(OPS_RESTRICTED, {
        id: 'ops-restricted',
        scopes: ['ops'],
        appIds: ['app-a'],
      }),
      makeTokenRecord(ADMIN_RESTRICTED, {
        id: 'admin-restricted',
        scopes: ['admin'],
        appIds: ['app-a'],
      }),
      makeTokenRecord(METRICS_TOKEN, { id: 'metrics-token', scopes: ['metrics'] }),
    ];
  cfg.notifications = {
    enabled: false,
    cooldownSec: 0,
    allowPrivateTargets: false,
    channels: [],
  };
  return cfg;
}

function writeCfg(cfg) {
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2), 'utf8');
}

function readCfgFile() {
  return JSON.parse(fs.readFileSync(CFG, 'utf8'));
}

function clearTmp() {
  for (const name of fs.readdirSync(tmpDir)) {
    try {
      fs.rmSync(path.join(tmpDir, name), { recursive: true, force: true });
    } catch {
      // 清理失败忽略
    }
  }
}

function writeSnapshot(name, label, config) {
  fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(SNAPSHOT_DIR, name),
    JSON.stringify({ label, time: new Date().toISOString(), config }, null, 2),
    'utf8',
  );
  return name;
}

function snapshotFiles() {
  try {
    return fs.readdirSync(SNAPSHOT_DIR).filter((n) => n.startsWith('snapshot-') && n.endsWith('.json')).sort();
  } catch {
    return [];
  }
}

function resetState() {
  state.rules = [
    {
      RuleKey: 'gw-rule-key',
      RuleName: constants.GATEWAY_RULE_NAME,
      ListenIp: '::',
      ListenPort: 8443,
      ProxyList: [],
    },
  ];
  state.rulePuts = [];
  state.rulePosts = [];
  state.tasks = [];
  state.taskDetailByKey = {};
  state.ddnsPuts = [];
  state.esaRecords = [];
  state.esaCalls = [];
  state.fetchCalls = [];
  state.failLuckyAll = false;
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
    body: opts.body !== undefined && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body,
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

async function getConfigJson(token = PANEL_TOKEN) {
  const res = await http(CONFIG_API, { method: 'GET' }, token);
  assert.equal(res.status, 200, res.text);
  return res.data.config;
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
  clearLiveChecks();
  authMod._resetAuthRateLimit();
  authMod._resetTokenRateLimitsForTests();
  luckyLib.clearLuckyTokenCache();
  oplog.clearOperations();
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
    // 清理失败忽略
  }
});

beforeEach(() => {
  clearLiveChecks();
  authMod._resetAuthRateLimit();
  authMod._resetTokenRateLimitsForTests();
  luckyLib.clearLuckyTokenCache();
  oplog.clearOperations();
  getServerLogs().length = 0;
  metricsApi.clearMetricsCache();
  clearTmp();
  resetState();
  assert.equal(CONFIG_PATH, path.resolve(CFG), '配置路径必须位于临时目录');
  assert.equal(SNAPSHOT_DIR, snapshotsLib.SNAPSHOT_DIR, '快照目录必须位于临时目录');
});

afterEach(() => {
  clearLiveChecks();
  authMod._resetAuthRateLimit();
  authMod._resetTokenRateLimitsForTests();
  luckyLib.clearLuckyTokenCache();
});

// ============================================================
// SEC-1 + FE-1：手动回滚特权配置校验与响应 config
// ============================================================

test('SEC-1 手动回滚：ops 令牌回滚含特权变更的快照返回 403，不写盘不部署不建快照', async () => {
  writeCfg(baseConfig());
  const current = readConfig();
  const snapCfg = clone(current);
  snapCfg.lucky.baseUrl = 'http://10.9.8.7:16601';
  snapCfg.esa.accessKeySecret = OLD_ESA_SECRET;
  snapCfg.notifications.allowPrivateTargets = true;
  snapCfg.backup.remote.url = 'https://old-dav.example.test/dav';
  snapCfg.apps = [makeApp('app-a', 'oldprefix', { luckyEnabled: false, esaEnabled: false })];
  const snapName = writeSnapshot('snapshot-20260101T030303-aaaaaa.json', PRE_DEPLOY_LABEL, snapCfg);
  const beforeText = fs.readFileSync(CFG, 'utf8');
  state.fetchCalls = [];

  const res = await postJson('/api/deploy/rollback', { snapshotFile: snapName }, OPS_FULL);
  assert.equal(res.status, 403, res.text);
  assert.equal(res.data.ok, false);
  assert.match(String(res.data.error), /权限不足/);
  assert.match(String(res.data.error), /Lucky|ESA|通知|备份|应用|prefix/);
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeText, '403 不得写盘');
  assert.deepEqual(state.fetchCalls, [], '403 不得调用 Lucky/ESA');
  assert.equal(oplog.readOperations({ action: 'deploy_rollback' }).length, 0);
  assert.deepEqual(snapshotFiles(), [snapName], '403 不得创建恢复前备份等新快照');
});

test('SEC-1 手动回滚：非 admin 仅可选部署前快照；无特权变更的部署前快照 ops 可回滚且响应含 config', async () => {
  const cfg = baseConfig({ apps: [] });
  cfg.panel.theme = 'neon';
  writeCfg(cfg);
  const snapCfg = clone(readConfig());
  const manualName = writeSnapshot('snapshot-20260102T000000-bbbbbb.json', '手动备份', snapCfg);
  const beforeText = fs.readFileSync(CFG, 'utf8');

  const manual = await postJson('/api/deploy/rollback', { snapshotFile: manualName }, OPS_FULL);
  assert.equal(manual.status, 403, manual.text);
  assert.equal(manual.data.ok, false);
  assert.match(String(manual.data.error), /权限不足|部署前|管理员/);
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeText, '非 admin 选中非部署前快照不得写盘');

  const preName = writeSnapshot('snapshot-20260102T000001-cccccc.json', PRE_DEPLOY_LABEL, snapCfg);
  state.fetchCalls = [];
  const ok = await postJson('/api/deploy/rollback', { snapshotFile: preName }, OPS_FULL);
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.data.ok, true);
  assert.ok(ok.data.config && typeof ok.data.config === 'object', '回滚成功响应应包含 config');
  assert.equal(ok.data.config.panel.theme, 'neon');
  assert.deepEqual(state.fetchCalls, [], '无可同步应用时不应访问远端');
  assert.equal(readCfgFile().panel.theme, 'neon');
});

test('FE-1 手动回滚：管理员回滚成功响应含脱敏 config，磁盘恢复快照配置', async () => {
  const cfg = baseConfig();
  cfg.apps = [makeApp('app-a', 'oldp', { luckyEnabled: false, esaEnabled: false })];
  writeCfg(cfg);
  const snapCfg = clone(readConfig());
  snapCfg.apps = [];
  snapCfg.lucky.baseUrl = 'http://192.168.1.107:16602';
  snapCfg.lucky.openToken = LUCKY_OPEN_TOKEN;
  snapCfg.esa.accessKeySecret = OLD_ESA_SECRET;
  const snapName = writeSnapshot('snapshot-20260103T000000-dddddd.json', '手动快照', snapCfg);
  state.fetchCalls = [];

  const res = await postJson('/api/deploy/rollback', { snapshotFile: snapName }, ADMIN_FULL);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.data.ok, true);
  assert.ok(res.data.config && typeof res.data.config === 'object', '成功响应应包含 config');
  assert.deepEqual(res.data.config.apps, []);
  assert.equal(res.data.config.lucky.baseUrl, 'http://192.168.1.107:16602');
  assert.equal(res.data.config.esa.accessKeySecret, MASK);
  assert.equal(res.data.config.lucky.openToken, MASK);
  const serialized = JSON.stringify(res.data);
  assert.ok(!serialized.includes(OLD_ESA_SECRET), '响应不得泄露 ESA 明文凭据');
  assert.ok(!serialized.includes(LUCKY_OPEN_TOKEN), '响应不得泄露 Lucky 明文凭据');
  const disk = readCfgFile();
  assert.deepEqual(disk.apps, []);
  assert.equal(disk.esa.accessKeySecret, OLD_ESA_SECRET);
  assert.equal(disk.lucky.openToken, LUCKY_OPEN_TOKEN);
});

test('FE-1 手动回滚：已恢复但重新同步失败返回 500 且仍含脱敏 config', async () => {
  const cfg = baseConfig({ apps: [] });
  writeCfg(cfg);
  const snapCfg = clone(readConfig());
  snapCfg.apps = [
    makeApp('app-a', 'restoredp', {
      luckyEnabled: true,
      esaEnabled: false,
      target: 'http://192.168.1.50:8080',
    }),
  ];
  snapCfg.esa.accessKeySecret = OLD_ESA_SECRET;
  const snapName = writeSnapshot('snapshot-20260104T000000-eeeeee.json', PRE_DEPLOY_LABEL, snapCfg);
  state.failLuckyAll = true;

  const res = await postJson('/api/deploy/rollback', { snapshotFile: snapName }, ADMIN_FULL);
  assert.equal(res.status, 500, res.text);
  assert.equal(res.data.ok, false);
  assert.ok(res.data.config && typeof res.data.config === 'object', '500 响应应包含 config');
  assert.equal(res.data.config.apps.length, 1);
  assert.equal(res.data.config.apps[0].prefix, 'restoredp');
  assert.equal(res.data.config.esa.accessKeySecret, MASK);
  assert.ok(!JSON.stringify(res.data).includes(OLD_ESA_SECRET), '500 响应不得泄露明文凭据');
  assert.equal(readCfgFile().apps[0].prefix, 'restoredp', '磁盘已恢复快照配置');
});

// ============================================================
// SEC-2 / CORE2-1：受限令牌应用范围约束
// ============================================================

test('SEC-2/CORE2-1 /api/deploy/plan：受限令牌（含 admin）不得通过 config.apps 修改/新增/删除未授权应用', async () => {
  writeCfg(baseConfig());
  const current = readConfig();
  const modifiedTarget = clone(current.apps);
  modifiedTarget[1].target = 'http://10.0.0.66:8080';
  const added = [...clone(current.apps), makeApp('app-c', 'appc', { target: 'http://192.168.1.30:8080' })];
  const deleted = [clone(current.apps[0])];
  const cases = [
    ['修改未授权应用 target', { apps: modifiedTarget }],
    ['新增未授权应用', { apps: added }],
    ['删除未授权应用', { apps: deleted }],
  ];

  for (const [label, cfgPatch] of cases) {
    for (const token of [OPS_RESTRICTED, ADMIN_RESTRICTED]) {
      state.fetchCalls = [];
      const res = await postJson(
        '/api/deploy/plan',
        { appIds: ['app-a'], parts: ['lucky'], config: cfgPatch },
        token,
      );
      assert.equal(res.status, 403, `${label}: ${res.text}`);
      assert.equal(res.data.ok, false);
      assert.match(String(res.data.error), /应用范围|未授权|权限不足/);
      assert.deepEqual(state.fetchCalls, [], `${label} 被拒不得调用远端`);
    }
  }

  // 整份未改动配置（其它应用原样）必须放行
  const full = await getConfigJson();
  for (const token of [OPS_RESTRICTED, ADMIN_RESTRICTED]) {
    const res = await postJson(
      '/api/deploy/plan',
      { appIds: ['app-a'], parts: ['lucky'], config: full },
      token,
    );
    assert.equal(res.status, 200, res.text);
    assert.equal(res.data.ok, true);
    assert.ok(res.data.plan && typeof res.data.plan.planHash === 'string');
  }
});

test('SEC-2/CORE2-1 /api/deploy：受限令牌借 planHash + config.apps 越权修改/删除未授权应用均 403 不落盘', async () => {
  writeCfg(baseConfig());
  const current = readConfig();
  const tamperedApps = clone(current.apps);
  tamperedApps[1].target = 'http://10.0.0.66:8080';

  // 用管理员令牌为篡改配置取得有效 planHash（证明 planHash 不能替代应用范围校验）
  const planRes = await postJson(
    '/api/deploy/plan',
    { appIds: ['app-a'], parts: ['lucky'], config: { apps: tamperedApps } },
    PANEL_TOKEN,
  );
  assert.equal(planRes.status, 200, planRes.text);
  const planHash = planRes.data.plan.planHash;
  const before = fs.readFileSync(CFG, 'utf8');

  for (const token of [OPS_RESTRICTED, ADMIN_RESTRICTED]) {
    state.fetchCalls = [];
    const res = await postJson(
      '/api/deploy',
      {
        appIds: ['app-a'],
        parts: ['lucky'],
        confirm: true,
        planHash,
        config: { apps: tamperedApps },
      },
      token,
    );
    assert.equal(res.status, 403, res.text);
    assert.equal(res.data.ok, false);
    assert.match(String(res.data.error), /应用范围|未授权|权限不足/);
    assert.equal(fs.readFileSync(CFG, 'utf8'), before, '403 不得写盘');
    assert.deepEqual(state.fetchCalls, [], '403 不得触发预演/部署远端调用');
  }

  // 删除未授权应用（受限 admin 令牌同样受限）
  const deletedApps = [clone(current.apps[0])];
  const delPlan = await postJson(
    '/api/deploy/plan',
    { appIds: ['app-a'], parts: ['lucky'], config: { apps: deletedApps } },
    PANEL_TOKEN,
  );
  assert.equal(delPlan.status, 200, delPlan.text);
  const delRes = await postJson(
    '/api/deploy',
    {
      appIds: ['app-a'],
      parts: ['lucky'],
      confirm: true,
      planHash: delPlan.data.plan.planHash,
      config: { apps: deletedApps },
    },
    ADMIN_RESTRICTED,
  );
  assert.equal(delRes.status, 403, delRes.text);
  assert.match(String(delRes.data.error), /应用范围|未授权|权限不足/);
  assert.equal(fs.readFileSync(CFG, 'utf8'), before);

  // 受限令牌部署自己授权应用，并提交整份未改动 config（其它应用原样）必须通过
  const full = await getConfigJson();
  const passPlan = await postJson(
    '/api/deploy/plan',
    { appIds: ['app-a'], parts: ['lucky'], config: full },
    OPS_RESTRICTED,
  );
  assert.equal(passPlan.status, 200, passPlan.text);
  state.fetchCalls = [];
  const ok = await postJson(
    '/api/deploy',
    {
      appIds: ['app-a'],
      parts: ['lucky'],
      confirm: true,
      planHash: passPlan.data.plan.planHash,
      config: full,
    },
    OPS_RESTRICTED,
  );
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.data.ok, true);
  const disk = readCfgFile();
  assert.equal(disk.apps.length, 2, '其它应用应保持原样');
  assert.equal(disk.apps[1].target, current.apps[1].target);
});

test('SEC-2 配置保存：受限令牌不得借 POST 配置接口修改/新增/删除未授权应用，授权应用自身可保存', async () => {
  writeCfg(baseConfig());
  const current = readConfig();
  const tampered = clone(current.apps);
  tampered[1].target = 'http://10.0.0.66:8080';
  const before = fs.readFileSync(CFG, 'utf8');

  for (const token of [OPS_RESTRICTED, ADMIN_RESTRICTED]) {
    const res = await postJson(CONFIG_API, { config: { apps: tampered } }, token);
    assert.equal(res.status, 403, res.text);
    assert.equal(res.data.ok, false);
    assert.match(String(res.data.error), /应用范围|未授权|权限不足/);
    assert.equal(fs.readFileSync(CFG, 'utf8'), before, '403 不得写盘');
  }

  const delRes = await postJson(
    CONFIG_API,
    { config: { apps: [clone(current.apps[0])] } },
    ADMIN_RESTRICTED,
  );
  assert.equal(delRes.status, 403, delRes.text);
  assert.equal(fs.readFileSync(CFG, 'utf8'), before);

  const addRes = await postJson(
    CONFIG_API,
    { config: { apps: [...clone(current.apps), makeApp('app-c', 'appc')] } },
    OPS_RESTRICTED,
  );
  assert.equal(addRes.status, 403, addRes.text);
  assert.equal(fs.readFileSync(CFG, 'utf8'), before);

  const own = clone(current.apps);
  own[0].name = '已授权应用改名';
  const ok = await postJson(CONFIG_API, { config: { apps: own } }, OPS_RESTRICTED);
  assert.equal(ok.status, 200, ok.text);
  assert.equal(readCfgFile().apps[0].name, '已授权应用改名');
});

test('SEC-2 /api/apps/import：受限令牌直接 403 不新增应用不部署；非受限 ops 仍可导入', async () => {
  writeCfg(baseConfig());
  const before = fs.readFileSync(CFG, 'utf8');
  state.fetchCalls = [];
  const payload = {
    app: {
      schema: 'edgelink-app/v1',
      prefix: 'newapp',
      name: '新应用',
      target: 'http://192.168.1.40:8080',
      luckyEnabled: false,
      esaEnabled: false,
    },
    deploy: false,
  };
  const res = await postJson('/api/apps/import', payload, OPS_RESTRICTED);
  assert.equal(res.status, 403, res.text);
  assert.equal(res.data.ok, false);
  assert.match(String(res.data.error), /受限|应用范围|未授权|权限不足/);
  assert.equal(fs.readFileSync(CFG, 'utf8'), before, '403 不得写盘');
  assert.deepEqual(state.fetchCalls, []);

  const ok = await postJson('/api/apps/import', payload, OPS_FULL);
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.data.ok, true);
  assert.equal(readCfgFile().apps.length, 3);
});

// ============================================================
// CORE2-2：applyConfigDelta 不复活并发删除应用
// ============================================================

test('CORE2-2 applyConfigDelta：并发删除的应用不被复活，真正的删除/新增/修改仍生效', () => {
  const base = { apps: [makeApp('app-a', 'appa'), makeApp('app-b', 'appb')] };
  const nextSame = clone(base);
  const targetDeletedB = { apps: [makeApp('app-a', 'appa')] };

  const merged = applyConfigDelta(base, nextSame, targetDeletedB);
  assert.deepEqual(merged.apps.map((app) => app.id), ['app-a'], '未被请求删除的 app-b 不应复活');

  const nextTouchedB = clone(base);
  nextTouchedB.apps[1].name = '请求方改名';
  const mergedTouched = applyConfigDelta(base, nextTouchedB, targetDeletedB);
  assert.deepEqual(mergedTouched.apps.map((app) => app.id), ['app-a'], '并发删除优先于旧快照中的修改');

  const nextAddedC = clone(base);
  nextAddedC.apps.push(makeApp('app-c', 'appc'));
  const mergedAdded = applyConfigDelta(base, nextAddedC, { apps: clone(base.apps) });
  assert.deepEqual(
    mergedAdded.apps.map((app) => app.id).sort(),
    ['app-a', 'app-b', 'app-c'],
    '请求真正新增的 app-c 应插入',
  );

  const nextRemovedB = { apps: [makeApp('app-a', 'appa')] };
  const mergedRemoved = applyConfigDelta(base, nextRemovedB, { apps: clone(base.apps) });
  assert.deepEqual(mergedRemoved.apps.map((app) => app.id), ['app-a'], '请求删除 app-b 应生效');

  const nextRenamedA = clone(base);
  nextRenamedA.apps[0].name = '请求改名';
  const targetConcurrentA = clone(base);
  targetConcurrentA.apps[0].group = '并发组';
  const mergedA = applyConfigDelta(base, nextRenamedA, targetConcurrentA);
  const appA = mergedA.apps.find((app) => app.id === 'app-a');
  assert.equal(appA.name, '请求改名');
  assert.equal(appA.group, '并发组', '同一应用内并发字段修改应保留');
});

// ============================================================
// SEC-4：备份远端目标变更时省略凭据不复用旧值
// ============================================================

test('SEC-4 backup.remote：目标变更时省略凭据不复用旧值，同目标省略/掩码仍复用，显式空串清空', () => {
  const def = defaultConfig();
  const withWebdav = mergeConfig(def, {
    backup: {
      remote: {
        enabled: true,
        type: 'webdav',
        url: 'https://old.example.test/dav',
        username: 'u1',
        [BACKUP_PASSWORD_FIELD]: 'old-webdav-pass',
      },
    },
  });
  assert.equal(withWebdav.backup.remote[BACKUP_PASSWORD_FIELD], 'old-webdav-pass');

  const changedUrlOmit = mergeConfig(withWebdav, {
    backup: { remote: { url: 'https://new.example.test/dav' } },
  });
  assert.equal(changedUrlOmit.backup.remote[BACKUP_PASSWORD_FIELD], '', 'URL 变更且省略密码不得复用旧凭据');
  assert.equal(changedUrlOmit.backup.remote.username, 'u1');

  const sameUrlOmit = mergeConfig(withWebdav, {
    backup: { remote: { username: 'u2' } },
  });
  assert.equal(sameUrlOmit.backup.remote[BACKUP_PASSWORD_FIELD], 'old-webdav-pass');
  assert.equal(sameUrlOmit.backup.remote.username, 'u2');

  const explicitClear = mergeConfig(withWebdav, {
    backup: { remote: { [BACKUP_PASSWORD_FIELD]: '' } },
  });
  assert.equal(explicitClear.backup.remote[BACKUP_PASSWORD_FIELD], '', '显式空串应清空密码');

  const explicitNew = mergeConfig(withWebdav, {
    backup: { remote: { url: 'https://new.example.test/dav', [BACKUP_PASSWORD_FIELD]: 'new-webdav-pass' } },
  });
  assert.equal(explicitNew.backup.remote[BACKUP_PASSWORD_FIELD], 'new-webdav-pass');

  const maskSame = mergeConfig(withWebdav, {
    backup: { remote: { [BACKUP_PASSWORD_FIELD]: MASK } },
  });
  assert.equal(maskSame.backup.remote[BACKUP_PASSWORD_FIELD], 'old-webdav-pass');
  const maskChanged = mergeConfig(withWebdav, {
    backup: { remote: { url: 'https://evil.example.test/dav', [BACKUP_PASSWORD_FIELD]: MASK } },
  });
  assert.equal(maskChanged.backup.remote[BACKUP_PASSWORD_FIELD], '', '目标变更 + MASK 仍不得复用旧凭据');
  assert.ok(!JSON.stringify(changedUrlOmit).includes(MASK));

  const withS3 = mergeConfig(def, {
    backup: {
      remote: {
        enabled: true,
        type: 's3',
        endpoint: 'https://s3.old.example.test',
        bucket: 'b1',
        region: 'us-east-1',
        accessKeyId: 'ak1',
        accessKeySecret: 'old-s3-secret',
      },
    },
  });
  assert.equal(withS3.backup.remote.accessKeySecret, 'old-s3-secret');

  const changedEndpointOmit = mergeConfig(withS3, {
    backup: { remote: { endpoint: 'https://s3.new.example.test', bucket: 'b2' } },
  });
  assert.equal(changedEndpointOmit.backup.remote.accessKeySecret, '', 'S3 Endpoint 变更且省略 Secret 不得复用旧凭据');
  assert.equal(changedEndpointOmit.backup.remote.accessKeyId, 'ak1');

  const sameEndpointOmit = mergeConfig(withS3, {
    backup: { remote: { bucket: 'b2' } },
  });
  assert.equal(sameEndpointOmit.backup.remote.accessKeySecret, 'old-s3-secret');

  const changedRegionDefaultOmit = mergeConfig(withS3, {
    backup: { remote: { endpoint: '', region: 'eu-west-1' } },
  });
  assert.equal(changedRegionDefaultOmit.backup.remote.accessKeySecret, '', '默认 endpoint 随 region 变化时不得复用旧 Secret');

  const s3Clear = mergeConfig(withS3, {
    backup: { remote: { accessKeySecret: '' } },
  });
  assert.equal(s3Clear.backup.remote.accessKeySecret, '', '显式空串应清空 Secret');

  const s3New = mergeConfig(withS3, {
    backup: { remote: { endpoint: 'https://s3.new.example.test', accessKeySecret: 'new-s3-secret' } },
  });
  assert.equal(s3New.backup.remote.accessKeySecret, 'new-s3-secret');

  const s3MaskSame = mergeConfig(withS3, {
    backup: { remote: { accessKeySecret: MASK } },
  });
  assert.equal(s3MaskSame.backup.remote.accessKeySecret, 'old-s3-secret');
});

// ============================================================
// SEC-6：DDNS subDomain 共享校验
// ============================================================

test('SEC-6 validateDdnsSubDomain：拒绝通配/空/空标签/非法字符，允许 DNS-01 与多级子域', () => {
  for (const ok of ['_acme-challenge', 'aiusage.cdn', 'app.nas', 'a_b.c-d', 'nas', 'x']) {
    assert.equal(ddnsLib.validateDdnsSubDomain(ok), ok, `${ok} 应合法`);
  }
  for (const bad of [
    '',
    '   ',
    '*',
    '*.cdn',
    'a.*.b',
    '.a',
    'a.',
    'a..b',
    '.',
    '-a',
    'a-',
    'a.-b',
    'a b',
    'a/b',
    'a@b',
    'a*b',
    'A.cdn',
  ]) {
    assert.throws(
      () => ddnsLib.validateDdnsSubDomain(bad),
      /subDomain/,
      `${JSON.stringify(bad)} 应被拒绝`,
    );
  }
});

test('SEC-6 DDNS 写入：非法 subDomain 返回 400 且不触达 Lucky；addDdnsRecord 同样拒绝；合法 _acme-challenge 可写', async () => {
  writeCfg(baseConfig());
  const cfg = readConfig();
  for (const bad of ['*', '*.cdn', '', 'a..b', '.a', 'a.', '-bad', 'bad-', 'a/b', 'has space']) {
    state.fetchCalls = [];
    state.ddnsPuts = [];
    const res = await postJson(
      '/api/lucky/ddns/txt',
      { subDomain: bad, content: 'txt-value', siteRoot: 'alanmaster.top' },
      OPS_FULL,
    );
    assert.equal(res.status, 400, `${JSON.stringify(bad)}: ${res.text}`);
    assert.match(String(res.data.error), /subDomain/);
    assert.deepEqual(state.fetchCalls, [], '非法 subDomain 不得触达 Lucky');
    assert.equal(state.ddnsPuts.length, 0);
  }

  state.fetchCalls = [];
  await assert.rejects(
    () => ddnsLib.addDdnsRecord(cfg, '*', 'TXT', 'TXTContent', 'txt-value', 'alanmaster.top', ''),
    /subDomain/,
  );
  assert.deepEqual(state.fetchCalls, [], 'addDdnsRecord 入口校验应在任何 Lucky 请求前');

  state.tasks = [{ TaskKey: 'txt-1', DNS: { Name: 'alidns' }, Records: [] }];
  state.taskDetailByKey = { 'txt-1': { TaskKey: 'txt-1', DNS: { Name: 'alidns' }, Records: [] } };
  state.fetchCalls = [];
  state.ddnsPuts = [];
  const ok = await postJson(
    '/api/lucky/ddns/txt',
    { subDomain: '_acme-challenge', content: 'challenge-value', siteRoot: 'alanmaster.top' },
    OPS_FULL,
  );
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.data.ok, true);
  assert.equal(state.ddnsPuts.length, 1);
  const record = state.ddnsPuts[0].body.Records.find(
    (item) => item && item.SyncRecordData && item.SyncRecordData.SubDomainName === '_acme-challenge',
  );
  assert.ok(record, '应写入 _acme-challenge TXT 记录');
  assert.equal(record.SyncRecordData.TXTContent, 'challenge-value');
});

// ============================================================
// META-4：调度器指标 backup / partial / failed
// ============================================================

test('META-4 调度器指标：backup 任务与 partial/failed 状态正常输出，未知任务/状态仍受控过滤', async () => {
  writeCfg(baseConfig({ apps: [] }));
  const now = Date.now();
  const healthAt = new Date(now - 60000).toISOString();
  const backupAt = new Date(now - 120000).toISOString();
  fs.writeFileSync(
    path.join(tmpDir, 'scheduler-state.json'),
    JSON.stringify(
      {
        tasks: {
          health: { lastRunAt: healthAt, lastStatus: 'ok' },
          audit: { lastRunAt: healthAt, lastStatus: 'error' },
          cert: { lastRunAt: healthAt, lastStatus: 'skipped' },
          backup: { lastRunAt: backupAt, lastStatus: 'partial' },
          ghost: { lastRunAt: backupAt, lastStatus: 'wat' },
        },
      },
      null,
      2,
    ),
    'utf8',
  );

  const metrics = await metricsApi.collectMetrics(readConfig());
  const backupTs = metrics.schedulerLastRunTimestamp.find((item) => item.task === 'backup');
  assert.ok(backupTs, `应输出 backup last_run_timestamp：${JSON.stringify(metrics.schedulerLastRunTimestamp)}`);
  assert.equal(backupTs.value, Math.floor(Date.parse(backupAt) / 1000));
  assert.equal(
    metrics.schedulerLastStatus.find((item) => item.task === 'backup' && item.status === 'partial').value,
    1,
  );
  assert.equal(metrics.schedulerLastStatus.some((item) => item.task === 'ghost'), false);
  assert.equal(metrics.schedulerLastRunTimestamp.some((item) => item.task === 'ghost'), false);

  const prom = metricsApi.renderPrometheus(metrics);
  assert.ok(
    prom.includes(
      `edgelink_scheduler_last_run_timestamp{task="backup"} ${Math.floor(Date.parse(backupAt) / 1000)}`,
    ),
    'Prometheus 应输出 backup last_run_timestamp',
  );
  assert.ok(prom.includes('edgelink_scheduler_last_status{task="backup",status="partial"} 1'));
  assert.ok(!prom.includes('task="ghost"'));

  const normalized = metricsApi.normalizeMetrics({
    schedulerLastRunTimestamp: [
      { task: 'backup', value: 1234 },
      { task: 'ghost', value: 1 },
    ],
    schedulerLastStatus: [
      { task: 'backup', status: 'partial', value: 1 },
      { task: 'cert', status: 'failed', value: 1 },
      { task: 'health', status: 'even stranger', value: 1 },
    ],
  });
  assert.deepEqual(normalized.schedulerLastRunTimestamp, [{ task: 'backup', value: 1234 }]);
  assert.equal(normalized.schedulerLastStatus.find((item) => item.task === 'backup').status, 'partial');
  assert.equal(normalized.schedulerLastStatus.find((item) => item.task === 'cert').status, 'failed');
  assert.equal(normalized.schedulerLastStatus.find((item) => item.task === 'health').status, 'unknown');

  metricsApi.clearMetricsCache();
  const promRes = await http('/api/metrics/prometheus', {}, PANEL_TOKEN);
  assert.equal(promRes.status, 200, promRes.text);
  assert.ok(promRes.text.includes('edgelink_scheduler_last_run_timestamp{task="backup"}'));
  assert.ok(promRes.text.includes('edgelink_scheduler_last_status{task="backup",status="partial"} 1'));

  const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
  assert.match(readme, /task[^。\n]*backup/);
  assert.match(readme, /status[^。\n]*partial/);
});
