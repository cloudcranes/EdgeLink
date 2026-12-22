// R2 终审复核链 A（Z1-A / Z1-B）离线回归：
// Z1-A：PATCH prefix+esaEnabled:false 触发部署失败自动回滚时，回滚不得被请求时的 opts.parts 限制，
//       应按恢复前后配置补全 parts，恢复旧 prefix 的 ESA/DDNS/Lucky；
// Z1-B：回滚远端清理失败后留下可重试 pending 状态（配置目录 deploy-rollback-pending.json），
//       重试 POST /api/deploy/rollback 空 body 选用最新快照时并入待清理目标并重试清理，成功后才清除；
//        清理失败期间不得返回 ok:true，多次失败幂等，损坏 pending 文件容错，无 apps 变动时保持早退不发远端请求。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；global.fetch mock
// （测试服务器自身请求走 realFetch）；收尾关闭 server、恢复 Module._load/fetch/env、清定时器/调度器、
// 删临时目录，不触碰仓库 data/。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-r2-fix-z1-'));
const CFG = path.join(tmpDir, 'config.json');
const SNAPSHOT_DIR = path.join(tmpDir, 'snapshots');
const PENDING_FILE = path.join(tmpDir, 'deploy-rollback-pending.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;
const origTrustProxy = process.env.EDGELINK_TRUST_PROXY;
delete process.env.EDGELINK_TRUST_PROXY;

const DAY = 86400000;
const X_HEADER = 'X-Panel-Token';
const PRE_DEPLOY_LABEL = '部署前自动备份';
const PANEL_TOKEN = 'z1-panel-token-0123456789';
const ESA_SECRET = 'z1-esa-secret-0123456789';
const LUCKY_OPEN_TOKEN = 'z1-lucky-open-token';
const GATEWAY_KEY = 'z1-gateway-rule-key';

const state = {
  rules: [],
  rulePuts: [],
  rulePosts: [],
  tasks: [],
  taskDetailByKey: {},
  ddnsPuts: [],
  esaRecords: [],
  nextEsaId: 3101,
  esaCalls: [],
  esaCerts: [],
  failEsaDelete: false,
  failRulePutsRemaining: 0,
  probeCalls: [],
  probeHandler: null,
  fetchCalls: [],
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
    if (state.failEsaDelete) throw new Error('mock ESA 删除失败');
    state.esaRecords = state.esaRecords.filter(
      (r) => String(r.recordId) !== String(request.recordId),
    );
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

const { CONFIG_PATH, defaultConfig } = configMod;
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

function clearLiveChecks() {
  for (const st of server.liveCheckState.values()) {
    if (st && st.timer) clearTimeout(st.timer);
  }
  server.liveCheckState.clear();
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
  else if (api === '/api/login') payload = { ret: 0, token: 'z1-login-token' };
  else if (api === '/api/webservice/rules' && method === 'GET') {
    payload = { ret: 0, ruleList: clone(state.rules) };
  } else if (api === '/api/webservice/rules' && method === 'POST') {
    const rule = { ...(body || {}) };
    rule.RuleKey = rule.RuleKey || `mock-rule-${state.rules.length + 1}`;
    state.rules.push(rule);
    state.rulePosts.push(body);
    payload = { ret: 0, ruleKey: rule.RuleKey };
  } else if (/^\/api\/webservice\/rule\//.test(api) && method === 'PUT') {
    if (state.failRulePutsRemaining > 0) {
      state.failRulePutsRemaining -= 1;
      return jsonResponse({ ret: 1, msg: 'mock Lucky PUT 失败' });
    }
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

function makeApp(id, prefix, overrides = {}) {
  return {
    id,
    prefix,
    name: `App ${prefix || id}`,
    target: 'http://192.168.1.10:8080',
    group: '默认',
    luckyEnabled: false,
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
  cfg.esa.siteName = 'fixz1-site';
  cfg.esa.rootDomain = 'alanmaster.top';
  cfg.gateway.ruleKey = GATEWAY_KEY;
  cfg.deploy = {
    autoRollback: opts.autoRollback === true,
    verifyTimeoutSec: opts.verifyTimeoutSec === undefined ? 5 : opts.verifyTimeoutSec,
  };
  cfg.apps = opts.apps || [
    makeApp('app-a', 'appa', { esaEnabled: true, luckyEnabled: true }),
    makeApp('app-b', 'appb', { esaEnabled: false, luckyEnabled: false }),
  ];
  cfg.panel.tokens = opts.tokens || [];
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

function readPendingFile() {
  try {
    return JSON.parse(fs.readFileSync(PENDING_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function seedEsaRecord(name, value, id) {
  state.esaRecords.push({
    recordId: id || `esa-${state.nextEsaId++}`,
    recordName: name,
    recordType: 'CNAME',
    data: { value },
    recordCname: `${name}.mock-cname.test`,
    proxied: true,
    hostPolicy: 'follow_origin_domain',
    ttl: 1,
    recordSourceType: 'Domain',
    bizName: 'web',
  });
}

function ddnsRecord(type, sub, content) {
  const field = type === 'AAAA' ? 'ipv6Address' : 'CNAMEContent';
  return {
    SyncRecordData: {
      BizName: 'web',
      DomainName: 'alanmaster.top',
      SubDomainName: sub,
      fullDomainName: `${sub}.alanmaster.top`,
      line: '',
      remark: 'seeded',
      ttl: 0,
      type,
      [field]: content,
    },
    Key: `seed-${sub}`,
    Disable: false,
  };
}

function resetState() {
  state.rules = [gatewayRule([])];
  state.rulePuts = [];
  state.rulePosts = [];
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
  state.nextEsaId = 3101;
  state.esaCalls = [];
  state.esaCerts = certCover();
  state.failEsaDelete = false;
  state.failRulePutsRemaining = 0;
  state.probeCalls = [];
  state.probeHandler = () => jsonResponse({ ok: true });
  state.fetchCalls = [];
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

function managedKey(id) {
  return `${PROXY_KEY_PREFIX}${id}`;
}

function ruleProxies() {
  const rule = state.rules.find((r) => r && r.RuleKey === GATEWAY_KEY) || state.rules[0];
  return Array.isArray(rule?.ProxyList) ? rule.ProxyList : [];
}

function ddnsRecords() {
  const out = [];
  for (const task of Object.values(state.taskDetailByKey)) {
    for (const rec of Array.isArray(task?.Records) ? task.Records : []) out.push(rec);
  }
  return out;
}

function ddnsSubs() {
  return ddnsRecords()
    .map((rec) => {
      const sd = rec && typeof rec.SyncRecordData === 'object' && rec.SyncRecordData ? rec.SyncRecordData : rec || {};
      return `${String(sd.type || sd.Type || '').toUpperCase()}:${String(sd.SubDomainName || sd.SubDomain || '').toLowerCase()}`;
    })
    .filter((x) => !x.startsWith(':'));
}

function esaNames() {
  return state.esaRecords.map((r) => String(r.recordName));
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
  constants.LIVE_CHECK_INTERVAL_MS = 5;
  constants.LIVE_CHECK_MAX_ATTEMPTS = 1;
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
  assert.equal(path.dirname(PENDING_FILE), path.dirname(CONFIG_PATH), '待清理状态文件必须位于配置目录');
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
// Z1-A：PATCH prefix + esaEnabled:false，首个 Lucky PUT 失败自动回滚
// ============================================================

test('Z1-A PATCH prefix+禁用 ESA，Lucky PUT 失败自动回滚后旧 prefix 的 ESA/DDNS/Lucky 均恢复', async () => {
  state.failRulePutsRemaining = 1;
  const cfg = baseConfig({
    autoRollback: true,
    apps: [
      makeApp('app-a', 'oldpfx', {
        esaEnabled: true,
        luckyEnabled: true,
        target: 'http://192.168.1.10:8080',
      }),
    ],
  });
  writeCfg(cfg);
  // 预置旧 prefix 的 ESA 与 DDNS 记录：PATCH 会在部署前独立清理它们，回滚必须重建
  seedEsaRecord('oldpfx.cdn.alanmaster.top', 'oldpfx.nas.alanmaster.top', 'esa-old');
  state.taskDetailByKey.T_CNAME.Records = [
    ddnsRecord('CNAME', 'oldpfx.cdn', 'oldpfx.cdn.mock-cname.test'),
  ];
  state.taskDetailByKey.T_AAAA.Records = [
    ddnsRecord('AAAA', 'oldpfx.nas', '2001:db8::10'),
  ];
  state.tasks[0].Records = clone(state.taskDetailByKey.T_CNAME.Records);
  state.tasks[1].Records = clone(state.taskDetailByKey.T_AAAA.Records);

  const r = await patchJson('/api/apps/app-a', { prefix: 'newpfx', esaEnabled: false });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.rolledBack, true, `应自动回滚成功：${JSON.stringify(r.data.logs)}`);
  assert.ok(r.data.rollback && r.data.rollback.ok === true, `rollback.ok 应为 true：${JSON.stringify(r.data.rollback)}`);

  const rollbackLogs = Array.isArray(r.data.rollback.logs) ? r.data.rollback.logs : [];
  assert.ok(
    rollbackLogs.some((l) => l && l.status === 'ok' && String(l.step || '').includes('ESA')),
    `回滚日志应包含 ESA 恢复步骤：${JSON.stringify(rollbackLogs)}`,
  );

  // 磁盘恢复旧配置
  const disk = readCfgFile().apps.find((a) => a.id === 'app-a');
  assert.equal(disk.prefix, 'oldpfx');
  assert.equal(disk.esaEnabled, true);
  assert.equal(disk.luckyEnabled, true);
  assert.equal(disk.target, 'http://192.168.1.10:8080');

  // 旧 prefix 的 ESA / DDNS / Lucky 启用均恢复，新 prefix 不残留
  assert.ok(
    esaNames().includes('oldpfx.cdn.alanmaster.top'),
    `旧 prefix ESA 记录应恢复：${JSON.stringify(esaNames())}`,
  );
  assert.equal(
    esaNames().some((n) => n.startsWith('newpfx.')),
    false,
    `新 prefix ESA 记录不得残留：${JSON.stringify(esaNames())}`,
  );
  const subs = ddnsSubs();
  assert.ok(subs.includes('CNAME:oldpfx.cdn'), `旧 prefix DDNS CNAME 应恢复：${JSON.stringify(subs)}`);
  assert.ok(subs.includes('AAAA:oldpfx.nas'), `旧 prefix DDNS AAAA 应恢复：${JSON.stringify(subs)}`);
  assert.equal(subs.some((s) => s.includes('newpfx')), false, `新 prefix DDNS 不得残留：${JSON.stringify(subs)}`);
  const managed = ruleProxies().filter((p) => p && p.Key === managedKey('app-a'));
  assert.ok(
    managed.some((p) => p.Enable !== false && JSON.stringify(p.Domains || []).includes('oldpfx')),
    `Lucky 旧 prefix 子规则应启用：${JSON.stringify(ruleProxies())}`,
  );
  assert.equal(
    ruleProxies().some((p) => JSON.stringify(p?.Domains || []).includes('newpfx')),
    false,
    `Lucky 不得残留新 prefix：${JSON.stringify(ruleProxies())}`,
  );
});

// ============================================================
// Z1-B：清理失败留下 pending，重试回滚删除残留 ESA 并清除 pending
// ============================================================

test('Z1-B 模板导入 deploy 回滚清理失败：pending 持久化；重试失败幂等；恢复后重试清残留 ESA 并清除 pending', async () => {
  state.probeHandler = (target) =>
    target.hostname.includes('rbretry') ? jsonResponse({ error: 'upstream down' }, 503) : jsonResponse({ ok: true });
  state.failEsaDelete = true;
  const cfg = baseConfig({
    autoRollback: true,
    apps: [makeApp('existing', 'existing', { esaEnabled: false, luckyEnabled: false })],
  });
  writeCfg(cfg);

  const imported = await postJson('/api/apps/import', {
    app: {
      schema: 'edgelink-app/v1',
      name: 'Rollback Retry Import',
      prefix: 'rbretry',
      target: 'http://192.168.1.53:8080',
      luckyEnabled: true,
      esaEnabled: true,
    },
    deploy: true,
  });
  assert.equal(imported.status, 200, imported.text);
  assert.equal(imported.data.ok, true);
  assert.equal(imported.data.rolledBack, false, `清理失败不得报告回滚成功：${JSON.stringify(imported.data.rollback)}`);
  assert.equal(imported.data.rollback.ok, false);
  assert.match(String(imported.data.rollback.error || ''), /清理|失败/);

  // 磁盘仅剩旧应用；远端 ESA 残留
  const diskAfterFail = readCfgFile();
  assert.equal(diskAfterFail.apps.some((a) => a.id === 'existing'), true, '原有应用应保留');
  assert.equal(diskAfterFail.apps.some((a) => String(a.prefix || '').includes('rbretry')), false, '新应用应已移除');
  assert.ok(
    esaNames().includes('rbretry.cdn.alanmaster.top'),
    `清理失败时远端 ESA 应残留：${JSON.stringify(esaNames())}`,
  );

  // pending 状态文件已持久化在配置目录
  const pending1 = readPendingFile();
  assert.ok(pending1 && typeof pending1 === 'object', '清理失败后应留下待清理状态文件');
  assert.ok(
    Array.isArray(pending1.esaDomains) && pending1.esaDomains.includes('rbretry.cdn.alanmaster.top'),
    `pending 应记录残留 ESA 域名：${JSON.stringify(pending1)}`,
  );
  assert.ok(
    Array.isArray(pending1.ddnsTargets) && pending1.ddnsTargets.some((t) => String(t.type).toUpperCase() === 'AAAA'),
    `pending 应记录 DDNS 清理目标：${JSON.stringify(pending1)}`,
  );
  assert.ok(Array.isArray(pending1.beforeApps) && pending1.beforeApps.length >= 1);

  // 多次失败幂等：仍无删除能力时重试回滚，500 且不得返回 ok:true，pending 保留且不重复
  if (fs.existsSync(SNAPSHOT_DIR)) {
    const preSnaps = fs
      .readdirSync(SNAPSHOT_DIR)
      .filter((n) => n.startsWith('snapshot-') && n.endsWith('.json'));
    assert.ok(preSnaps.length >= 1, '应存在部署前快照用于重试');
  }
  const retryFail = await postJson('/api/deploy/rollback', {});
  assert.equal(retryFail.status, 500, retryFail.text);
  assert.equal(retryFail.data.ok, false, '存在未完成清理时重试失败不得返回 ok:true');
  assert.match(String(retryFail.data.error || ''), /清理|失败/);
  assert.ok(esaNames().includes('rbretry.cdn.alanmaster.top'), '删除能力仍失效时 ESA 仍残留');
  const pending2 = readPendingFile();
  assert.ok(pending2 && typeof pending2 === 'object', '再次失败后 pending 仍应保留');
  assert.equal(
    pending2.esaDomains.filter((d) => d === 'rbretry.cdn.alanmaster.top').length,
    1,
    '多次失败 pending ESA 目标不得重复',
  );
  const ddnsKeys2 = pending2.ddnsTargets.map(
    (t) => `${String(t.type).toUpperCase()}:${String(t.sub).toLowerCase()}`,
  );
  assert.equal(new Set(ddnsKeys2).size, ddnsKeys2.length, '多次失败 pending DDNS 目标不得重复');

  // 恢复 ESA 删除能力后重试回滚（空 body 选最新快照）
  state.failEsaDelete = false;
  const retryOk = await postJson('/api/deploy/rollback', {});
  assert.equal(retryOk.status, 200, retryOk.text);
  assert.equal(retryOk.data.ok, true, retryOk.text);
  assert.equal(retryOk.data.error, undefined, '成功回滚不应带 error');
  assert.equal(
    esaNames().some((n) => n.includes('rbretry')),
    false,
    `重试回滚后 ESA 残留应被删除：${JSON.stringify(esaNames())}`,
  );
  assert.equal(fs.existsSync(PENDING_FILE), false, '清理成功后应清除 pending 状态文件');
  assert.equal(readPendingFile(), null);

  // 再次回滚（无 pending）仍正常成功，不因残留状态阻塞
  const again = await postJson('/api/deploy/rollback', {});
  assert.equal(again.status, 200, again.text);
  assert.equal(again.data.ok, true, again.text);
  assert.equal(fs.existsSync(PENDING_FILE), false, '无 pending 正常回滚不应生成状态文件');

  // 正常部署仍正常
  const patched = await patchJson('/api/apps/existing', { esaEnabled: true, luckyEnabled: true });
  assert.equal(patched.status, 200, patched.text);
  assert.equal(patched.data.ok, true);
  assert.notEqual(patched.data.rolledBack, true, 'pending 清除后正常部署不应误触发回滚');
  assert.ok(
    esaNames().includes('existing.cdn.alanmaster.top'),
    `正常部署应创建 ESA 记录：${JSON.stringify(esaNames())}`,
  );
});

// ============================================================
// Z1-B 补充：损坏 pending 文件容错；无 apps 变动且无差异时早退不发远端请求
// ============================================================

test('Z1 早退与容错：无 apps 变动且无差异时回滚早退不发远端请求；损坏 pending 文件不阻断正常回滚', async () => {
  // 1) 无 apps 且恢复前后无差异：手动回滚早退，不发起任何 Lucky/ESA/DDNS 远端请求
  const emptyCfg = baseConfig({ autoRollback: false, apps: [] });
  writeCfg(emptyCfg);
  fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });
  const snapName = 'snapshot-20260101T000000-z1z1z1.json';
  fs.writeFileSync(
    path.join(SNAPSHOT_DIR, snapName),
    JSON.stringify({
      label: PRE_DEPLOY_LABEL,
      time: '2026-01-01T00:00:00.000Z',
      config: emptyCfg,
    }),
    'utf8',
  );
  const fetchBefore = state.fetchCalls.length;
  const esaBefore = state.esaCalls.length;
  const early = await postJson('/api/deploy/rollback', {});
  assert.equal(early.status, 200, early.text);
  assert.equal(early.data.ok, true);
  assert.equal(state.fetchCalls.length, fetchBefore, `早退不应发起远端 Lucky/DDNS 请求：${JSON.stringify(state.fetchCalls.slice(fetchBefore))}`);
  assert.equal(state.esaCalls.length, esaBefore, '早退不应发起远端 ESA 请求');
  assert.equal(fs.existsSync(PENDING_FILE), false, '无 pending 早退不应生成状态文件');

  // 2) 损坏的 pending 文件不得阻断正常回滚
  clearTmp();
  resetState();
  const cfg = baseConfig({
    autoRollback: false,
    apps: [makeApp('app-a', 'oldp', { esaEnabled: false, luckyEnabled: true })],
  });
  writeCfg(cfg);
  fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });
  const preSnap = 'snapshot-20260101T000100-z1z1z2.json';
  fs.writeFileSync(
    path.join(SNAPSHOT_DIR, preSnap),
    JSON.stringify({
      label: PRE_DEPLOY_LABEL,
      time: '2026-01-01T00:01:00.000Z',
      config: cfg,
    }),
    'utf8',
  );
  fs.writeFileSync(PENDING_FILE, '{ this is not valid json', 'utf8');

  const rb = await postJson('/api/deploy/rollback', {});
  assert.equal(rb.status, 200, rb.text);
  assert.equal(rb.data.ok, true, rb.text);
  assert.equal(readCfgFile().apps.find((a) => a.id === 'app-a').prefix, 'oldp');
  assert.ok(
    ruleProxies().some((p) => p && p.Key === managedKey('app-a')),
    '正常回滚应同步 Lucky 规则',
  );
});
