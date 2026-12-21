// F13 分组展示与多选批量操作（离线行为测试 + 前端静态/动态断言）。
// 覆盖：
// 1) POST /api/apps/status/recheck：旧单应用三分支逐字节兼容 + 批量 appIds / 空 body 全量 / 参数校验；
// 2) POST /api/apps/batch-patch：group 修改不触网、白名单/未知 id 400、luckyEnabled 切换触发 deploy、
//    部分失败隔离、oplog；
// 3) POST /api/apps/batch-delete：dryRun 预览与稳定 confirmToken、错误令牌 400、真实删除（Lucky 规则 + purge ESA/DDNS）、
//    失败应用保留配置、oplog，以及 read/ops/admin 作用域；
// 4) POST /api/apps/export：schema 与白名单顺序一致，read token 可访问；
// 5) 作用域表登记新路由；
// 6) 前端静态（index.html / api.js / apps.js / main.js）与 DOM stub 动态渲染分组分区、复选框、折叠与选择清理。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；
// global.fetch 区分测试服务器自身与 Lucky API（测试服务器请求走捕获的 realFetch）。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Module = require('module');
const { pathToFileURL } = require('url');

const ROOT = path.join(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-batch4-batch-ops-'));
const CFG = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

const X_HEADER = 'X-Panel-Token';
const STRONG_TOKEN = 'test-admin-token-0123456789';

// ---- 共享 mock 状态（每个测试 beforeEach 重置） ----
const state = {
  rules: [],
  rulesFail: false,
  putFailMatch: '',
  rulePuts: [],
  rulePosts: [],
  esaRecords: [],
  esaDeletes: [],
  esaDeleteFailIds: [],
  tasks: [],
  taskDetailByKey: {},
  ddnsPuts: [],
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
    return { body: { records: state.esaRecords } };
  }
  async listCertificates() {
    return { body: { result: [] } };
  }
  async createRecord() {
    return { body: {} };
  }
  async updateRecord() {
    return { body: {} };
  }
  async deleteRecord(req) {
    state.esaDeletes.push(req);
    if (state.esaDeleteFailIds.includes(req.recordId)) {
      throw new Error('ESA mock 删除失败');
    }
    state.esaRecords = state.esaRecords.filter((r) => r.recordId !== req.recordId);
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
const { defaultConfig } = require('../lib/config');
const { SNAPSHOT_DIR } = require('../lib/snapshots');
const { readOperations, clearOperations } = require('../lib/oplog');
const { GATEWAY_RULE_NAME, PROXY_KEY_PREFIX } = require('../lib/constants');
const { _resetAuthRateLimit } = require('../middleware/auth');
const scopesMod = require('../middleware/scopes');
const lucky = require('../lib/lucky');

const managedKey = (id) => `${PROXY_KEY_PREFIX}${id}`;
const realFetch = global.fetch;
let serverOrigin = null;
let httpServer = null;
let baseUrl = '';

function jsonResponse(status, payload) {
  const text = JSON.stringify(payload);
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

async function mockFetch(url, opts = {}) {
  const u = new URL(String(url));
  if (serverOrigin && u.origin === serverOrigin) {
    return realFetch(url, opts);
  }
  const method = (opts.method || 'GET').toUpperCase();
  let body;
  if (opts.body !== undefined) {
    try {
      body = JSON.parse(opts.body);
    } catch {
      body = opts.body;
    }
  }
  const api = u.pathname.includes('/api') ? u.pathname.slice(u.pathname.indexOf('/api')) : u.pathname;
  state.fetchCalls.push({ url: String(url), method, api, body });
  let payload = { ret: 0 };
  if (api === '/api/info') {
    payload = { ret: 0 };
  } else if (api === '/api/login') {
    payload = { ret: 0, token: 'lucky-mock-token' };
  } else if (api === '/api/webservice/rules' && method === 'GET') {
    payload = state.rulesFail ? { ret: 1, msg: 'Lucky 不可用' } : { ret: 0, ruleList: state.rules };
  } else if (api === '/api/webservice/rules' && method === 'POST') {
    state.rulePosts.push({ url: String(url), method, api, body });
    payload = { ret: 0, ruleKey: body?.RuleKey || 'created-rule-key' };
  } else if (/^\/api\/webservice\/rule\//.test(api) && method === 'PUT') {
    if (state.putFailMatch && JSON.stringify(body || {}).includes(state.putFailMatch)) {
      throw new Error('Lucky 模拟写入失败');
    }
    state.rulePuts.push({ url: String(url), method, api, body });
    const ruleKey = decodeURIComponent(api.slice('/api/webservice/rule/'.length));
    const idx = state.rules.findIndex((r) => r.RuleKey === body?.RuleKey || r.RuleKey === ruleKey);
    if (idx >= 0) state.rules[idx] = body;
    else state.rules.push(body);
    payload = { ret: 0 };
  } else if (api === '/api/ddnstasklist') {
    payload = { ret: 0, data: state.tasks };
  } else if (/^\/api\/ddns\/task\//.test(api) && method === 'GET') {
    const key = decodeURIComponent(api.split('/').pop());
    payload = { ret: 0, task: state.taskDetailByKey[key] || { TaskKey: key, Records: [] } };
  } else if (api === '/api/ddns' && method === 'PUT') {
    const key = u.searchParams.get('key');
    state.ddnsPuts.push({ key, body });
    const detail = state.taskDetailByKey[key];
    if (detail) detail.Records = body.Records;
    const task = state.tasks.find((t) => t.TaskKey === key);
    if (task) task.Records = body.Records;
    payload = { ret: 0 };
  } else if (api === '/api/ssl' && method === 'GET') {
    payload = { ret: 0, list: [] };
  }
  return jsonResponse(200, payload);
}

function baseConfig() {
  const cfg = defaultConfig();
  cfg.lucky.baseUrl = 'http://192.168.1.107:16601';
  cfg.lucky.pathPrefix = '/master';
  cfg.lucky.openToken = 'lucky-open-token';
  cfg.esa.accessKeyId = 'esa-ak-id';
  cfg.esa.accessKeySecret = 'esa-ak-secret';
  cfg.esa.siteId = 123;
  cfg.esa.rootDomain = 'alanmaster.top';
  cfg.gateway.ruleKey = 'gw-rule-1';
  return cfg;
}

function mkApp(id, prefix, overrides = {}) {
  return {
    id,
    prefix,
    name: overrides.name || `App ${prefix}`,
    target: overrides.target || 'http://192.168.1.50:8080',
    group: overrides.group !== undefined ? overrides.group : '',
    luckyEnabled: overrides.luckyEnabled !== false,
    esaEnabled: overrides.esaEnabled !== false,
    webAuth: overrides.webAuth === true,
    status: overrides.status || 'pending',
    ...overrides,
  };
}

function writeCfg(cfg) {
  fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2), 'utf8');
}

function readCfgFile() {
  return JSON.parse(fs.readFileSync(CFG, 'utf8'));
}

function hashToken(salt, plain) {
  return crypto.createHash('sha256').update(String(salt) + String(plain), 'utf8').digest('hex');
}

function makeTokenRecord(plain, opts = {}) {
  const salt = opts.salt !== undefined ? opts.salt : crypto.randomBytes(16).toString('hex');
  return {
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
}

function clearLiveChecks() {
  for (const st of server.liveCheckState.values()) {
    if (st && st.timer) clearTimeout(st.timer);
  }
  server.liveCheckState.clear();
}

function clearSnapshots() {
  try {
    fs.rmSync(SNAPSHOT_DIR, { recursive: true, force: true });
  } catch {
    // 忽略
  }
}

function clearOps() {
  clearOperations();
  try {
    fs.unlinkSync(path.join(tmpDir, 'operations.jsonl'));
  } catch {
    // 忽略
  }
}

async function http(url, opts = {}) {
  const res = await realFetch(`${baseUrl}${url}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    body: opts.body !== undefined && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body,
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data, text };
}

function postJson(url, body, token) {
  const headers = {};
  if (token) headers[X_HEADER] = token;
  return http(url, { method: 'POST', headers, body });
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
  if (typeof lucky.clearLuckyTokenCache === 'function') lucky.clearLuckyTokenCache();
  _resetAuthRateLimit();
  global.fetch = realFetch;
  Module._load = origLoad;
  if (httpServer) {
    await new Promise((resolve) => {
      httpServer.close(resolve);
      if (typeof httpServer.closeAllConnections === 'function') httpServer.closeAllConnections();
    });
  }
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // 忽略
  }
});

beforeEach(() => {
  clearLiveChecks();
  if (typeof lucky.clearLuckyTokenCache === 'function') lucky.clearLuckyTokenCache();
  _resetAuthRateLimit();
  clearOps();
  clearSnapshots();
  state.rules = [];
  state.rulesFail = false;
  state.putFailMatch = '';
  state.rulePuts = [];
  state.rulePosts = [];
  state.esaRecords = [];
  state.esaDeletes = [];
  state.esaDeleteFailIds = [];
  state.tasks = [];
  state.taskDetailByKey = {};
  state.ddnsPuts = [];
  state.fetchCalls = [];
  writeCfg(baseConfig());
});

afterEach(() => {
  clearLiveChecks();
  _resetAuthRateLimit();
});

// ======================== 1. POST /api/apps/status/recheck ========================

test('recheck 旧单应用模式：缺少 appId / 不存在 / 未启用 ESA / 启用成功保持原样', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    mkApp('app-esa', 'appesa', { esaEnabled: true, status: 'live' }),
    mkApp('app-noesa', 'noesa', { esaEnabled: false, status: 'live' }),
  ];
  writeCfg(cfg);

  const missing = await postJson('/api/apps/status/recheck', { appId: '' });
  assert.ok(missing.status >= 400, `缺少 appId 应报错，实际 ${missing.status}`);
  assert.equal(missing.data.ok, false);
  assert.equal(missing.data.error, '缺少 appId');

  const ghost = await postJson('/api/apps/status/recheck', { appId: 'app-ghost' });
  assert.ok(ghost.status >= 400);
  assert.equal(ghost.data.ok, false);
  assert.equal(ghost.data.error, '找不到应用: app-ghost');

  const noEsa = await postJson('/api/apps/status/recheck', { appId: 'app-noesa' });
  assert.equal(noEsa.status, 200);
  assert.deepEqual(noEsa.data, {
    ok: false,
    error: '应用未启用 ESA 加速或缺少探测域名，无法重新探测',
  });
  assert.equal(readCfgFile().apps.find((a) => a.id === 'app-noesa').status, 'live');
  assert.equal(server.liveCheckState.has('app-noesa'), false);

  const ok = await postJson('/api/apps/status/recheck', { appId: 'app-esa' });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.data, { ok: true, message: '已重新探测' });
  assert.equal(readCfgFile().apps.find((a) => a.id === 'app-esa').status, 'building');
  const live = server.liveCheckState.get('app-esa');
  assert.ok(live && live.timer, '启用应用应调度后台轮询');
});

test('recheck 批量 appIds：逐项返回 items，不存在/未启用失败不影响其余', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    mkApp('app-esa', 'appesa', { esaEnabled: true, status: 'live' }),
    mkApp('app-noesa', 'noesa', { esaEnabled: false, status: 'live' }),
    mkApp('app-nourl', '', { name: 'No URL', esaEnabled: true, status: 'pending' }),
  ];
  writeCfg(cfg);

  const r = await postJson('/api/apps/status/recheck', {
    appIds: ['app-esa', 'app-noesa', 'ghost', 'app-nourl'],
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(typeof r.data.message, 'string');
  assert.ok(Array.isArray(r.data.items));
  assert.deepEqual(
    r.data.items.map((i) => i.appId),
    ['app-esa', 'app-noesa', 'ghost', 'app-nourl'],
  );
  const by = Object.fromEntries(r.data.items.map((i) => [i.appId, i]));
  assert.deepEqual(by['app-esa'], { appId: 'app-esa', ok: true });
  assert.equal(by['app-noesa'].ok, false);
  assert.equal(by['app-noesa'].error, '应用未启用 ESA 加速或缺少探测域名，无法重新探测');
  assert.equal(by.ghost.ok, false);
  assert.equal(by.ghost.error, '找不到应用: ghost');
  assert.equal(by['app-nourl'].ok, false);
  assert.equal(by['app-nourl'].error, '应用未启用 ESA 加速或缺少探测域名，无法重新探测');

  assert.equal(readCfgFile().apps.find((a) => a.id === 'app-esa').status, 'building');
  assert.ok(server.liveCheckState.get('app-esa')?.timer);
  assert.equal(server.liveCheckState.has('app-noesa'), false);
  assert.equal(server.liveCheckState.has('app-nourl'), false);
  assert.equal(server.liveCheckState.has('ghost'), false);
});

test('recheck 空 body 遍历全部应用；appId+appIds 或非法 appIds 返回 400', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    mkApp('app-esa', 'appesa', { esaEnabled: true, status: 'live' }),
    mkApp('app-noesa', 'noesa', { esaEnabled: false, status: 'live' }),
  ];
  writeCfg(cfg);

  const all = await postJson('/api/apps/status/recheck', {});
  assert.equal(all.status, 200);
  assert.equal(all.data.ok, true);
  assert.deepEqual(
    all.data.items.map((i) => i.appId),
    ['app-esa', 'app-noesa'],
  );
  assert.equal(all.data.items[0].ok, true);
  assert.equal(all.data.items[1].ok, false);
  assert.equal(all.data.items[1].error, '应用未启用 ESA 加速或缺少探测域名，无法重新探测');

  const both = await postJson('/api/apps/status/recheck', {
    appId: 'app-esa',
    appIds: ['app-esa'],
  });
  assert.equal(both.status, 400);
  assert.equal(both.data.ok, false);
  assert.equal(both.data.error, '不能同时提供 appId 与 appIds');

  const notArray = await postJson('/api/apps/status/recheck', { appIds: 'app-esa' });
  assert.equal(notArray.status, 400);
  assert.equal(notArray.data.ok, false);
  assert.match(String(notArray.data.error), /appIds/);

  const nonString = await postJson('/api/apps/status/recheck', { appIds: ['app-esa', 123] });
  assert.equal(nonString.status, 400);
  assert.match(String(nonString.data.error), /appIds/);

  const empty = await postJson('/api/apps/status/recheck', { appIds: [] });
  assert.equal(empty.status, 400);
  assert.equal(empty.data.ok, false);
  assert.match(String(empty.data.error), /appIds|不能为空/);

  const tooMany = await postJson('/api/apps/status/recheck', {
    appIds: Array.from({ length: 101 }, (_, i) => `a-${i}`),
  });
  assert.equal(tooMany.status, 400);
  assert.equal(tooMany.data.ok, false);
  assert.match(String(tooMany.data.error), /100/);
});

// ======================== 2. POST /api/apps/batch-patch ========================

test('batch-patch 修改 group/webAuth 不触网、布尔严格化、group trim，并记录 oplog', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    mkApp('app-1', 'appone', { group: '旧分组', esaEnabled: false, luckyEnabled: false }),
    mkApp('app-2', 'apptwo', { group: '旧分组', esaEnabled: false, luckyEnabled: false }),
  ];
  writeCfg(cfg);

  const r = await postJson('/api/apps/batch-patch', {
    appIds: ['app-1', 'app-2'],
    patch: { group: '  工具  ', webAuth: 1 },
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.updated, 2);
  assert.equal(r.data.failed, 0);
  assert.equal(r.data.items.length, 2);
  for (const item of r.data.items) {
    assert.equal(item.ok, true);
    assert.deepEqual(item.logs, []);
  }
  const disk = readCfgFile();
  assert.equal(disk.apps.find((a) => a.id === 'app-1').group, '工具');
  assert.equal(disk.apps.find((a) => a.id === 'app-2').group, '工具');
  assert.equal(disk.apps.find((a) => a.id === 'app-1').webAuth, true);
  assert.equal(r.data.config.apps.find((a) => a.id === 'app-1').group, '工具');
  assert.equal(state.fetchCalls.length, 0, '仅修改 group/webAuth 不应触网');
  assert.equal(state.rulePuts.length, 0);

  const ops = readOperations({ action: 'app_batch_patch' });
  assert.ok(ops.length >= 1, '应记录 app_batch_patch oplog');
  assert.equal(ops[0].status, 'ok');
  assert.match(ops[0].summary, /2/);
  assert.deepEqual(ops[0].target, { appId: '', prefix: '' });
});

test('batch-patch 校验：白名单外字段 / 空 patch / 未知 id / 非法 appIds 返回 400 且不写盘', async () => {
  const cfg = baseConfig();
  cfg.apps = [mkApp('app-1', 'appone', { group: '旧', esaEnabled: false, luckyEnabled: false })];
  writeCfg(cfg);
  const beforeRaw = fs.readFileSync(CFG, 'utf8');

  const badField = await postJson('/api/apps/batch-patch', {
    appIds: ['app-1'],
    patch: { prefix: 'hacked' },
  });
  assert.equal(badField.status, 400);
  assert.equal(badField.data.ok, false);
  assert.match(String(badField.data.error), /不支持批量修改字段: prefix/);

  const mixedField = await postJson('/api/apps/batch-patch', {
    appIds: ['app-1'],
    patch: { group: 'x', name: 'y', target: 'z' },
  });
  assert.equal(mixedField.status, 400);
  assert.match(String(mixedField.data.error), /不支持批量修改字段/);

  const emptyPatch = await postJson('/api/apps/batch-patch', { appIds: ['app-1'], patch: {} });
  assert.equal(emptyPatch.status, 400);
  assert.equal(emptyPatch.data.ok, false);

  const badPatch = await postJson('/api/apps/batch-patch', { appIds: ['app-1'], patch: 'group' });
  assert.equal(badPatch.status, 400);

  const ghost = await postJson('/api/apps/batch-patch', {
    appIds: ['app-1', 'app-ghost'],
    patch: { group: 'x' },
  });
  assert.equal(ghost.status, 400);
  assert.equal(ghost.data.ok, false);
  assert.match(String(ghost.data.error), /找不到应用: app-ghost/);

  for (const appIds of [undefined, [], ['app-1', 2], 'app-1', Array.from({ length: 101 }, (_, i) => `a-${i}`)]) {
    const r = await postJson('/api/apps/batch-patch', {
      appIds,
      patch: { group: 'x' },
    });
    assert.equal(r.status, 400, `非法 appIds 应 400：${JSON.stringify(appIds)}`);
    assert.equal(r.data.ok, false);
  }

  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, '校验失败不得写盘');
  assert.equal(state.rulePuts.length, 0);
  assert.equal(readOperations({ action: 'app_batch_patch' }).length, 0);
});

test('batch-patch 切换 luckyEnabled 触发逐应用 deploy（启用与停用均覆盖）', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    mkApp('app-1', 'appone', { esaEnabled: false, luckyEnabled: false }),
    mkApp('app-2', 'apptwo', { esaEnabled: false, luckyEnabled: false }),
  ];
  writeCfg(cfg);
  state.rules = [
    { RuleKey: 'gw-rule-1', RuleName: GATEWAY_RULE_NAME, ListenPort: 8443, Network: 'tcp6', Enable: true, ProxyList: [] },
  ];

  const on = await postJson('/api/apps/batch-patch', {
    appIds: ['app-1', 'app-2'],
    patch: { luckyEnabled: true },
  });
  assert.equal(on.status, 200);
  assert.equal(on.data.ok, true);
  assert.equal(on.data.updated, 2);
  assert.equal(on.data.failed, 0);
  assert.ok(on.data.items.every((item) => item.ok));
  assert.ok(state.rulePuts.length >= 2, '应为每个应用触发 Lucky 同步');
  const proxiesOn = state.rulePuts[state.rulePuts.length - 1].body.ProxyList || [];
  for (const id of ['app-1', 'app-2']) {
    const proxy = proxiesOn.find((p) => p.Key === managedKey(id));
    assert.ok(proxy, `PUT 应包含 ${id} 的托管子规则`);
    assert.equal(proxy.Enable, true);
  }
  assert.equal(readCfgFile().apps.find((a) => a.id === 'app-1').luckyEnabled, true);
  const opsOn = readOperations({ action: 'app_batch_patch' });
  assert.equal(opsOn[0].status, 'ok');

  // 启用 → 停用：仍须 deploy 以把 Enable=false 写回 Lucky
  const rulePutsBefore = state.rulePuts.length;
  const off = await postJson('/api/apps/batch-patch', {
    appIds: ['app-1', 'app-2'],
    patch: { luckyEnabled: false },
  });
  assert.equal(off.status, 200);
  assert.equal(off.data.ok, true);
  assert.equal(off.data.failed, 0);
  assert.ok(state.rulePuts.length > rulePutsBefore, '停用也应触发 Lucky 同步');
  const proxiesOff = state.rulePuts[state.rulePuts.length - 1].body.ProxyList || [];
  for (const id of ['app-1', 'app-2']) {
    const proxy = proxiesOff.find((p) => p.Key === managedKey(id));
    assert.ok(proxy, `PUT 应保留 ${id} 的托管子规则`);
    assert.equal(proxy.Enable, false);
  }
});

test('batch-patch 部分失败隔离：单个应用 Lucky 写入失败不影响其余，200 返回 items 与 failed', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    mkApp('app-1', 'appone', { esaEnabled: false, luckyEnabled: false }),
    mkApp('app-2', 'apptwo', { esaEnabled: false, luckyEnabled: false }),
  ];
  writeCfg(cfg);
  state.rules = [
    { RuleKey: 'gw-rule-1', RuleName: GATEWAY_RULE_NAME, ListenPort: 8443, Network: 'tcp6', Enable: true, ProxyList: [] },
  ];
  state.putFailMatch = 'apptwo.nas.alanmaster.top';

  const r = await postJson('/api/apps/batch-patch', {
    appIds: ['app-1', 'app-2'],
    patch: { luckyEnabled: true },
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.updated, 2);
  assert.equal(r.data.failed, 1);
  const by = Object.fromEntries(r.data.items.map((i) => [i.appId, i]));
  assert.equal(by['app-1'].ok, true);
  assert.equal(by['app-2'].ok, false);
  assert.ok(by['app-2'].error && by['app-2'].error.length > 0, '失败项应带 error');
  assert.ok(Array.isArray(by['app-2'].logs) && by['app-2'].logs.some((l) => l.status === 'error'));
  assert.equal(readCfgFile().apps.find((a) => a.id === 'app-2').luckyEnabled, true, '配置层仍落盘');
  const ops = readOperations({ action: 'app_batch_patch' });
  assert.equal(ops[0].status, 'partial');
});

// ======================== 3. POST /api/apps/batch-delete ========================

function twoAppDeleteFixture() {
  const cfg = baseConfig();
  cfg.apps = [
    mkApp('app-1', 'appone', { name: 'App One' }),
    mkApp('app-2', 'apptwo', { name: 'App Two' }),
  ];
  writeCfg(cfg);
  state.rules = [
    {
      RuleKey: 'gw-rule-1',
      RuleName: GATEWAY_RULE_NAME,
      ListenPort: 8443,
      Network: 'tcp6',
      Enable: true,
      ProxyList: [
        {
          Key: managedKey('app-1'),
          Enable: true,
          Locations: ['http://192.168.1.50:8080'],
          Domains: ['appone.nas.alanmaster.top'],
          Remark: 'App One',
        },
        {
          Key: managedKey('app-2'),
          Enable: true,
          Locations: ['http://192.168.1.51:8080'],
          Domains: ['apptwo.nas.alanmaster.top'],
          Remark: 'App Two',
        },
      ],
    },
  ];
  return cfg;
}

test('batch-delete dryRun：返回 items/summary/confirmToken，不写盘不调写接口', async () => {
  twoAppDeleteFixture();
  const beforeRaw = fs.readFileSync(CFG, 'utf8');
  const beforeRules = JSON.stringify(state.rules);

  const r = await postJson('/api/apps/batch-delete', {
    appIds: ['app-2', 'app-1'],
    purge: false,
    dryRun: true,
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.dryRun, true);
  assert.deepEqual(
    r.data.items.map((i) => i.appId),
    ['app-2', 'app-1'],
  );
  assert.equal(r.data.items[0].prefix, 'apptwo');
  assert.equal(r.data.items[0].name, 'App Two');
  assert.equal(r.data.items[0].willRemove.luckySubRule.key, managedKey('app-2'));
  assert.equal(r.data.items[0].willRemove.esaDomain, null);
  assert.equal(r.data.items[0].willRemove.ddnsRecord, null);
  assert.equal(r.data.items[1].willRemove.luckySubRule.key, managedKey('app-1'));
  assert.equal(r.data.summary.count, 2);
  assert.deepEqual(r.data.summary.prefixes, ['apptwo', 'appone']);
  assert.deepEqual(r.data.summary.esaDomains, []);
  assert.deepEqual(r.data.summary.ddnsRecords, []);
  const expectedToken = crypto
    .createHash('sha256')
    .update('app-1,app-2|batch-delete|false')
    .digest('hex');
  assert.equal(r.data.confirmToken, expectedToken, 'confirmToken 应仅依赖排序后 appIds 与 purge');
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, 'dryRun 不得写盘');
  assert.equal(JSON.stringify(state.rules), beforeRules, 'dryRun 不得改写 Lucky 规则');
  assert.equal(state.rulePuts.length, 0);
  assert.equal(state.rulePosts.length, 0);
  assert.equal(state.esaDeletes.length, 0);
  assert.equal(state.ddnsPuts.length, 0);

  const purge = await postJson('/api/apps/batch-delete', {
    appIds: ['app-1', 'app-2'],
    purge: true,
    dryRun: true,
  });
  assert.equal(purge.status, 200);
  assert.deepEqual(purge.data.summary.esaDomains.sort(), [
    'appone.cdn.alanmaster.top',
    'apptwo.cdn.alanmaster.top',
  ]);
  assert.ok(purge.data.summary.ddnsRecords.includes('appone.cdn (CNAME)'));
  assert.ok(purge.data.summary.ddnsRecords.includes('appone.nas (AAAA)'));
  assert.notEqual(purge.data.confirmToken, expectedToken);
  const expectedPurgeToken = crypto
    .createHash('sha256')
    .update('app-1,app-2|batch-delete|true')
    .digest('hex');
  assert.equal(purge.data.confirmToken, expectedPurgeToken);
});

test('batch-delete：错误或缺失 confirmToken 返回 400 且不改配置/不写 Lucky', async () => {
  twoAppDeleteFixture();

  for (const confirmToken of [undefined, '', 'deadbeef', 'app-1']) {
    const body = { appIds: ['app-1'], purge: false };
    if (confirmToken !== undefined) body.confirmToken = confirmToken;
    const r = await postJson('/api/apps/batch-delete', body);
    assert.equal(r.status, 400, `令牌 ${JSON.stringify(confirmToken)} 应 400`);
    assert.equal(r.data.ok, false);
    assert.equal(r.data.error, '确认令牌无效或已过期，请重新预览');
  }
  assert.equal(readCfgFile().apps.length, 2);
  assert.equal(state.rulePuts.length, 0);

  const ghost = await postJson('/api/apps/batch-delete', { appIds: ['app-1', 'ghost'], dryRun: true });
  assert.equal(ghost.status, 400);
  assert.match(String(ghost.data.error), /找不到应用: ghost/);
});

test('batch-delete 真实执行（purge=false）：逐个移除 Lucky 子规则、配置落盘、记 oplog', async () => {
  twoAppDeleteFixture();
  const dry = await postJson('/api/apps/batch-delete', {
    appIds: ['app-1', 'app-2'],
    purge: false,
    dryRun: true,
  });
  const r = await postJson('/api/apps/batch-delete', {
    appIds: ['app-1', 'app-2'],
    purge: false,
    confirmToken: dry.data.confirmToken,
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.deepEqual(r.data.removed, ['app-1', 'app-2']);
  assert.equal(r.data.items.length, 2);
  for (const item of r.data.items) {
    assert.equal(item.ok, true);
    assert.ok(Array.isArray(item.logs));
  }
  assert.equal(r.data.config.apps.length, 0);
  assert.equal(readCfgFile().apps.length, 0, '配置应落盘移除');
  assert.ok(state.rulePuts.length >= 2, '应逐个 PUT Lucky 网关规则');
  const lastProxies = state.rulePuts[state.rulePuts.length - 1].body.ProxyList || [];
  assert.equal(lastProxies.length, 0, '托管子规则应全部移除');
  assert.equal(state.esaDeletes.length, 0, 'purge=false 不得删除 ESA 域名');
  assert.equal(state.ddnsPuts.length, 0, 'purge=false 不得改写 DDNS');
  const ops = readOperations({ action: 'app_batch_delete' });
  assert.ok(ops.length >= 1, '应记录 app_batch_delete oplog');
  assert.equal(ops[0].status, 'ok');
  assert.match(ops[0].summary, /2/);
});

test('batch-delete purge=true：清理 ESA/DDNS；清理失败的应用保留配置，其余继续删除', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    mkApp('app-fail', 'failapp', { name: 'Fail App', esaEnabled: true }),
    mkApp('app-ok', 'okapp', { name: 'Ok App', esaEnabled: true }),
  ];
  writeCfg(cfg);
  state.rules = [
    {
      RuleKey: 'gw-rule-1',
      RuleName: GATEWAY_RULE_NAME,
      ListenPort: 8443,
      Network: 'tcp6',
      Enable: true,
      ProxyList: [
        { Key: managedKey('app-fail'), Enable: true, Locations: ['http://192.168.1.50:8080'], Domains: ['failapp.nas.alanmaster.top'] },
        { Key: managedKey('app-ok'), Enable: true, Locations: ['http://192.168.1.51:8080'], Domains: ['okapp.nas.alanmaster.top'] },
      ],
    },
  ];
  state.esaRecords = [
    {
      recordId: 'rec-fail',
      recordName: 'failapp.cdn.alanmaster.top',
      recordType: 'CNAME',
      data: { value: 'failapp.nas.alanmaster.top' },
      recordCname: 'failapp.cdn.alanmaster.top.a1.inittt.com',
      proxied: true,
    },
  ];
  state.esaDeleteFailIds = ['rec-fail'];
  state.tasks = [{ TaskKey: 'T_CNAME', DNS: { Name: 'alidns' } }];
  state.taskDetailByKey = {
    T_CNAME: {
      TaskKey: 'T_CNAME',
      Records: [
        {
          Key: 'c-ok',
          SyncRecordData: {
            type: 'CNAME',
            DomainName: 'alanmaster.top',
            SubDomainName: 'okapp.cdn',
            CNAMEContent: 'okapp.cdn.alanmaster.top.a1.inittt.com',
          },
        },
        {
          Key: 'a-ok',
          SyncRecordData: {
            type: 'AAAA',
            DomainName: 'alanmaster.top',
            SubDomainName: 'okapp.nas',
            ipv6Address: '{ipv6Addr}',
          },
        },
      ],
    },
  };

  const dry = await postJson('/api/apps/batch-delete', {
    appIds: ['app-fail', 'app-ok'],
    purge: true,
    dryRun: true,
  });
  assert.equal(dry.status, 200);
  const r = await postJson('/api/apps/batch-delete', {
    appIds: ['app-fail', 'app-ok'],
    purge: true,
    confirmToken: dry.data.confirmToken,
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.deepEqual(r.data.removed, ['app-ok'], '仅成功清理的应用被移除');
  const by = Object.fromEntries(r.data.items.map((i) => [i.appId, i]));
  assert.equal(by['app-fail'].ok, false);
  assert.match(String(by['app-fail'].error), /清理失败/);
  assert.match(String(by['app-fail'].error), /ESA/);
  assert.equal(by['app-ok'].ok, true);

  // 失败应用保留在配置中；成功应用移除
  const disk = readCfgFile();
  assert.deepEqual(disk.apps.map((a) => a.id), ['app-fail']);
  assert.deepEqual(r.data.config.apps.map((a) => a.id), ['app-fail']);

  // app-ok 的 Lucky 子规则与 DDNS 记录已清理
  const lastProxies = state.rulePuts[state.rulePuts.length - 1].body.ProxyList || [];
  assert.equal(lastProxies.some((p) => p.Key === managedKey('app-ok')), false);
  assert.ok(state.esaDeletes.some((d) => d.recordId === 'rec-fail'), '应尝试删除失败应用的 ESA 记录');
  assert.equal(state.ddnsPuts.length, 1, '应为 okapp 清理 DDNS 记录');
  const remainingDdns = state.taskDetailByKey.T_CNAME.Records.map((rec) => rec.SyncRecordData.SubDomainName);
  assert.deepEqual(remainingDdns, [], 'okapp.cdn 与 okapp.nas 记录应被删除');

  const ops = readOperations({ action: 'app_batch_delete' });
  assert.ok(ops.length >= 1);
  assert.equal(ops[0].status, 'partial');
});

// ======================== 4. POST /api/apps/export ========================

test('POST /api/apps/export：返回 edgelink-apps/v1 与纯白名单数组，顺序与 appIds 一致', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    mkApp('app-a', 'appa', {
      name: 'App A',
      group: '工具',
      customDomain: 'a.example.com',
      pathPrefix: '/a',
      webAuth: true,
      status: 'live',
      lastError: '不应导出',
      extraSecret: 'top-secret',
    }),
    mkApp('app-b', 'appb', { name: 'App B', esaEnabled: false, luckyEnabled: false }),
  ];
  writeCfg(cfg);

  const r = await postJson('/api/apps/export', { appIds: ['app-b', 'app-a'] });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.schema, 'edgelink-apps/v1');
  assert.ok(Array.isArray(r.data.apps));
  assert.equal(r.data.apps.length, 2);
  assert.equal(r.data.apps[0].prefix, 'appb', '顺序应与 appIds 一致');
  assert.equal(r.data.apps[0].schema, 'edgelink-app/v1');
  assert.equal(r.data.apps[0].esaEnabled, false);
  assert.equal(r.data.apps[0].luckyEnabled, false);
  assert.equal(r.data.apps[1].prefix, 'appa');
  assert.equal(r.data.apps[1].webAuth, true);
  assert.equal(r.data.apps[1].customDomain, 'a.example.com');
  assert.equal(r.data.apps[1].pathPrefix, '/a');
  for (const exported of r.data.apps) {
    assert.equal(exported.id, undefined, '导出对象不应携带 id');
    assert.equal(exported.status, undefined);
    assert.equal(exported.lastError, undefined);
    assert.equal(exported.extraSecret, undefined);
    assert.ok(!JSON.stringify(exported).includes('top-secret'));
  }
  assert.equal(Object.prototype.hasOwnProperty.call(r.data.apps[0], 'customDomain'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(r.data.apps[0], 'pathPrefix'), false);

  const ghost = await postJson('/api/apps/export', { appIds: ['app-a', 'ghost'] });
  assert.equal(ghost.status, 400);
  assert.match(String(ghost.data.error), /找不到应用: ghost/);

  for (const appIds of [undefined, [], 'app-a', ['app-a', 1], Array.from({ length: 101 }, (_, i) => `x-${i}`)]) {
    const bad = await postJson('/api/apps/export', { appIds });
    assert.equal(bad.status, 400, `非法 appIds 应 400：${JSON.stringify(appIds)}`);
  }
});

test('批量路由作用域：read 可 export、ops 可 batch-patch、batch-delete 仅 admin/旧口令', async () => {
  assert.equal(scopesMod.resolveRequiredScope('POST', '/api/apps/batch-patch'), 'ops');
  assert.equal(scopesMod.resolveRequiredScope('POST', '/api/apps/batch-delete'), 'admin');
  assert.equal(scopesMod.resolveRequiredScope('POST', '/api/apps/export'), 'read');
  assert.equal(scopesMod.resolveRequiredScope('POST', '/api/apps/status/recheck'), 'ops');

  const cfg = baseConfig();
  cfg.panel.token = '';
  const readPlain = 'batch-read-token-01';
  const opsPlain = 'batch-ops-token-0001';
  const adminPlain = 'batch-admin-token-1';
  cfg.panel.tokens = [
    makeTokenRecord(readPlain, { id: 'br1', label: '只读', scopes: ['read'] }),
    makeTokenRecord(opsPlain, { id: 'bo1', label: '运维', scopes: ['ops'] }),
    makeTokenRecord(adminPlain, { id: 'ba1', label: '管理', scopes: ['admin'] }),
  ];
  cfg.apps = [mkApp('app-1', 'appone', { group: '旧', esaEnabled: false, luckyEnabled: false })];
  writeCfg(cfg);

  const exportRead = await postJson('/api/apps/export', { appIds: ['app-1'] }, readPlain);
  assert.equal(exportRead.status, 200, 'read token 应可访问批量导出');
  assert.equal(exportRead.data.ok, true);

  const patchRead = await postJson('/api/apps/batch-patch', { appIds: ['app-1'], patch: { group: 'x' } }, readPlain);
  assert.equal(patchRead.status, 403);
  assert.equal(patchRead.data.error, '权限不足');

  const patchOps = await postJson('/api/apps/batch-patch', { appIds: ['app-1'], patch: { group: '新' } }, opsPlain);
  assert.equal(patchOps.status, 200);
  assert.equal(patchOps.data.ok, true);

  const deleteOps = await postJson('/api/apps/batch-delete', { appIds: ['app-1'], dryRun: true }, opsPlain);
  assert.equal(deleteOps.status, 403);
  assert.equal(deleteOps.data.error, '权限不足');
  assert.equal(readCfgFile().apps.length, 1, '403 不得删除应用');

  const deleteAdmin = await postJson('/api/apps/batch-delete', { appIds: ['app-1'], dryRun: true }, adminPlain);
  assert.equal(deleteAdmin.status, 200);
  assert.equal(deleteAdmin.data.dryRun, true);

  // 旧面板口令（admin）也可用
  const cfg2 = readCfgFile();
  cfg2.panel.token = STRONG_TOKEN;
  cfg2.apps = [mkApp('app-2', 'apptwo', { group: '旧', esaEnabled: false, luckyEnabled: false })];
  writeCfg(cfg2);
  const deletePanel = await postJson('/api/apps/batch-delete', { appIds: ['app-2'], dryRun: true }, STRONG_TOKEN);
  assert.equal(deletePanel.status, 200);
  assert.equal(deletePanel.data.dryRun, true);
  const patchPanel = await postJson('/api/apps/batch-patch', { appIds: ['app-2'], patch: { group: '口令组' } }, STRONG_TOKEN);
  assert.equal(patchPanel.status, 200);
  assert.equal(patchPanel.data.ok, true);
});

// ======================== 5. 前端静态断言 ========================

function readFrontend(rel) {
  return fs.readFileSync(path.join(ROOT, 'public', rel), 'utf8').replace(/\r\n/g, '\n');
}

test('前端静态：index.html 批量工具区元素与 api.js 新方法', () => {
  const html = readFrontend('index.html');
  for (const id of [
    'app-select-all',
    'app-batch-bar',
    'app-batch-count',
    'batch-recheck',
    'batch-deploy',
    'batch-export',
    'batch-delete',
    'batch-patch-field',
    'batch-patch-value',
    'batch-patch-apply',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html 应包含 #${id}`);
  }
  assert.match(html, /id="app-batch-bar"[^>]*\bhidden\b/, '#app-batch-bar 默认应 hidden');
  assert.match(html, /id="batch-patch-field"[\s\S]{0,400}value="group"/, '批量字段应包含 group');
  assert.match(html, /id="batch-patch-field"[\s\S]{0,400}value="luckyEnabled"/);
  assert.match(html, /id="batch-patch-field"[\s\S]{0,400}value="esaEnabled"/);
  assert.match(html, /id="batch-patch-field"[\s\S]{0,400}value="webAuth"/);

  const apiSrc = readFrontend('js/api.js');
  assert.match(apiSrc, /appRecheckBatch\s*:/, 'api.js 应提供 appRecheckBatch');
  assert.match(apiSrc, /batchPatch\s*:/, 'api.js 应提供 batchPatch');
  assert.match(apiSrc, /batchDeleteDryRun\s*:/, 'api.js 应提供 batchDeleteDryRun');
  assert.match(apiSrc, /batchDelete\s*:/, 'api.js 应提供 batchDelete');
  assert.match(apiSrc, /exportApps\s*:/, 'api.js 应提供 exportApps');
  assert.match(apiSrc, /\/api\/apps\/status\/recheck/);
  assert.match(apiSrc, /\/api\/apps\/batch-patch/);
  assert.match(apiSrc, /\/api\/apps\/batch-delete/);
  assert.match(apiSrc, /\/api\/apps\/export/);
  assert.match(apiSrc, /confirmToken/);
});

test('前端静态：apps.js 分组分区渲染、批量操作接线与 escapeHtml', () => {
  const src = readFrontend('js/apps.js');
  for (const token of [
    'app-group-section',
    'app-group-head',
    'app-group-cards',
    'data-group-toggle',
    '未分组',
    'app-card-select',
    'data-select-id',
    'app-batch-bar',
    'app-batch-count',
    'batch-patch-field',
  ]) {
    assert.ok(src.includes(token), `apps.js 应包含 ${token}`);
  }
  assert.match(src, /chevron-right/, '折叠箭头应使用 chevron-right');
  assert.match(src, /chevron-down/, '展开箭头应使用 chevron-down');
  assert.match(src, /localeCompare\([^)]*'zh-CN'\)/, '分组应按 zh-CN 排序');
  assert.match(src, /new Set\(\)/, '折叠/选中集合应使用模块级 Set');
  assert.match(src, /api\.appRecheckBatch\(/, '批量重测应调用 appRecheckBatch');
  assert.match(src, /api\.batchPatch\(/, '批量修改应调用 batchPatch');
  assert.match(src, /api\.deployPlan\(/, '批量同步应先 deployPlan');
  assert.match(src, /api\.batchDeleteDryRun\(/, '批量删除应先 dryRun 预览');
  assert.match(src, /api\.batchDelete\(/, '批量删除应调用 batchDelete');
  assert.match(src, /confirmToken/, '批量删除应携带 confirmToken');
  assert.match(src, /api\.exportApps\(/, '批量导出应调用 exportApps');
  assert.match(src, /edgelink-apps\.json/, '批量导出文件名应为 edgelink-apps.json');
  assert.match(src, /escapeHtml\(/, '动态文本应 escapeHtml');
  assert.match(src, /checkbox\s*:/, '批量删除首次确认应提供 purge checkbox 选项');
  assert.match(src, /已就绪/, '分组头部应展示健康汇总');
});

test('前端静态：main.js 接线复选框/全选/批量栏/批量开关与分组折叠', () => {
  const src = readFrontend('js/main.js');
  for (const id of ['app-select-all', 'app-batch-bar', 'batch-patch-apply', 'batch-patch-field']) {
    assert.match(src, new RegExp(`getElementById\\(['"]${id}['"]\\)`), `main.js 应绑定 #${id}`);
  }
  assert.match(src, /app-card-select/, 'main.js 应处理 .app-card-select');
  assert.match(src, /setVisibleAppsSelection\(/, '全选应调用 setVisibleAppsSelection');
  assert.match(src, /setAppSelected\(/, '单卡复选应调用 setAppSelected');
  assert.match(src, /applyBatchPatch\(/, '批量应用按钮应调用 applyBatchPatch');
  assert.match(src, /batchRecheckSelected\(/, '批量重测接线');
  assert.match(src, /batchDeploySelected\(/, '批量同步接线');
  assert.match(src, /batchExportSelected\(/, '批量导出接线');
  assert.match(src, /batchDeleteSelected\(/, '批量删除接线');
  assert.match(src, /data-group-toggle/, '分组折叠应处理 data-group-toggle');
  const importEnd = src.indexOf("from './apps.js'");
  assert.ok(importEnd > 0);
  const importLine = src.slice(0, importEnd);
  for (const name of ['setVisibleAppsSelection', 'setAppSelected', 'applyBatchPatch', 'toggleGroupCollapsed', 'syncBatchPatchValueOptions']) {
    assert.match(importLine, new RegExp(`\\b${name}\\b`), `main.js 应从 apps.js 引入 ${name}`);
  }
});

// ======================== 6. 前端动态（最小 DOM stub） ========================

function makeClassList() {
  return { add() {}, remove() {}, toggle() {}, contains: () => false };
}

function createElementStub(id) {
  return {
    id,
    value: '',
    checked: false,
    indeterminate: false,
    textContent: '',
    innerHTML: '',
    placeholder: '',
    hidden: false,
    disabled: false,
    className: '',
    dataset: {},
    style: {},
    children: [],
    parentElement: { classList: makeClassList() },
    classList: makeClassList(),
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    appendChild() {},
    removeChild() {},
    remove() {},
    setAttribute() {},
    removeAttribute() {},
    focus() {},
    select() {},
    click() {},
    reset() {},
  };
}

function installDomStubs() {
  const elements = new Map();
  const getElement = (id) => {
    if (!elements.has(id)) elements.set(id, createElementStub(id));
    return elements.get(id);
  };
  const documentStub = {
    readyState: 'loading',
    hidden: false,
    documentElement: { setAttribute() {}, dataset: {} },
    body: { classList: makeClassList(), appendChild() {}, removeChild() {} },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
    getElementById: (id) => getElement(id),
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: (tag) => createElementStub(tag),
    createTextNode: (text) => ({ textContent: text }),
    execCommand: () => false,
  };
  const memoryStorage = () => {
    const map = new Map();
    return {
      getItem: (key) => (map.has(key) ? map.get(key) : null),
      setItem: (key, value) => map.set(key, String(value)),
      removeItem: (key) => map.delete(key),
      clear: () => map.clear(),
    };
  };
  const locationStub = { hash: '', href: 'http://localhost/', pathname: '/', origin: 'http://localhost' };
  const windowStub = {
    lucide: undefined,
    document: documentStub,
    location: locationStub,
    isSecureContext: true,
    addEventListener() {},
    removeEventListener() {},
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    scrollTo() {},
    open() {},
    confirm: () => false,
    prompt: () => null,
  };
  const restorers = [];
  const stubGlobal = (name, value) => {
    const prev = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    restorers.push(() => {
      if (prev) Object.defineProperty(globalThis, name, prev);
      else delete globalThis[name];
    });
  };
  stubGlobal('window', windowStub);
  stubGlobal('document', documentStub);
  stubGlobal('sessionStorage', memoryStorage());
  stubGlobal('localStorage', memoryStorage());
  stubGlobal('location', locationStub);
  stubGlobal('navigator', { clipboard: { writeText: async () => {} } });
  stubGlobal('requestAnimationFrame', () => 0);
  stubGlobal('cancelAnimationFrame', () => {});
  if (typeof globalThis.CustomEvent !== 'function') {
    stubGlobal(
      'CustomEvent',
      class CustomEvent {
        constructor(type, opts = {}) {
          this.type = type;
          this.detail = opts.detail;
        }
      },
    );
  }
  return {
    document: documentStub,
    getElementById: getElement,
    restore() {
      for (const restore of restorers.reverse()) restore();
    },
  };
}

test('前端模块：renderApps 按分组分区渲染（zh-CN 排序、未分组置末）、复选框、折叠与选中清理', async () => {
  const env = installDomStubs();
  const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-batch4-batch-ops-fe-'));
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async () => jsonResponse(200, { ok: true, summary: {} });
  try {
    fs.cpSync(path.join(ROOT, 'public', 'js'), copyDir, { recursive: true });
    fs.writeFileSync(path.join(copyDir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
    const appsNs = await import(pathToFileURL(path.join(copyDir, 'apps.js')).href);
    const stateNs = await import(pathToFileURL(path.join(copyDir, 'state.js')).href);

    assert.equal(typeof appsNs.renderApps, 'function');
    assert.equal(typeof appsNs.setVisibleAppsSelection, 'function');
    assert.equal(typeof appsNs.setAppSelected, 'function');
    assert.equal(typeof appsNs.toggleGroupCollapsed, 'function');

    stateNs.state.config = {
      apps: [
        { id: 'app-1', name: '博客<b>', prefix: 'blog', target: 'http://192.168.1.10:8080', group: '工具', luckyEnabled: true, esaEnabled: true, status: 'live' },
        { id: 'app-2', name: '影音', prefix: 'media', target: 'http://192.168.1.11:8080', group: '影音', luckyEnabled: true, esaEnabled: true, status: 'failed', lastError: 'HTTP 502' },
        { id: 'app-3', name: '其他', prefix: 'misc', target: 'http://192.168.1.12:8080', group: '', luckyEnabled: true, esaEnabled: true, status: 'pending' },
      ],
      lucky: {},
      esa: { rootDomain: 'alanmaster.top' },
      gateway: { listenIp: '::', listenPort: 8443, originScheme: 'http' },
    };

    const el = env.getElementById;
    appsNs.renderApps();
    const cards = el('app-cards');
    const html = cards.innerHTML;
    assert.ok(html.includes('app-group-section'), '应渲染分组分区');
    assert.ok(html.includes('class="app-group-section" data-group="工具"'), '应有 data-group="工具" 分区');
    assert.ok(html.includes('data-group-toggle="工具"'), '分组头应有 data-group-toggle');
    assert.ok(html.includes('data-lucide="chevron-down"'), '默认展开应显示 chevron-down');
    assert.ok(html.includes('app-group-cards'), '应有卡片容器 .app-group-cards');
    assert.ok(html.includes('未分组'), '空 group 应归入「未分组」');
    assert.ok(html.includes('data-group="未分组"'), '未分组分区应置末并带 data-group');
    assert.ok(html.includes('app-card-select'), '卡片应包含复选框');
    assert.ok(html.includes('data-select-id="app-1"'), '复选框应带 data-select-id');
    assert.ok(/class="app-card-select"[^>]*type="checkbox"|type="checkbox"[^>]*class="app-card-select"/.test(html), '复选框应为 checkbox 类型');
    assert.ok(html.includes('已就绪 1 · 异常 0'), '工具分组应显示健康汇总');
    assert.ok(html.includes('已就绪 0 · 异常 1'), '影音分组应显示异常汇总');
    assert.ok(html.includes('博客&lt;b&gt;'), '卡片名称应 escapeHtml');
    assert.equal(html.includes('博客<b>'), false, '不得输出未转义 HTML');

    const toolIdx = html.indexOf('data-group="工具"');
    const mediaIdx = html.indexOf('data-group="影音"');
    const miscIdx = html.indexOf('data-group="未分组"');
    assert.ok(toolIdx >= 0 && mediaIdx > toolIdx, '分组应按 zh-CN 排序（工具在影音之前）');
    assert.ok(miscIdx > mediaIdx, '未分组应排在最后');
    assert.equal(el('app-batch-bar').hidden, true, '未选中时批量栏应隐藏');
    assert.equal(el('app-select-all').checked, false);

    // 全选当前可见 → 批量栏显示、卡片复选框 checked、计数更新
    appsNs.setVisibleAppsSelection(true);
    assert.equal(el('app-batch-bar').hidden, false);
    assert.match(String(el('app-batch-count').textContent), /3/);
    const checkedHtml = cards.innerHTML;
    assert.ok(/class="app-card-select"[^>]*checked/.test(checkedHtml), '全选后卡片复选框应选中');
    assert.equal(el('app-select-all').checked, true);

    // 折叠状态存模块级 Set：折叠后箭头变 chevron-right 且卡片容器 hidden
    appsNs.toggleGroupCollapsed('工具');
    const collapsedHtml = cards.innerHTML;
    assert.ok(collapsedHtml.includes('data-lucide="chevron-right"'), '折叠后应显示 chevron-right');
    assert.match(collapsedHtml, /data-group-toggle="工具"[^>]*aria-expanded="false"|aria-expanded="false"[^>]*data-group-toggle="工具"/, '折叠后 aria-expanded 应为 false');
    assert.match(collapsedHtml, /class="app-group-cards"[^>]*hidden/, '折叠分组卡片容器应 hidden');
    appsNs.toggleGroupCollapsed('工具');
    assert.ok(cards.innerHTML.includes('data-lucide="chevron-down"'), '再次点击应恢复展开');

    // 取消全选
    appsNs.setVisibleAppsSelection(false);
    assert.equal(el('app-batch-bar').hidden, true);
    assert.equal(el('app-select-all').checked, false);

    // 分组筛选：只渲染匹配分组
    el('app-group-filter').value = '工具';
    appsNs.renderApps();
    assert.ok(cards.innerHTML.includes('data-group="工具"'));
    assert.equal(cards.innerHTML.includes('data-group="影音"'), false);
    assert.equal(cards.innerHTML.includes('data-group="未分组"'), false);
    el('app-group-filter').value = '';

    // 无匹配：empty-state 保持
    el('app-search').value = 'zzz-no-such-app';
    appsNs.renderApps();
    assert.ok(cards.innerHTML.includes('empty-state'));
    assert.ok(cards.innerHTML.includes('没有匹配的应用'));
    el('app-search').value = '';

    // 选中集合随 renderApps 清理不存在的 id
    appsNs.setVisibleAppsSelection(true);
    assert.match(String(el('app-batch-count').textContent), /3/);
    stateNs.state.config.apps = stateNs.state.config.apps.filter((a) => a.id === 'app-1');
    appsNs.renderApps();
    assert.match(String(el('app-batch-count').textContent), /1/, '不存在应用的选中 id 应被清理');
    assert.equal(el('app-batch-bar').hidden, false);
    assert.equal(el('app-select-all').checked, true);
  } finally {
    globalThis.fetch = prevFetch;
    env.restore();
    try {
      fs.rmSync(copyDir, { recursive: true, force: true });
    } catch {
      // 忽略
    }
  }
});
