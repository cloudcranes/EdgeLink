// R2 第二轮复核（后端阶段 1）离线回归：
// VA-1：PATCH 带 customDomain 的 legacy 混合应用仅改名不得删除 legacy 字段/改写 ESA 回源；
//       首次迁移到 customDomain 与 prefix 变化（customDomain 为空）仍删除 legacy 字段；
//       computePatchCleanup 非 legacy 分支以真实旧 host/originDomain 计算 DDNS 清理目标；
// VA-2：非空 prefix 的 legacy 混合应用清空 prefix 返回 400 不写盘；普通应用清空 400；
//       原本空前缀 legacy 应用保持空前缀 200；候选应用必须至少保留一个域名来源，否则 400；
// VA-3：受限 admin 令牌配置导入（含 dryRun）修改未授权应用返回 403 不写盘；
//       未改动配置与仅改授权应用的受限导入放行；受限令牌备份导入 403，非受限令牌导入正常。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；global.fetch mock
// （测试服务器自身请求走 realFetch）；MockEsaClient 故意不提供 updateRecord 以暴露回源改写；
// 收尾关闭 server、恢复 Module._load/fetch/env、清定时器/调度器、删临时目录，不触碰仓库 data/。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-r2-fix-x1-'));
const CFG = path.join(tmpDir, 'config.json');
const SNAPSHOT_DIR = path.join(tmpDir, 'snapshots');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;
const origTrustProxy = process.env.EDGELINK_TRUST_PROXY;
delete process.env.EDGELINK_TRUST_PROXY;

const DAY = 86400000;
const X_HEADER = 'X-Panel-Token';
const CONFIG_API = '/api/config';
const PANEL_TOKEN = 'r2fixx1-panel-token-0000000001';
const ADMIN_FULL = 'r2fixx1-admin-full-token-0000001';
const ADMIN_RESTRICTED = 'r2fixx1-admin-restricted-token-0001';
const ESA_SECRET = 'r2fixx1-esa-secret-0001';
const LUCKY_OPEN_TOKEN = 'r2fixx1-lucky-open-token-0001';
const GATEWAY_KEY = 'r2fixx1-gateway-rule';

const state = {
  rules: [],
  rulePuts: [],
  tasks: [],
  taskDetailByKey: {},
  ddnsPuts: [],
  esaRecords: [],
  nextEsaId: 901,
  esaCalls: [],
  esaCerts: [],
  fetchCalls: [],
  probeCalls: [],
};

class MockReq {
  constructor(opts = {}) {
    Object.assign(this, opts);
  }
}

// 注意：故意不实现 updateRecord —— VA-1 回归时若 legacy originDomain 被误删并试图改写 ESA 回源，
// 这里会抛错；正常路径应完全停留在已有回源值 home.example.com，不调用更新。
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
    return { body: { result: clone(state.esaCerts) } };
  }
  async createRecord(request) {
    state.esaCalls.push({ method: 'createRecord', request });
    const name = String(request.recordName || '');
    if (!state.esaRecords.some((r) => r.recordName === name)) {
      state.esaRecords.push({
        recordId: `esa-${state.nextEsaId++}`,
        recordName: name,
        recordType: request.type || 'CNAME',
        data: request.data ? { ...request.data } : { value: '' },
        recordCname: `${name}.mock-cname.test`,
        proxied: !!request.proxied,
        hostPolicy: request.hostPolicy || 'follow_origin_domain',
        ttl: request.ttl ?? 1,
        recordSourceType: request.sourceType || 'Domain',
        bizName: request.bizName || 'web',
      });
    }
    return { body: {} };
  }
  async deleteRecord(request) {
    state.esaCalls.push({ method: 'deleteRecord', request });
    state.esaRecords = state.esaRecords.filter((r) => String(r.recordId) !== String(request.recordId));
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
const backupLib = require('../lib/backup');
const notifyLib = require('../lib/notify');
const authMod = require('../middleware/auth');
const luckyLib = require('../lib/lucky');
const oplog = require('../lib/oplog');
const metricsApi = require('../lib/metrics');
const schedulerLib = require('../lib/scheduler');
const { getServerLogs } = require('../lib/logs');

const { CONFIG_PATH, defaultConfig, readConfig } = configMod;
const { GATEWAY_RULE_NAME, PROXY_KEY_PREFIX } = constants;

const realFetch = global.fetch;
const origInterval = constants.LIVE_CHECK_INTERVAL_MS;
const origMaxAttempts = constants.LIVE_CHECK_MAX_ATTEMPTS;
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
  if (target.hostname === 'cloudflare-dns.com') {
    return jsonResponse({ Status: 0, Answer: [] });
  }
  if (target.hostname.endsWith('.alanmaster.top') || target.hostname.endsWith('.example.com')) {
    state.probeCalls.push({ url: String(url), hostname: target.hostname, method });
    return jsonResponse({ ok: true });
  }
  const api = target.pathname.includes('/api')
    ? target.pathname.slice(target.pathname.indexOf('/api'))
    : target.pathname;
  state.fetchCalls.push({ url: String(url), method, api, body });

  let payload = { ret: 0 };
  if (api === '/api/info') payload = { ret: 0 };
  else if (api === '/api/login') payload = { ret: 0, token: 'mock-lucky-token' };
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
    payload = { ret: 0, data: clone(state.tasks) };
  } else if (/^\/api\/ddns\/task\//.test(api) && method === 'GET') {
    const key = decodeURIComponent(api.slice('/api/ddns/task/'.length));
    const detail = state.taskDetailByKey[key] || { TaskKey: key, DNS: { Name: 'alidns' }, Records: [] };
    payload = { ret: 0, task: clone(detail) };
  } else if (api === '/api/ddns' && method === 'PUT') {
    const key = target.searchParams.get('key') || '';
    state.ddnsPuts.push({ key, body: clone(body) });
    if (state.taskDetailByKey[key]) state.taskDetailByKey[key].Records = clone(body?.Records || []);
    const task = state.tasks.find((t) => t.TaskKey === key);
    if (task) task.Records = clone(body?.Records || []);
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

function gatewayRule(proxies = []) {
  return {
    RuleKey: GATEWAY_KEY,
    RuleName: GATEWAY_RULE_NAME,
    ListenIp: '::',
    ListenPort: 8443,
    ProxyList: proxies,
  };
}

function baseConfig(opts = {}) {
  const cfg = defaultConfig();
  cfg.panel.token = PANEL_TOKEN;
  cfg.lucky.baseUrl = 'http://192.168.1.107:16601';
  cfg.lucky.openToken = LUCKY_OPEN_TOKEN;
  cfg.lucky.account = '';
  cfg.lucky.password = '';
  cfg.lucky.ddnsTasks = { ipv6: 'T_AAAA', esa: 'T_CNAME', other: '' };
  cfg.esa.accessKeyId = 'fixb1-esa-access-id';
  cfg.esa.accessKeySecret = ESA_SECRET;
  cfg.esa.siteId = 123;
  cfg.esa.siteName = 'fixx1-site';
  cfg.esa.rootDomain = 'alanmaster.top';
  cfg.gateway.ruleKey = GATEWAY_KEY;
  cfg.scheduler = { ...cfg.scheduler, enabled: false };
  cfg.notifications = {
    enabled: false,
    cooldownSec: 0,
    allowPrivateTargets: false,
    channels: [],
  };
  cfg.panel.tokens =
    opts.tokens ||
    [
      makeTokenRecord(ADMIN_FULL, { id: 'admin-full', scopes: ['admin'], appIds: [] }),
      makeTokenRecord(ADMIN_RESTRICTED, {
        id: 'admin-restricted',
        scopes: ['admin'],
        appIds: ['app-a'],
      }),
    ];
  cfg.apps =
    opts.apps ||
    [
      makeApp('app-a', 'appa', { target: 'http://192.168.1.10:8080' }),
      makeApp('app-b', 'appb', { target: 'http://192.168.1.20:8080' }),
    ];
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

function snapshotDirFiles() {
  try {
    return fs.readdirSync(SNAPSHOT_DIR).filter((n) => n.startsWith('snapshot-') && n.endsWith('.json')).sort();
  } catch {
    return [];
  }
}

function preRestoreFiles() {
  try {
    return fs.readdirSync(backupLib.BACKUP_DIR).filter((n) => n.startsWith('pre-restore-'));
  } catch {
    return [];
  }
}

function certCoverFor(...hosts) {
  return [
    {
      id: 'cert-cover',
      name: 'wildcard',
      commonName: hosts[0],
      sans: hosts,
      notAfter: new Date(Date.now() + 90 * DAY).toISOString(),
    },
  ];
}

function managedKey(id) {
  return `${PROXY_KEY_PREFIX}${id}`;
}

function resetState() {
  state.rules = [gatewayRule([])];
  state.rulePuts = [];
  state.tasks = [
    { TaskKey: 'T_CNAME', DNS: { Name: 'alidns' }, Records: [] },
    { TaskKey: 'T_AAAA', DNS: { Name: 'alidns' }, Records: [] },
  ];
  state.taskDetailByKey = {
    T_CNAME: { TaskKey: 'T_CNAME', DNS: { Name: 'alidns' }, Records: [] },
    T_AAAA: { TaskKey: 'T_AAAA', DNS: { Name: 'alidns' }, Records: [] },
  };
  state.ddnsPuts = [];
  state.esaRecords = [];
  state.nextEsaId = 901;
  state.esaCalls = [];
  state.esaCerts = certCoverFor('*.cdn.alanmaster.top');
  state.fetchCalls = [];
  state.probeCalls = [];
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

function patchJson(url, body, token = PANEL_TOKEN) {
  return http(url, { method: 'PATCH', body }, token);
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
  authMod._resetTokenRateLimitsForTests();
  luckyLib.clearLuckyTokenCache();
  notifyLib.clearNotificationState();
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
  schedulerLib.stop();
  constants.LIVE_CHECK_INTERVAL_MS = origInterval;
  constants.LIVE_CHECK_MAX_ATTEMPTS = origMaxAttempts;
  clearLiveChecks();
  authMod._resetAuthRateLimit();
  authMod._resetTokenRateLimitsForTests();
  luckyLib.clearLuckyTokenCache();
  notifyLib.clearNotificationState();
  oplog.clearOperations();
  getServerLogs().length = 0;
  metricsApi.clearMetricsCache();
  clearTmp();
  resetState();
  assert.equal(CONFIG_PATH, path.resolve(CFG), '配置路径必须位于临时目录');
  assert.equal(SNAPSHOT_DIR, snapshotsLib.SNAPSHOT_DIR, '快照目录必须位于临时目录');
  assert.equal(path.dirname(backupLib.BACKUP_DIR), tmpDir, '备份目录必须位于临时目录');
});

afterEach(() => {
  clearLiveChecks();
  constants.LIVE_CHECK_INTERVAL_MS = origInterval;
  constants.LIVE_CHECK_MAX_ATTEMPTS = origMaxAttempts;
  authMod._resetAuthRateLimit();
  authMod._resetTokenRateLimitsForTests();
  luckyLib.clearLuckyTokenCache();
  notifyLib.clearNotificationState();
});

// ============================================================
// VA-1：混合 legacy 应用仅改名保留字段 / 回源不被改写
// ============================================================

test('VA-1 PATCH 混合应用仅改名：200，legacy 字段保留且 ESA 回源不被改写', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    makeApp('mixed-1', 'blog', {
      name: 'Mixed',
      target: 'http://192.168.1.10:8080',
      customDomain: 'blog.example.com',
      externalDomain: 'old.example.com',
      originDomain: 'home.example.com',
      originHostHeader: 'old-host.example.com',
      luckyEnabled: true,
      esaEnabled: true,
    }),
  ];
  writeCfg(cfg);
  state.esaRecords = [
    {
      recordId: 'esa-1',
      recordName: 'blog.example.com',
      recordType: 'CNAME',
      data: { value: 'home.example.com' },
      recordCname: 'blog.example.com.mock-cname.test',
    },
  ];
  state.esaCerts = certCoverFor('blog.example.com');

  const r = await patchJson('/api/apps/mixed-1', { name: 'Renamed Only' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);

  const disk = readCfgFile().apps.find((a) => a.id === 'mixed-1');
  assert.equal(disk.name, 'Renamed Only');
  assert.equal(disk.prefix, 'blog');
  assert.equal(disk.customDomain, 'blog.example.com');
  assert.equal(disk.externalDomain, 'old.example.com', '仅改名不得删除 externalDomain');
  assert.equal(disk.originDomain, 'home.example.com', '仅改名不得删除 originDomain');
  assert.equal(disk.originHostHeader, 'old-host.example.com', '仅改名不得删除 originHostHeader');

  const respApp = r.data.config.apps.find((a) => a.id === 'mixed-1');
  assert.equal(respApp.originDomain, 'home.example.com', '响应 config 应保留 originDomain');

  assert.equal(state.esaRecords.length, 1);
  assert.equal(state.esaRecords[0].recordName, 'blog.example.com');
  assert.deepEqual(state.esaRecords[0].data, { value: 'home.example.com' }, 'ESA 回源必须保持 home.example.com');
  assert.equal(
    state.esaCalls.some((c) => c.method === 'updateRecord'),
    false,
    '仅改名不得调用 ESA updateRecord 改写回源',
  );
});

test('VA-1 PATCH legacy 应用首次迁移到 customDomain：legacy 字段删除且新域名生效', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    makeApp('legacy-1', '', {
      name: 'Legacy',
      externalDomain: 'legacy.cdn.alanmaster.top',
      originDomain: 'legacy.nas.alanmaster.top',
      originHostHeader: 'legacy.cdn.alanmaster.top',
      luckyEnabled: true,
      esaEnabled: false,
    }),
    makeApp('legacy-mix-1', 'blog', {
      name: 'Legacy Mix',
      externalDomain: 'old.example.com',
      originDomain: 'home.example.com',
      originHostHeader: 'old-host.example.com',
      luckyEnabled: false,
      esaEnabled: false,
    }),
  ];
  writeCfg(cfg);

  // preview 与真实 PATCH 一致删除 legacy 字段
  const pre = await http('/api/apps/legacy-1?preview=1', {
    method: 'PATCH',
    body: { prefix: '', customDomain: 'legacy.cdn.alanmaster.top', name: 'Legacy 改名' },
  });
  assert.equal(pre.status, 200, pre.text);
  assert.equal(pre.data.plan.after.customDomain, 'legacy.cdn.alanmaster.top');
  assert.equal('externalDomain' in pre.data.plan.after, false, 'preview.after 应删除 externalDomain');
  assert.equal('originDomain' in pre.data.plan.after, false, 'preview.after 应删除 originDomain');
  assert.equal('originHostHeader' in pre.data.plan.after, false, 'preview.after 应删除 originHostHeader');

  const r = await patchJson('/api/apps/legacy-1', {
    prefix: '',
    customDomain: 'legacy.cdn.alanmaster.top',
    name: 'Legacy 改名',
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  const disk = readCfgFile().apps.find((a) => a.id === 'legacy-1');
  assert.equal(disk.customDomain, 'legacy.cdn.alanmaster.top');
  assert.equal(disk.name, 'Legacy 改名');
  assert.equal('externalDomain' in disk, false);
  assert.equal('originDomain' in disk, false);
  assert.equal('originHostHeader' in disk, false);

  const lastPut = state.rulePuts.at(-1);
  const managed = (lastPut?.ProxyList || []).find((p) => p.Key === managedKey('legacy-1'));
  assert.ok(managed, '应写入 Lucky 托管子规则');
  assert.deepEqual(managed.Domains, ['legacy.cdn.alanmaster.top'], '新域名应为 customDomain');
  assert.equal(JSON.stringify(managed).includes('legacy.nas.alanmaster.top'), false, '旧 originDomain 不应残留');

  // 非空 prefix 的 legacy 混合应用首次设置 customDomain：同样删除 legacy 字段
  const r2 = await patchJson('/api/apps/legacy-mix-1', { customDomain: 'blog.example.com' });
  assert.equal(r2.status, 200, r2.text);
  const disk2 = readCfgFile().apps.find((a) => a.id === 'legacy-mix-1');
  assert.equal(disk2.prefix, 'blog');
  assert.equal(disk2.customDomain, 'blog.example.com');
  assert.equal('externalDomain' in disk2, false, '首次迁移到 customDomain 应删除 externalDomain');
  assert.equal('originDomain' in disk2, false, '首次迁移到 customDomain 应删除 originDomain');
  assert.equal('originHostHeader' in disk2, false, '首次迁移到 customDomain 应删除 originHostHeader');
});

test('VA-1 PATCH legacy 混合应用改 prefix 且 customDomain 为空：删除 legacy 字段并新 prefix 生效', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    makeApp('mixed-shift', 'blog', {
      name: 'Mixed Shift',
      externalDomain: 'blog.example.com',
      originDomain: 'home.example.com',
      originHostHeader: 'blog.example.com',
      luckyEnabled: true,
      esaEnabled: false,
    }),
  ];
  writeCfg(cfg);

  const pre = await http('/api/apps/mixed-shift?preview=1', { method: 'PATCH', body: { prefix: 'docs' } });
  assert.equal(pre.status, 200, pre.text);
  assert.equal(pre.data.plan.after.prefix, 'docs');
  assert.equal('externalDomain' in pre.data.plan.after, false);
  assert.equal('originDomain' in pre.data.plan.after, false);
  assert.equal('originHostHeader' in pre.data.plan.after, false);

  const r = await patchJson('/api/apps/mixed-shift', { prefix: 'docs' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  const disk = readCfgFile().apps.find((a) => a.id === 'mixed-shift');
  assert.equal(disk.prefix, 'docs');
  assert.equal('externalDomain' in disk, false, 'prefix 变化且 customDomain 为空应删除 externalDomain');
  assert.equal('originDomain' in disk, false, 'prefix 变化且 customDomain 为空应删除 originDomain');
  assert.equal('originHostHeader' in disk, false, 'prefix 变化且 customDomain 为空应删除 originHostHeader');

  const lastPut = state.rulePuts.at(-1);
  const managed = (lastPut?.ProxyList || []).find((p) => p.Key === managedKey('mixed-shift'));
  assert.ok(managed, '应写入 Lucky 托管子规则');
  assert.deepEqual(managed.Domains, ['docs.nas.alanmaster.top'], '新域名应为 docs.nas 派生');
  assert.equal(JSON.stringify(managed).includes('blog.example.com'), false, '旧 legacy host 不应残留');
});

test('VA-1 computePatchCleanup 非 legacy 混合应用：以真实旧 host/originDomain 计算 DDNS 清理目标', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    makeApp('cleanup-mix', 'blog', {
      name: 'Cleanup Mix',
      externalDomain: 'old.example.com',
      originDomain: 'home.example.com',
      originHostHeader: 'old-host.example.com',
      luckyEnabled: false,
      esaEnabled: false,
    }),
  ];
  writeCfg(cfg);

  // 迁移到 customDomain（before customDomain 为空 → 非 legacyMode），旧 host 为 externalDomain，
  // 旧 nas 为 originDomain；不得退回 prefix 派生的 blog.cdn / blog.nas。
  const pre = await http('/api/apps/cleanup-mix?preview=1', {
    method: 'PATCH',
    body: { customDomain: 'new.example.com' },
  });
  assert.equal(pre.status, 200, pre.text);
  assert.equal(pre.data.plan.oldHost, 'old.example.com', 'oldHost 应为真实旧 externalDomain');
  assert.equal(pre.data.plan.newHost, 'new.example.com');
  assert.equal(pre.data.plan.willDeleteOldCdn, true);
  const targets = pre.data.plan.willDeleteOldDdnsTargets;
  assert.ok(
    targets.some((t) => t.type === 'CNAME' && t.sub === 'old.example.com'),
    `CNAME 清理目标应为真实旧 externalDomain：${JSON.stringify(targets)}`,
  );
  assert.ok(
    targets.some((t) => t.type === 'AAAA' && t.sub === 'home.example.com'),
    `AAAA 清理目标应为真实旧 originDomain：${JSON.stringify(targets)}`,
  );
  assert.equal(
    targets.some((t) => t.sub === 'blog.cdn' || t.sub === 'blog.nas'),
    false,
    '不得使用 prefix 派生的错误清理目标',
  );
  assert.equal(state.ddnsPuts.length, 0, 'preview 不应改写 DDNS');
});

// ============================================================
// VA-2：清空 prefix 规则与无域名候选校验
// ============================================================

test('VA-2 非空 prefix 的 legacy 混合应用/普通应用清空 prefix 返回 400 不写盘；原本空前缀 legacy 保持空前缀 200', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    makeApp('legacy-mix', 'blog', {
      name: 'LegacyMix',
      externalDomain: 'blog.example.com',
      originDomain: 'home.example.com',
      luckyEnabled: false,
      esaEnabled: false,
    }),
    makeApp('normal-1', 'normal', {
      name: 'Normal',
      luckyEnabled: false,
      esaEnabled: false,
    }),
    makeApp('legacy-empty', '', {
      name: 'LegacyEmpty',
      externalDomain: 'legacy.cdn.alanmaster.top',
      originDomain: 'legacy.nas.alanmaster.top',
      originHostHeader: 'legacy.cdn.alanmaster.top',
      luckyEnabled: false,
      esaEnabled: false,
    }),
  ];
  writeCfg(cfg);
  const beforeRaw = fs.readFileSync(CFG, 'utf8');

  // 非空 prefix + legacy 字段但无 customDomain：清空 prefix 应 400，不删除 legacy 字段
  const mix = await patchJson('/api/apps/legacy-mix', { prefix: '' });
  assert.equal(mix.status, 400, mix.text);
  assert.match(String(mix.data.error), /前缀|域名|格式/);
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, '400 不得写盘');

  const mixPreview = await http('/api/apps/legacy-mix?preview=1', { method: 'PATCH', body: { prefix: '' } });
  assert.equal(mixPreview.status, 400, mixPreview.text);
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, 'preview 400 不得写盘');

  // 普通应用清空 prefix：仍严格 400
  const normal = await patchJson('/api/apps/normal-1', { prefix: '' });
  assert.equal(normal.status, 400, normal.text);
  assert.match(String(normal.data.error), /前缀|域名|格式/);
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, '普通应用非法 prefix 不得写盘');

  // 原本空前缀 legacy 应用保持空前缀：200 且 legacy 字段保留
  const keep = await patchJson('/api/apps/legacy-empty', { prefix: '', name: 'Legacy Empty Renamed' });
  assert.equal(keep.status, 200, keep.text);
  const disk = readCfgFile().apps.find((a) => a.id === 'legacy-empty');
  assert.equal(disk.prefix, '');
  assert.equal(disk.name, 'Legacy Empty Renamed');
  assert.equal(disk.externalDomain, 'legacy.cdn.alanmaster.top', '保持空前缀不得删除 legacy 字段');
  assert.equal(disk.originDomain, 'legacy.nas.alanmaster.top');
  assert.equal(disk.originHostHeader, 'legacy.cdn.alanmaster.top');
});

test('VA-2 候选应用必须至少保留 prefix/customDomain/externalDomain/originDomain 之一，否则 400（preview 同样）', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    makeApp('cd-only', '', {
      name: 'Custom Only',
      customDomain: 'blog.example.com',
      luckyEnabled: false,
      esaEnabled: false,
    }),
    makeApp('no-domain', '', {
      name: 'No Domain',
      luckyEnabled: false,
      esaEnabled: false,
    }),
  ];
  writeCfg(cfg);
  const rawBefore = fs.readFileSync(CFG, 'utf8');

  const cases = [
    ['/api/apps/cd-only', { customDomain: '' }],
    ['/api/apps/no-domain', { name: 'Renamed' }],
  ];
  for (const [url, body] of cases) {
    const r = await patchJson(url, body);
    assert.equal(r.status, 400, `${url} 应 400：${r.status} ${r.text}`);
    assert.equal(r.data.ok, false);
    assert.match(String(r.data.error), /域名|前缀|保留/, `错误信息应为中文说明：${r.text}`);
    const pre = await http(`${url}?preview=1`, { method: 'PATCH', body });
    assert.equal(pre.status, 400, `preview ${url} 应 400：${pre.status} ${pre.text}`);
    assert.match(String(pre.data.error), /域名|前缀|保留/);
  }
  assert.equal(fs.readFileSync(CFG, 'utf8'), rawBefore, '400 不得写盘');
});

// ============================================================
// VA-3：受限令牌配置导入 / 备份导入
// ============================================================

test('VA-3 受限 admin 令牌配置导入修改未授权应用：正式与 dryRun 均 403 不写盘；未改动配置与授权应用放行', async () => {
  writeCfg(baseConfig());
  const current = readConfig();
  const tampered = clone(current);
  tampered.apps.find((a) => a.id === 'app-b').target = 'http://10.0.0.99:8080';
  const beforeRaw = fs.readFileSync(CFG, 'utf8');

  // 正式导入：403，不写盘，不创建导入前快照
  let r = await postJson(`${CONFIG_API}/import`, { config: tampered }, ADMIN_RESTRICTED);
  assert.equal(r.status, 403, r.text);
  assert.equal(r.data.ok, false);
  assert.match(String(r.data.error), /权限不足|受限|应用范围|未授权/);
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, '403 不得写盘');
  assert.deepEqual(snapshotDirFiles(), [], '403 不得创建导入前快照');

  // dryRun：同样 403，不返回 diff、不写盘
  r = await postJson(`${CONFIG_API}/import`, { config: tampered, dryRun: true }, ADMIN_RESTRICTED);
  assert.equal(r.status, 403, r.text);
  assert.equal(r.data.ok, false);
  assert.equal(r.data.diff, undefined, '403 不应返回 diff');
  assert.match(String(r.data.error), /权限不足|受限|应用范围|未授权/);
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, 'dryRun 403 不得写盘');
  assert.deepEqual(snapshotDirFiles(), [], 'dryRun 403 不得创建快照');

  // 受限令牌导入未改动整份配置：dryRun 与正式导入均放行
  r = await postJson(`${CONFIG_API}/import`, { config: clone(current), dryRun: true }, ADMIN_RESTRICTED);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.dryRun, true);

  r = await postJson(`${CONFIG_API}/import`, { config: clone(current) }, ADMIN_RESTRICTED);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.equal(
    readCfgFile().apps.find((a) => a.id === 'app-b').target,
    'http://192.168.1.20:8080',
    '未改动配置导入后未授权应用保持原样',
  );

  // 受限令牌只修改授权范围内的 app-a：放行
  const own = clone(readConfig());
  own.apps.find((a) => a.id === 'app-a').target = 'http://192.168.1.77:8080';
  r = await postJson(`${CONFIG_API}/import`, { config: own, dryRun: true }, ADMIN_RESTRICTED);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  r = await postJson(`${CONFIG_API}/import`, { config: own }, ADMIN_RESTRICTED);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  const disk = readCfgFile();
  assert.equal(disk.apps.find((a) => a.id === 'app-a').target, 'http://192.168.1.77:8080');
  assert.equal(
    disk.apps.find((a) => a.id === 'app-b').target,
    'http://192.168.1.20:8080',
    '授权应用修改不得影响未授权应用',
  );
});

test('VA-3 受限令牌备份导入 403 不写盘不建恢复前备份；非受限 admin 令牌导入正常', async () => {
  writeCfg(baseConfig());
  const current = readConfig();
  const restored = clone(current);
  restored.apps.find((a) => a.id === 'app-b').target = 'http://10.0.0.99:8080';
  restored.esa.rootDomain = 'restored.top';
  const bundle = {
    manifest: {
      schemaVersion: 1,
      createdAt: '2026-01-02T03:04:05.000Z',
      appVersion: '0.0.0',
      encrypted: false,
    },
    config: restored,
    snapshots: [],
    healthHistory: null,
    operations: [],
  };
  const beforeRaw = fs.readFileSync(CFG, 'utf8');

  // 受限令牌：确认导入与 dryRun 均 403（整包操作），不写盘、不创建恢复前备份
  let r = await postJson('/api/backup/import', { bundle, confirm: true }, ADMIN_RESTRICTED);
  assert.equal(r.status, 403, r.text);
  assert.equal(r.data.ok, false);
  assert.match(String(r.data.error), /权限不足|受限|应用范围|未授权/);
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, '403 不得写盘');
  assert.deepEqual(preRestoreFiles(), [], '403 不得创建恢复前备份');

  r = await postJson('/api/backup/import', { bundle, dryRun: true }, ADMIN_RESTRICTED);
  assert.equal(r.status, 403, r.text);
  assert.equal(r.data.ok, false);
  assert.match(String(r.data.error), /权限不足|受限|应用范围|未授权/);
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw);
  assert.deepEqual(preRestoreFiles(), []);

  // 非受限 admin 令牌：正常导入并落盘
  r = await postJson('/api/backup/import', { bundle, confirm: true }, ADMIN_FULL);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  const disk = readCfgFile();
  assert.equal(disk.apps.find((a) => a.id === 'app-b').target, 'http://10.0.0.99:8080');
  assert.equal(disk.esa.rootDomain, 'restored.top');
  assert.equal(preRestoreFiles().length, 1, '成功导入应创建恢复前备份');
});
