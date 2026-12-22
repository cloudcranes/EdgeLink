// R2 第二轮复核（后端阶段 2）离线回归：VA-4（CORE2-4 未修完）
// 回滚（自动/手动）必须按「恢复前配置 currentBefore ∪ 恢复后配置 restored」对账远端：
// 1) batch-patch 两应用 disabled→enabled（esa+lucky），bp-1 健康、bp-2 失败触发自动回滚：
//    rolledBack=true + rollback.ok=true；磁盘恢复禁用；ESA/DDNS 记录删除；Lucky 子规则不再启用；
// 2) 模板导入新应用 deploy=true 失败触发回滚：磁盘无新应用，ESA/DDNS/Lucky 无残留；
// 3) 手动 POST /api/deploy/rollback 回滚一次启用操作：远端资源回收；
// 4) 回滚后再次正常部署仍正常；
// 5) PATCH 改 prefix 触发回滚：新旧两套域名中仅保留恢复后的旧 prefix；
// 6) 回滚远端清理失败必须明确报告 rollback.ok=false（不得静默成功）。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；global.fetch mock
// （测试服务器自身请求走 realFetch）；收尾关闭 server、恢复 Module._load/fetch/env、清定时器/调度器、
// 删临时目录，不触碰仓库 data/。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-r2-fix-x2-'));
const CFG = path.join(tmpDir, 'config.json');
const SNAPSHOT_DIR = path.join(tmpDir, 'snapshots');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;
const origTrustProxy = process.env.EDGELINK_TRUST_PROXY;
delete process.env.EDGELINK_TRUST_PROXY;

const DAY = 86400000;
const X_HEADER = 'X-Panel-Token';
const PRE_DEPLOY_LABEL = '部署前自动备份';
const PANEL_TOKEN = 'r2fixx2-panel-token-0001';
const ESA_SECRET = 'r2fixx2-esa-secret-0001';
const LUCKY_OPEN_TOKEN = 'r2fixx2-lucky-open-token-0001';
const GATEWAY_KEY = 'r2fixx2-gateway-rule-key-0001';

const state = {
  rules: [],
  rulePuts: [],
  rulePosts: [],
  tasks: [],
  taskDetailByKey: {},
  ddnsPuts: [],
  esaRecords: [],
  nextEsaId: 1101,
  esaCalls: [],
  esaCerts: [],
  failEsaDelete: false,
  esaFailPrefix: '',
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
  else if (api === '/api/login') payload = { ret: 0, token: 'r2fixx2-fresh-token' };
  else if (api === '/api/webservice/rules' && method === 'GET') {
    payload = { ret: 0, ruleList: clone(state.rules) };
  } else if (api === '/api/webservice/rules' && method === 'POST') {
    const rule = { ...(body || {}) };
    rule.RuleKey = rule.RuleKey || `mock-rule-${state.rules.length + 1}`;
    state.rules.push(rule);
    state.rulePosts.push(body);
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
  cfg.esa.siteName = 'fixx2-site';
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

function preDeploySnapshotFiles() {
  try {
    return fs
      .readdirSync(SNAPSHOT_DIR)
      .filter((n) => n.startsWith('snapshot-') && n.endsWith('.json'))
      .filter((n) => {
        try {
          return JSON.parse(fs.readFileSync(path.join(SNAPSHOT_DIR, n), 'utf8')).label === PRE_DEPLOY_LABEL;
        } catch {
          return false;
        }
      })
      .sort();
  } catch {
    return [];
  }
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
  state.nextEsaId = 1101;
  state.esaCalls = [];
  state.esaCerts = certCover();
  state.failEsaDelete = false;
  state.esaFailPrefix = '';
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

function proxiesWithDomain(fragment) {
  return ruleProxies().filter((p) => (Array.isArray(p?.Domains) ? p.Domains : []).some((d) => String(d).includes(fragment)));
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
// 1) VA-4 PROBE-E：batch-patch 两应用启用 esa+lucky，bp-2 验证失败自动回滚
// ============================================================

test('VA-4 batch-patch 自动回滚：回收整批新创建的 ESA/DDNS/Lucky 资源，磁盘恢复禁用', async () => {
  state.probeHandler = (target) =>
    target.hostname.includes('bp2') ? jsonResponse({ error: 'upstream down' }, 503) : jsonResponse({ ok: true });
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
    patch: { esaEnabled: true, luckyEnabled: true },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.rolledBack, true, `应触发自动回滚：${JSON.stringify(r.data.items)}`);
  assert.ok(r.data.rollback && r.data.rollback.ok === true, `回滚应成功：${JSON.stringify(r.data.rollback)}`);
  assert.ok(
    state.esaCalls.some(
      (call) =>
        call.method === 'createRecord' && String(call.request?.recordName || '').includes('bp1.cdn.alanmaster.top'),
    ),
    '部署阶段应先创建 bp1 ESA 记录（前置条件）',
  );
  assert.ok(
    state.esaCalls.some(
      (call) =>
        call.method === 'createRecord' && String(call.request?.recordName || '').includes('bp2.cdn.alanmaster.top'),
    ),
    '部署阶段应先创建 bp2 ESA 记录（前置条件）',
  );

  // 磁盘恢复为禁用
  const disk = readCfgFile();
  for (const id of ['bp-1', 'bp-2']) {
    const app = disk.apps.find((a) => a.id === id);
    assert.equal(app.esaEnabled, false, `${id} esaEnabled 应恢复为 false`);
    assert.equal(app.luckyEnabled, false, `${id} luckyEnabled 应恢复为 false`);
  }

  // ESA 记录回收：bp1/bp2 均不应残留
  const leftoverEsa = esaNames().filter((name) => name.startsWith('bp1.') || name.startsWith('bp2.'));
  assert.deepEqual(leftoverEsa, [], `回滚后远端 ESA 记录应清理：${JSON.stringify(esaNames())}`);

  // Lucky 子规则：bp-1/bp-2 不得仍启用
  for (const id of ['bp-1', 'bp-2']) {
    const proxies = ruleProxies().filter((p) => p && p.Key === managedKey(id));
    assert.ok(
      proxies.every((p) => p.Enable === false),
      `${id} Lucky 子规则应停用或移除：${JSON.stringify(proxies)}`,
    );
  }
  assert.equal(
    proxiesWithDomain('bp1.nas').some((p) => p.Enable !== false),
    false,
    'bp-1 Lucky 子规则不得仍启用',
  );

  // DDNS 记录同步清理
  const subs = ddnsSubs();
  for (const sub of ['bp1.cdn', 'bp1.nas', 'bp2.cdn', 'bp2.nas']) {
    assert.equal(
      subs.some((s) => s.endsWith(`:${sub}`)),
      false,
      `回滚后 DDNS 记录 ${sub} 应清理：${JSON.stringify(subs)}`,
    );
  }
});

// ============================================================
// 2) 模板导入 deploy:true 失败自动回滚：新应用 ESA/DDNS/Lucky 无残留
// ============================================================

test('VA-4 模板导入 deploy:true 失败回滚：新应用 ESA/DDNS/Lucky 资源全部回收', async () => {
  state.probeHandler = () => jsonResponse({ error: 'upstream down' }, 503);
  const cfg = baseConfig({
    autoRollback: true,
    apps: [makeApp('existing', 'existing', { esaEnabled: false, luckyEnabled: false })],
  });
  writeCfg(cfg);

  const r = await postJson('/api/apps/import', {
    app: {
      schema: 'edgelink-app/v1',
      name: 'Rollback Import',
      prefix: 'rbimport',
      target: 'http://192.168.1.53:8080',
      luckyEnabled: true,
      esaEnabled: true,
    },
    deploy: true,
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.rolledBack, true, `导入部署失败应自动回滚：${JSON.stringify(r.data.logs)}`);
  assert.ok(r.data.rollback && r.data.rollback.ok === true, `回滚应成功：${JSON.stringify(r.data.rollback)}`);
  assert.ok(
    state.esaCalls.some(
      (call) =>
        call.method === 'createRecord' && String(call.request?.recordName || '').includes('rbimport.cdn.alanmaster.top'),
    ),
    '部署阶段应先创建新应用 ESA 记录（前置条件）',
  );

  // 磁盘无新应用
  const disk = readCfgFile();
  assert.equal(disk.apps.some((a) => String(a.prefix || '').includes('rbimport')), false, '新应用应被回滚移除');
  assert.equal(disk.apps.some((a) => a.id === 'existing'), true, '原有应用应保留');

  // ESA / DDNS / Lucky 无新应用残留
  assert.deepEqual(
    esaNames().filter((n) => n.includes('rbimport')),
    [],
    `新应用 ESA 记录不得残留：${JSON.stringify(esaNames())}`,
  );
  assert.deepEqual(
    proxiesWithDomain('rbimport'),
    [],
    `新应用 Lucky 子规则不得残留：${JSON.stringify(ruleProxies())}`,
  );
  const subs = ddnsSubs();
  assert.equal(
    subs.some((s) => s.includes('rbimport')),
    false,
    `新应用 DDNS 记录不得残留：${JSON.stringify(subs)}`,
  );
});

// ============================================================
// 3) 手动 POST /api/deploy/rollback 回滚一次启用操作：远端资源回收
// ============================================================

test('VA-4 手动回滚：PATCH 启用 esa+lucky 后 POST /api/deploy/rollback 回收远端资源', async () => {
  state.probeHandler = () => jsonResponse({ ok: true });
  const cfg = baseConfig({
    autoRollback: false,
    apps: [makeApp('app-a', 'manualp', { esaEnabled: false, luckyEnabled: false, status: 'live' })],
  });
  writeCfg(cfg);

  const enabled = await patchJson('/api/apps/app-a', { esaEnabled: true, luckyEnabled: true });
  assert.equal(enabled.status, 200, enabled.text);
  assert.equal(enabled.data.ok, true);
  const afterEnable = readCfgFile().apps.find((a) => a.id === 'app-a');
  assert.equal(afterEnable.esaEnabled, true);
  assert.equal(afterEnable.luckyEnabled, true);
  assert.ok(esaNames().includes('manualp.cdn.alanmaster.top'), '启用后应创建 ESA 记录');
  assert.equal(
    ruleProxies().some((p) => p && p.Key === managedKey('app-a') && p.Enable !== false),
    true,
    '启用后 Lucky 子规则应启用',
  );

  const rb = await postJson('/api/deploy/rollback', {});
  assert.equal(rb.status, 200, rb.text);
  assert.equal(rb.data.ok, true, rb.text);
  assert.ok(Array.isArray(rb.data.logs) && rb.data.logs.length > 0);

  const disk = readCfgFile().apps.find((a) => a.id === 'app-a');
  assert.equal(disk.esaEnabled, false, '回滚后磁盘应恢复禁用 ESA');
  assert.equal(disk.luckyEnabled, false, '回滚后磁盘应恢复禁用 Lucky');
  assert.deepEqual(
    esaNames().filter((n) => n.includes('manualp')),
    [],
    `手动回滚后 ESA 记录应回收：${JSON.stringify(esaNames())}`,
  );
  assert.equal(
    ruleProxies().some((p) => p && p.Key === managedKey('app-a') && p.Enable !== false),
    false,
    `手动回滚后 Lucky 子规则不得启用：${JSON.stringify(ruleProxies())}`,
  );
  const subs = ddnsSubs();
  assert.equal(subs.some((s) => s.includes('manualp')), false, `手动回滚后 DDNS 应清理：${JSON.stringify(subs)}`);
});

// ============================================================
// 4) 回滚后再次正常部署仍正常
// ============================================================

test('VA-4 回滚后再次正常部署：资源重新同步成功且不再回滚', async () => {
  let probeFail = true;
  state.probeHandler = (target) => {
    if (probeFail && target.hostname.includes('redeployp')) {
      return jsonResponse({ error: 'upstream down' }, 503);
    }
    return jsonResponse({ ok: true });
  };
  const cfg = baseConfig({
    autoRollback: true,
    apps: [makeApp('app-a', 'redeployp', { esaEnabled: false, luckyEnabled: false })],
  });
  writeCfg(cfg);

  // 第一次启用：健康探测失败 → 自动回滚回收远端
  const first = await patchJson('/api/apps/app-a', { esaEnabled: true, luckyEnabled: true });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.data.rolledBack, true, `首次启用应回滚：${JSON.stringify(first.data.logs)}`);
  assert.equal(readCfgFile().apps.find((a) => a.id === 'app-a').esaEnabled, false);

  // 第二次正常部署：探测恢复正常，部署成功
  probeFail = false;
  const second = await patchJson('/api/apps/app-a', { esaEnabled: true, luckyEnabled: true });
  assert.equal(second.status, 200, second.text);
  assert.equal(second.data.ok, true);
  assert.notEqual(second.data.rolledBack, true, '正常部署不应回滚');
  const disk = readCfgFile().apps.find((a) => a.id === 'app-a');
  assert.equal(disk.esaEnabled, true);
  assert.equal(disk.luckyEnabled, true);
  assert.ok(esaNames().includes('redeployp.cdn.alanmaster.top'), '再次部署应重新创建 ESA 记录');
  assert.equal(
    proxiesWithDomain('redeployp.nas').some((p) => p.Enable !== false),
    true,
    '再次部署应启用 Lucky 子规则',
  );
});

// ============================================================
// 5) PATCH 改 prefix 自动回滚：两套域名中仅保留恢复后的旧 prefix
// ============================================================

test('VA-4 PATCH prefix 回滚：清理失败变更的新 prefix 远端资源并恢复旧 prefix', async () => {
  state.probeHandler = (target) =>
    target.hostname.includes('newpfx') ? jsonResponse({ error: 'upstream down' }, 503) : jsonResponse({ ok: true });
  const cfg = baseConfig({
    autoRollback: true,
    apps: [
      makeApp('app-a', 'oldpfx', { esaEnabled: true, luckyEnabled: true, target: 'http://192.168.1.10:8080' }),
    ],
  });
  writeCfg(cfg);

  const r = await patchJson('/api/apps/app-a', { prefix: 'newpfx', target: 'http://192.168.1.20:9090' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.rolledBack, true, `应自动回滚：${JSON.stringify(r.data.logs)}`);
  assert.ok(r.data.rollback && r.data.rollback.ok === true, `回滚应成功：${JSON.stringify(r.data.rollback)}`);

  const disk = readCfgFile().apps.find((a) => a.id === 'app-a');
  assert.equal(disk.prefix, 'oldpfx');
  assert.equal(disk.target, 'http://192.168.1.10:8080');

  // 新 prefix 的 ESA/DDNS 应清理，旧 prefix 重新同步
  assert.equal(
    esaNames().some((n) => n.startsWith('newpfx.')),
    false,
    `新 prefix ESA 记录应清理：${JSON.stringify(esaNames())}`,
  );
  assert.ok(esaNames().includes('oldpfx.cdn.alanmaster.top'), `旧 prefix ESA 记录应恢复：${JSON.stringify(esaNames())}`);
  const subs = ddnsSubs();
  assert.equal(subs.some((s) => s.includes('newpfx')), false, `新 prefix DDNS 应清理：${JSON.stringify(subs)}`);
  assert.equal(subs.some((s) => s.includes('oldpfx')), true, `旧 prefix DDNS 应恢复：${JSON.stringify(subs)}`);
  assert.equal(ruleProxies().some((p) => JSON.stringify(p?.Domains || []).includes('newpfx')), false, 'Lucky 不应保留新 prefix');
  assert.equal(ruleProxies().some((p) => JSON.stringify(p?.Domains || []).includes('oldpfx')), true, 'Lucky 应恢复旧 prefix');
});

// ============================================================
// 6) 回滚远端清理失败必须明确报告，不得静默成功
// ============================================================

test('VA-4 回滚远端清理失败：rollback.ok=false 且错误明确', async () => {
  state.probeHandler = () => jsonResponse({ error: 'upstream down' }, 503);
  state.failEsaDelete = true;
  const cfg = baseConfig({
    autoRollback: true,
    apps: [makeApp('app-a', 'failp', { esaEnabled: false, luckyEnabled: false })],
  });
  writeCfg(cfg);

  const r = await patchJson('/api/apps/app-a', { esaEnabled: true, luckyEnabled: true });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.rolledBack, false, '清理失败时不得报告已回滚成功');
  assert.ok(r.data.rollback && typeof r.data.rollback === 'object');
  assert.equal(r.data.rollback.ok, false, '清理失败时 rollback.ok 必须为 false');
  assert.match(String(r.data.rollback.error || ''), /清理|失败/);
  assert.ok(
    Array.isArray(r.data.rollback.logs) && r.data.rollback.logs.some((l) => l && l.status === 'error'),
    '回滚日志应明确记录清理失败',
  );
  // 本地配置仍已恢复为禁用（远端清理另行报错）
  assert.equal(readCfgFile().apps.find((a) => a.id === 'app-a').esaEnabled, false);
});
