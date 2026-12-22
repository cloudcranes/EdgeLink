// R2 最终复核（链 B / Z2-A）离线回归：
// computePatchCleanup 非 legacy 分支：
//   1) mixed legacy 应用同时带 customDomain + originDomain，改 prefix 时保留仍在使用的
//      originDomain AAAA（home），按 enableEsaDomainInternal 实际写入规则清理旧 prefix 派生
//      AAAA（blog.nas），部署写入新 prefix 派生（docs.nas）；preview 与真实 PATCH 同一逻辑；
//   2) 改 customDomain：保留 originDomain AAAA；无 prefix 的纯 customDomain 应用按
//      customDomain 子域（根域内）/first label（域外）派生清理旧 AAAA 并写新 AAAA；
//   3) 纯 legacy 迁移/删除：legacy 模式仍按真实旧 host / originDomain 清理；legacy 字段
//      被删除时清理旧 originDomain，且不把 legacy 迁移误当成 prefix 派生清理目标；
//   4) 纯非 legacy prefix 变化：旧 prefix AAAA 只清一次（去重）并写入新 prefix AAAA。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；global.fetch mock
// （测试服务器自身请求走 realFetch）；收尾关闭 server、清定时器/调度器、恢复 Module._load/fetch/env、
// 删除临时目录，不触碰仓库 data/。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-r2-fix-z2-'));
const CFG = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;
const origTrustProxy = process.env.EDGELINK_TRUST_PROXY;
delete process.env.EDGELINK_TRUST_PROXY;

const DAY = 86400000;
const PANEL_TOKEN = 'r2-fix-z2-panel-token-0123456789';
const LUCKY_OPEN_TOKEN = 'r2-fix-z2-lucky-open-token';
const ESA_SECRET = 'r2-fix-z2-esa-secret';
const GATEWAY_KEY = 'r2-fix-z2-gateway-rule-key';

const state = {
  rules: [],
  rulePuts: [],
  tasks: [],
  taskDetailByKey: {},
  ddnsPuts: [],
  esaRecords: [],
  nextEsaId: 701,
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
        data: { ...(request.data || { value: '' }) },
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
    const rec = state.esaRecords.find((r) => String(r.recordId) === String(request.recordId));
    if (rec) {
      rec.data = { ...(rec.data || {}), value: request.data?.value ?? rec.data?.value ?? '' };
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
  else if (api === '/api/login') payload = { ret: 0, token: 'mock-fresh-token' };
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

function gatewayRule(proxies = []) {
  return {
    RuleKey: GATEWAY_KEY,
    RuleName: GATEWAY_RULE_NAME,
    ListenIp: '::',
    ListenPort: 8443,
    ProxyList: proxies,
  };
}

function baseConfig() {
  const cfg = defaultConfig();
  cfg.panel.token = PANEL_TOKEN;
  cfg.panel.tokens = [];
  cfg.lucky.baseUrl = 'http://192.168.1.107:16601';
  cfg.lucky.pathPrefix = '';
  cfg.lucky.openToken = LUCKY_OPEN_TOKEN;
  cfg.lucky.account = '';
  for (const key of Object.keys(cfg.lucky)) {
    if (key === 'basicAuth' || key === 'ddnsTasks') continue;
    if (typeof cfg.lucky[key] === 'string' && !['baseUrl', 'pathPrefix', 'openToken', 'account', 'publicIPv6'].includes(key)) {
      cfg.lucky[key] = '';
    }
  }
  cfg.lucky.ddnsTasks = { ipv6: 'T_AAAA', esa: 'T_CNAME', other: '' };
  cfg.esa.accessKeyId = 'r2-fix-z2-ak';
  cfg.esa.accessKeySecret = ESA_SECRET;
  cfg.esa.siteId = 123;
  cfg.esa.siteName = 'z2-site';
  cfg.esa.rootDomain = 'alanmaster.top';
  cfg.gateway.ruleKey = GATEWAY_KEY;
  cfg.scheduler = { ...cfg.scheduler, enabled: false, autoHeal: false };
  cfg.notifications = { enabled: false, cooldownSec: 0, allowPrivateTargets: false, channels: [] };
  cfg.apps = [];
  return cfg;
}

function makeApp(id, prefix, overrides = {}) {
  return {
    id,
    prefix,
    name: overrides.name || `App ${prefix || id}`,
    target: overrides.target || 'http://192.168.1.10:8080',
    group: '默认',
    luckyEnabled: true,
    esaEnabled: true,
    webAuth: false,
    status: 'live',
    ...overrides,
  };
}

function nestedRecord(type, sub, fields = {}) {
  return {
    Key: `${type}-${sub}`,
    SyncRecordData: {
      type,
      DomainName: 'alanmaster.top',
      SubDomainName: sub,
      fullDomainName: `${sub}.alanmaster.top`,
      ...fields,
    },
  };
}

function esaRecord(name, cname, value) {
  return {
    recordId: `esa-${name}`,
    recordName: name,
    recordType: 'CNAME',
    data: { value: value || '' },
    recordCname: cname,
    proxied: true,
  };
}

function certCoverFor(...hosts) {
  return [
    {
      id: `cert-${hosts.join(',')}`,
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
  state.nextEsaId = 701;
  state.esaCalls = [];
  state.esaCerts = [];
  state.fetchCalls = [];
  state.probeCalls = [];
}

function setAaaaRecords(records) {
  state.taskDetailByKey.T_AAAA.Records = records;
  state.tasks[1].Records = records;
}

function aaaaSubs() {
  return state.taskDetailByKey.T_AAAA.Records.map(
    (x) => x.SyncRecordData?.SubDomainName || x.SubDomain || '',
  );
}

function clearLiveChecks() {
  for (const st of server.liveCheckState.values()) {
    if (st && st.timer) clearTimeout(st.timer);
  }
  server.liveCheckState.clear();
}

async function http(url, opts = {}) {
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${PANEL_TOKEN}`,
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

function patchJson(url, body) {
  return http(url, { method: 'PATCH', body });
}

function previewPatch(url, body) {
  return http(`${url}?preview=1`, { method: 'PATCH', body });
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
  assert.equal(snapshotsLib.SNAPSHOT_DIR, path.join(tmpDir, 'snapshots'), '快照目录必须位于临时目录');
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
// 1. 复现场景：mixed legacy 应用改 prefix
// ============================================================

test('Z2-A mixed-1 PATCH prefix：preview 与真实 PATCH 保留 originDomain AAAA、清理旧 prefix 派生 AAAA 并写入新 prefix', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    makeApp('mixed-1', 'blog', {
      name: 'Mixed',
      target: 'http://192.168.1.6:8080',
      customDomain: 'blog.example.com',
      externalDomain: 'old.example.com',
      originDomain: 'home.alanmaster.top',
      originHostHeader: 'old-host.example.com',
      luckyEnabled: true,
      esaEnabled: true,
    }),
  ];
  writeCfg(cfg);
  state.esaRecords = [
    esaRecord('blog.example.com', 'blog.example.com.a1.inittt.com', 'home.alanmaster.top'),
  ];
  state.esaCerts = certCoverFor('blog.example.com');
  setAaaaRecords([
    nestedRecord('AAAA', 'home', { ipv6Address: '{ipv6Addr}' }),
    nestedRecord('AAAA', 'blog.nas', { ipv6Address: '{ipv6Addr}' }),
  ]);
  const rawBefore = fs.readFileSync(CFG, 'utf8');

  const pre = await previewPatch('/api/apps/mixed-1', { prefix: 'docs' });
  assert.equal(pre.status, 200, pre.text);
  assert.equal(pre.data.preview, true);
  assert.equal(pre.data.plan.oldHost, 'blog.example.com');
  assert.equal(pre.data.plan.newHost, 'blog.example.com');
  assert.equal(pre.data.plan.willDeleteOldCdn, false);
  assert.equal(pre.data.plan.after.prefix, 'docs');
  assert.equal(pre.data.plan.after.originDomain, 'home.alanmaster.top', '改 prefix 且保留 customDomain 时 legacy 字段不删除');
  const previewTargets = pre.data.plan.willDeleteOldDdnsTargets;
  assert.deepEqual(
    previewTargets,
    [{ sub: 'blog.nas', type: 'AAAA' }],
    `preview 应清理旧 prefix 派生 AAAA 且保留仍在使用的 originDomain AAAA：${JSON.stringify(previewTargets)}`,
  );
  assert.equal(
    previewTargets.some((t) => t.type === 'AAAA' && t.sub === 'home'),
    false,
    '不得把仍在使用的 originDomain AAAA 当作清理目标',
  );
  assert.equal(state.ddnsPuts.length, 0, 'preview 不应改写 DDNS');
  assert.equal(state.esaCalls.some((c) => c.method === 'deleteRecord'), false, 'preview 不应删除 ESA');
  assert.equal(fs.readFileSync(CFG, 'utf8'), rawBefore, 'preview 不应写盘');

  const r = await patchJson('/api/apps/mixed-1', { prefix: 'docs' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  const disk = readCfgFile().apps.find((a) => a.id === 'mixed-1');
  assert.equal(disk.prefix, 'docs');
  assert.equal(disk.customDomain, 'blog.example.com');
  assert.equal(disk.originDomain, 'home.alanmaster.top', 'originDomain 应继续使用');
  assert.equal(disk.externalDomain, 'old.example.com');
  assert.equal(disk.originHostHeader, 'old-host.example.com');

  // DDNS 清理：删除 blog.nas，保留 home；部署再写入 docs.nas
  const ddnsLog = r.data.logs.find((l) => l.step === 'DDNS 旧记录');
  assert.ok(ddnsLog, `应记录 DDNS 旧记录清理：${JSON.stringify(r.data.logs)}`);
  assert.match(String(ddnsLog.detail), /blog\.nas \(AAAA\)/);
  assert.equal(String(ddnsLog.detail).includes('home'), false, '日志不得记录清理 home AAAA');
  const subs = aaaaSubs();
  assert.deepEqual(subs, ['home', 'docs.nas'], `最终 AAAA 应为 home + docs.nas：${JSON.stringify(subs)}`);
  assert.equal(subs.includes('blog.nas'), false, '旧 prefix 派生记录 blog.nas 应被清理');

  // ESA 回源仍为 home，不应误删/改写 ESA 记录
  const esaRec = state.esaRecords.find((rec) => rec.recordName === 'blog.example.com');
  assert.ok(esaRec, 'ESA 记录 blog.example.com 应保留');
  assert.equal(esaRec.data.value, 'home.alanmaster.top');
  assert.equal(state.esaCalls.some((c) => c.method === 'deleteRecord'), false);
  assert.equal(state.esaCalls.some((c) => c.method === 'updateRecord'), false);
});

// ============================================================
// 2. customDomain 变化（混合 legacy 保留 originDomain；纯 customDomain 派生）
// ============================================================

test('Z2-A mixed-1 改 customDomain：保留 originDomain AAAA，新旧派生目标同为 blog.nas 时不预删 AAAA，仅更新旧 ESA', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    makeApp('mixed-1', 'blog', {
      name: 'Mixed',
      target: 'http://192.168.1.6:8080',
      customDomain: 'blog.example.com',
      externalDomain: 'old.example.com',
      originDomain: 'home.alanmaster.top',
      originHostHeader: 'old-host.example.com',
      luckyEnabled: true,
      esaEnabled: true,
    }),
  ];
  writeCfg(cfg);
  state.esaRecords = [
    esaRecord('blog.example.com', 'blog.example.com.a1.inittt.com', 'home.alanmaster.top'),
  ];
  state.esaCerts = certCoverFor('docs.example.com');
  setAaaaRecords([
    nestedRecord('AAAA', 'home', { ipv6Address: '{ipv6Addr}' }),
    nestedRecord('AAAA', 'blog.nas', { ipv6Address: '{ipv6Addr}' }),
  ]);

  const pre = await previewPatch('/api/apps/mixed-1', { customDomain: 'docs.example.com' });
  assert.equal(pre.status, 200, pre.text);
  assert.equal(pre.data.plan.oldHost, 'blog.example.com');
  assert.equal(pre.data.plan.newHost, 'docs.example.com');
  assert.equal(pre.data.plan.willDeleteOldCdn, true);
  assert.equal(pre.data.plan.willDeleteOldDdnsCname, false, '域外 customDomain 不清理 CNAME');
  const previewTargets = pre.data.plan.willDeleteOldDdnsTargets;
  assert.equal(
    previewTargets.some((t) => t.type === 'AAAA' && t.sub === 'home'),
    false,
    `不得清理仍在使用的 originDomain AAAA：${JSON.stringify(previewTargets)}`,
  );
  assert.deepEqual(
    previewTargets.filter((t) => t.type === 'AAAA'),
    [],
    `prefix 未变时新旧派生目标同为 blog.nas（部署幂等更新），不应先删 AAAA：${JSON.stringify(previewTargets)}`,
  );

  const r = await patchJson('/api/apps/mixed-1', { customDomain: 'docs.example.com' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  const disk = readCfgFile().apps.find((a) => a.id === 'mixed-1');
  assert.equal(disk.customDomain, 'docs.example.com');
  assert.equal(disk.originDomain, 'home.alanmaster.top', '改 customDomain 不应删除 originDomain');
  assert.ok(
    state.esaRecords.some((rec) => rec.recordName === 'docs.example.com' && rec.data.value === 'home.alanmaster.top'),
    `新 ESA 记录应使用 originDomain 作回源：${JSON.stringify(state.esaRecords)}`,
  );
  assert.equal(state.esaRecords.some((rec) => rec.recordName === 'blog.example.com'), false, '旧 ESA 记录应删除');
  const subs = aaaaSubs();
  assert.ok(subs.includes('home'), `originDomain AAAA 应保留：${JSON.stringify(subs)}`);
  assert.ok(subs.includes('blog.nas'), `新配置仍按 prefix blog 派生 blog.nas（幂等保留/更新）：${JSON.stringify(subs)}`);
  assert.equal(subs.includes('docs.example.com'), false);
});

test('Z2-A 纯 customDomain（无 prefix）改域外域名：按 first label 清理旧 AAAA 并写入新派生 AAAA', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    makeApp('custom-out', '', {
      name: 'Custom Out',
      target: 'http://192.168.1.7:8080',
      customDomain: 'blog.example.com',
      luckyEnabled: false,
      esaEnabled: true,
    }),
  ];
  writeCfg(cfg);
  state.esaRecords = [
    esaRecord('blog.example.com', 'blog.example.com.a1.inittt.com', ''),
  ];
  state.esaCerts = certCoverFor('docs.example.com');
  setAaaaRecords([
    nestedRecord('AAAA', 'blog.nas', { ipv6Address: '{ipv6Addr}' }),
    nestedRecord('AAAA', 'keep.nas', { ipv6Address: '{ipv6Addr}' }),
  ]);

  const pre = await previewPatch('/api/apps/custom-out', { customDomain: 'docs.example.com' });
  assert.equal(pre.status, 200, pre.text);
  assert.equal(pre.data.plan.oldHost, 'blog.example.com');
  assert.equal(pre.data.plan.newHost, 'docs.example.com');
  assert.equal(pre.data.plan.willDeleteOldCdn, true);
  assert.equal(pre.data.plan.willDeleteOldDdnsCname, false, '域外 customDomain 不清理 CNAME');
  assert.deepEqual(
    pre.data.plan.willDeleteOldDdnsTargets,
    [{ sub: 'blog.nas', type: 'AAAA' }],
    '旧 AAAA 应按 customDomain first label 派生为 blog.nas',
  );

  const r = await patchJson('/api/apps/custom-out', { customDomain: 'docs.example.com' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  const subs = aaaaSubs();
  assert.deepEqual(subs, ['keep.nas', 'docs.nas'], `最终 AAAA 应为 keep.nas + docs.nas：${JSON.stringify(subs)}`);
  assert.equal(subs.includes('blog.nas'), false, '旧 first-label 派生 AAAA 应被清理');
  assert.ok(
    state.esaRecords.some((rec) => rec.recordName === 'docs.example.com'),
    '应创建新 ESA 记录 docs.example.com',
  );
  assert.equal(state.esaRecords.some((rec) => rec.recordName === 'blog.example.com'), false);
});

test('Z2-A 纯 customDomain（无 prefix）根域内改子域：按相对子域清理旧 AAAA，并同步新 CNAME/AAAA', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    makeApp('custom-managed', '', {
      name: 'Custom Managed',
      target: 'http://192.168.1.8:8080',
      customDomain: 'blog.alanmaster.top',
      luckyEnabled: false,
      esaEnabled: true,
    }),
  ];
  writeCfg(cfg);
  state.esaRecords = [
    esaRecord('blog.alanmaster.top', 'blog.alanmaster.top.a1.inittt.com', ''),
  ];
  state.esaCerts = certCoverFor('docs.alanmaster.top');
  setAaaaRecords([nestedRecord('AAAA', 'blog.nas', { ipv6Address: '{ipv6Addr}' })]);
  state.taskDetailByKey.T_CNAME.Records = [];
  state.tasks[0].Records = [];

  const pre = await previewPatch('/api/apps/custom-managed', { customDomain: 'docs.alanmaster.top' });
  assert.equal(pre.status, 200, pre.text);
  assert.deepEqual(
    pre.data.plan.willDeleteOldDdnsTargets,
    [
      { sub: 'blog', type: 'CNAME' },
      { sub: 'blog.nas', type: 'AAAA' },
    ],
    `根域内 customDomain 应清理相对子域 CNAME 与子域派生 AAAA：${JSON.stringify(pre.data.plan.willDeleteOldDdnsTargets)}`,
  );

  const r = await patchJson('/api/apps/custom-managed', { customDomain: 'docs.alanmaster.top' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  const subs = aaaaSubs();
  assert.deepEqual(subs, ['docs.nas'], `最终 AAAA 应为 docs.nas：${JSON.stringify(subs)}`);
  const cnameSubs = state.taskDetailByKey.T_CNAME.Records.map(
    (x) => x.SyncRecordData?.SubDomainName || x.SubDomain || '',
  );
  assert.deepEqual(cnameSubs, ['docs'], `最终 CNAME 应为 docs：${JSON.stringify(cnameSubs)}`);
  assert.equal(state.esaRecords.some((rec) => rec.recordName === 'blog.alanmaster.top'), false);
  assert.ok(state.esaRecords.some((rec) => rec.recordName === 'docs.alanmaster.top'));
});

// ============================================================
// 3. 纯 legacy 迁移 / legacy 字段删除
// ============================================================

test('Z2-A 纯 legacy 应用改 prefix：仍按真实旧 host / originDomain 清理（legacyMode 行为不变）', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    makeApp('legacy-1', 'site', {
      name: 'Legacy',
      externalDomain: 'site.example.com',
      originDomain: 'home.example.com',
      originHostHeader: 'site.example.com',
      luckyEnabled: false,
      esaEnabled: false,
    }),
  ];
  writeCfg(cfg);
  state.esaRecords = [esaRecord('site.example.com', 'site.example.com.a1.inittt.com', 'home.example.com')];
  state.taskDetailByKey.T_CNAME.Records = [
    nestedRecord('CNAME', 'site.example.com', { CNAMEContent: 'site.example.com.a1.inittt.com' }),
    nestedRecord('CNAME', 'keep', { CNAMEContent: 'keep.example.com.a1.inittt.com' }),
  ];
  state.tasks[0].Records = state.taskDetailByKey.T_CNAME.Records;
  setAaaaRecords([
    nestedRecord('AAAA', 'home.example.com', { ipv6Address: '{ipv6Addr}' }),
    nestedRecord('AAAA', 'site.nas', { ipv6Address: '{ipv6Addr}' }),
  ]);

  const pre = await previewPatch('/api/apps/legacy-1', { prefix: 'site2' });
  assert.equal(pre.status, 200, pre.text);
  assert.deepEqual(
    pre.data.plan.willDeleteOldDdnsTargets,
    [
      { sub: 'site.example.com', type: 'CNAME' },
      { sub: 'home.example.com', type: 'AAAA' },
    ],
    '纯 legacy 模式应清理真实旧 host 与 originDomain',
  );

  // esaEnabled=false 且 luckyEnabled=false：不触发部署，仅验证清理副作用
  const r = await patchJson('/api/apps/legacy-1', { prefix: 'site2' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  const disk = readCfgFile().apps.find((a) => a.id === 'legacy-1');
  assert.equal(disk.prefix, 'site2');
  assert.equal('externalDomain' in disk, false);
  assert.equal('originDomain' in disk, false);
  assert.deepEqual(state.esaRecords, [], '旧 ESA 域名应被清理');
  const cnameSubs = state.taskDetailByKey.T_CNAME.Records.map(
    (x) => x.SyncRecordData?.SubDomainName || x.SubDomain || '',
  );
  assert.deepEqual(cnameSubs, ['keep'], `仅保留无关 CNAME：${JSON.stringify(cnameSubs)}`);
  assert.deepEqual(aaaaSubs(), ['site.nas'], '仅清理真实 originDomain AAAA，保留 prefix 记录');
});

test('Z2-A legacy 字段删除（迁移到 customDomain）：清理旧 originDomain，不额外把 prefix 派生当清理目标', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    makeApp('legacy-migrate', 'site', {
      name: 'Legacy Migrate',
      externalDomain: 'legacy.cdn.alanmaster.top',
      originDomain: 'home.alanmaster.top',
      originHostHeader: 'legacy.cdn.alanmaster.top',
      luckyEnabled: false,
      esaEnabled: false,
    }),
  ];
  writeCfg(cfg);
  state.esaRecords = [
    esaRecord('legacy.cdn.alanmaster.top', 'legacy.cdn.alanmaster.top.a1.inittt.com', 'home.alanmaster.top'),
  ];
  state.taskDetailByKey.T_CNAME.Records = [
    nestedRecord('CNAME', 'legacy.cdn', { CNAMEContent: 'legacy.cdn.alanmaster.top.a1.inittt.com' }),
  ];
  state.tasks[0].Records = state.taskDetailByKey.T_CNAME.Records;
  setAaaaRecords([
    nestedRecord('AAAA', 'home', { ipv6Address: '{ipv6Addr}' }),
    nestedRecord('AAAA', 'site.nas', { ipv6Address: '{ipv6Addr}' }),
  ]);

  // 迁移：prefix 保持 site，新增 customDomain（外部），删除 legacy 字段（originDomain 等）
  const pre = await previewPatch('/api/apps/legacy-migrate', { customDomain: 'docs.example.com' });
  assert.equal(pre.status, 200, pre.text);
  assert.equal(pre.data.plan.after.customDomain, 'docs.example.com');
  assert.equal('originDomain' in pre.data.plan.after, false, 'preview.after 应反映删除 originDomain');
  assert.deepEqual(
    pre.data.plan.willDeleteOldDdnsTargets,
    [
      { sub: 'legacy.cdn', type: 'CNAME' },
      { sub: 'home', type: 'AAAA' },
    ],
    `应清理真实旧 CNAME 与 originDomain AAAA，不额外清理 prefix 派生：${JSON.stringify(pre.data.plan.willDeleteOldDdnsTargets)}`,
  );

  const r = await patchJson('/api/apps/legacy-migrate', { customDomain: 'docs.example.com' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  const disk = readCfgFile().apps.find((a) => a.id === 'legacy-migrate');
  assert.equal(disk.customDomain, 'docs.example.com');
  assert.equal('originDomain' in disk, false);
  assert.equal('externalDomain' in disk, false);
  const subs = aaaaSubs();
  assert.deepEqual(subs, ['site.nas'], `originDomain AAAA 应被清理，prefix 记录保留：${JSON.stringify(subs)}`);
  assert.equal(state.esaRecords.some((rec) => rec.recordName === 'legacy.cdn.alanmaster.top'), false);
});

// ============================================================
// 4. 纯非 legacy prefix 变化
// ============================================================

test('Z2-A 非 legacy 应用改 prefix：旧 prefix AAAA 清理目标去重，部署写入新 prefix AAAA 并更新 ESA 回源', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    makeApp('plain-cd', 'site', {
      name: 'Plain CD',
      target: 'http://192.168.1.9:8080',
      customDomain: 'git.alanmaster.top',
      luckyEnabled: false,
      esaEnabled: true,
    }),
  ];
  writeCfg(cfg);
  state.esaRecords = [
    esaRecord('git.alanmaster.top', 'git.alanmaster.top.a1.inittt.com', 'site.nas.alanmaster.top'),
  ];
  state.esaCerts = certCoverFor('git.alanmaster.top');
  setAaaaRecords([
    nestedRecord('AAAA', 'site.nas', { ipv6Address: '{ipv6Addr}' }),
    nestedRecord('AAAA', 'keep.nas', { ipv6Address: '{ipv6Addr}' }),
  ]);

  const pre = await previewPatch('/api/apps/plain-cd', { prefix: 'site2' });
  assert.equal(pre.status, 200, pre.text);
  assert.equal(pre.data.plan.oldHost, 'git.alanmaster.top');
  assert.equal(pre.data.plan.newHost, 'git.alanmaster.top');
  assert.equal(pre.data.plan.willDeleteOldCdn, false);
  assert.equal(pre.data.plan.willDeleteOldDdnsCname, false);
  assert.deepEqual(
    pre.data.plan.willDeleteOldDdnsTargets,
    [{ sub: 'site.nas', type: 'AAAA' }],
    '旧 prefix AAAA 清理目标应去重为单条 site.nas',
  );

  const r = await patchJson('/api/apps/plain-cd', { prefix: 'site2' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  const subs = aaaaSubs();
  assert.deepEqual(subs, ['keep.nas', 'site2.nas'], `最终 AAAA 应为 keep.nas + site2.nas：${JSON.stringify(subs)}`);
  const ddnsLog = r.data.logs.find((l) => l.step === 'DDNS 旧记录');
  assert.ok(ddnsLog);
  assert.match(String(ddnsLog.detail), /site\.nas \(AAAA\)/);
  assert.equal(state.esaRecords.length, 1);
  assert.equal(state.esaRecords[0].recordName, 'git.alanmaster.top');
  assert.equal(state.esaRecords[0].data.value, 'site2.nas.alanmaster.top', 'ESA 回源应更新为新 prefix 派生');
  const lastPut = state.rulePuts.at(-1);
  const managed = (lastPut?.ProxyList || []).find((p) => p.Key === managedKey('plain-cd'));
  if (managed) {
    assert.deepEqual(managed.Domains, ['git.alanmaster.top']);
  }
});
