// R2 终审复核链 A（W1-A..W1-E）离线回归：
// W1-A/W1-C：回滚 pending 生命周期统一：writeConfig(restored) 后即持久化完整待办状态，
//   planDeploy 预演失败 / 清理失败 / 重同步失败 / Lucky 全量同步失败均保留 pending 并返回 ok:false，
//   仅清理 + 重同步 + Lucky 全量同步全部成功后清除 pending；存在 pending 时早退不得返回 ok:true。
// W1-B：恢复后缺少 Lucky 凭据时优先使用恢复前配置凭据清理 DDNS；仍无法清理必须报错、保留 pending、
//   不虚报 cleanedCount、返回 ok:false。
// W1-D：customDomain+originDomain 掩盖 prefix 变化时，按规范化 DDNS 目标差集清理新前缀派生的 AAAA。
// W1-E：esaNeeded 使用 ESA 语义签名，仅 Lucky parts 部署回滚不依赖 ESA 可达性。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；global.fetch mock
// （测试服务器自身请求走 realFetch）；收尾关闭 server、恢复 Module._load/fetch/env、清定时器/调度器、
// 删临时目录，不触碰仓库 data/。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-r2-fix-w1-'));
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
// W1-A：PATCH prefix 自动回滚，回滚预演 ESA 失败 → pending 保留；恢复后重试清理新前缀残留
// ============================================================

test('W1-A PATCH prefix 回滚时 ESA 预演失败：首次 rolledBack:false 并生成 pending；恢复后重试清理 newpfx 残留', async () => {
  state.probeHandler = (target) => {
    if (target.hostname.includes('newpfx')) {
      state.failEsaList = true;
      return jsonResponse({ error: 'upstream down' }, 503);
    }
    return jsonResponse({ ok: true });
  };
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

  const r = await patchJson('/api/apps/app-a', { prefix: 'newpfx' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.rolledBack, false, `ESA 预演失败时不得报告已回滚成功：${JSON.stringify(r.data.logs)}`);
  assert.ok(r.data.rollback && r.data.rollback.ok === false, `rollback.ok 应为 false：${JSON.stringify(r.data.rollback)}`);
  assert.match(String(r.data.rollback.error || ''), /预演|ESA|失败/);

  // 首次失败必须留下 pending（含新前缀 ESA/DDNS 待清理目标）
  const pending = readPendingFile();
  assert.ok(pending && typeof pending === 'object', '预演失败后必须持久化待清理状态');
  assert.ok(
    Array.isArray(pending.esaDomains) && pending.esaDomains.includes('newpfx.cdn.alanmaster.top'),
    `pending 应记录新前缀 ESA 域名：${JSON.stringify(pending)}`,
  );
  assert.ok(
    Array.isArray(pending.ddnsTargets) &&
      pending.ddnsTargets.some((t) => t.type === 'CNAME' && t.sub === 'newpfx.cdn') &&
      pending.ddnsTargets.some((t) => t.type === 'AAAA' && t.sub === 'newpfx.nas'),
    `pending 应记录新前缀 DDNS 目标：${JSON.stringify(pending)}`,
  );
  assert.equal(readCfgFile().apps.find((a) => a.id === 'app-a').prefix, 'oldpfx', '配置应已恢复旧 prefix');

  // 恢复 ESA 后重试回滚（空 body 选取最新部署前快照）
  state.failEsaList = false;
  const retry = await postJson('/api/deploy/rollback', {});
  assert.equal(retry.status, 200, retry.text);
  assert.equal(retry.data.ok, true, retry.text);

  assert.equal(
    esaNames().some((n) => n.startsWith('newpfx.')),
    false,
    `新前缀 ESA 记录应被清理：${JSON.stringify(esaNames())}`,
  );
  assert.ok(
    esaNames().includes('oldpfx.cdn.alanmaster.top'),
    `旧前缀 ESA 记录应恢复：${JSON.stringify(esaNames())}`,
  );
  const subs = ddnsSubs();
  assert.equal(subs.some((s) => s.includes('newpfx')), false, `新前缀 DDNS 残留应清理：${JSON.stringify(subs)}`);
  assert.ok(subs.includes('CNAME:oldpfx.cdn'), `旧前缀 DDNS CNAME 应恢复：${JSON.stringify(subs)}`);
  assert.ok(subs.includes('AAAA:oldpfx.nas'), `旧前缀 DDNS AAAA 应恢复：${JSON.stringify(subs)}`);
  assert.equal(
    ruleProxies().some((p) => JSON.stringify(p?.Domains || []).includes('newpfx')),
    false,
    `Lucky 不得残留新 prefix：${JSON.stringify(ruleProxies())}`,
  );
  assert.ok(
    ruleProxies().some((p) => p.Key === managedKey('app-a') && p.Enable !== false && JSON.stringify(p.Domains || []).includes('oldpfx')),
    `Lucky 旧前缀规则应启用：${JSON.stringify(ruleProxies())}`,
  );
  assert.equal(fs.existsSync(PENDING_FILE), false, '完整成功回滚后应清除 pending');
});

// ============================================================
// W1-B（缺凭据）：恢复后无 Lucky 凭据且无 before 凭据 → 不得跳过并返回 ok:true
// ============================================================

test('W1-B 恢复后缺少 Lucky 凭据：DDNS 清理不得静默跳过，重试仍缺凭据返回 ok:false 并保留 pending', async () => {
  const xddnsApp = makeApp('xddns', 'xddns', {
    esaEnabled: true,
    luckyEnabled: false,
    target: 'http://192.168.1.53:8080',
  });
  const cfg = baseConfig({
    autoRollback: false,
    apps: [xddnsApp],
    luckyOpenToken: '',
  });
  writeCfg(cfg);
  // 部署前快照：apps=[] 且 Lucky 无凭据
  const snapCfg = baseConfig({ apps: [], luckyOpenToken: '' });
  writePreDeploySnapshot('snapshot-20260102T000000-w1b0001.json', snapCfg);

  seedEsaRecord('xddns.cdn.alanmaster.top', 'xddns.nas.alanmaster.top', 'esa-xddns');
  state.taskDetailByKey.T_CNAME.Records = [ddnsRecord('CNAME', 'xddns.cdn', 'xddns.cdn.mock-cname.test')];
  state.taskDetailByKey.T_AAAA.Records = [ddnsRecord('AAAA', 'xddns.nas', '2001:db8::53')];
  state.tasks[0].Records = clone(state.taskDetailByKey.T_CNAME.Records);
  state.tasks[1].Records = clone(state.taskDetailByKey.T_AAAA.Records);

  state.failEsaDelete = true;
  const first = await postJson('/api/deploy/rollback', {});
  assert.equal(first.status, 500, first.text);
  assert.equal(first.data.ok, false, '清理失败不得返回 ok:true');
  assert.ok(fs.existsSync(PENDING_FILE), '首轮失败必须留下 pending');
  const pending1 = readPendingFile();
  assert.ok(
    pending1.ddnsTargets.some((t) => t.type === 'CNAME' && t.sub === 'xddns.cdn') &&
      pending1.ddnsTargets.some((t) => t.type === 'AAAA' && t.sub === 'xddns.nas'),
    `pending 应保留 DDNS 待清理目标：${JSON.stringify(pending1)}`,
  );
  assert.equal(pending1.beforeLucky, null, 'before 也无 Lucky 凭据时不应记录凭据快照');

  // 恢复 ESA 删除能力，但 Lucky 凭据仍缺：DDNS 清理仍未完成，必须 fail 并保留 pending
  state.failEsaDelete = false;
  const retry = await postJson('/api/deploy/rollback', {});
  assert.equal(retry.status, 500, retry.text);
  assert.equal(retry.data.ok, false, 'DDNS 清理被跳过时不得返回 ok:true');
  const retryText = String(retry.data.error || '');
  assert.match(retryText, /Lucky|DDNS|凭据/);
  const retryLogs = logsText(retry.data.logs);
  assert.match(retryLogs, /未配置 Lucky 凭据|DDNS/);
  assert.equal(
    /清理\s+\d+\s+项回滚前远端资源/.test(retryLogs),
    false,
    `DDNS 未清理时不得虚报清理数量：${retryLogs}`,
  );
  const pending2 = readPendingFile();
  assert.ok(pending2 && typeof pending2 === 'object', '凭据仍缺时 pending 必须保留');
  assert.equal(
    new Set(pending2.esaDomains).size,
    pending2.esaDomains.length,
    `pending ESA 域名不得重复：${JSON.stringify(pending2)}`,
  );
  const ddnsKeys = pending2.ddnsTargets.map((t) => `${t.type}:${t.sub}`).sort();
  assert.deepEqual(ddnsKeys, ['AAAA:xddns.nas', 'CNAME:xddns.cdn'], `pending DDNS 目标应保留且去重：${JSON.stringify(pending2)}`);
  // DDNS 记录仍在（未清理）
  const subs = ddnsSubs();
  assert.ok(subs.includes('CNAME:xddns.cdn'), `DDNS CNAME 应仍在：${JSON.stringify(subs)}`);
  assert.ok(subs.includes('AAAA:xddns.nas'), `DDNS AAAA 应仍在：${JSON.stringify(subs)}`);
});

test('W1-B 恢复后缺 Lucky 凭据但恢复前配置有凭据：改用 before 凭据清理 CNAME/AAAA，重试后成功清除 pending', async () => {
  const xddnsApp = makeApp('xddns', 'xddns', {
    esaEnabled: true,
    luckyEnabled: false,
    target: 'http://192.168.1.53:8080',
  });
  const cfg = baseConfig({ autoRollback: false, apps: [xddnsApp] });
  writeCfg(cfg);
  // 快照缺少 Lucky 凭据（openToken 为空）
  const snapCfg = baseConfig({ apps: [], luckyOpenToken: '' });
  writePreDeploySnapshot('snapshot-20260102T000100-w1b0002.json', snapCfg);

  seedEsaRecord('xddns.cdn.alanmaster.top', 'xddns.nas.alanmaster.top', 'esa-xddns');
  state.taskDetailByKey.T_CNAME.Records = [ddnsRecord('CNAME', 'xddns.cdn', 'xddns.cdn.mock-cname.test')];
  state.taskDetailByKey.T_AAAA.Records = [ddnsRecord('AAAA', 'xddns.nas', '2001:db8::54')];
  state.tasks[0].Records = clone(state.taskDetailByKey.T_CNAME.Records);
  state.tasks[1].Records = clone(state.taskDetailByKey.T_AAAA.Records);

  state.failEsaDelete = true;
  const first = await postJson('/api/deploy/rollback', {});
  assert.equal(first.status, 500, first.text);
  assert.equal(first.data.ok, false);
  assert.ok(fs.existsSync(PENDING_FILE), 'ESA 删除失败必须留下 pending');
  const pending1 = readPendingFile();
  assert.ok(pending1.beforeLucky && pending1.beforeLucky.openToken === LUCKY_OPEN_TOKEN, `pending 应保存恢复前 Lucky 凭据用于重试：${JSON.stringify(pending1.beforeLucky)}`);
  // 首轮已用 before 凭据清理 CNAME/AAAA
  const subsAfterFirst = ddnsSubs();
  assert.equal(subsAfterFirst.some((s) => s.includes('xddns')), false, `首轮应使用 before 凭据清理 DDNS：${JSON.stringify(subsAfterFirst)}`);
  assert.ok(esaNames().includes('xddns.cdn.alanmaster.top'), 'ESA 记录此时仍应残留');

  // 重试：ESA 清理成功；DDNS 目标已清空，pending 完整收官后清除
  state.failEsaDelete = false;
  const retry = await postJson('/api/deploy/rollback', {});
  assert.equal(retry.status, 200, retry.text);
  assert.equal(retry.data.ok, true, retry.text);
  assert.equal(esaNames().some((n) => n.includes('xddns')), false, `ESA 记录应被清理：${JSON.stringify(esaNames())}`);
  assert.equal(ddnsSubs().some((s) => s.includes('xddns')), false, `DDNS 记录应保持已清理：${JSON.stringify(ddnsSubs())}`);
  assert.equal(fs.existsSync(PENDING_FILE), false, '完整成功后应清除 pending');
});

// ============================================================
// W1-C：清理成功后 Lucky 同步失败不得提前清除 pending；第三次重试移除孤儿规则
// ============================================================

test('W1-C 清理成功后 Lucky PUT 失败：pending 不得提前清除；第三次重试 Lucky 恢复后移除孤儿规则', async () => {
  state.probeHandler = (target) => {
    if (target.hostname.includes('rbempty')) {
      // 让首轮回滚的 Lucky 全量同步 PUT 也失败，确保孤儿规则保留到第三次重试
      state.failRulePutsRemaining = 1;
      return jsonResponse({ error: 'upstream down' }, 503);
    }
    return jsonResponse({ ok: true });
  };
  state.failEsaDelete = true;
  const cfg = baseConfig({ autoRollback: true, apps: [] });
  writeCfg(cfg);

  const imported = await postJson('/api/apps/import', {
    app: {
      schema: 'edgelink-app/v1',
      name: 'Rollback Empty Import',
      prefix: 'rbempty',
      target: 'http://192.168.1.54:8080',
      luckyEnabled: true,
      esaEnabled: true,
    },
    deploy: true,
  });
  assert.equal(imported.status, 200, imported.text);
  assert.equal(imported.data.rolledBack, false, `首轮 ESA 删除失败不得报告回滚成功：${JSON.stringify(imported.data.rollback)}`);
  assert.ok(imported.data.rollback && imported.data.rollback.ok === false);
  // 导入应用 id 由服务端随机生成；确认其受管 Lucky 子规则仍在（首轮 Lucky PUT 被注入失败）
  const rbId = imported.data.app && imported.data.app.id;
  assert.ok(rbId, `导入响应应带应用 id：${imported.text}`);
  const rbProxy = ruleProxies().find((p) => p.Key === managedKey(rbId));
  assert.ok(rbProxy, `Lucky 应存在 rbempty 启用受管规则：${JSON.stringify(ruleProxies())}`);
  assert.ok(JSON.stringify(rbProxy.Domains || []).includes('rbempty'), '孤儿规则域名应包含 rbempty');
  const pending1 = readPendingFile();
  assert.ok(pending1 && typeof pending1 === 'object', '首轮失败应留下 pending');
  assert.ok(pending1.esaDomains.includes('rbempty.cdn.alanmaster.top'));
  assert.equal(pending1.luckySync, true, 'pending 应记录待 Lucky 同步意图');

  // 第二轮：ESA 恢复，但 Lucky PUT 失败 → ok:false 且 pending 必须保留
  state.failEsaDelete = false;
  state.failRulePutsRemaining = 1;
  const second = await postJson('/api/deploy/rollback', {});
  assert.equal(second.status, 500, second.text);
  assert.equal(second.data.ok, false, 'Lucky 同步失败不得返回 ok:true');
  assert.match(String(second.data.error || ''), /Lucky|失败/);
  assert.ok(fs.existsSync(PENDING_FILE), '清理成功但 Lucky 同步失败时 pending 不得提前清除');
  const pending2 = readPendingFile();
  assert.ok(pending2 && pending2.luckySync === true, `Lucky 同步失败后 pending 应保留同步意图：${JSON.stringify(pending2)}`);
  assert.ok(
    ruleProxies().some((p) => p.Key === managedKey(rbId)),
    'Lucky PUT 失败时孤儿规则仍在',
  );

  // 第三轮：Lucky 恢复 → 移除孤儿规则、清除 pending、返回 ok:true
  state.failRulePutsRemaining = 0;
  const third = await postJson('/api/deploy/rollback', {});
  assert.equal(third.status, 200, third.text);
  assert.equal(third.data.ok, true, third.text);
  assert.equal(
    ruleProxies().some((p) => p && p.Key === managedKey(rbId)),
    false,
    `第三次重试后 Lucky 孤儿规则应被移除：${JSON.stringify(ruleProxies())}`,
  );
  assert.equal(esaNames().some((n) => n.includes('rbempty')), false);
  assert.equal(fs.existsSync(PENDING_FILE), false, '完整成功后应清除 pending');
});

// ============================================================
// W1-D：customDomain+originDomain 掩盖 prefix 变化时仍清理新前缀派生 AAAA
// ============================================================

test('W1-D customDomain+originDomain 掩盖 prefix 变化：回滚清理 docs.nas，保留 home/blog.nas', async () => {
  state.esaCerts = certCover(['blog.example.com', '*.cdn.alanmaster.top']);
  state.failRulePutsRemaining = 1;
  const cfg = baseConfig({
    autoRollback: true,
    apps: [
      makeApp('app-a', '', {
        name: 'Mixed Blog',
        customDomain: 'blog.example.com',
        originDomain: 'home.alanmaster.top',
        originHostHeader: 'home.alanmaster.top',
        esaEnabled: true,
        luckyEnabled: true,
        target: 'http://192.168.1.10:8080',
      }),
    ],
  });
  writeCfg(cfg);
  seedEsaRecord('blog.example.com', 'home.alanmaster.top', 'esa-blog');
  state.taskDetailByKey.T_AAAA.Records = [
    ddnsRecord('AAAA', 'home', '2001:db8::10'),
    ddnsRecord('AAAA', 'blog.nas', '2001:db8::11'),
  ];
  state.taskDetailByKey.T_CNAME.Records = [];
  state.tasks[0].Records = clone(state.taskDetailByKey.T_CNAME.Records);
  state.tasks[1].Records = clone(state.taskDetailByKey.T_AAAA.Records);

  const r = await patchJson('/api/apps/app-a', { prefix: 'docs' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true, r.text);
  assert.equal(r.data.rolledBack, true, `Lucky PUT 失败应触发自动回滚：${JSON.stringify(r.data.logs)}`);
  assert.ok(r.data.rollback && r.data.rollback.ok === true, `回滚应成功：${JSON.stringify(r.data.rollback)}`);

  const disk = readCfgFile().apps.find((a) => a.id === 'app-a');
  assert.equal(disk.prefix, '', '应恢复旧 prefix');
  assert.equal(disk.customDomain, 'blog.example.com');
  assert.equal(disk.originDomain, 'home.alanmaster.top');

  const subs = ddnsSubs();
  assert.equal(subs.includes('AAAA:docs.nas'), false, `新前缀派生 AAAA docs.nas 应被清理：${JSON.stringify(subs)}`);
  assert.ok(subs.includes('AAAA:home'), `originDomain 对应 AAAA home 应保留：${JSON.stringify(subs)}`);
  assert.ok(subs.includes('AAAA:blog.nas'), `恢复后 customDomain 派生 AAAA blog.nas 应恢复：${JSON.stringify(subs)}`);
  assert.equal(fs.existsSync(PENDING_FILE), false, '完整成功回滚后不应残留 pending');
});

// ============================================================
// W1-E：仅 Lucky parts 部署收尾不依赖 ESA（esaNeeded 使用 ESA 语义签名）
// ============================================================

test('W1-E 仅 Lucky parts 修改 target：ESA 不可达（listRecords 抛错）时自动回滚仍成功', async () => {
  state.failEsaList = true;
  state.failRulePutsRemaining = 1;
  const oldApp = makeApp('app-a', 'mixp', {
    esaEnabled: true,
    luckyEnabled: true,
    target: 'http://192.168.1.10:8080',
  });
  const cfg = baseConfig({ autoRollback: true, apps: [oldApp] });
  writeCfg(cfg);
  seedEsaRecord('mixp.cdn.alanmaster.top', 'mixp.nas.alanmaster.top', 'esa-mixp');

  const nextApp = { ...oldApp, target: 'http://192.168.1.20:9090' };
  const r = await postJson('/api/deploy', {
    appId: 'app-a',
    parts: ['lucky'],
    config: { apps: [nextApp] },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true, r.text);
  assert.equal(r.data.rolledBack, true, `仅 Lucky 变更回滚不得依赖 ESA：${JSON.stringify(r.data.logs)}`);
  assert.ok(r.data.rollback && r.data.rollback.ok === true, `rollback.ok 应为 true：${JSON.stringify(r.data.rollback)}`);

  assert.equal(readCfgFile().apps.find((a) => a.id === 'app-a').target, 'http://192.168.1.10:8080');
  assert.equal(
    state.esaCalls.length,
    0,
    `仅 Lucky parts 回滚不应触达 ESA：${JSON.stringify(state.esaCalls)}`,
  );
  assert.ok(
    ruleProxies().some(
      (p) => p && p.Key === managedKey('app-a') && JSON.stringify(p.Locations || []).includes('http://192.168.1.10:8080'),
    ),
    `Lucky 应恢复旧 target：${JSON.stringify(ruleProxies())}`,
  );
  assert.equal(
    ruleProxies().some((p) => JSON.stringify(p?.Locations || []).includes('http://192.168.1.20:9090')),
    false,
    'Lucky 不得保留新 target',
  );
  assert.equal(fs.existsSync(PENDING_FILE), false, '完整成功回滚后不应残留 pending');
});
