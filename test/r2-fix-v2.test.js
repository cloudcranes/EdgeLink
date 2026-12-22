// R2 第三轮收尾复核（V2）：computePatchCleanup 两处缺陷离线回归：
//   1) W2-A-LEGACY-SHARED-AAAA：legacyMode 早退分支绕过 W2-A 共享 AAAA 保护，
//      PATCH legacy 应用 prefix 时把其它应用仍在使用的 blog.nas AAAA 删除：
//      a) legacy-a(originDomain=blog.nas.alanmaster.top) + pfx-b(prefix=blog) 共享；
//      b) legacy-a(prefix=blog) + cd-a(customDomain=blog.alanmaster.top) 共享；
//      c) 对照组：孤立 legacy 应用（originDomain=home.example.com）仍按 Z2 legacy-1 语义清理。
//   2) W2-A-SITEROOT-OVERPROTECT：otherAppUsesNasSubdomain 只比较子域不比较实际写入
//      siteRoot，域外 legacy externalDomain（blog.cdn.example.com → 写入 example.com 根域）
//      被误判为共享根域 alanmaster.top 下的 blog.nas，导致旧 AAAA 未清理：
//      a) cd-a(customDomain=blog.alanmaster.top) + legacy-l(externalDomain=blog.cdn.example.com)：
//         PATCH cd-a 改 customDomain，preview 与真实执行均清理旧根域 blog.nas 与 CNAME blog；
//      b) 同根 legacy externalDomain（blog.cdn.alanmaster.top）共享仍跳过清理。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；global.fetch mock
// （测试服务器自身请求走 realFetch）；收尾关闭 server、清定时器/调度器、恢复 Module._load/fetch/env、
// 删除临时目录，不触碰仓库 data/。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-r2-fix-v2-'));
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

const { CONFIG_PATH, defaultConfig } = configMod;
const { GATEWAY_RULE_NAME } = constants;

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
  cfg.esa.siteName = 'v2-site';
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

function setCnameRecords(records) {
  state.taskDetailByKey.T_CNAME.Records = records;
  state.tasks[0].Records = records;
}

function recordSubs(taskKey) {
  return state.taskDetailByKey[taskKey].Records.map(
    (x) => x.SyncRecordData?.SubDomainName || x.SubDomain || '',
  );
}

function aaaaSubs() {
  return recordSubs('T_AAAA');
}

function cnameSubs() {
  return recordSubs('T_CNAME');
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
// 1. W2-A-LEGACY-SHARED-AAAA：legacy 分支共享 AAAA 保护
// ============================================================

test('V2-1a legacy 应用 originDomain=blog.nas 与 pfx-b(prefix=blog) 共享：PATCH prefix 不删除 blog.nas，CNAME 清理语义保留', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    makeApp('legacy-a', 'a', {
      name: 'Legacy A',
      originDomain: 'blog.nas.alanmaster.top',
      originHostHeader: 'a.nas.alanmaster.top',
      luckyEnabled: false,
      esaEnabled: false,
    }),
    makeApp('pfx-b', 'blog', {
      name: 'PFX B',
      luckyEnabled: false,
      esaEnabled: true,
    }),
  ];
  writeCfg(cfg);
  setCnameRecords([nestedRecord('CNAME', 'a.cdn', { CNAMEContent: 'a.cdn.alanmaster.top.a1.inittt.com' })]);
  setAaaaRecords([
    nestedRecord('AAAA', 'blog.nas', { ipv6Address: '{ipv6Addr}' }),
    nestedRecord('AAAA', 'a.nas', { ipv6Address: '{ipv6Addr}' }),
  ]);

  const pre = await previewPatch('/api/apps/legacy-a', { prefix: 'a2' });
  assert.equal(pre.status, 200, pre.text);
  assert.equal(pre.data.preview, true);
  const previewTargets = pre.data.plan.willDeleteOldDdnsTargets;
  assert.equal(
    previewTargets.some((t) => t.type === 'AAAA' && t.sub === 'blog.nas'),
    false,
    `preview 不得把 pfx-b 仍在使用的 blog.nas 列为 AAAA 清理目标：${JSON.stringify(previewTargets)}`,
  );
  assert.ok(
    previewTargets.some((t) => t.type === 'CNAME' && t.sub === 'a.cdn'),
    `legacy 旧 host 的 CNAME 清理语义应保留：${JSON.stringify(previewTargets)}`,
  );
  assert.equal(state.ddnsPuts.length, 0, 'preview 不应改写 DDNS');

  const r = await patchJson('/api/apps/legacy-a', { prefix: 'a2' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.equal(readCfgFile().apps.find((a) => a.id === 'legacy-a').prefix, 'a2');
  const ddnsLog = r.data.logs.find((l) => l.step === 'DDNS 旧记录');
  assert.ok(ddnsLog, `应记录 DDNS 旧记录清理：${JSON.stringify(r.data.logs)}`);
  assert.match(String(ddnsLog.detail), /a\.cdn \(CNAME\)/);
  assert.equal(String(ddnsLog.detail).includes('blog.nas'), false, `日志不得记录清理 blog.nas：${ddnsLog.detail}`);
  const subs = aaaaSubs();
  assert.ok(subs.includes('blog.nas'), `pfx-b 依赖的 blog.nas 应保留：${JSON.stringify(subs)}`);
  assert.ok(subs.includes('a.nas'), `legacy 的 originDomain 记录 a.nas 不应被误删：${JSON.stringify(subs)}`);
});

test('V2-1b legacy 应用 prefix=blog 与 cd-a(customDomain=blog.alanmaster.top) 共享：PATCH legacy prefix 不删除 blog.nas', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    makeApp('legacy-a', 'blog', {
      name: 'Legacy Blog',
      luckyEnabled: false,
      esaEnabled: false,
    }),
    makeApp('cd-a', '', {
      name: 'CD A',
      customDomain: 'blog.alanmaster.top',
      luckyEnabled: false,
      esaEnabled: true,
    }),
  ];
  writeCfg(cfg);
  setCnameRecords([nestedRecord('CNAME', 'blog.cdn', { CNAMEContent: 'blog.cdn.alanmaster.top.a1.inittt.com' })]);
  setAaaaRecords([
    nestedRecord('AAAA', 'blog.nas', { ipv6Address: '{ipv6Addr}' }),
    nestedRecord('AAAA', 'keep.nas', { ipv6Address: '{ipv6Addr}' }),
  ]);

  const pre = await previewPatch('/api/apps/legacy-a', { prefix: 'blog2' });
  assert.equal(pre.status, 200, pre.text);
  const previewTargets = pre.data.plan.willDeleteOldDdnsTargets;
  assert.equal(
    previewTargets.some((t) => t.type === 'AAAA' && t.sub === 'blog.nas'),
    false,
    `preview 不得清理 cd-a 仍在使用的 blog.nas：${JSON.stringify(previewTargets)}`,
  );
  assert.ok(
    previewTargets.some((t) => t.type === 'CNAME' && t.sub === 'blog.cdn'),
    `legacy 旧 host CNAME 仍应清理：${JSON.stringify(previewTargets)}`,
  );

  const r = await patchJson('/api/apps/legacy-a', { prefix: 'blog2' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  const ddnsLog = r.data.logs.find((l) => l.step === 'DDNS 旧记录');
  if (ddnsLog) {
    assert.equal(String(ddnsLog.detail).includes('blog.nas'), false, `日志不得记录清理 blog.nas：${ddnsLog.detail}`);
  }
  const subs = aaaaSubs();
  assert.ok(subs.includes('blog.nas'), `cd-a 依赖的 blog.nas 应保留：${JSON.stringify(subs)}`);
  assert.ok(subs.includes('keep.nas'));
});

test('V2-1c 对照：孤立 legacy 应用 originDomain=home.example.com 仍按 legacy-1 语义清理', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    makeApp('legacy-solo', 'site', {
      name: 'Legacy Solo',
      externalDomain: 'site.example.com',
      originDomain: 'home.example.com',
      originHostHeader: 'site.example.com',
      luckyEnabled: false,
      esaEnabled: false,
    }),
  ];
  writeCfg(cfg);
  state.esaRecords = [esaRecord('site.example.com', 'site.example.com.a1.inittt.com', 'home.example.com')];
  setCnameRecords([
    nestedRecord('CNAME', 'site.example.com', { CNAMEContent: 'site.example.com.a1.inittt.com' }),
    nestedRecord('CNAME', 'keep', { CNAMEContent: 'keep.example.com.a1.inittt.com' }),
  ]);
  setAaaaRecords([
    nestedRecord('AAAA', 'home.example.com', { ipv6Address: '{ipv6Addr}' }),
    nestedRecord('AAAA', 'site.nas', { ipv6Address: '{ipv6Addr}' }),
  ]);

  const pre = await previewPatch('/api/apps/legacy-solo', { prefix: 'site2' });
  assert.equal(pre.status, 200, pre.text);
  assert.deepEqual(
    pre.data.plan.willDeleteOldDdnsTargets,
    [
      { sub: 'site.example.com', type: 'CNAME' },
      { sub: 'home.example.com', type: 'AAAA' },
    ],
    '孤立 legacy 应用仍应清理真实旧 host 与 originDomain',
  );

  const r = await patchJson('/api/apps/legacy-solo', { prefix: 'site2' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.deepEqual(state.esaRecords, [], '旧 ESA 域名应被清理');
  assert.deepEqual(cnameSubs(), ['keep'], `仅保留无关 CNAME：${JSON.stringify(cnameSubs())}`);
  assert.deepEqual(aaaaSubs(), ['site.nas'], `仅清理真实 originDomain AAAA，保留 prefix 记录：${JSON.stringify(aaaaSubs())}`);
});

// ============================================================
// 2. W2-A-SITEROOT-OVERPROTECT：共享判定比较实际写入 siteRoot
// ============================================================

test('V2-2a 域外 legacy externalDomain 不误判共享：PATCH cd-a 改 customDomain 清理旧根域 blog.nas 与 CNAME blog', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    makeApp('cd-a', '', {
      name: 'CD A',
      customDomain: 'blog.alanmaster.top',
      esaEnabled: true,
      luckyEnabled: false,
    }),
    makeApp('legacy-l', 'legacy', {
      name: 'Legacy L',
      externalDomain: 'blog.cdn.example.com',
      originDomain: 'legacy.nas.alanmaster.top',
      originHostHeader: 'legacy.nas.alanmaster.top',
      esaEnabled: true,
      luckyEnabled: false,
    }),
  ];
  writeCfg(cfg);
  state.esaRecords = [esaRecord('blog.alanmaster.top', 'blog.alanmaster.top.a1.inittt.com', '')];
  state.esaCerts = certCoverFor('docs.alanmaster.top');
  setCnameRecords([
    nestedRecord('CNAME', 'blog', { CNAMEContent: 'blog.alanmaster.top.a1.inittt.com' }),
    nestedRecord('CNAME', 'keepc', { CNAMEContent: 'keepc.alanmaster.top.a1.inittt.com' }),
  ]);
  setAaaaRecords([
    nestedRecord('AAAA', 'blog.nas', { ipv6Address: '{ipv6Addr}' }),
    nestedRecord('AAAA', 'keep.nas', { ipv6Address: '{ipv6Addr}' }),
  ]);

  const pre = await previewPatch('/api/apps/cd-a', { customDomain: 'docs.alanmaster.top' });
  assert.equal(pre.status, 200, pre.text);
  assert.deepEqual(
    pre.data.plan.willDeleteOldDdnsTargets,
    [
      { sub: 'blog', type: 'CNAME' },
      { sub: 'blog.nas', type: 'AAAA' },
    ],
    `域外 externalDomain 写入 example.com 根域，不应阻止清理根域旧 blog.nas：${JSON.stringify(pre.data.plan.willDeleteOldDdnsTargets)}`,
  );
  assert.equal(pre.data.plan.willDeleteOldDdnsAaaa, true);
  assert.equal(state.ddnsPuts.length, 0, 'preview 不应改写 DDNS');

  const r = await patchJson('/api/apps/cd-a', { customDomain: 'docs.alanmaster.top' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  const ddnsLog = r.data.logs.find((l) => l.step === 'DDNS 旧记录');
  assert.ok(ddnsLog, `应记录 DDNS 旧记录清理：${JSON.stringify(r.data.logs)}`);
  assert.match(String(ddnsLog.detail), /blog \(CNAME\)/);
  assert.match(String(ddnsLog.detail), /blog\.nas \(AAAA\)/);
  const subs = aaaaSubs();
  assert.equal(subs.includes('blog.nas'), false, `旧根域 blog.nas 应被清理：${JSON.stringify(subs)}`);
  assert.ok(subs.includes('docs.nas'), `cd-a 新派生 docs.nas 应写入：${JSON.stringify(subs)}`);
  assert.ok(subs.includes('keep.nas'));
  const cnames = cnameSubs();
  assert.equal(cnames.includes('blog'), false, `旧根域 CNAME blog 应被清理：${JSON.stringify(cnames)}`);
  assert.ok(cnames.includes('docs'), `新 CNAME docs 应写入：${JSON.stringify(cnames)}`);
  assert.ok(cnames.includes('keepc'));
});

test('V2-2b 同根 legacy externalDomain（blog.cdn.alanmaster.top）共享 blog.nas 仍跳过清理', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    makeApp('cd-a', '', {
      name: 'CD A',
      customDomain: 'blog.alanmaster.top',
      esaEnabled: true,
      luckyEnabled: false,
    }),
    makeApp('legacy-b', 'legacyb', {
      name: 'Legacy B',
      externalDomain: 'blog.cdn.alanmaster.top',
      esaEnabled: true,
      luckyEnabled: false,
    }),
  ];
  writeCfg(cfg);
  state.esaCerts = certCoverFor('docs.alanmaster.top');
  setAaaaRecords([nestedRecord('AAAA', 'blog.nas', { ipv6Address: '{ipv6Addr}' })]);

  const pre = await previewPatch('/api/apps/cd-a', { customDomain: 'docs.alanmaster.top' });
  assert.equal(pre.status, 200, pre.text);
  const previewTargets = pre.data.plan.willDeleteOldDdnsTargets;
  assert.equal(
    previewTargets.some((t) => t.type === 'AAAA' && t.sub === 'blog.nas'),
    false,
    `同根 externalDomain 仍共享根域 blog.nas，preview 不得清理：${JSON.stringify(previewTargets)}`,
  );
  assert.equal(pre.data.plan.willDeleteOldDdnsAaaa, false);

  const r = await patchJson('/api/apps/cd-a', { customDomain: 'docs.alanmaster.top' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.ok(aaaaSubs().includes('blog.nas'), `同根共享的 blog.nas 应保留：${JSON.stringify(aaaaSubs())}`);
});
