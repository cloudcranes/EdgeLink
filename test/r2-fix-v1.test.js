// R2 收尾复核 V1（W1-B-FALLBACK-PLAN）离线回归：
// W1-B-FALLBACK-PLAN：恢复快照包含既有应用（deployIds 非空）且缺少 Lucky 凭据时，
// 回滚的远端操作（预演/重同步/DDNS 清理/Lucky 全量同步）统一使用 current 或 pending 的
// Lucky 凭据兜底，写盘仍保持快照 restored 语义；首轮失败保留 pending，用户补齐凭据后重试成功。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；global.fetch mock
// （测试服务器自身请求走 realFetch）；收尾关闭 server、恢复 Module._load/fetch/env、清定时器/调度器、
// 删临时目录，不触碰仓库 data/。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-r2-fix-v1-'));
const CFG = path.join(tmpDir, 'config.json');
const SNAPSHOT_DIR = path.join(tmpDir, 'snapshots');
const PENDING_FILE = path.join(tmpDir, 'deploy-rollback-pending.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;
const origTrustProxy = process.env.EDGELINK_TRUST_PROXY;
delete process.env.EDGELINK_TRUST_PROXY;

const DAY = 86400000;
const X_HEADER = 'X-Panel-Token';
const PRE_DEPLOY_LABEL = '部署前自动备份';
const PANEL_TOKEN = 'w1-panel-token-0123456789abcdef';
const ESA_SECRET = 'w1-esa-secret';
const LUCKY_OPEN_TOKEN = 'w1-lucky-open-token';
const GATEWAY_KEY = 'w1-gateway-rule-key';

const state = {
  rules: [],
  rulePuts: [],
  rulePosts: [],
  tasks: [],
  taskDetailByKey: {},
  ddnsPuts: [],
  esaRecords: [],
  nextEsaId: 4101,
  esaCalls: [],
  esaCerts: [],
  failEsaDelete: false,
  failEsaList: false,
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
    if (state.failEsaList) throw new Error('mock ESA listRecords 失败');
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
  else if (api === '/api/login') payload = { ret: 0, token: 'w1-fresh-token' };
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
  cfg.lucky.openToken = opts.luckyOpenToken !== undefined ? opts.luckyOpenToken : LUCKY_OPEN_TOKEN;
  cfg.lucky.account = '';
  cfg.lucky.password = '';
  cfg.lucky.ddnsTasks = { ipv6: 'T_AAAA', esa: 'T_CNAME', other: '' };
  cfg.esa.accessKeyId = 'w1-esa-ak';
  cfg.esa.accessKeySecret = ESA_SECRET;
  cfg.esa.siteId = 123;
  cfg.esa.siteName = 'fixw1-site';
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

function writePreDeploySnapshot(name, config) {
  fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(SNAPSHOT_DIR, name),
    JSON.stringify({ label: PRE_DEPLOY_LABEL, time: new Date().toISOString(), config }),
    'utf8',
  );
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
  state.nextEsaId = 4101;
  state.esaCalls = [];
  state.esaCerts = certCover();
  state.failEsaDelete = false;
  state.failEsaList = false;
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

function logsText(logs) {
  return (Array.isArray(logs) ? logs : []).map((l) => `${l?.step || ''} ${l?.detail || ''}`).join('\n');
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
// V1 W1-B-FALLBACK-PLAN：快照含既有应用但缺 Lucky 凭据时回滚远端操作使用兜底凭据
// ============================================================

function existingAppA() {
  return makeApp('app-a', 'appa', { esaEnabled: true, luckyEnabled: true });
}

function removedXddnsApp() {
  return makeApp('xddns', 'xddns', {
    esaEnabled: true,
    luckyEnabled: false,
    target: 'http://192.168.1.53:8080',
  });
}

function seedXddnsRemote() {
  seedEsaRecord('xddns.cdn.alanmaster.top', 'xddns.nas.alanmaster.top', 'esa-xddns');
  state.taskDetailByKey.T_CNAME.Records = [ddnsRecord('CNAME', 'xddns.cdn', 'xddns.cdn.mock-cname.test')];
  state.taskDetailByKey.T_AAAA.Records = [ddnsRecord('AAAA', 'xddns.nas', '2001:db8::53')];
  state.tasks[0].Records = clone(state.taskDetailByKey.T_CNAME.Records);
  state.tasks[1].Records = clone(state.taskDetailByKey.T_AAAA.Records);
}

test('V1 W1-B-FALLBACK-PLAN 快照含既有应用但缺 Lucky 凭据：手动回滚使用 current 凭据清理 xddns 并重同步 app-a', async () => {
  const existing = existingAppA();
  const removed = removedXddnsApp();
  const cfg = baseConfig({ autoRollback: false, apps: [removed, existing] });
  writeCfg(cfg);
  const snapCfg = baseConfig({ apps: [existing], luckyOpenToken: '' });
  writePreDeploySnapshot('snapshot-20260105T000000-v1a0001.json', snapCfg);
  seedXddnsRemote();

  const rb = await postJson('/api/deploy/rollback', {});
  assert.equal(rb.status, 200, rb.text);
  assert.equal(rb.data.ok, true, rb.text);
  assert.equal(rb.data.error, undefined, '成功回滚不应带 error');
  assert.equal(fs.existsSync(PENDING_FILE), false, '成功回滚应清除 pending');
  assert.equal(readPendingFile(), null);

  // 磁盘保持快照恢复语义：仅保留 app-a，且不把回滚前 Lucky 凭据写回快照配置
  const disk = readCfgFile();
  assert.deepEqual(disk.apps.map((a) => a.id), ['app-a'], '磁盘应恢复快照应用列表');
  assert.equal(disk.apps.find((a) => a.id === 'app-a').prefix, 'appa');
  assert.equal(disk.lucky.openToken, '', '写盘仍保持快照的 Lucky 凭据（不写回兜底凭据）');

  // xddns 的 ESA/DDNS 远端记录已清理；app-a 的远端记录已按快照重同步
  assert.equal(
    esaNames().some((n) => n.includes('xddns')),
    false,
    `xddns ESA 记录应被清理：${JSON.stringify(esaNames())}`,
  );
  assert.ok(
    esaNames().includes('appa.cdn.alanmaster.top'),
    `app-a ESA 记录应重同步创建：${JSON.stringify(esaNames())}`,
  );
  const subs = ddnsSubs();
  assert.equal(subs.some((s) => s.includes('xddns')), false, `xddns DDNS 记录应被清理：${JSON.stringify(subs)}`);
  assert.ok(subs.includes('CNAME:appa.cdn'), `app-a DDNS CNAME 应重同步：${JSON.stringify(subs)}`);
  assert.ok(subs.includes('AAAA:appa.nas'), `app-a DDNS AAAA 应重同步：${JSON.stringify(subs)}`);
  assert.ok(
    ruleProxies().some((p) => p && p.Key === managedKey('app-a') && p.Enable !== false),
    `app-a Lucky 子规则应重同步启用：${JSON.stringify(ruleProxies())}`,
  );
  assert.equal(
    ruleProxies().some((p) => JSON.stringify(p?.Domains || []).includes('xddns')),
    false,
    `Lucky 不应残留 xddns：${JSON.stringify(ruleProxies())}`,
  );
  assert.equal(rb.text.includes(LUCKY_OPEN_TOKEN), false, '响应不得泄露兜底使用的 Lucky 明文凭据');
  const logs = logsText(rb.data.logs);
  assert.equal(logs.includes(LUCKY_OPEN_TOKEN), false, '回滚日志不得泄露 Lucky 明文凭据');
});

test('V1 W1-B-FALLBACK-PLAN 缺凭据预演失败保留 pending；在 current 写入有效 Lucky 凭据后重试成功清理并清除 pending', async () => {
  const existing = existingAppA();
  const removed = removedXddnsApp();
  const cfg = baseConfig({ autoRollback: false, apps: [removed, existing], luckyOpenToken: '' });
  writeCfg(cfg);
  const snapCfg = baseConfig({ apps: [existing], luckyOpenToken: '' });
  writePreDeploySnapshot('snapshot-20260105T000100-v1b0001.json', snapCfg);
  seedXddnsRemote();

  const first = await postJson('/api/deploy/rollback', {});
  assert.equal(first.status, 500, first.text);
  assert.equal(first.data.ok, false);
  assert.match(String(first.data.error || ''), /预演失败/);
  assert.match(String(first.data.error || ''), /Lucky/);
  assert.equal(first.text.includes(LUCKY_OPEN_TOKEN), false, '失败响应不得泄露 Lucky 明文凭据');

  const pending1 = readPendingFile();
  assert.ok(pending1 && typeof pending1 === 'object', '预演失败后必须保留 pending');
  assert.ok(
    Array.isArray(pending1.esaDomains) && pending1.esaDomains.includes('xddns.cdn.alanmaster.top'),
    `pending 应保留 xddns ESA 待清理域名：${JSON.stringify(pending1)}`,
  );
  const pendingDdns = pending1.ddnsTargets
    .map((t) => `${String(t.type).toUpperCase()}:${String(t.sub).toLowerCase()}`)
    .sort();
  assert.deepEqual(
    pendingDdns,
    ['AAAA:xddns.nas', 'CNAME:xddns.cdn'],
    `pending 应保留 xddns DDNS 目标：${JSON.stringify(pending1)}`,
  );
  assert.equal(pending1.beforeLucky, null, '恢复前后均无凭据时 pending.beforeLucky 为 null');
  assert.ok(Array.isArray(pending1.deployIds) && pending1.deployIds.includes('app-a'));
  assert.equal(pending1.luckySync, true, 'pending 应保留 Lucky 同步意图');

  // 失败时远端记录未清理，磁盘已恢复快照配置
  assert.ok(esaNames().includes('xddns.cdn.alanmaster.top'), '失败时 xddns ESA 记录仍在');
  const subsAfterFail = ddnsSubs();
  assert.ok(subsAfterFail.includes('CNAME:xddns.cdn') && subsAfterFail.includes('AAAA:xddns.nas'));
  assert.deepEqual(readCfgFile().apps.map((a) => a.id), ['app-a'], '配置已恢复快照应用列表');

  // 在 current 配置写入有效 Lucky 凭据后重试
  const cur = readCfgFile();
  cur.lucky.openToken = LUCKY_OPEN_TOKEN;
  writeCfg(cur);

  const retry = await postJson('/api/deploy/rollback', {});
  assert.equal(retry.status, 200, retry.text);
  assert.equal(retry.data.ok, true, retry.text);
  assert.equal(retry.data.error, undefined);
  assert.equal(fs.existsSync(PENDING_FILE), false, '重试成功后应清除 pending');
  assert.equal(readPendingFile(), null);
  assert.equal(retry.text.includes(LUCKY_OPEN_TOKEN), false, '重试响应不得泄露 Lucky 明文凭据');

  assert.equal(
    esaNames().some((n) => n.includes('xddns')),
    false,
    `重试后 xddns ESA 残留应清理：${JSON.stringify(esaNames())}`,
  );
  assert.ok(esaNames().includes('appa.cdn.alanmaster.top'), `重试后 app-a ESA 应重同步：${JSON.stringify(esaNames())}`);
  const subsAfterRetry = ddnsSubs();
  assert.equal(
    subsAfterRetry.some((s) => s.includes('xddns')),
    false,
    `重试后 xddns DDNS 残留应清理：${JSON.stringify(subsAfterRetry)}`,
  );
  assert.ok(subsAfterRetry.includes('CNAME:appa.cdn'));
  assert.ok(subsAfterRetry.includes('AAAA:appa.nas'));
  assert.ok(
    ruleProxies().some((p) => p && p.Key === managedKey('app-a') && p.Enable !== false),
    `重试后 app-a Lucky 子规则应启用：${JSON.stringify(ruleProxies())}`,
  );
  assert.equal(readCfgFile().lucky.openToken, '', '重试写盘仍保持快照 Lucky 凭据语义');
});

test('V1-1 回滚兜底凭据不覆盖快照显式 ddnsTasks 映射：远端写入仍使用恢复后配置的任务', async () => {
  const existing = existingAppA();
  const changed = makeApp('app-a', 'appa', {
    esaEnabled: true,
    luckyEnabled: true,
    target: 'http://192.168.1.99:8080',
  });
  const cfg = baseConfig({ autoRollback: false, apps: [changed] });
  cfg.lucky.ddnsTasks = { ipv6: 'T_NEW_AAAA', esa: 'T_NEW_CNAME', other: '' };
  writeCfg(cfg);

  const snapCfg = baseConfig({ apps: [existing], luckyOpenToken: '' });
  snapCfg.lucky.ddnsTasks = { ipv6: 'T_OLD_AAAA', esa: 'T_OLD_CNAME', other: '' };
  writePreDeploySnapshot('snapshot-20260105T000200-v1c0001.json', snapCfg);

  state.tasks = [
    { TaskKey: 'T_OLD_CNAME', DNS: { Name: 'alidns' }, Records: [] },
    { TaskKey: 'T_OLD_AAAA', DNS: { Name: 'alidns' }, Records: [] },
    { TaskKey: 'T_NEW_CNAME', DNS: { Name: 'alidns' }, Records: [] },
    { TaskKey: 'T_NEW_AAAA', DNS: { Name: 'alidns' }, Records: [] },
  ];
  state.taskDetailByKey = {
    T_OLD_CNAME: { TaskKey: 'T_OLD_CNAME', DNS: { Name: 'alidns' }, Records: [] },
    T_OLD_AAAA: { TaskKey: 'T_OLD_AAAA', DNS: { Name: 'alidns' }, Records: [] },
    T_NEW_CNAME: { TaskKey: 'T_NEW_CNAME', DNS: { Name: 'alidns' }, Records: [] },
    T_NEW_AAAA: { TaskKey: 'T_NEW_AAAA', DNS: { Name: 'alidns' }, Records: [] },
  };

  const rb = await postJson('/api/deploy/rollback', {});
  assert.equal(rb.status, 200, rb.text);
  assert.equal(rb.data.ok, true, rb.text);
  assert.equal(rb.data.error, undefined);
  assert.equal(fs.existsSync(PENDING_FILE), false, '成功回滚应清除 pending');

  const oldSubs = (key) =>
    (state.taskDetailByKey[key].Records || []).map((r) => {
      const d = r.SyncRecordData || {};
      return `${String(d.type || '').toUpperCase()}:${String(d.SubDomainName || '').toLowerCase()}`;
    });
  assert.ok(
    oldSubs('T_OLD_CNAME').includes('CNAME:appa.cdn'),
    `恢复应用 CNAME 应写入快照映射 T_OLD_CNAME：${JSON.stringify(oldSubs('T_OLD_CNAME'))}`,
  );
  assert.ok(
    oldSubs('T_OLD_AAAA').includes('AAAA:appa.nas'),
    `恢复应用 AAAA 应写入快照映射 T_OLD_AAAA：${JSON.stringify(oldSubs('T_OLD_AAAA'))}`,
  );
  assert.deepEqual(oldSubs('T_NEW_CNAME'), [], '兜底凭据的 ddnsTasks 不得劫持恢复应用 CNAME 写入');
  assert.deepEqual(oldSubs('T_NEW_AAAA'), [], '兜底凭据的 ddnsTasks 不得劫持恢复应用 AAAA 写入');
});
