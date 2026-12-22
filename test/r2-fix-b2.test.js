// R2 第二轮对抗审查修复（后端阶段 2）离线回归：
// SEC-3/CORE2-3/INTEG-1/META-1：PATCH / batch-patch / 模板导入在证书预检 await 后进入配置写锁，
//   基于最新配置重放本次修改并重跑校验，不覆盖并发 Token/主题/其它应用/删除；并发同目标修改返回 409 不丢更新；
// INTEG-2/META-2：模板导入锁内重跑冲突校验（并发同前缀/域名 → 400 不写盘），后续部署用锁内最新配置；
// CORE2-4：PATCH / batch-patch / 模板导入在写盘前保存旧配置部署前快照，autoRollback 真正恢复变更前状态；
// FE-3：GET /api/app/precheck 支持 appId / frontHostsOf 匹配，完整域名不再双后缀，未匹配完整域名中文 400/404；
// FE-4：PATCH 删除 legacy 字段（prefix 变更或迁移到 customDomain），preview.after 与真实结果一致，
//   computePatchCleanup 以真实旧 host/originDomain 为清理目标；
// FE-5：PATCH 对 legacy/customDomain 应用允许空前缀、历史带点 prefix 未变更时跳过严格校验，普通应用仍严格校验。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；global.fetch mock
// （测试服务器自身请求走 realFetch）；收尾关闭 server、恢复 Module._load/fetch/env、清定时器、删临时目录。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-r2-fix-b2-'));
const CFG = path.join(tmpDir, 'config.json');
const SNAPSHOT_DIR = path.join(tmpDir, 'snapshots');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;
const origTrustProxy = process.env.EDGELINK_TRUST_PROXY;
delete process.env.EDGELINK_TRUST_PROXY;

const DAY = 86400000;
const X_HEADER = 'X-Panel-Token';
const CONFIG_API = '/api/config';
const PRE_DEPLOY_LABEL = '部署前自动备份';
const PANEL_TOKEN = 'r2fixb1-panel-token-0001';
const OPS_TOKEN = 'r2fixb2-ops-token-plain-0001';
const ESA_SECRET = 'fixb1-esa-secret-sentinel';
const LUCKY_OPEN_TOKEN = 'fixb1-open-token-sentinel';

const state = {
  rules: [],
  rulePuts: [],
  rulePosts: [],
  rulesFail: false,
  applyRulePut: false,
  rulePutFailMatch: '',
  tasks: [],
  taskDetailByKey: {},
  ddnsPuts: [],
  esaRecords: [],
  nextEsaId: 701,
  esaCalls: [],
  esaCerts: [],
  esaCertCalls: 0,
  esaCertGate: null,
  esaCertGateOnce: false,
  esaCertGateHits: 0,
  esaCertError: '',
  esaFailPrefix: '',
  probeCalls: [],
  probeHandler: null,
  fetchCalls: [],
  ssl: [],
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
    return {
      body: {
        records: state.esaRecords.map((record) => ({
          ...record,
          data: record.data ? { ...record.data } : record.data,
        })),
      },
    };
  }
  async listCertificates() {
    state.esaCertCalls += 1;
    const gate = state.esaCertGate;
    if (gate && (!state.esaCertGateOnce || state.esaCertGateHits === 0)) {
      state.esaCertGateHits += 1;
      await gate.promise;
    }
    if (state.esaCertError) throw new Error(state.esaCertError);
    return { body: { result: clone(state.esaCerts) } };
  }
  async createRecord(request) {
    state.esaCalls.push({ method: 'createRecord', request });
    const name = String(request.recordName || '');
    if (state.esaFailPrefix && name.includes(state.esaFailPrefix)) {
      throw new Error('mock ESA 创建失败');
    }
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
  async updateRecord(request) {
    state.esaCalls.push({ method: 'updateRecord', request });
    const rec = state.esaRecords.find(
      (r) => String(r.recordId) === String(request.recordId) || r.recordName === request.recordName,
    );
    if (rec && request.data) rec.data = { ...request.data };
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
const notifyLib = require('../lib/notify');
const authMod = require('../middleware/auth');
const luckyLib = require('../lib/lucky');
const oplog = require('../lib/oplog');
const metricsApi = require('../lib/metrics');
const { getServerLogs } = require('../lib/logs');
const { clearLiveChecks } = (() => ({
  clearLiveChecks() {
    for (const st of server.liveCheckState.values()) {
      if (st && st.timer) clearTimeout(st.timer);
    }
    server.liveCheckState.clear();
  },
}))();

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

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 1500, stepMs = 5) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(stepMs);
  }
  return predicate();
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

function parseBody(opts) {
  if (!opts || opts.body === undefined || opts.body === null) return undefined;
  if (typeof opts.body !== 'string') return opts.body;
  try {
    return JSON.parse(opts.body);
  } catch {
    return opts.body;
  }
}

async function mockFetch(url, opts = {}) {
  const target = new URL(String(url));
  if (serverOrigin && target.origin === serverOrigin) {
    return realFetch(url, opts);
  }
  const method = String(opts.method || 'GET').toUpperCase();
  const body = parseBody(opts);

  if (target.hostname === 'cloudflare-dns.com') {
    return jsonResponse({ Status: 0, Answer: [] });
  }
  if (target.hostname.endsWith('.alanmaster.top') || target.hostname.endsWith('.example.com')) {
    state.probeCalls.push({ url: String(url), hostname: target.hostname, method });
    if (typeof state.probeHandler === 'function') {
      const result = await state.probeHandler(target, method, opts);
      if (result !== undefined) return result;
    }
    return jsonResponse({ ok: true });
  }
  const api = target.pathname.includes('/api')
    ? target.pathname.slice(target.pathname.indexOf('/api'))
    : target.pathname;
  state.fetchCalls.push({ url: String(url), method, api, body, host: target.hostname });

  let payload = { ret: 0 };
  if (api === '/api/info') payload = { ret: 0 };
  else if (api === '/api/login') payload = { ret: 0, token: 'r2fixb1-lucky-fresh-token' };
  else if (api === '/api/webservice/rules' && method === 'GET') {
    payload = state.rulesFail ? { ret: 1, msg: 'Lucky 不可用' } : { ret: 0, ruleList: clone(state.rules) };
  } else if (api === '/api/webservice/rules' && method === 'POST') {
    const rule = { ...(body || {}) };
    rule.RuleKey = rule.RuleKey || `mock-rule-${state.rules.length + 1}`;
    state.rules.push(rule);
    state.rulePosts.push(body);
    payload = { ret: 0, ruleKey: rule.RuleKey };
  } else if (/^\/api\/webservice\/rule\//.test(api) && method === 'PUT') {
    if (state.rulePutFailMatch && JSON.stringify(body || {}).includes(state.rulePutFailMatch)) {
      payload = { ret: 1, msg: 'Lucky 写入失败（mock）' };
    } else {
      const ruleKey = decodeURIComponent(api.slice('/api/webservice/rule/'.length));
      const idx = state.rules.findIndex((rule) => rule && rule.RuleKey === ruleKey);
      if (idx >= 0) state.rules[idx] = body;
      else state.rules.push(body);
      state.rulePuts.push(body);
      payload = { ret: 0 };
    }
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
    payload = { ret: 0, list: clone(state.ssl) };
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

function certCover(sans = ['*.cdn.alanmaster.top']) {
  return [
    {
      id: 'cert-cover',
      name: 'wildcard',
      commonName: sans[0],
      sans,
      notAfter: new Date(Date.now() + 90 * DAY).toISOString(),
    },
  ];
}

function gatewayRule(proxies = []) {
  return {
    RuleKey: 'gw-rule-key',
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
  cfg.esa.siteName = 'fixb2-site';
  cfg.esa.rootDomain = 'alanmaster.top';
  cfg.gateway.ruleKey = 'gw-rule-key';
  cfg.deploy = {
    autoRollback: opts.autoRollback === true,
    verifyTimeoutSec: opts.verifyTimeoutSec === undefined ? 5 : opts.verifyTimeoutSec,
  };
  cfg.apps = opts.apps || [
    makeApp('app-a', 'appa', { esaEnabled: true }),
    makeApp('app-b', 'appb', { esaEnabled: false }),
  ];
  cfg.panel.tokens = opts.tokens || [makeTokenRecord(OPS_TOKEN, { id: 'ops-token', scopes: ['ops'] })];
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

function snapshotDirFiles() {
  try {
    return fs.readdirSync(SNAPSHOT_DIR).filter((n) => n.startsWith('snapshot-') && n.endsWith('.json')).sort();
  } catch {
    return [];
  }
}

function snapshotLabelOf(name) {
  try {
    return JSON.parse(fs.readFileSync(path.join(SNAPSHOT_DIR, name), 'utf8')).label || '';
  } catch {
    return '';
  }
}

function snapshotConfigOf(name) {
  return JSON.parse(fs.readFileSync(path.join(SNAPSHOT_DIR, name), 'utf8')).config;
}

function preDeploySnapshotFiles() {
  return snapshotDirFiles().filter((name) => snapshotLabelOf(name) === PRE_DEPLOY_LABEL);
}

function blockSnapshotsDir() {
  fs.rmSync(SNAPSHOT_DIR, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.writeFileSync(SNAPSHOT_DIR, 'blocked', 'utf8');
}

function nestedRecord(type, sub, extra = {}) {
  return {
    Key: `rec-${type}-${sub}`,
    Disable: false,
    SyncRecordData: {
      type,
      DomainName: 'alanmaster.top',
      SubDomainName: sub,
      ...extra,
    },
  };
}

function resetState() {
  state.rules = [gatewayRule([])];
  state.rulePuts = [];
  state.rulePosts = [];
  state.rulesFail = false;
  state.applyRulePut = false;
  state.rulePutFailMatch = '';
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
  state.nextEsaId = 701;
  state.esaCalls = [];
  state.esaCerts = certCover();
  state.esaCertCalls = 0;
  state.esaCertGate = null;
  state.esaCertGateOnce = false;
  state.esaCertGateHits = 0;
  state.esaCertError = '';
  state.esaFailPrefix = '';
  state.probeCalls = [];
  state.probeHandler = null;
  state.fetchCalls = [];
  state.ssl = [];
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

function luckySslCert(notAfter, remark) {
  return {
    Key: 'ssl-mock',
    Remark: remark,
    ExtParams: '',
    CertsInfo: `@{NotAfterTime=${notAfter}}`,
    NotAfterTime: notAfter,
  };
}

function managedKey(id) {
  return `${PROXY_KEY_PREFIX}${id}`;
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
});

afterEach(() => {
  // 断言提前失败时释放可能仍挂起的预检闸门，避免请求永不返回拖住收尾
  if (state.esaCertGate) {
    try {
      state.esaCertGate.resolve();
    } catch {
      // ignore
    }
    state.esaCertGate = null;
  }
  clearLiveChecks();
  constants.LIVE_CHECK_INTERVAL_MS = origInterval;
  constants.LIVE_CHECK_MAX_ATTEMPTS = origMaxAttempts;
  authMod._resetAuthRateLimit();
  authMod._resetTokenRateLimitsForTests();
  luckyLib.clearLuckyTokenCache();
  notifyLib.clearNotificationState();
});

// ============================================================
// SEC-3 / CORE2-3 / INTEG-1 / META-1：预检 await 后写锁重读重放
// ============================================================

test('SEC-3 PATCH：证书预检等待期间新建/吊销 Token 与主题切换不被旧快照覆盖', async () => {
  const cfg = baseConfig();
  cfg.panel.theme = 'neon';
  cfg.apps = [
    makeApp('app-a', 'appa', { esaEnabled: true }),
    makeApp('app-b', 'appb', { esaEnabled: false }),
  ];
  writeCfg(cfg);
  state.esaCertGate = deferred();
  state.esaCertGateOnce = true;

  const patchPromise = patchJson('/api/apps/app-a', { name: 'App A Renamed' });
  assert.equal(await waitFor(() => state.esaCertCalls >= 1, 1500), true, '应进入证书预检 await');

  // 预检挂起期间：新建 Token、切换主题、吊销已有 ops Token
  const created = await postJson('/api/panel/tokens', { label: '并发新建令牌', scopes: ['read'] }, PANEL_TOKEN);
  assert.equal(created.status, 200, created.text);
  const themed = await patchJson('/api/panel/theme', { theme: 'aurora' }, PANEL_TOKEN);
  assert.equal(themed.status, 200, themed.text);
  const revoked = await http('/api/panel/tokens/ops-token', { method: 'DELETE' }, PANEL_TOKEN);
  assert.equal(revoked.status, 200, revoked.text);

  state.esaCertGate.resolve();
  const res = await patchPromise;
  assert.equal(res.status, 200, res.text);
  assert.equal(res.data.ok, true);

  const disk = readCfgFile();
  assert.equal(disk.panel.theme, 'aurora', '并发主题切换不得被覆盖');
  assert.equal(disk.panel.tokens.length, 2, '并发新建 Token 不得丢失');
  assert.ok(disk.panel.tokens.some((t) => t.label === '并发新建令牌'), '新 Token 应保留');
  assert.ok(disk.panel.tokens.find((t) => t.id === 'ops-token').revokedAt, '已吊销 Token 必须保持吊销');
  assert.equal(disk.apps.find((a) => a.id === 'app-a').name, 'App A Renamed', 'PATCH 应生效');
  assert.equal(disk.apps.find((a) => a.id === 'app-b').name, 'App appb', '其它应用不应丢失');
  assert.equal(res.data.config.panel.theme, 'aurora');
  assert.equal(res.data.config.panel.tokens.length, 2);
});

test('SEC-3 PATCH：两个并发 PATCH（不同应用）均基于最新配置落盘，不互相覆盖', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    makeApp('app-a', 'appa', { esaEnabled: true }),
    makeApp('app-b', 'appb', { esaEnabled: true }),
  ];
  writeCfg(cfg);
  state.esaCertGate = deferred();
  state.esaCertGateOnce = true;

  const pA = patchJson('/api/apps/app-a', { name: 'Renamed A' });
  const pB = patchJson('/api/apps/app-b', { name: 'Renamed B' });
  assert.equal(await waitFor(() => state.esaCertCalls >= 2, 1500), true, '两个 PATCH 均应进入预检');

  state.esaCertGate.resolve();
  const [rA, rB] = await Promise.all([pA, pB]);
  assert.equal(rA.status, 200, rA.text);
  assert.equal(rB.status, 200, rB.text);

  const disk = readCfgFile();
  assert.equal(disk.apps.find((a) => a.id === 'app-a').name, 'Renamed A', 'A 的修改不应被 B 覆盖');
  assert.equal(disk.apps.find((a) => a.id === 'app-b').name, 'Renamed B', 'B 的修改不应被 A 覆盖');
});

test('SEC-3 PATCH：预检等待期间目标应用被删除 → 中文 404/409 且不写盘不复活', async () => {
  const cfg = baseConfig();
  cfg.apps = [makeApp('app-a', 'appa', { esaEnabled: true }), makeApp('app-b', 'appb')];
  writeCfg(cfg);
  state.esaCertGate = deferred();
  state.esaCertGateOnce = true;

  const patchPromise = patchJson('/api/apps/app-a', { name: 'Should Not Resurrect' });
  assert.equal(await waitFor(() => state.esaCertCalls >= 1, 1500), true, '应进入证书预检 await');

  const del = await http('/api/apps/app-a?confirm=app-a', { method: 'DELETE' }, PANEL_TOKEN);
  assert.equal(del.status, 200, del.text);

  state.esaCertGate.resolve();
  const res = await patchPromise;
  assert.ok([404, 409].includes(res.status), `删除后 PATCH 应返回 404/409，实际 ${res.status}：${res.text}`);
  assert.equal(res.data.ok, false);
  assert.match(String(res.data.error), /找不到应用|已删除|不存在/);
  const disk = readCfgFile();
  assert.equal(disk.apps.some((a) => a.id === 'app-a'), false, '已删除应用不得被复活');
  assert.equal(disk.apps.some((a) => a.id === 'app-b'), true);
});

test('SEC-3 PATCH：预检等待期间目标应用被并发修改 → 409 且不丢更新', async () => {
  const cfg = baseConfig();
  cfg.apps = [makeApp('app-a', 'appa', { esaEnabled: true, name: 'Orig' })];
  writeCfg(cfg);
  state.esaCertGate = deferred();
  state.esaCertGateOnce = true;

  const p1 = patchJson('/api/apps/app-a', { prefix: 'newa' });
  assert.equal(await waitFor(() => state.esaCertCalls >= 1, 1500), true, '应进入证书预检 await');

  // 预检期间另一位管理员已修改该应用（改 target 并改名）
  const p2 = await patchJson('/api/apps/app-a', { target: 'http://192.168.1.99:9090', name: 'Concurrent' });
  assert.equal(p2.status, 200, p2.text);
  const mid = readCfgFile().apps.find((a) => a.id === 'app-a');
  assert.equal(mid.name, 'Concurrent');
  assert.equal(mid.target, 'http://192.168.1.99:9090');

  state.esaCertGate.resolve();
  const r1 = await p1;
  assert.equal(r1.status, 409, `并发修改后应返回 409，实际 ${r1.status}：${r1.text}`);
  assert.equal(r1.data.ok, false);
  assert.match(String(r1.data.error), /并发|修改|过期|重新/);
  const disk = readCfgFile().apps.find((a) => a.id === 'app-a');
  assert.equal(disk.name, 'Concurrent', '并发修改不得丢失');
  assert.equal(disk.target, 'http://192.168.1.99:9090', '并发修改不得丢失');
  assert.equal(disk.prefix, 'appa', '409 不得写入旧候选 prefix');
});

test('SEC-3 batch-patch：预检等待期间吊销/新建 Token 不被覆盖，并发删除目标应用返回 400 不写盘', async () => {
  const cfg = baseConfig();
  cfg.panel.theme = 'neon';
  cfg.apps = [
    makeApp('bp-1', 'bp1', { esaEnabled: false, luckyEnabled: false }),
    makeApp('bp-2', 'bp2', { esaEnabled: false, luckyEnabled: false }),
  ];
  writeCfg(cfg);
  state.esaCertGate = deferred();
  state.esaCertGateOnce = true;

  const batchPromise = postJson('/api/apps/batch-patch', {
    appIds: ['bp-1'],
    patch: { esaEnabled: true },
  });
  assert.equal(await waitFor(() => state.esaCertCalls >= 1, 1500), true, '应进入证书预检 await');

  const created = await postJson('/api/panel/tokens', { label: '批量期间新建', scopes: ['read'] }, PANEL_TOKEN);
  assert.equal(created.status, 200, created.text);
  const revoked = await http('/api/panel/tokens/ops-token', { method: 'DELETE' }, PANEL_TOKEN);
  assert.equal(revoked.status, 200, revoked.text);
  const themed = await patchJson('/api/panel/theme', { theme: 'aurora' }, PANEL_TOKEN);
  assert.equal(themed.status, 200, themed.text);

  state.esaCertGate.resolve();
  const res = await batchPromise;
  assert.equal(res.status, 200, res.text);
  assert.equal(res.data.ok, true);
  const disk = readCfgFile();
  assert.equal(disk.panel.tokens.length, 2, '并发新建 Token 不得丢失');
  assert.ok(disk.panel.tokens.find((t) => t.id === 'ops-token').revokedAt, '已吊销 Token 必须保持吊销');
  assert.equal(disk.panel.theme, 'aurora');
  assert.equal(disk.apps.find((a) => a.id === 'bp-1').esaEnabled, true);

  // 并发删除其中一个目标应用：锁内重新定位失败 → 400 中文且不写盘
  clearTmp();
  resetState();
  const cfg2 = baseConfig();
  cfg2.apps = [
    makeApp('bp-1', 'bp1', { esaEnabled: false, luckyEnabled: false }),
    makeApp('bp-2', 'bp2', { esaEnabled: false, luckyEnabled: false }),
  ];
  writeCfg(cfg2);
  state.esaCertGate = deferred();
  state.esaCertGateOnce = true;
  const batch2 = postJson('/api/apps/batch-patch', {
    appIds: ['bp-1', 'bp-2'],
    patch: { esaEnabled: true },
  });
  assert.equal(await waitFor(() => state.esaCertCalls >= 1, 1500), true, '应进入证书预检 await');
  const del = await http('/api/apps/bp-2?confirm=bp-2', { method: 'DELETE' }, PANEL_TOKEN);
  assert.equal(del.status, 200, del.text);
  state.esaCertGate.resolve();
  const r2 = await batch2;
  assert.equal(r2.status, 400, r2.text);
  assert.match(String(r2.data.error), /找不到应用/);
  const disk2 = readCfgFile();
  assert.equal(disk2.apps.find((a) => a.id === 'bp-1').esaEnabled, false, '失败批量不得写入');
  assert.equal(disk2.apps.some((a) => a.id === 'bp-2'), false, '被删应用不得复活');
});

// ============================================================
// INTEG-2 / META-2：模板导入锁内重跑冲突校验与最新配置
// ============================================================

test('INTEG-2 模板导入 deploy:true：预检期间并发 Token/主题保留；并发同前缀应用冲突返回 400 不写盘', async () => {
  const cfg = baseConfig();
  cfg.apps = [makeApp('existing', 'existing', { luckyEnabled: false, esaEnabled: false })];
  writeCfg(cfg);
  state.esaCertGate = deferred();
  state.esaCertGateOnce = true;

  const importPromise = postJson('/api/apps/import', {
    app: {
      schema: 'edgelink-app/v1',
      name: 'Imp One',
      prefix: 'imp1',
      target: 'http://192.168.1.51:8080',
      luckyEnabled: false,
      esaEnabled: true,
    },
    deploy: true,
  });
  assert.equal(await waitFor(() => state.esaCertCalls >= 1, 1500), true, '应进入证书预检 await');

  const created = await postJson('/api/panel/tokens', { label: '导入期间新建', scopes: ['read'] }, PANEL_TOKEN);
  assert.equal(created.status, 200, created.text);
  const themed = await patchJson('/api/panel/theme', { theme: 'aurora' }, PANEL_TOKEN);
  assert.equal(themed.status, 200, themed.text);
  const revoked = await http('/api/panel/tokens/ops-token', { method: 'DELETE' }, PANEL_TOKEN);
  assert.equal(revoked.status, 200, revoked.text);

  state.esaCertGate.resolve();
  const res = await importPromise;
  assert.equal(res.status, 200, res.text);
  assert.equal(res.data.ok, true);
  const disk = readCfgFile();
  assert.equal(disk.panel.tokens.length, 2, '并发新建 Token 不得丢失');
  assert.ok(disk.panel.tokens.find((t) => t.id === 'ops-token').revokedAt, '已吊销 Token 必须保持吊销');
  assert.equal(disk.panel.theme, 'aurora');
  assert.equal(disk.apps.some((a) => a.prefix === 'imp1'), true);

  // 并发冲突：预检期间另一个同前缀应用已写入 → 锁内重跑 assertImportConflicts → 400 不写盘
  clearTmp();
  resetState();
  const cfg2 = baseConfig();
  cfg2.apps = [makeApp('existing', 'existing', { luckyEnabled: false, esaEnabled: false })];
  writeCfg(cfg2);
  state.esaCertGate = deferred();
  state.esaCertGateOnce = true;
  const import2 = postJson('/api/apps/import', {
    app: {
      schema: 'edgelink-app/v1',
      name: 'Imp Two',
      prefix: 'imp2',
      target: 'http://192.168.1.52:8080',
      luckyEnabled: false,
      esaEnabled: true,
    },
    deploy: true,
  });
  assert.equal(await waitFor(() => state.esaCertCalls >= 1, 1500), true, '应进入证书预检 await');
  const during = readCfgFile();
  during.apps.push(makeApp('raced', 'imp2', { luckyEnabled: false, esaEnabled: false }));
  writeCfg(during);
  state.esaCertGate.resolve();
  const r2 = await import2;
  assert.equal(r2.status, 400, r2.text);
  assert.equal(r2.data.ok, false);
  assert.match(String(r2.data.error), /前缀|冲突|已存在/);
  const disk2 = readCfgFile();
  assert.equal(disk2.apps.filter((a) => a.prefix === 'imp2').length, 1, '冲突时不得追加重复前缀应用');
  assert.equal(disk2.apps.some((a) => a.id === 'raced'), true, '并发写入的应用不得丢失');
  assert.equal(oplog.readOperations({ action: 'app_import' }).some((op) => op.status === 'ok'), false);
});

// ============================================================
// CORE2-4：写盘前保存旧配置部署前快照 + 自动回滚恢复变更前状态
// ============================================================

test('CORE2-4 PATCH autoRollback：探测失败自动回滚恢复旧 prefix 与旧远端，快照保存变更前配置', async () => {
  constants.LIVE_CHECK_INTERVAL_MS = 5;
  constants.LIVE_CHECK_MAX_ATTEMPTS = 1;
  state.probeHandler = (target) =>
    target.hostname.includes('newp') ? jsonResponse({ error: 'upstream down' }, 503) : jsonResponse({ ok: true });
  const cfg = baseConfig({
    autoRollback: true,
    apps: [makeApp('app-a', 'oldp', { esaEnabled: true, luckyEnabled: true, target: 'http://192.168.1.10:8080' })],
  });
  writeCfg(cfg);
  state.esaCerts = certCover(['*.cdn.alanmaster.top']);

  const r = await patchJson('/api/apps/app-a', { prefix: 'newp', target: 'http://192.168.1.20:9090' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.rolledBack, true, `应触发自动回滚：${JSON.stringify(r.data.logs)}`);
  assert.ok(r.data.rollback && r.data.rollback.ok === true, '回滚结果应成功');
  assert.ok(
    (r.data.logs || []).some((entry) => entry.step === '自动回滚' && entry.status === 'ok'),
    '日志应包含自动回滚步骤',
  );

  // 快照保存的是变更前旧配置
  const preFiles = preDeploySnapshotFiles();
  assert.ok(preFiles.length >= 1, '应保存部署前自动备份快照');
  const snapCfg = snapshotConfigOf(r.data.snapshotFile || preFiles[0]);
  assert.equal(snapCfg.apps.find((a) => a.id === 'app-a').prefix, 'oldp', '部署前快照应保存旧 prefix');
  assert.equal(snapCfg.apps.find((a) => a.id === 'app-a').target, 'http://192.168.1.10:8080');

  // 磁盘恢复为旧配置
  const disk = readCfgFile().apps.find((a) => a.id === 'app-a');
  assert.equal(disk.prefix, 'oldp', '自动回滚应恢复旧 prefix');
  assert.equal(disk.target, 'http://192.168.1.10:8080', '自动回滚应恢复旧 target');
  assert.equal(r.data.config.apps.find((a) => a.id === 'app-a').prefix, 'oldp', '响应 config 应反映回滚后的配置');
  // 远端最后写入为旧域名
  const lastPut = state.rulePuts.at(-1);
  assert.ok(lastPut && JSON.stringify(lastPut).includes('oldp.nas.alanmaster.top'), 'Lucky 规则应恢复旧域名');
});

test('CORE2-4 PATCH 快照保存失败：不阻断部署，响应带 warning；autoRollback 失败时明确报告缺快照', async () => {
  constants.LIVE_CHECK_INTERVAL_MS = 5;
  constants.LIVE_CHECK_MAX_ATTEMPTS = 1;
  state.probeHandler = (target) =>
    target.hostname.includes('newp') ? jsonResponse({ error: 'upstream down' }, 503) : jsonResponse({ ok: true });
  const cfg = baseConfig({
    autoRollback: true,
    apps: [makeApp('app-a', 'oldp', { esaEnabled: true, luckyEnabled: true })],
  });
  writeCfg(cfg);
  blockSnapshotsDir();
  try {
    const r = await patchJson('/api/apps/app-a', { prefix: 'newp' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.ok, true);
    assert.match(String(r.data.warning || ''), /快照/);
    assert.ok(
      (r.data.logs || []).some((entry) => entry.step === '配置快照' && entry.status === 'warn'),
      '日志应包含快照警告',
    );
    assert.equal(r.data.rolledBack, false, '无快照时回滚失败');
    assert.match(String(r.data.rollback?.error || ''), /快照/);
    assert.equal(readCfgFile().apps.find((a) => a.id === 'app-a').prefix, 'newp', '快照失败不得阻断配置写入');
  } finally {
    fs.rmSync(SNAPSHOT_DIR, { recursive: true, force: true });
  }
});

test('CORE2-4 batch-patch autoRollback：整批保存一份旧配置快照，失败回滚恢复旧开关', async () => {
  constants.LIVE_CHECK_INTERVAL_MS = 5;
  constants.LIVE_CHECK_MAX_ATTEMPTS = 1;
  state.probeHandler = () => jsonResponse({ error: 'upstream down' }, 503);
  const cfg = baseConfig({
    autoRollback: true,
    apps: [
      makeApp('bp-1', 'bp1', { esaEnabled: false, luckyEnabled: false }),
      makeApp('bp-2', 'bp2', { esaEnabled: false, luckyEnabled: false }),
    ],
  });
  writeCfg(cfg);

  const r = await postJson('/api/apps/batch-patch', {
    appIds: ['bp-1', 'bp-2'],
    patch: { esaEnabled: true },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  const preFiles = preDeploySnapshotFiles();
  assert.equal(preFiles.length, 1, `整批应只保存一份部署前快照：${JSON.stringify(preFiles)}`);
  const snapCfg = snapshotConfigOf(preFiles[0]);
  assert.equal(snapCfg.apps.find((a) => a.id === 'bp-1').esaEnabled, false, '快照应保存变更前开关');
  assert.equal(snapCfg.apps.find((a) => a.id === 'bp-2').esaEnabled, false);

  const disk = readCfgFile();
  assert.equal(disk.apps.find((a) => a.id === 'bp-1').esaEnabled, false, '自动回滚应恢复旧开关');
  assert.equal(disk.apps.find((a) => a.id === 'bp-2').esaEnabled, false, '自动回滚应恢复旧开关');
  assert.equal(r.data.rolledBack, true, `批量失败应触发自动回滚：${JSON.stringify(r.data)}`);
  assert.equal(r.data.config.apps.find((a) => a.id === 'bp-1').esaEnabled, false);
});

test('CORE2-4 模板导入 deploy:true autoRollback：失败回滚移除新应用并恢复旧配置', async () => {
  constants.LIVE_CHECK_INTERVAL_MS = 5;
  constants.LIVE_CHECK_MAX_ATTEMPTS = 1;
  state.probeHandler = () => jsonResponse({ error: 'upstream down' }, 503);
  const cfg = baseConfig({
    autoRollback: true,
    apps: [makeApp('existing', 'existing', { esaEnabled: false, luckyEnabled: false })],
  });
  writeCfg(cfg);

  const r = await postJson('/api/apps/import', {
    app: {
      schema: 'edgelink-app/v1',
      name: 'Rollback Imp',
      prefix: 'rbimp',
      target: 'http://192.168.1.53:8080',
      luckyEnabled: true,
      esaEnabled: true,
    },
    deploy: true,
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.rolledBack, true, `导入部署失败应自动回滚：${JSON.stringify(r.data.logs)}`);
  const preFiles = preDeploySnapshotFiles();
  assert.ok(preFiles.length >= 1, '导入写盘前应保存部署前快照');
  const snapCfg = snapshotConfigOf(preFiles[0]);
  assert.equal(snapCfg.apps.some((a) => a.prefix === 'rbimp'), false, '快照应为追加前的旧配置');
  const disk = readCfgFile();
  assert.equal(disk.apps.some((a) => a.prefix === 'rbimp'), false, '自动回滚后新应用应被移除');
  assert.equal(disk.apps.some((a) => a.id === 'existing'), true);
  assert.equal(r.data.config.apps.some((a) => a.prefix === 'rbimp'), false, '响应 config 应为回滚后的配置');
});

// ============================================================
// FE-3：/api/app/precheck 支持 appId / 真实主机匹配
// ============================================================

test('FE-3 precheck appId：legacy/customDomain 应用按真实主机检查证书，不拼接双后缀', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    makeApp('legacy-1', '', {
      name: 'Legacy',
      externalDomain: 'legacy.cdn.alanmaster.top',
      originDomain: 'legacy.nas.alanmaster.top',
      esaEnabled: true,
    }),
    makeApp('custom-1', '', {
      name: 'Custom',
      customDomain: 'custom.example.com',
      esaEnabled: true,
    }),
  ];
  writeCfg(cfg);
  state.esaCerts = [
    {
      id: 'cert-legacy',
      commonName: 'legacy.cdn.alanmaster.top',
      sans: ['legacy.cdn.alanmaster.top'],
      notAfter: new Date(Date.now() + 90 * DAY).toISOString(),
    },
    {
      id: 'cert-custom',
      commonName: 'custom.example.com',
      sans: ['custom.example.com'],
      notAfter: new Date(Date.now() + 90 * DAY).toISOString(),
    },
  ];
  state.tasks = [
    {
      TaskKey: 'T_AAAA',
      DNS: { Name: 'alidns' },
      Records: [nestedRecord('AAAA', 'legacy.nas')],
    },
  ];
  state.ssl = [luckySslCert(new Date(Date.now() + 90 * DAY).toISOString(), '*.nas.alanmaster.top')];

  const rLegacy = await http('/api/app/precheck?appId=legacy-1');
  assert.equal(rLegacy.status, 200, rLegacy.text);
  assert.equal(rLegacy.data.ok, true);
  assert.equal(rLegacy.data.precheck.esaSsl.ok, true, `legacy 应用应按真实主机通过：${rLegacy.text}`);
  assert.equal(rLegacy.data.precheck.luckySsl.ok, true, `legacy 应匹配 originDomain 证书：${rLegacy.text}`);
  assert.equal(rLegacy.data.precheck.ready, true);
  assert.equal(rLegacy.text.includes('legacy.cdn.alanmaster.top.cdn.alanmaster.top'), false, '不得双后缀');
  assert.equal(typeof rLegacy.data.precheck.prefix, 'string');
  assert.equal(typeof rLegacy.data.precheck.rootDomain, 'string');

  const rCustom = await http('/api/app/precheck?appId=custom-1');
  assert.equal(rCustom.status, 200, rCustom.text);
  assert.equal(rCustom.data.precheck.esaSsl.ok, true, `customDomain 应用应按 customDomain 检查：${rCustom.text}`);
  assert.equal(rCustom.data.precheck.ready, true, `customDomain 应用应就绪：${rCustom.text}`);
  assert.equal(rCustom.text.includes('custom.example.com.cdn.alanmaster.top'), false, '不得双后缀');

  // appId 不存在 → 中文 404/400
  const missing = await http('/api/app/precheck?appId=ghost-app');
  assert.ok([400, 404].includes(missing.status), `不存在 appId 应返回 400/404：${missing.status} ${missing.text}`);
  assert.equal(missing.data.ok, false);
  assert.match(String(missing.data.error), /找不到应用|应用不存在/);
});

test('FE-3 precheck prefix 兼容：单级前缀旧行为不变；完整域名未匹配报中文错误不拼双后缀；可按真实主机匹配应用', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    makeApp('app-1', 'appone', { esaEnabled: true }),
    makeApp('legacy-1', '', {
      name: 'Legacy',
      externalDomain: 'legacy.cdn.alanmaster.top',
      originDomain: 'legacy.nas.alanmaster.top',
      esaEnabled: true,
    }),
  ];
  writeCfg(cfg);
  state.esaCerts = [
    {
      id: 'cert-cdn',
      commonName: '*.cdn.alanmaster.top',
      sans: ['*.cdn.alanmaster.top'],
      notAfter: new Date(Date.now() + 90 * DAY).toISOString(),
    },
  ];
  state.tasks = [
    {
      TaskKey: 'T_AAAA',
      DNS: { Name: 'alidns' },
      Records: [nestedRecord('AAAA', 'appone.nas')],
    },
  ];
  state.ssl = [luckySslCert(new Date(Date.now() + 90 * DAY).toISOString(), '*.nas.alanmaster.top')];

  // 旧单级 prefix 调用：响应结构与结果兼容
  const r = await http('/api/app/precheck?prefix=appone');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.precheck.prefix, 'appone');
  assert.equal(r.data.precheck.esaSsl.ok, true);
  assert.equal(r.data.precheck.ready, true);

  // 完整域名命中 legacy 应用真实主机 → 按真实主机检查，不双后缀
  const byHost = await http('/api/app/precheck?prefix=legacy.cdn.alanmaster.top');
  assert.equal(byHost.status, 200, byHost.text);
  assert.equal(byHost.data.precheck.esaSsl.ok, true, byHost.text);
  assert.equal(byHost.text.includes('legacy.cdn.alanmaster.top.cdn.alanmaster.top'), false);

  // 完整域名未匹配任何应用 → 400/404 中文错误，绝不回退 `${prefix}.cdn.${root}`
  const unmatched = await http('/api/app/precheck?prefix=unknown.example.com');
  assert.ok([400, 404].includes(unmatched.status), `未匹配完整域名应报错：${unmatched.status} ${unmatched.text}`);
  assert.equal(unmatched.data.ok, false);
  assert.match(String(unmatched.data.error), /未找到|找不到|前缀|域名/);
  assert.equal(unmatched.text.includes('unknown.example.com.cdn.alanmaster.top'), false, '不得双后缀');

  // 单级前缀未匹配应用 → 保持旧回退 `${prefix}.cdn.${root}`
  const single = await http('/api/app/precheck?prefix=ghost');
  assert.equal(single.status, 200, single.text);
  assert.equal(single.data.precheck.esaSsl.ok, true, '单级前缀回退 *.cdn 覆盖应通过');
});

// ============================================================
// FE-5：PATCH prefix 宽松兼容 legacy / 历史带点 prefix
// ============================================================

test('FE-5 PATCH legacy 应用：仅改名或空前缀提交 200 保留 legacy 字段；历史带点 prefix 未变更 200；普通应用仍严格 400', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    makeApp('legacy-1', '', {
      name: 'Legacy',
      externalDomain: 'legacy.cdn.alanmaster.top',
      originDomain: 'legacy.nas.alanmaster.top',
      originHostHeader: 'legacy.cdn.alanmaster.top',
      luckyEnabled: false,
      esaEnabled: false,
    }),
    makeApp('dotted-1', 'dotted.cdn.alanmaster.top', {
      name: 'Dotted',
      luckyEnabled: false,
      esaEnabled: false,
    }),
    makeApp('normal-1', 'a1', { name: 'Normal', luckyEnabled: false, esaEnabled: false }),
  ];
  writeCfg(cfg);

  // 仅改名称（legacy 无 prefix）
  let r = await patchJson('/api/apps/legacy-1', { name: 'Legacy 改名' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  let disk = readCfgFile().apps.find((a) => a.id === 'legacy-1');
  assert.equal(disk.name, 'Legacy 改名');
  assert.equal(disk.prefix, '');
  assert.equal(disk.externalDomain, 'legacy.cdn.alanmaster.top', '仅改名不得删除 legacy 字段');
  assert.equal(disk.originDomain, 'legacy.nas.alanmaster.top');
  assert.equal(disk.originHostHeader, 'legacy.cdn.alanmaster.top');

  // 显式提交空 prefix（前端迁移场景）
  r = await patchJson('/api/apps/legacy-1', { prefix: '', name: 'Legacy 二次改名', customDomain: 'legacy.cdn.alanmaster.top' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  disk = readCfgFile().apps.find((a) => a.id === 'legacy-1');
  assert.equal(disk.prefix, '');
  assert.equal(disk.customDomain, 'legacy.cdn.alanmaster.top');
  assert.equal('externalDomain' in disk, false, '迁移到 customDomain 后应删除 legacy 字段');
  assert.equal('originDomain' in disk, false);
  assert.equal('originHostHeader' in disk, false);

  // 历史带点 prefix 未变更：仅改名称 200
  r = await patchJson('/api/apps/dotted-1', { prefix: 'dotted.cdn.alanmaster.top', name: 'Dotted 改名' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  disk = readCfgFile().apps.find((a) => a.id === 'dotted-1');
  assert.equal(disk.prefix, 'dotted.cdn.alanmaster.top');
  assert.equal(disk.name, 'Dotted 改名');

  // 普通应用：空前缀/非法/带点新前缀仍严格 400
  const beforeApps = readCfgFile().apps;
  for (const bad of ['', '   ', 'a.b', 'bad prefix', '*.wild']) {
    r = await patchJson('/api/apps/normal-1', { prefix: bad });
    assert.equal(r.status, 400, `普通应用非法 prefix ${JSON.stringify(bad)} 应 400：${r.text}`);
    assert.match(String(r.data.error), /前缀|格式/);
  }
  assert.deepEqual(readCfgFile().apps, beforeApps, '非法 prefix 不得写盘');

  // 历史带点 prefix 改成另一个带点前缀仍严格 400
  r = await patchJson('/api/apps/dotted-1', { prefix: 'other.cdn.alanmaster.top' });
  assert.equal(r.status, 400, r.text);
  assert.match(String(r.data.error), /前缀|格式/);
});

// ============================================================
// FE-4：legacy 字段删除、preview 一致与真实旧 host 清理
// ============================================================

test('FE-4 PATCH legacy 混合应用改 prefix：删除 legacy 字段，preview.after 与真实结果一致，清理真实旧 host', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    makeApp('mixed-1', 'blog', {
      name: 'Mixed',
      externalDomain: 'blog.example.com',
      originDomain: 'home.example.com',
      originHostHeader: 'blog.example.com',
      luckyEnabled: true,
      esaEnabled: false,
    }),
  ];
  writeCfg(cfg);
  state.esaRecords = [
    {
      recordId: 'esa-blog',
      recordName: 'blog.example.com',
      recordType: 'CNAME',
      data: { value: 'home.example.com' },
      recordCname: 'blog.example.com.mock-cname.test',
    },
  ];
  state.tasks = [
    { TaskKey: 'T_CNAME', DNS: { Name: 'alidns' }, Records: [] },
    { TaskKey: 'T_AAAA', DNS: { Name: 'alidns' }, Records: [] },
  ];
  state.taskDetailByKey = {
    T_CNAME: { TaskKey: 'T_CNAME', Records: [] },
    T_AAAA: {
      TaskKey: 'T_AAAA',
      Records: [
        nestedRecord('AAAA', 'home.example.com', { ipv6Address: '{ipv6Addr}' }),
        nestedRecord('AAAA', 'blog.nas', { ipv6Address: '{ipv6Addr}' }),
      ],
    },
  };
  state.tasks[1].Records = state.taskDetailByKey.T_AAAA.Records;

  // preview：after 已删除 legacy 字段；清理目标为真实旧 host / originDomain
  const pre = await http('/api/apps/mixed-1?preview=1', { method: 'PATCH', body: { prefix: 'docs' } });
  assert.equal(pre.status, 200, pre.text);
  assert.equal(pre.data.preview, true);
  assert.equal(pre.data.plan.after.prefix, 'docs');
  assert.equal('externalDomain' in pre.data.plan.after, false, 'preview.after 应反映删除 externalDomain');
  assert.equal('originDomain' in pre.data.plan.after, false, 'preview.after 应反映删除 originDomain');
  assert.equal('originHostHeader' in pre.data.plan.after, false, 'preview.after 应反映删除 originHostHeader');
  assert.equal(pre.data.plan.oldHost, 'blog.example.com', 'oldHost 应为真实旧 host');
  assert.equal(pre.data.plan.newHost, 'docs.cdn.alanmaster.top');
  assert.equal(pre.data.plan.willDeleteOldCdn, true, '应预告删除旧 ESA 域名');
  const previewTargets = pre.data.plan.willDeleteOldDdnsTargets;
  assert.ok(
    previewTargets.some((t) => t.type === 'CNAME' && t.sub === 'blog.example.com'),
    `CNAME 目标应为真实旧 externalDomain：${JSON.stringify(previewTargets)}`,
  );
  assert.ok(
    previewTargets.some((t) => t.type === 'AAAA' && t.sub === 'home.example.com'),
    `AAAA 目标应为真实旧 originDomain：${JSON.stringify(previewTargets)}`,
  );
  assert.equal(
    previewTargets.some((t) => t.type === 'CNAME' && t.sub === 'blog.cdn'),
    false,
    '不得用 prefix 派生的错误 CNAME 目标',
  );
  assert.equal(state.ddnsPuts.length, 0, 'preview 不应改写 DDNS');

  // 真实 PATCH
  const r = await patchJson('/api/apps/mixed-1', { prefix: 'docs' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  const disk = readCfgFile().apps.find((a) => a.id === 'mixed-1');
  assert.equal(disk.prefix, 'docs');
  assert.equal('externalDomain' in disk, false, '真实 PATCH 应删除 externalDomain');
  assert.equal('originDomain' in disk, false, '真实 PATCH 应删除 originDomain');
  assert.equal('originHostHeader' in disk, false, '真实 PATCH 应删除 originHostHeader');
  const respApp = r.data.config.apps.find((a) => a.id === 'mixed-1');
  assert.equal('externalDomain' in respApp, false, '响应 config 应反映删除');
  assert.deepEqual(
    { prefix: respApp.prefix, customDomain: respApp.customDomain, pathPrefix: respApp.pathPrefix },
    { prefix: 'docs', customDomain: '', pathPrefix: '' },
    '响应 config 与 preview.after 关键字段一致',
  );

  // 清理真实旧 ESA 域名（blog.example.com）
  const esaDelete = state.esaCalls.find((c) => c.method === 'deleteRecord');
  assert.ok(esaDelete, '应调用 ESA deleteRecord 删除旧加速域名');
  assert.equal(state.esaRecords.some((rec) => rec.recordName === 'blog.example.com'), false, '旧 ESA 记录应被删除');

  // 清理真实旧 DDNS 记录：CNAME blog.example.com 与 AAAA home.example.com；不得误删 prefix 派生 blog.nas
  const ddnsLog = r.data.logs.find((l) => l.step === 'DDNS 旧记录');
  assert.ok(ddnsLog, `应记录 DDNS 旧记录清理：${JSON.stringify(r.data.logs)}`);
  assert.match(String(ddnsLog.detail), /blog\.example\.com \(CNAME\)/);
  assert.match(String(ddnsLog.detail), /home\.example\.com \(AAAA\)/);
  assert.equal(String(ddnsLog.detail).includes('blog.nas'), false, '不得清理错误 prefix 派生记录');
  const aaaaSubs = state.taskDetailByKey.T_AAAA.Records.map((x) => x.SyncRecordData?.SubDomainName || '');
  assert.equal(aaaaSubs.includes('home.example.com'), false, '真实旧 originDomain AAAA 应被清理');
  assert.equal(aaaaSubs.includes('blog.nas'), true, '非旧 originDomain 的 prefix 派生记录不应被误删');

  // 新域名生效：Lucky 托管子规则改用 docs.nas，ESA 不因 esaEnabled=false 创建
  const lastPut = state.rulePuts.at(-1);
  const managed = (lastPut?.ProxyList || []).find((p) => p.Key === managedKey('mixed-1'));
  assert.ok(managed, '应写入 Lucky 托管子规则');
  assert.deepEqual(managed.Domains, ['docs.nas.alanmaster.top'], '新域名应为 docs.nas 派生');
  assert.equal(JSON.stringify(managed).includes('blog.example.com'), false, '旧 legacy host 不应残留');
});

test('FE-4 PATCH legacy 应用迁移到 customDomain：删除 legacy 字段并新域名生效；仅改名保留 legacy 字段', async () => {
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
    makeApp('legacy-2', '', {
      name: 'Legacy Two',
      externalDomain: 'legacy2.cdn.alanmaster.top',
      originDomain: 'legacy2.nas.alanmaster.top',
      luckyEnabled: false,
      esaEnabled: false,
    }),
  ];
  writeCfg(cfg);

  // 仅改名：legacy 字段保留
  let r = await patchJson('/api/apps/legacy-2', { name: 'Legacy Two Renamed' });
  assert.equal(r.status, 200, r.text);
  let disk = readCfgFile().apps.find((a) => a.id === 'legacy-2');
  assert.equal(disk.name, 'Legacy Two Renamed');
  assert.equal(disk.externalDomain, 'legacy2.cdn.alanmaster.top');
  assert.equal(disk.originDomain, 'legacy2.nas.alanmaster.top');

  // 迁移到 customDomain：删除 legacy 字段，新域名生效
  const pre = await http('/api/apps/legacy-1?preview=1', {
    method: 'PATCH',
    body: { prefix: '', customDomain: 'legacy.cdn.alanmaster.top', name: 'Legacy 改名' },
  });
  assert.equal(pre.status, 200, pre.text);
  assert.equal(pre.data.plan.after.customDomain, 'legacy.cdn.alanmaster.top');
  assert.equal('externalDomain' in pre.data.plan.after, false, 'preview.after 应删除 externalDomain');
  assert.equal('originDomain' in pre.data.plan.after, false, 'preview.after 应删除 originDomain');

  r = await patchJson('/api/apps/legacy-1', {
    prefix: '',
    customDomain: 'legacy.cdn.alanmaster.top',
    name: 'Legacy 改名',
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  disk = readCfgFile().apps.find((a) => a.id === 'legacy-1');
  assert.equal(disk.customDomain, 'legacy.cdn.alanmaster.top');
  assert.equal('externalDomain' in disk, false);
  assert.equal('originDomain' in disk, false);
  assert.equal('originHostHeader' in disk, false);
  assert.equal(disk.name, 'Legacy 改名');

  // 新域名生效：Lucky 子规则使用 customDomain，回源使用默认 {prefix?}.nas 派生（无 legacy originDomain）
  const lastPut = state.rulePuts.at(-1);
  const managed = (lastPut?.ProxyList || []).find((p) => p.Key === managedKey('legacy-1'));
  assert.ok(managed, '应写入 Lucky 托管子规则');
  assert.deepEqual(managed.Domains, ['legacy.cdn.alanmaster.top'], '新域名应为 customDomain');
  assert.equal(JSON.stringify(managed).includes('legacy.nas.alanmaster.top'), false, '旧 originDomain 不应残留');
});
