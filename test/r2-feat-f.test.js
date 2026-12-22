// R2 新功能后端 F6 验收（部署后健康验证门禁与失败自动回滚，含一键回滚此次部署）离线测试。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；
// global.fetch mock（测试服务器自身请求走 realFetch）；收尾关闭 server、恢复 Module._load 与 fetch、
// 清定时器、删临时目录。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-r2-feat-f-'));
const CFG = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;
delete process.env.EDGELINK_TRUST_PROXY;

const MASK = '********';
const X_HEADER = 'X-Panel-Token';
const CONFIG_API = '/api/config';
const PANEL_PLAIN = 'feat-f-panel-plain-0001';
const READ_PLAIN = 'feat-f-read-token-plain-0001';
const OPS_PLAIN = 'feat-f-ops-token-plain-0001';
const RESTRICTED_OPS_PLAIN = 'feat-f-restricted-ops-plain-0001';
const HOOK_URL = 'http://203.0.113.10/hook';
const PRE_DEPLOY_LABEL = '部署前自动备份';

const state = {
  rules: [],
  rulePuts: [],
  rulePosts: [],
  luckyPutAttempts: 0,
  failLuckyPut: false,
  tasks: [],
  ddnsPuts: [],
  esaRecords: [],
  nextEsaId: 601,
  esaCalls: [],
  esaCerts: [],
  esaFailPrefix: '',
  probeCalls: [],
  probeHandler: null,
  hookCalls: [],
  hookStatus: 200,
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
  async listRecords(request) {
    state.esaCalls.push({ method: 'listRecords', request });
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
    return { body: { result: state.esaCerts } };
  }
  async createRecord(request) {
    state.esaCalls.push({ method: 'createRecord', request });
    const name = String(request.recordName || '');
    if (state.esaFailPrefix && name.includes(state.esaFailPrefix)) {
      throw new Error('mock ESA 创建失败');
    }
    const record = {
      recordId: state.nextEsaId++,
      recordName: name,
      recordType: request.type || 'CNAME',
      data: request.data ? { ...request.data } : { value: '' },
      recordCname: `${name}.mock-cname.test`,
      proxied: !!request.proxied,
      hostPolicy: request.hostPolicy || 'follow_origin_domain',
      ttl: request.ttl ?? 1,
      recordSourceType: request.sourceType || 'Domain',
      bizName: request.bizName || 'web',
      comment: request.comment || '',
    };
    state.esaRecords.push(record);
    return { body: {} };
  }
  async updateRecord(request) {
    state.esaCalls.push({ method: 'updateRecord', request });
    const record = state.esaRecords.find(
      (item) =>
        Number(item.recordId) === Number(request.recordId) || item.recordName === request.recordName,
    );
    if (record) {
      if (request.data) record.data = { ...request.data };
      if (request.proxied !== undefined) record.proxied = !!request.proxied;
      if (request.hostPolicy !== undefined) record.hostPolicy = request.hostPolicy;
      if (request.ttl !== undefined) record.ttl = request.ttl;
      if (request.sourceType !== undefined) record.recordSourceType = request.sourceType;
      if (request.bizName !== undefined) record.bizName = request.bizName;
      if (request.comment !== undefined) record.comment = request.comment;
    }
    return { body: {} };
  }
  async deleteRecord(request) {
    state.esaCalls.push({ method: 'deleteRecord', request });
    state.esaRecords = state.esaRecords.filter(
      (item) => Number(item.recordId) !== Number(request.recordId),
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
const deployLib = require('../lib/deploy');
const notifyLib = require('../lib/notify');
const oplog = require('../lib/oplog');
const scopesMod = require('../middleware/scopes');
const authMod = require('../middleware/auth');
const luckyLib = require('../lib/lucky');

const {
  CONFIG_PATH,
  defaultConfig,
  readConfig,
  mergeConfig,
  sanitizeConfig,
  findPrivilegedConfigChanges,
} = configMod;
const { SNAPSHOT_DIR, saveSnapshot, loadSnapshot } = snapshotsLib;
const { readOperations, clearOperations } = oplog;
const { GATEWAY_RULE_NAME, LIVE_CHECK_INTERVAL_MS, LIVE_CHECK_MAX_ATTEMPTS } = constants;

const realFetch = global.fetch;
const origInterval = constants.LIVE_CHECK_INTERVAL_MS;
const origMaxAttempts = constants.LIVE_CHECK_MAX_ATTEMPTS;
const origVerifyEnv = process.env.EDGELINK_DEPLOY_VERIFY_TIMEOUT_MS;
let serverOrigin = null;
let httpServer = null;
let baseUrl = '';

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function jsonResponse(status, payload) {
  const text = JSON.stringify(payload);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers({ 'content-type': 'application/json' }),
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

  if (target.hostname === '203.0.113.10') {
    state.hookCalls.push({ url: String(url), method, body });
    return jsonResponse(state.hookStatus, { ok: true });
  }
  if (target.hostname === 'cloudflare-dns.com') {
    return jsonResponse(200, { Status: 1, Answer: [] });
  }
  if (target.hostname.endsWith('.alanmaster.top')) {
    state.probeCalls.push({ url: String(url), hostname: target.hostname, method });
    if (typeof state.probeHandler === 'function') {
      return state.probeHandler(target, method, opts);
    }
    return jsonResponse(200, { ok: true });
  }

  const api = target.pathname.includes('/api')
    ? target.pathname.slice(target.pathname.indexOf('/api'))
    : target.pathname;
  state.fetchCalls.push({ url: String(url), method, api, body, host: target.hostname });

  let payload = { ret: 0 };
  if (api === '/api/info') {
    payload = { ret: 0 };
  } else if (api === '/api/login') {
    payload = { ret: 0, token: 'feat-e-fresh-lucky-token' };
  } else if (api === '/api/webservice/rules' && method === 'GET') {
    payload = { ret: 0, ruleList: state.rules };
  } else if (api === '/api/webservice/rules' && method === 'POST') {
    const rule = { ...(body || {}) };
    rule.RuleKey = rule.RuleKey || `mock-rule-${state.rules.length + 1}`;
    state.rules.push(rule);
    state.rulePosts.push(body);
    payload = { ret: 0, ruleKey: rule.RuleKey };
  } else if (/^\/api\/webservice\/rule\//.test(api) && method === 'PUT') {
    state.luckyPutAttempts += 1;
    if (state.failLuckyPut) {
      payload = { ret: 1, msg: 'mock lucky put failed' };
    } else {
      const ruleKey = decodeURIComponent(api.slice('/api/webservice/rule/'.length));
      const idx = state.rules.findIndex((rule) => rule && rule.RuleKey === ruleKey);
      if (idx >= 0) state.rules[idx] = body;
      else state.rules.push(body);
      state.rulePuts.push(body);
      payload = { ret: 0 };
    }
  } else if (api === '/api/ddnstasklist') {
    payload = { ret: 0, data: state.tasks };
  } else if (/^\/api\/ddns\/task\//.test(api) && method === 'GET') {
    const key = decodeURIComponent(api.slice('/api/ddns/task/'.length));
    const task = state.tasks.find((item) => item.TaskKey === key) || { TaskKey: key, Records: [] };
    payload = { ret: 0, task };
  } else if (api === '/api/ddns' && method === 'PUT') {
    const key = target.searchParams.get('key') || '';
    state.ddnsPuts.push({ key, body });
    const idx = state.tasks.findIndex((item) => item.TaskKey === key);
    if (idx >= 0) state.tasks[idx] = body;
    else state.tasks.push(body);
    payload = { ret: 0 };
  } else if (/^\/api\/ddns\/manualSync\//.test(api)) {
    payload = { ret: 0 };
  } else if (api === '/api/ssl' && method === 'GET') {
    payload = { ret: 0, list: [] };
  } else if (api === '/api/webservice/groups') {
    payload = { ret: 0, list: [] };
  }
  return jsonResponse(200, payload);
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
    target: overrides.target || 'http://192.168.1.10:8080',
    luckyEnabled: overrides.luckyEnabled !== false,
    esaEnabled: overrides.esaEnabled === true,
    webAuth: false,
    status: 'pending',
    ...overrides,
  };
}

function notifyConfig(events = ['deploy_rollback', 'deploy_rollback_failed']) {
  return {
    enabled: true,
    cooldownSec: 0,
    allowPrivateTargets: false,
    channels: [
      {
        id: 'hook-1',
        type: 'webhook',
        name: '钩子',
        url: HOOK_URL,
        token: '',
        chatId: '',
        events,
        enabled: true,
      },
    ],
  };
}

function makeConfig(opts = {}) {
  const cfg = defaultConfig();
  cfg.panel.token = PANEL_PLAIN;
  cfg.lucky.baseUrl = 'http://192.168.1.107:16601';
  cfg.lucky.openToken = 'mock-open-token';
  cfg.lucky.account = '';
  cfg.lucky.password = '';
  cfg.esa.accessKeyId = 'ak';
  cfg.esa.accessKeySecret = 'sk';
  cfg.esa.siteId = 123;
  cfg.esa.siteName = 'example.test';
  cfg.esa.rootDomain = 'alanmaster.top';
  cfg.gateway.ruleKey = 'gw-key-1';
  cfg.deploy = {
    autoRollback: opts.autoRollback === true,
    verifyTimeoutSec: opts.verifyTimeoutSec === undefined ? 60 : opts.verifyTimeoutSec,
  };
  cfg.apps =
    opts.apps ||
    [
      makeApp('app-a', opts.prefix || 'oldp', {
        target: opts.target || 'http://192.168.1.10:8080',
        esaEnabled: opts.esaEnabled === true,
      }),
    ];
  if (opts.esaEnabled === true) {
    // 保留 esaEnabled=true 到 app 上
    cfg.apps = cfg.apps.map((app) => ({ ...app, esaEnabled: true }));
  }
  cfg.panel.tokens = opts.tokens || [];
  cfg.notifications = opts.notifications || {
    enabled: false,
    cooldownSec: 0,
    allowPrivateTargets: false,
    channels: [],
  };
  return cfg;
}

function writeCfg(cfg) {
  fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2), 'utf8');
}

function readCfgFile() {
  return JSON.parse(fs.readFileSync(CFG, 'utf8'));
}

function snapshotDirFiles() {
  try {
    return fs.readdirSync(SNAPSHOT_DIR).filter((name) => name.startsWith('snapshot-') && name.endsWith('.json')).sort();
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

function clearLiveChecks() {
  for (const st of server.liveCheckState.values()) {
    if (st && st.timer) clearTimeout(st.timer);
  }
  server.liveCheckState.clear();
}

function clearSnapshotsDir() {
  try {
    fs.rmSync(SNAPSHOT_DIR, { recursive: true, force: true });
  } catch {
    // 清理失败忽略
  }
}

function blockSnapshotsDir() {
  fs.rmSync(SNAPSHOT_DIR, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.writeFileSync(SNAPSHOT_DIR, 'blocked', 'utf8');
}

function resetState() {
  state.rules = [
    {
      RuleKey: 'gw-key-1',
      RuleName: GATEWAY_RULE_NAME,
      ListenIp: '::',
      ListenPort: 8443,
      ProxyList: [],
    },
  ];
  state.rulePuts = [];
  state.rulePosts = [];
  state.luckyPutAttempts = 0;
  state.failLuckyPut = false;
  state.tasks = [{ TaskKey: 'task-1', DNS: { Name: 'alidns' }, Records: [] }];
  state.ddnsPuts = [];
  state.esaRecords = [];
  state.nextEsaId = 601;
  state.esaCalls = [];
  state.esaCerts = [
    {
      id: 'cert-wild',
      name: 'wildcard',
      commonName: '*.cdn.alanmaster.top',
      sans: ['*.cdn.alanmaster.top'],
      notAfter: '2030-01-01T00:00:00Z',
    },
  ];
  state.esaFailPrefix = '';
  state.probeCalls = [];
  state.probeHandler = null;
  state.hookCalls = [];
  state.hookStatus = 200;
  state.fetchCalls = [];
}

function failProbeHosts(fragment) {
  state.probeHandler = (target) =>
    target.hostname.includes(fragment) ? jsonResponse(503, { error: 'upstream down' }) : jsonResponse(200, { ok: true });
}

async function waitFor(fn, timeoutMs = 1500) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return false;
}

async function http(url, opts = {}, token = PANEL_PLAIN) {
  const headers = {
    'Content-Type': 'application/json',
    ...(token ? { [X_HEADER]: token } : {}),
    ...(opts.headers || {}),
  };
  const res = await realFetch(`${baseUrl}${url}`, {
    ...opts,
    headers,
    body: opts.body && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body,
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

function postJson(url, body, token = PANEL_PLAIN) {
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
  clearLiveChecks();
  authMod._resetAuthRateLimit();
  authMod._resetTokenRateLimitsForTests();
  luckyLib.clearLuckyTokenCache();
  clearOperations();
  global.fetch = realFetch;
  Module._load = origLoad;
  constants.LIVE_CHECK_INTERVAL_MS = origInterval;
  constants.LIVE_CHECK_MAX_ATTEMPTS = origMaxAttempts;
  if (origVerifyEnv === undefined) delete process.env.EDGELINK_DEPLOY_VERIFY_TIMEOUT_MS;
  else process.env.EDGELINK_DEPLOY_VERIFY_TIMEOUT_MS = origVerifyEnv;
  await new Promise((resolve) => {
    httpServer.close(resolve);
    if (typeof httpServer.closeAllConnections === 'function') httpServer.closeAllConnections();
  });
  try {
    delete require.cache[require.resolve('../server.js')];
  } catch {
    // ignore
  }
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // 清理失败不影响测试结果
  }
});

beforeEach(() => {
  clearLiveChecks();
  authMod._resetAuthRateLimit();
  authMod._resetTokenRateLimitsForTests();
  luckyLib.clearLuckyTokenCache();
  notifyLib.clearNotificationState();
  clearOperations();
  clearSnapshotsDir();
  try {
    fs.rmSync(CFG, { force: true });
  } catch {
    // ignore
  }
  constants.LIVE_CHECK_INTERVAL_MS = origInterval;
  constants.LIVE_CHECK_MAX_ATTEMPTS = origMaxAttempts;
  if (origVerifyEnv === undefined) delete process.env.EDGELINK_DEPLOY_VERIFY_TIMEOUT_MS;
  else process.env.EDGELINK_DEPLOY_VERIFY_TIMEOUT_MS = origVerifyEnv;
  resetState();
  assert.equal(CONFIG_PATH, path.resolve(CFG), '配置路径必须位于临时目录');
});

afterEach(() => {
  clearLiveChecks();
  constants.LIVE_CHECK_INTERVAL_MS = origInterval;
  constants.LIVE_CHECK_MAX_ATTEMPTS = origMaxAttempts;
  if (origVerifyEnv === undefined) delete process.env.EDGELINK_DEPLOY_VERIFY_TIMEOUT_MS;
  else process.env.EDGELINK_DEPLOY_VERIFY_TIMEOUT_MS = origVerifyEnv;
});

// ============================================================
// 1. 配置与作用域 / 通知事件
// ============================================================

test('F6 配置：defaultConfig/mergeConfig/sanitizeConfig/非 admin-only/通知事件/作用域登记', () => {
  const def = defaultConfig();
  assert.deepEqual(def.deploy, { autoRollback: false, verifyTimeoutSec: 60 });

  const merged = mergeConfig(def, { deploy: { autoRollback: true, verifyTimeoutSec: 45 } });
  assert.deepEqual(merged.deploy, { autoRollback: true, verifyTimeoutSec: 45 });
  const strictBool = mergeConfig(def, { deploy: { autoRollback: 'true', verifyTimeoutSec: 30 } });
  assert.equal(strictBool.deploy.autoRollback, false, 'autoRollback 仅字面 true 生效');
  assert.equal(strictBool.deploy.verifyTimeoutSec, 30);

  // 5–300 整数约束：越界收敛、非法回退默认、缺省保留已有
  assert.equal(mergeConfig(def, { deploy: { verifyTimeoutSec: 1 } }).deploy.verifyTimeoutSec, 5);
  assert.equal(mergeConfig(def, { deploy: { verifyTimeoutSec: 999 } }).deploy.verifyTimeoutSec, 300);
  assert.equal(mergeConfig(def, { deploy: { verifyTimeoutSec: 'abc' } }).deploy.verifyTimeoutSec, 60);
  assert.equal(mergeConfig(def, { deploy: { verifyTimeoutSec: 60.8 } }).deploy.verifyTimeoutSec, 60);
  assert.equal(mergeConfig(merged, { deploy: { autoRollback: false } }).deploy.verifyTimeoutSec, 45);
  assert.deepEqual(mergeConfig(merged, {}).deploy, merged.deploy, '未提供 deploy 时保留已有值');

  const sanitized = sanitizeConfig({ ...def, deploy: merged.deploy });
  assert.deepEqual(sanitized.deploy, { autoRollback: true, verifyTimeoutSec: 45 });
  assert.notEqual(sanitized.deploy, merged.deploy, 'sanitizeConfig 返回新对象');

  // deploy 不属于 admin-only 敏感改动（ops 可经配置保存修改）
  assert.equal(findPrivilegedConfigChanges(def, merged).some((msg) => /deploy|部署设置/.test(msg)), false);

  // 通知事件白名单同步
  assert.ok(notifyLib.NOTIFY_EVENTS.includes('deploy_rollback'));
  assert.ok(notifyLib.NOTIFY_EVENTS.includes('deploy_rollback_failed'));
  const withNotify = mergeConfig(def, {
    notifications: {
      channels: [
        {
          id: 'c1',
          type: 'webhook',
          url: HOOK_URL,
          events: ['deploy_rollback', 'deploy_rollback_failed', 'bogus_event'],
        },
      ],
    },
  });
  assert.deepEqual(withNotify.notifications.channels[0].events, [
    'deploy_rollback',
    'deploy_rollback_failed',
  ]);

  // 作用域登记：ops
  assert.equal(scopesMod.ROUTE_SCOPES['POST /api/deploy/rollback'], 'ops');
  assert.equal(scopesMod.resolveRequiredScope('POST', '/api/deploy/rollback'), 'ops');
  assert.equal(scopesMod.resolveRequiredScope('GET', '/api/deploy/rollback'), 'admin');
  assert.equal(scopesMod.hasScope(['read'], 'ops'), false);
  assert.equal(scopesMod.hasScope(['ops'], 'ops'), true);
});

// ============================================================
// 2. 部署前快照
// ============================================================

test('F6 部署前快照：POST /api/deploy 保存旧配置标签 部署前自动备份，结果含 snapshotFile', async () => {
  const oldCfg = makeConfig({ prefix: 'oldp', target: 'http://192.168.1.10:8080' });
  writeCfg(oldCfg);
  const newCfg = clone(oldCfg);
  newCfg.apps[0].prefix = 'newp';
  newCfg.apps[0].name = 'App newp';
  newCfg.apps[0].target = 'http://192.168.1.20:9090';

  const r = await postJson('/api/deploy', { config: newCfg, appId: 'app-a', parts: ['lucky'] });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.ok(typeof r.data.snapshotFile === 'string' && r.data.snapshotFile.startsWith('snapshot-'), '响应应含 snapshotFile');
  assert.equal(r.data.snapshot, r.data.snapshotFile, '兼容字段 snapshot 应与 snapshotFile 一致');
  assert.ok(snapshotDirFiles().includes(r.data.snapshotFile), '快照文件应真实存在');
  assert.equal(snapshotLabelOf(r.data.snapshotFile), PRE_DEPLOY_LABEL, '部署前快照标签应为 部署前自动备份');
  const snapCfg = snapshotConfigOf(r.data.snapshotFile);
  assert.equal(snapCfg.apps[0].prefix, 'oldp', '部署前快照应保存部署前的旧配置');
  assert.equal(snapCfg.apps[0].target, 'http://192.168.1.10:8080');
  assert.equal(readCfgFile().apps[0].prefix, 'newp', '部署后磁盘应为新配置');
  assert.equal(r.data.rolledBack === true, false, '默认 autoRollback=false 不应回滚');
  const ops = readOperations({ action: 'deploy' });
  assert.ok(ops.length >= 1);
  assert.equal(ops[0].snapshotFile, r.data.snapshotFile);

  // 直接调用 lib deploy 结果同样带 snapshotFile 字段
  const directLogs = [];
  const direct = await deployLib.deploy(clone(readCfgFile()), 'app-a', ['lucky'], directLogs, {
    record: false,
    notify: false,
  });
  assert.equal(direct.hasError, false);
  assert.ok(/^snapshot-/.test(direct.snapshotFile), 'lib deploy 结果应带 snapshotFile');
  assert.equal(direct.snapshot, direct.snapshotFile);
});

test('F6 快照保留策略：部署前自动备份只保留最近 20 份，不动其它标签快照', () => {
  fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });
  const preNames = [];
  for (let i = 0; i < 22; i += 1) {
    const stamp = `20200101T0000${String(i).padStart(2, '0')}`;
    const name = `snapshot-${stamp}-${String(i).padStart(6, 'a')}.json`;
    fs.writeFileSync(
      path.join(SNAPSHOT_DIR, name),
      JSON.stringify({ label: PRE_DEPLOY_LABEL, time: '2020-01-01T00:00:00.000Z', config: {} }),
      'utf8',
    );
    preNames.push(name);
  }
  const otherNames = [
    'snapshot-20200101T010000-bbbbbb.json',
    'snapshot-20200101T010001-cccccc.json',
    'snapshot-20200101T010002-dddddd.json',
  ];
  for (const name of otherNames) {
    fs.writeFileSync(
      path.join(SNAPSHOT_DIR, name),
      JSON.stringify({ label: '手动备份', time: '2020-01-01T01:00:00.000Z', config: {} }),
      'utf8',
    );
  }

  const saved = saveSnapshot(defaultConfig(), PRE_DEPLOY_LABEL);
  assert.ok(saved, '新快照应保存成功');
  const files = snapshotDirFiles();
  const preNow = files.filter((name) => snapshotLabelOf(name) === PRE_DEPLOY_LABEL);
  assert.equal(preNow.length, 20, '部署前自动备份快照应只保留 20 份');
  assert.ok(preNow.includes(path.basename(saved)), '最新快照应保留');
  assert.equal(preNames.filter((name) => files.includes(name)).length, 19, '旧 22 份中应保留最新 19 份');
  assert.equal(files.includes(preNames[0]), false, '最旧快照应被清理');
  assert.equal(files.includes(preNames[1]), false, '次旧快照应被清理');
  assert.equal(files.includes(preNames[2]), false, '第三旧快照应被清理');
  for (const name of otherNames) {
    assert.ok(files.includes(name), `其它标签快照 ${name} 不应被清理`);
  }
});

test('F6 快照保存失败不阻断部署：结果标注 warning、snapshotFile 为空、远端仍执行', async () => {
  const oldCfg = makeConfig({ prefix: 'oldp' });
  writeCfg(oldCfg);
  const newCfg = clone(oldCfg);
  newCfg.apps[0].prefix = 'newp';
  blockSnapshotsDir();
  try {
    const r = await postJson('/api/deploy', { config: newCfg, appId: 'app-a', parts: ['lucky'] });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.ok, true);
    assert.equal(r.data.snapshotFile || '', '', '快照失败时 snapshotFile 应为空/缺省');
    assert.match(String(r.data.warning || ''), /快照/);
    assert.ok(
      (r.data.logs || []).some((entry) => entry.step === '配置快照' && entry.status === 'warn'),
      '日志应包含快照警告步骤',
    );
    assert.equal(readCfgFile().apps[0].prefix, 'newp', '快照失败不得阻断配置写入与部署');
    assert.ok(
      state.rulePuts.length >= 1 &&
        JSON.stringify(state.rulePuts.at(-1)).includes('newp.nas.alanmaster.top'),
    );
  } finally {
    fs.rmSync(SNAPSHOT_DIR, { recursive: true, force: true });
  }

  // lib 直接调用：saveSnapshot 返回 null 时同样 warning 且继续部署
  const cfg = clone(oldCfg);
  cfg.apps[0].prefix = 'libp';
  writeCfg(cfg);
  blockSnapshotsDir();
  try {
    const logs = [];
    const res = await deployLib.deploy(cfg, 'app-a', ['lucky'], logs, { record: false, notify: false });
    assert.equal(res.hasError, false);
    assert.equal(res.snapshotFile || '', '');
    assert.match(String(res.warning || ''), /快照/);
    assert.ok(logs.some((entry) => entry.status === 'warn' && /快照/.test(String(entry.detail))));
    assert.ok(
      state.rulePuts.at(-1) && JSON.stringify(state.rulePuts.at(-1)).includes('libp.nas.alanmaster.top'),
    );
  } finally {
    fs.rmSync(SNAPSHOT_DIR, { recursive: true, force: true });
  }
});

// ============================================================
// 3. 默认关闭 / 探测失败 / 部分失败 / 超时 / 回滚失败
// ============================================================

test('F6 autoRollback=false：探测失败也不自动回滚，行为仅新增 snapshotFile', async () => {
  constants.LIVE_CHECK_INTERVAL_MS = 5;
  constants.LIVE_CHECK_MAX_ATTEMPTS = 1;
  failProbeHosts('newp');
  const oldCfg = makeConfig({ prefix: 'oldp', esaEnabled: true, autoRollback: false });
  writeCfg(oldCfg);
  const newCfg = clone(oldCfg);
  newCfg.apps[0].prefix = 'newp';

  const r = await postJson('/api/deploy', { config: newCfg, appId: 'app-a', parts: ['lucky', 'esa'] });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.ok(r.data.snapshotFile && r.data.snapshotFile.startsWith('snapshot-'));
  assert.equal(r.data.rolledBack, undefined, '未开启自动回滚时不应有 rolledBack');
  assert.equal(r.data.rollback, undefined);

  // 等待探测失败落盘：status=failed，但配置仍为新配置、远端也未回退
  assert.equal(
    await waitFor(() => readCfgFile().apps[0].status === 'failed', 1500),
    true,
    '探测应在有限时间内收敛为 failed',
  );
  assert.equal(readCfgFile().apps[0].prefix, 'newp', 'autoRollback=false 不应回滚配置');
  assert.ok(JSON.stringify(state.rulePuts.at(-1)).includes('newp.nas.alanmaster.top'));
  assert.ok(state.esaRecords.some((rec) => rec.recordName === 'newp.cdn.alanmaster.top'));
  assert.equal(
    readOperations({ action: 'deploy_rollback' }).length,
    0,
    'autoRollback=false 不应记录 deploy_rollback',
  );
});

test('F6 自动回滚（探测失败）：恢复旧配置/旧远端、oplog deploy_rollback、通知 deploy_rollback', async () => {
  constants.LIVE_CHECK_INTERVAL_MS = 5;
  constants.LIVE_CHECK_MAX_ATTEMPTS = 1;
  // 仅新前缀域名探测失败，旧配置重新同步时探测恢复成功
  state.probeHandler = (target) =>
    target.hostname.includes('newp') ? jsonResponse(503, { error: 'upstream down' }) : jsonResponse(200, { ok: true });
  const oldCfg = makeConfig({
    prefix: 'oldp',
    target: 'http://192.168.1.10:8080',
    esaEnabled: true,
    autoRollback: true,
    verifyTimeoutSec: 5,
    notifications: notifyConfig(),
  });
  writeCfg(oldCfg);
  const newCfg = clone(oldCfg);
  newCfg.apps[0].prefix = 'newp';
  newCfg.apps[0].name = 'App newp';
  newCfg.apps[0].target = 'http://192.168.1.20:9090';

  const r = await postJson('/api/deploy', { config: newCfg, appId: 'app-a', parts: ['lucky', 'esa'] });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.rolledBack, true, '探测失败应自动回滚成功');
  assert.ok(r.data.snapshotFile && r.data.snapshotFile.startsWith('snapshot-'));
  assert.ok(r.data.rollback && typeof r.data.rollback === 'object', '应返回 rollback 对象');
  assert.equal(r.data.rollback.ok, true);
  assert.ok(String(r.data.rollback.backup || '').startsWith('snapshot-'), '应返回回滚前自动备份文件名');
  assert.ok(Array.isArray(r.data.rollback.logs) && r.data.rollback.logs.length > 0);
  assert.ok(
    (r.data.logs || []).some((entry) => entry.step === '部署后验证' && entry.status === 'error'),
    '日志应包含部署后验证失败步骤',
  );

  // 配置恢复为旧配置（快照）
  const disk = readCfgFile();
  assert.equal(disk.apps[0].prefix, 'oldp');
  assert.equal(disk.apps[0].target, 'http://192.168.1.10:8080');
  assert.equal(disk.deploy.autoRollback, true, '旧快照中的部署设置应保留');

  // 远端调用恢复：最后成功 PUT 的 Lucky 规则为旧配置域名与旧 target
  const lastPut = state.rulePuts.at(-1);
  const managed = (lastPut.ProxyList || []).find((proxy) => String(proxy.Key).length > 0);
  assert.ok(lastPut && JSON.stringify(lastPut).includes('oldp.nas.alanmaster.top'));
  assert.equal(JSON.stringify(lastPut).includes('newp.nas.alanmaster.top'), false, '旧规则不应只包含新域名');
  assert.ok(managed);
  assert.ok(JSON.stringify(lastPut).includes('192.168.1.10:8080'), '旧 target 应重新写入 Lucky');
  assert.ok(state.esaRecords.some((rec) => rec.recordName === 'oldp.cdn.alanmaster.top'), '旧 ESA 记录应重新同步');

  // 快照文件与备份文件
  assert.ok(preDeploySnapshotFiles().includes(r.data.snapshotFile));
  assert.ok(snapshotDirFiles().includes(r.data.rollback.backup));
  assert.equal(snapshotLabelOf(r.data.rollback.backup), '恢复前自动备份');
  const backupCfg = snapshotConfigOf(r.data.rollback.backup);
  assert.equal(backupCfg.apps[0].prefix, 'newp', '回滚前备份应保存失败时的当前（新）配置');

  // oplog
  const rollbackOps = readOperations({ action: 'deploy_rollback' });
  assert.equal(rollbackOps.length, 1);
  assert.equal(rollbackOps[0].status, 'ok');
  assert.equal(rollbackOps[0].snapshotFile, r.data.snapshotFile);
  assert.match(rollbackOps[0].summary, /回滚/);
  assert.ok(rollbackOps[0].target && (rollbackOps[0].target.appId === 'app-a' || /app-a/.test(JSON.stringify(rollbackOps[0].target))));

  // 通知 deploy_rollback（不是 deploy_rollback_failed）
  assert.equal(
    await waitFor(() => state.hookCalls.some((call) => call.body && call.body.event === 'deploy_rollback')),
    true,
    `应发送 deploy_rollback 通知：${JSON.stringify(state.hookCalls)}`,
  );
  assert.equal(
    state.hookCalls.some((call) => call.body && call.body.event === 'deploy_rollback_failed'),
    false,
  );
});

test('F6 自动回滚（部署部分失败）：Lucky 成功 + ESA 失败触发回滚恢复旧配置', async () => {
  state.esaFailPrefix = 'newp';
  const oldCfg = makeConfig({
    prefix: 'oldp',
    target: 'http://192.168.1.10:8080',
    esaEnabled: true,
    autoRollback: true,
    verifyTimeoutSec: 5,
    notifications: notifyConfig(),
  });
  writeCfg(oldCfg);
  const newCfg = clone(oldCfg);
  newCfg.apps[0].prefix = 'newp';
  newCfg.apps[0].name = 'App newp';
  newCfg.apps[0].target = 'http://192.168.1.20:9090';

  const r = await postJson('/api/deploy', { config: newCfg, appId: 'app-a', parts: ['lucky', 'esa'] });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.rolledBack, true, '部分失败应自动回滚');
  assert.equal(r.data.rollback.ok, true);
  assert.ok(
    (r.data.logs || []).some((entry) => entry.status === 'error' && /mock ESA 创建失败/.test(String(entry.detail))),
    '日志应保留原始部分失败原因',
  );
  const disk = readCfgFile();
  assert.equal(disk.apps[0].prefix, 'oldp');
  assert.equal(disk.apps[0].target, 'http://192.168.1.10:8080');
  assert.ok(JSON.stringify(state.rulePuts.at(-1)).includes('oldp.nas.alanmaster.top'));
  assert.equal(JSON.stringify(state.rulePuts.at(-1)).includes('newp.nas.alanmaster.top'), false);
  const rollbackOps = readOperations({ action: 'deploy_rollback' });
  assert.equal(rollbackOps.length, 1);
  assert.equal(rollbackOps[0].status, 'ok');
  assert.equal(
    await waitFor(() => state.hookCalls.some((call) => call.body && call.body.event === 'deploy_rollback')),
    true,
  );
});

test('F6 自动回滚（验证超时）：超时仍未 live 触发回滚；验证通过则不回滚', async () => {
  // 超时：不缩短探测间隔，让 live 探测保持 pending/building，验证门禁在 80ms 超时后触发回滚
  process.env.EDGELINK_DEPLOY_VERIFY_TIMEOUT_MS = '80';
  const oldCfg = makeConfig({
    prefix: 'oldp',
    target: 'http://192.168.1.10:8080',
    esaEnabled: true,
    autoRollback: true,
    verifyTimeoutSec: 5,
    notifications: notifyConfig(),
  });
  writeCfg(oldCfg);
  const newCfg = clone(oldCfg);
  newCfg.apps[0].prefix = 'newp';
  newCfg.apps[0].target = 'http://192.168.1.20:9090';

  const timed = await postJson('/api/deploy', { config: newCfg, appId: 'app-a', parts: ['lucky', 'esa'] });
  assert.equal(timed.status, 200, timed.text);
  assert.equal(timed.data.rolledBack, true, '验证超时应触发自动回滚');
  assert.equal(timed.data.rollback.ok, true);
  assert.ok(
    (timed.data.logs || []).some(
      (entry) => entry.step === '部署后验证' && entry.status === 'error' && /超时|live/.test(String(entry.detail)),
    ),
    `应记录验证超时失败：${JSON.stringify(timed.data.logs)}`,
  );
  assert.equal(readCfgFile().apps[0].prefix, 'oldp', '超时回滚应恢复旧配置');
  assert.ok(JSON.stringify(state.rulePuts.at(-1)).includes('oldp.nas.alanmaster.top'));
  assert.equal(
    await waitFor(() => state.hookCalls.some((call) => call.body && call.body.event === 'deploy_rollback')),
    true,
  );

  // 验证通过：探测成功，不触发回滚
  delete process.env.EDGELINK_DEPLOY_VERIFY_TIMEOUT_MS;
  constants.LIVE_CHECK_INTERVAL_MS = 5;
  constants.LIVE_CHECK_MAX_ATTEMPTS = 1;
  state.hookCalls = [];
  state.probeHandler = () => jsonResponse(200, { ok: true });
  clearOperations();
  const oldCfg2 = makeConfig({
    prefix: 'oldp',
    target: 'http://192.168.1.10:8080',
    esaEnabled: true,
    autoRollback: true,
    verifyTimeoutSec: 5,
    notifications: notifyConfig(),
  });
  writeCfg(oldCfg2);
  const newCfg2 = clone(oldCfg2);
  newCfg2.apps[0].prefix = 'newp';
  newCfg2.apps[0].target = 'http://192.168.1.20:9090';
  const okRes = await postJson('/api/deploy', { config: newCfg2, appId: 'app-a', parts: ['lucky', 'esa'] });
  assert.equal(okRes.status, 200, okRes.text);
  assert.notEqual(okRes.data.rolledBack, true, '验证通过不应回滚');
  assert.equal(okRes.data.rollback, undefined);
  assert.equal(readCfgFile().apps[0].prefix, 'newp');
  assert.equal(readOperations({ action: 'deploy_rollback' }).length, 0);
  assert.equal(
    state.hookCalls.some((call) => call.body && (call.body.event === 'deploy_rollback' || call.body.event === 'deploy_rollback_failed')),
    false,
  );
});

test('F6 自动回滚失败：明确报告且不递归；无快照时报告失败原因', async () => {
  constants.LIVE_CHECK_INTERVAL_MS = 5;
  constants.LIVE_CHECK_MAX_ATTEMPTS = 1;
  // 新域名探测失败时同时让回滚重新同步的 Lucky PUT 失败
  state.probeHandler = (target) => {
    if (target.hostname.includes('newp')) {
      state.failLuckyPut = true;
      return jsonResponse(503, { error: 'upstream down' });
    }
    return jsonResponse(200, { ok: true });
  };
  const oldCfg = makeConfig({
    prefix: 'oldp',
    target: 'http://192.168.1.10:8080',
    esaEnabled: true,
    autoRollback: true,
    verifyTimeoutSec: 5,
    notifications: notifyConfig(),
  });
  writeCfg(oldCfg);
  const newCfg = clone(oldCfg);
  newCfg.apps[0].prefix = 'newp';
  newCfg.apps[0].target = 'http://192.168.1.20:9090';

  const r = await postJson('/api/deploy', { config: newCfg, appId: 'app-a', parts: ['lucky', 'esa'] });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.rolledBack, false, '回滚失败时 rolledBack 应为 false');
  assert.ok(r.data.rollback && typeof r.data.rollback === 'object');
  assert.equal(r.data.rollback.ok, false);
  assert.match(String(r.data.rollback.error || ''), /回滚|同步|失败/);
  assert.ok(Array.isArray(r.data.rollback.logs) && r.data.rollback.logs.some((entry) => entry.status === 'error'));

  // 不递归：只有一次 deploy_rollback 记录（failed），未再次尝试回滚
  assert.equal(
    await waitFor(() => readOperations({ action: 'deploy_rollback' }).some((op) => op.status === 'failed')),
    true,
  );
  const rollbackOps = readOperations({ action: 'deploy_rollback' });
  assert.equal(rollbackOps.length, 1, `不应递归重试回滚：${JSON.stringify(rollbackOps)}`);
  assert.equal(rollbackOps[0].status, 'failed');
  assert.equal(
    await waitFor(() => state.hookCalls.some((call) => call.body && call.body.event === 'deploy_rollback_failed')),
    true,
    `应发送 deploy_rollback_failed 通知：${JSON.stringify(state.hookCalls)}`,
  );
  assert.equal(
    state.hookCalls.some((call) => call.body && call.body.event === 'deploy_rollback'),
    false,
  );

  // 无快照：自动回滚明确报告缺少快照，不阻断部署本身
  state.failLuckyPut = false;
  state.probeHandler = null;
  state.hookCalls = [];
  clearOperations();
  constants.LIVE_CHECK_INTERVAL_MS = 5;
  constants.LIVE_CHECK_MAX_ATTEMPTS = 1;
  state.probeHandler = (target) =>
    target.hostname.includes('newp') ? jsonResponse(503, { error: 'upstream down' }) : jsonResponse(200, { ok: true });
  const cfg2 = makeConfig({
    prefix: 'oldp',
    esaEnabled: true,
    autoRollback: true,
    verifyTimeoutSec: 5,
    notifications: notifyConfig(),
  });
  writeCfg(cfg2);
  const newCfg2 = clone(cfg2);
  newCfg2.apps[0].prefix = 'newp';
  blockSnapshotsDir();
  try {
    const noSnap = await postJson('/api/deploy', { config: newCfg2, appId: 'app-a', parts: ['lucky', 'esa'] });
    assert.equal(noSnap.status, 200, noSnap.text);
    assert.equal(noSnap.data.ok, true);
    assert.equal(noSnap.data.rolledBack, false);
    assert.equal(noSnap.data.rollback.ok, false);
    assert.match(String(noSnap.data.rollback.error || ''), /快照/);
    assert.match(String(noSnap.data.warning || ''), /快照/);
    assert.equal(readCfgFile().apps[0].prefix, 'newp', '无快照时无法恢复旧配置');
    assert.equal(
      await waitFor(() => state.hookCalls.some((call) => call.body && call.body.event === 'deploy_rollback_failed')),
      true,
    );
    const ops = readOperations({ action: 'deploy_rollback' });
    assert.equal(ops.length, 1);
    assert.equal(ops[0].status, 'failed');
  } finally {
    fs.rmSync(SNAPSHOT_DIR, { recursive: true, force: true });
  }
});

// ============================================================
// 4. 批量部署自动回滚
// ============================================================

test('F6 批量部署：整体验证失败回滚整批，只保存一份部署前快照', async () => {
  constants.LIVE_CHECK_INTERVAL_MS = 5;
  constants.LIVE_CHECK_MAX_ATTEMPTS = 1;
  state.probeHandler = (target) =>
    target.hostname.includes('new') ? jsonResponse(503, { error: 'upstream down' }) : jsonResponse(200, { ok: true });
  const oldCfg = makeConfig({
    esaEnabled: true,
    autoRollback: true,
    verifyTimeoutSec: 5,
    notifications: notifyConfig(),
    apps: [
      makeApp('app-a', 'olda', { target: 'http://192.168.1.10:8080', esaEnabled: true }),
      makeApp('app-b', 'oldb', { target: 'http://192.168.1.11:8080', esaEnabled: true }),
    ],
  });
  writeCfg(oldCfg);
  const newCfg = clone(oldCfg);
  newCfg.apps[0].prefix = 'newa';
  newCfg.apps[0].target = 'http://192.168.1.20:9090';
  newCfg.apps[1].prefix = 'newb';
  newCfg.apps[1].target = 'http://192.168.1.21:9090';

  const planned = await postJson('/api/deploy/plan', {
    config: newCfg,
    appIds: ['app-a', 'app-b'],
    parts: ['lucky', 'esa'],
  });
  assert.equal(planned.status, 200, planned.text);
  const planHash = planned.data.plan.planHash;
  assert.ok(planHash);

  const beforeCount = preDeploySnapshotFiles().length;
  const r = await postJson('/api/deploy', {
    config: newCfg,
    appIds: ['app-a', 'app-b'],
    parts: ['lucky', 'esa'],
    planHash,
    confirm: true,
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.rolledBack, true, '批量验证失败应回滚整批');
  assert.equal(r.data.rollback.ok, true);
  assert.ok(r.data.snapshotFile && r.data.snapshotFile.startsWith('snapshot-'));
  assert.equal(r.data.snapshot, r.data.snapshotFile);
  assert.equal(preDeploySnapshotFiles().length, beforeCount + 1, '批量部署只应保存一份部署前快照');
  const snapCfg = snapshotConfigOf(r.data.snapshotFile);
  assert.deepEqual(
    snapCfg.apps.map((app) => app.prefix),
    ['olda', 'oldb'],
    '批量部署前快照应保存旧配置',
  );
  assert.deepEqual(r.data.items.map((item) => item.appId), ['app-a', 'app-b']);
  assert.ok(r.data.items.every((item) => item.status === 'ok'));

  const disk = readCfgFile();
  assert.deepEqual(disk.apps.map((app) => app.prefix), ['olda', 'oldb']);
  assert.deepEqual(disk.apps.map((app) => app.target), ['http://192.168.1.10:8080', 'http://192.168.1.11:8080']);
  const lastPutText = JSON.stringify(state.rulePuts.at(-1));
  assert.ok(lastPutText.includes('olda.nas.alanmaster.top'));
  assert.ok(lastPutText.includes('oldb.nas.alanmaster.top'));
  assert.equal(lastPutText.includes('newa.nas.alanmaster.top'), false);
  assert.equal(lastPutText.includes('newb.nas.alanmaster.top'), false);

  const rollbackOps = readOperations({ action: 'deploy_rollback' });
  assert.equal(rollbackOps.length, 1);
  assert.equal(rollbackOps[0].status, 'ok');
  assert.equal(rollbackOps[0].snapshotFile, r.data.snapshotFile);
  assert.ok(Array.isArray(rollbackOps[0].target?.appIds), '批量回滚 oplog target 应带 appIds');
  assert.equal(
    await waitFor(() => state.hookCalls.some((call) => call.body && call.body.event === 'deploy_rollback')),
    true,
  );
});

// ============================================================
// 5. 手动回滚路由 / 校验 / 作用域
// ============================================================

test('F6 POST /api/deploy/rollback：缺省用最近部署前快照，显式快照恢复并重新同步', async () => {
  const oldCfg = makeConfig({ prefix: 'oldp', target: 'http://192.168.1.10:8080' });
  writeCfg(oldCfg);
  const newCfg = clone(oldCfg);
  newCfg.apps[0].prefix = 'newp';
  newCfg.apps[0].target = 'http://192.168.1.20:9090';

  // 先执行一次普通部署，生成 pre-deploy snapshot（旧配置）
  const dep = await postJson('/api/deploy', { config: newCfg, appId: 'app-a', parts: ['lucky'] });
  assert.equal(dep.status, 200, dep.text);
  const preSnap = dep.data.snapshotFile;
  assert.ok(preDeploySnapshotFiles().includes(preSnap));

  // 再写入一份时间更新、但标签不是部署前自动备份的快照，验证缺省仅选择部署前快照
  const otherName = 'snapshot-29990101T000000-eeeeee.json';
  fs.writeFileSync(
    path.join(SNAPSHOT_DIR, otherName),
    JSON.stringify({
      label: '手动备份',
      time: '2999-01-01T00:00:00.000Z',
      config: { ...oldCfg, apps: [makeApp('app-a', 'otherp')] },
    }),
    'utf8',
  );

  const rb = await postJson('/api/deploy/rollback', {});
  assert.equal(rb.status, 200, rb.text);
  assert.equal(rb.data.ok, true);
  assert.ok(String(rb.data.backup || '').startsWith('snapshot-'), '应返回回滚前自动备份');
  assert.ok(rb.data.deployed && Array.isArray(rb.data.deployed.items), '应返回 deployed.items');
  assert.ok(Array.isArray(rb.data.logs) && rb.data.logs.length > 0);
  assert.ok(snapshotDirFiles().includes(rb.data.backup));
  assert.equal(snapshotLabelOf(rb.data.backup), '恢复前自动备份');
  assert.equal(readCfgFile().apps[0].prefix, 'oldp', '应恢复部署前快照旧配置');
  assert.equal(readCfgFile().apps[0].target, 'http://192.168.1.10:8080');
  assert.ok(JSON.stringify(state.rulePuts.at(-1)).includes('oldp.nas.alanmaster.top'));
  const ops = readOperations({ action: 'deploy_rollback' });
  assert.equal(ops.length, 1);
  assert.equal(ops[0].status, 'ok');
  assert.equal(ops[0].snapshotFile, preSnap);
  assert.match(ops[0].summary, /回滚/);

  // 显式 snapshotFile：恢复指定快照
  const explicitName = 'snapshot-20260101T010101-f2f2f2.json';
  fs.writeFileSync(
    path.join(SNAPSHOT_DIR, explicitName),
    JSON.stringify({
      label: '手动快照',
      time: '2026-01-01T01:01:01.000Z',
      config: { ...oldCfg, apps: [makeApp('app-a', 'explicitp')] },
    }),
    'utf8',
  );
  const rb2 = await postJson('/api/deploy/rollback', { snapshotFile: explicitName });
  assert.equal(rb2.status, 200, rb2.text);
  assert.equal(rb2.data.ok, true);
  assert.equal(readCfgFile().apps[0].prefix, 'explicitp');
  assert.ok(JSON.stringify(state.rulePuts.at(-1)).includes('explicitp.nas.alanmaster.top'));
  const ops2 = readOperations({ action: 'deploy_rollback' });
  assert.equal(ops2[0].snapshotFile, explicitName);
  assert.equal(ops2[0].status, 'ok');

  // 手动回滚失败：500 + backup/logs + oplog failed
  state.failLuckyPut = true;
  const rb3 = await postJson('/api/deploy/rollback', { snapshotFile: preSnap });
  assert.equal(rb3.status, 500, rb3.text);
  assert.equal(rb3.data.ok, false);
  assert.ok(String(rb3.data.error || '').length > 0);
  assert.ok(String(rb3.data.backup || '').startsWith('snapshot-'));
  assert.ok(Array.isArray(rb3.data.logs));
  const failedOps = readOperations({ action: 'deploy_rollback', status: 'failed' });
  assert.ok(failedOps.length >= 1);
});

test('F6 POST /api/deploy/rollback 校验：无效文件名 400、缺失 404、无快照 404/400、作用域与受限令牌、ops 可改部署配置', async () => {
  const cfg = makeConfig({
    prefix: 'oldp',
    tokens: [
      makeTokenRecord(READ_PLAIN, { id: 'r1', label: '只读', scopes: ['read'] }),
      makeTokenRecord(OPS_PLAIN, { id: 'o1', label: '运维', scopes: ['ops'] }),
      makeTokenRecord(RESTRICTED_OPS_PLAIN, {
        id: 'ro1',
        label: '受限运维',
        scopes: ['ops'],
        appIds: ['app-a'],
      }),
    ],
  });
  writeCfg(cfg);

  for (const bad of [
    '../snapshot-x.json',
    'snapshot-../x.json',
    'snapshot-x.txt',
    'foo.json',
    'snapshot-/evil.json',
    'snapshot-x',
    'snapshot-..json',
  ]) {
    const r = await postJson('/api/deploy/rollback', { snapshotFile: bad });
    assert.equal(r.status, 400, `${bad} 应返回 400，实际 ${r.status}: ${r.text}`);
    assert.equal(r.data.ok, false);
    assert.match(String(r.data.error), /无效|快照/);
  }
  const missing = await postJson('/api/deploy/rollback', {
    snapshotFile: 'snapshot-20260101T000000-missing.json',
  });
  assert.equal(missing.status, 404, missing.text);
  assert.equal(missing.data.ok, false);
  assert.match(String(missing.data.error), /快照不存在|快照/);

  // 没有任何快照时，缺省回滚返回 404/400 中文错误
  clearSnapshotsDir();
  const noSnap = await postJson('/api/deploy/rollback', {});
  assert.ok([400, 404].includes(noSnap.status), `应返回 400/404，实际 ${noSnap.status}`);
  assert.equal(noSnap.data.ok, false);
  assert.match(String(noSnap.data.error), /快照/);

  // 创建一个合法快照用于作用域/受限令牌检查
  const snapName = 'snapshot-20260101T020202-abcdef.json';
  fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(SNAPSHOT_DIR, snapName),
    JSON.stringify({ label: PRE_DEPLOY_LABEL, time: '2026-01-01T02:02:02.000Z', config: cfg }),
    'utf8',
  );

  // read 令牌：403
  const readRes = await postJson('/api/deploy/rollback', { snapshotFile: snapName }, READ_PLAIN);
  assert.equal(readRes.status, 403, readRes.text);
  assert.match(String(readRes.data.error), /权限不足|未授权/);

  // ops 令牌：通过作用域校验（无效文件名返回 400 而非 403）
  const opsBad = await postJson('/api/deploy/rollback', { snapshotFile: 'bad.json' }, OPS_PLAIN);
  assert.equal(opsBad.status, 400, opsBad.text);
  assert.match(String(opsBad.data.error), /无效|快照/);

  // 受限令牌：整包回滚拒绝
  const restricted = await postJson('/api/deploy/rollback', { snapshotFile: snapName }, RESTRICTED_OPS_PLAIN);
  assert.equal(restricted.status, 403, restricted.text);
  assert.match(String(restricted.data.error), /受限|权限不足/);
  assert.equal(readCFGFileSafe().apps[0].prefix, 'oldp', '受限令牌拒绝后不得修改配置');
  assert.equal(readOperations({ action: 'deploy_rollback' }).length, 0);

  // ops 令牌可经配置保存修改非敏感的 deploy 字段
  const save = await postJson(
    CONFIG_API,
    { config: { deploy: { autoRollback: true, verifyTimeoutSec: 45 } } },
    OPS_PLAIN,
  );
  assert.equal(save.status, 200, save.text);
  const disk = readCfgFile();
  assert.deepEqual(disk.deploy, { autoRollback: true, verifyTimeoutSec: 45 });
  assert.equal(save.data.config.deploy.autoRollback, true);
  assert.equal(save.data.config.deploy.verifyTimeoutSec, 45);
});

function readCFGFileSafe() {
  try {
    return readCfgFile();
  } catch {
    return { apps: [] };
  }
}
