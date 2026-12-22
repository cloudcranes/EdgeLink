// 批次 5 安全加固回归测试（对抗式审查高危/中危项）：
// 1) ops 作用域不能通过配置保存 / 部署合并提权（面板口令、API Token 表、删除应用、修改 prefix）；
// 2) read 作用域不能写公网 DNS（POST /api/lucky/ddns/nas-task、/api/lucky/ddns/txt 改为 ops）；
// 3) 非字符串面板口令被拒绝且不会导致鉴权 500；tokensEqual 容忍损坏配置；
// 4) 通知 SSRF：IPv6 映射/转换段、DNS 解析到私网、HTTP 重定向拒绝；
// 5) 备份导入解析器在鉴权之后执行、上限覆盖 50MB 导出包（含 base64 膨胀）。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；global.fetch mock。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Module = require('module');
const dns = require('node:dns');

const ROOT = path.join(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-batch5-security-'));
const CFG = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

const X_HEADER = 'X-Panel-Token';
const BEARER = 'Authorization';
const MASK = '********';

const READ_PLAIN = 'read-token-plain-0001';
const OPS_PLAIN = 'ops-token-plain-00001';
const ADMIN_PLAIN = 'admin-token-plain-001';
const CURRENT_PANEL = '{{SECRET_2hbe7cfa}}';

const state = {
  rules: [],
  esaRecords: [],
  esaCerts: [],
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
    return { body: { result: state.esaCerts } };
  }
  async createRecord() {
    return { body: {} };
  }
  async updateRecord() {
    return { body: {} };
  }
  async deleteRecord() {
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
const { CONFIG_PATH, defaultConfig, mergeConfig, readConfig } = configMod;
const backupLib = require('../lib/backup');
const notifyLib = require('../lib/notify');
const scopesMod = require('../middleware/scopes');
const { _resetAuthRateLimit } = require('../middleware/auth');
const { getServerLogs } = require('../lib/logs');
const { clearOperations } = require('../lib/oplog');

let serverOrigin = null;
let httpServer = null;
let baseUrl = '';
const realFetch = global.fetch;
const notifyCalls = [];
let notifyResponder = null;

async function mockFetch(url, opts = {}) {
  const u = new URL(String(url));
  if (serverOrigin && u.origin === serverOrigin) {
    return realFetch(url, opts);
  }
  if (notifyResponder) {
    const call = { url: String(url), method: (opts.method || 'GET').toUpperCase(), opts };
    notifyCalls.push(call);
    return notifyResponder(call);
  }
  const method = (opts.method || 'GET').toUpperCase();
  let body;
  if (opts.body) {
    try {
      body = JSON.parse(opts.body);
    } catch {
      body = opts.body;
    }
  }
  const api = u.pathname.includes('/api') ? u.pathname.slice(u.pathname.indexOf('/api')) : u.pathname;
  state.fetchCalls.push({ url: String(url), method, api, body });
  let payload = { ret: 0 };
  if (api === '/api/login') {
    payload = { ret: 0, token: 'mock-lucky-fresh-token' };
  } else if (api === '/api/webservice/rules' && method === 'GET') {
    payload = { ret: 0, ruleList: state.rules };
  } else if (api === '/api/webservice/rules' && method === 'POST') {
    payload = { ret: 0, ruleKey: 'created-rule-key' };
  } else if (/^\/api\/webservice\/rule\//.test(api) && method === 'PUT') {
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
    state.ddnsPuts.push({ key: u.searchParams.get('key'), body });
    payload = { ret: 0 };
  } else if (api.startsWith('/api/ddns/manualSync/')) {
    payload = { ret: 0 };
  } else if (api === '/api/ssl' && method === 'GET') {
    payload = { ret: 0, list: [] };
  }
  return { status: 200, text: async () => JSON.stringify(payload) };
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

function baseConfig() {
  const cfg = defaultConfig();
  cfg.lucky.baseUrl = 'http://192.168.1.107:16601';
  cfg.lucky.openToken = 'mock-open-token';
  cfg.esa.accessKeyId = 'ak';
  cfg.esa.accessKeySecret = 'sk';
  cfg.esa.siteId = 123;
  cfg.esa.siteName = 'test';
  cfg.esa.rootDomain = 'alanmaster.top';
  cfg.apps = [
    {
      id: 'app-demo',
      name: '演示',
      prefix: 'demo',
      target: 'http://127.0.0.1:8000',
      group: '默认',
      luckyEnabled: false,
      esaEnabled: false,
      webAuth: false,
    },
    {
      id: 'app-two',
      name: '第二',
      prefix: 'two',
      target: 'http://127.0.0.1:8001',
      group: '默认',
      luckyEnabled: false,
      esaEnabled: false,
      webAuth: false,
    },
  ];
  return cfg;
}

function authConfig() {
  const cfg = baseConfig();
  cfg.panel.token = CURRENT_PANEL;
  cfg.panel.tokens = [
    makeTokenRecord(READ_PLAIN, { id: 'read-1', label: '只读', scopes: ['read'] }),
    makeTokenRecord(OPS_PLAIN, { id: 'ops-1', label: '运维', scopes: ['ops'] }),
    makeTokenRecord(ADMIN_PLAIN, { id: 'admin-1', label: '管理', scopes: ['admin'] }),
  ];
  return cfg;
}

function writeCfg(cfg) {
  fs.writeFileSync(CFG, JSON.stringify(cfg), 'utf8');
}

function readCfgFile() {
  return JSON.parse(fs.readFileSync(CFG, 'utf8'));
}

function clearLiveChecks() {
  for (const st of server.liveCheckState.values()) {
    if (st && st.timer) clearTimeout(st.timer);
  }
  server.liveCheckState.clear();
}

async function http(url, opts = {}) {
  const res = await fetch(`${baseUrl}${url}`, opts);
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data, headers: res.headers, text };
}

function authHeaders(token, extra = {}) {
  if (!token) return { ...extra };
  if (token.startsWith('Bearer ')) return { [BEARER]: token, ...extra };
  return { [X_HEADER]: token, ...extra };
}

function postJson(url, body, token) {
  return http(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders(token) },
    body: JSON.stringify(body),
  });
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
  _resetAuthRateLimit();
  clearLiveChecks();
  global.fetch = realFetch;
  Module._load = origLoad;
  await new Promise((resolve) => {
    httpServer.close(resolve);
    if (typeof httpServer.closeAllConnections === 'function') httpServer.closeAllConnections();
  });
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // 清理临时目录失败不影响测试结果
  }
});

beforeEach(() => {
  clearLiveChecks();
  _resetAuthRateLimit();
  assert.equal(CONFIG_PATH, path.resolve(CFG), '配置路径必须位于临时目录');
  state.rules = [];
  state.esaRecords = [];
  state.esaCerts = [];
  state.tasks = [];
  state.taskDetailByKey = {};
  state.ddnsPuts = [];
  state.fetchCalls = [];
  notifyCalls.length = 0;
  notifyResponder = null;
  getServerLogs().length = 0;
  clearOperations();
  writeCfg(authConfig());
});

afterEach(() => {
  _resetAuthRateLimit();
  clearLiveChecks();
  notifyResponder = null;
});

// ======================== 1. ops 不能通过配置保存 / 部署提权 ========================

test('配置保存：ops 令牌修改面板口令 / 注入 admin Token / 删除应用 / 改 prefix 均 403 且不落盘', async () => {
  const NEW_PANEL = 'panel-new-token-00002';
  // 1) 修改面板口令
  const r1 = await postJson('/api/config', { config: { panel: { token: NEW_PANEL } } }, OPS_PLAIN);
  assert.equal(r1.status, 403, r1.text);
  assert.equal(r1.data.ok, false);
  assert.equal(readCfgFile().panel.token, CURRENT_PANEL);
  // 新口令不能登录
  const login1 = await http('/api/summary', { headers: authHeaders(NEW_PANEL) });
  assert.equal(login1.status, 401);

  // 2) 注入自建 admin Token
  const salt = 'attacker-salt-01';
  const pwnPlain = 'attacker-known-plain-001';
  const r2 = await postJson(
    '/api/config',
    {
      config: {
        panel: {
          tokens: [
            { id: 'pwn', label: 'pwn', hash: hashToken(salt, pwnPlain), salt, scopes: ['admin'] },
          ],
        },
      },
    },
    OPS_PLAIN,
  );
  assert.equal(r2.status, 403, r2.text);
  assert.deepEqual(
    readCfgFile().panel.tokens.map((t) => t.id),
    ['read-1', 'ops-1', 'admin-1'],
  );
  const login2 = await http('/api/summary', { headers: authHeaders(pwnPlain) });
  assert.equal(login2.status, 401);

  // 3) 通过 apps 数组删除应用
  const cfg = authConfig();
  const r3 = await postJson(
    '/api/config',
    { config: { apps: cfg.apps.filter((a) => a.id !== 'app-two') } },
    OPS_PLAIN,
  );
  assert.equal(r3.status, 403, r3.text);
  assert.deepEqual(readCfgFile().apps.map((a) => a.id), ['app-demo', 'app-two']);

  // 4) 通过 apps 数组修改 prefix
  const appsChanged = cfg.apps.map((a) => (a.id === 'app-two' ? { ...a, prefix: 'twox' } : a));
  const r4 = await postJson('/api/config', { config: { apps: appsChanged } }, OPS_PLAIN);
  assert.equal(r4.status, 403, r4.text);
  assert.equal(readCfgFile().apps.find((a) => a.id === 'app-two').prefix, 'two');
});

test('配置保存：ops 令牌仍可保存普通设置与新增应用；admin 仍可改面板口令', async () => {
  // 普通设置（A3：esa.rootDomain 已改为仅 admin 可改，ops 修改必须 403 且不落盘）
  const r1 = await postJson(
    '/api/config',
    { config: { panel: { theme: 'neon' } } },
    OPS_PLAIN,
  );
  assert.equal(r1.status, 200, r1.text);
  assert.equal(readCfgFile().panel.theme, 'neon');
  const rootBefore = readCfgFile().esa.rootDomain;
  const rRoot = await postJson(
    '/api/config',
    { config: { esa: { rootDomain: 'new-root.top' } } },
    OPS_PLAIN,
  );
  assert.equal(rRoot.status, 403, rRoot.text);
  assert.equal(readCfgFile().esa.rootDomain, rootBefore, 'ops 不得修改 ESA 根域');

  // 新增应用（保留既有应用不变）
  const cfg = readCfgFile();
  const newApp = {
    id: 'app-new',
    name: '新应用',
    prefix: 'newapp',
    target: 'http://127.0.0.1:9000',
    group: '默认',
    luckyEnabled: false,
    esaEnabled: false,
    webAuth: false,
  };
  const r2 = await postJson(
    '/api/config',
    { config: { apps: [...cfg.apps, newApp] } },
    OPS_PLAIN,
  );
  assert.equal(r2.status, 200, r2.text);
  assert.deepEqual(readCfgFile().apps.map((a) => a.id), ['app-demo', 'app-two', 'app-new']);

  // admin（旧口令）可以改面板口令
  const NEW_PANEL = 'panel-new-token-00002';
  const r3 = await postJson('/api/config', { config: { panel: { token: NEW_PANEL } } }, CURRENT_PANEL);
  assert.equal(r3.status, 200, r3.text);
  assert.equal(readCfgFile().panel.token, NEW_PANEL);
});

test('部署合并：ops 令牌经 /api/deploy 的 body.config 修改面板口令 / Token 表 / 删除应用均 403 且不写盘', async () => {
  const NEW_PANEL = 'panel-new-token-00002';
  const before = fs.readFileSync(CFG, 'utf8');
  const r1 = await postJson(
    '/api/deploy',
    { config: { panel: { token: NEW_PANEL } }, parts: ['lucky'], appId: 'app-demo' },
    OPS_PLAIN,
  );
  assert.equal(r1.status, 403, r1.text);
  assert.equal(fs.readFileSync(CFG, 'utf8'), before, '被拒绝的部署不得写盘');

  const salt = 'attacker-salt-02';
  const pwnPlain = 'attacker-known-plain-002';
  const r2 = await postJson(
    '/api/deploy',
    {
      config: {
        panel: {
          tokens: [{ id: 'pwn2', label: 'pwn2', hash: hashToken(salt, pwnPlain), salt, scopes: ['admin'] }],
        },
      },
      parts: ['lucky'],
      appId: 'app-demo',
    },
    OPS_PLAIN,
  );
  assert.equal(r2.status, 403, r2.text);
  assert.equal(fs.readFileSync(CFG, 'utf8'), before);

  const cfg = authConfig();
  const r3 = await postJson(
    '/api/deploy',
    { config: { apps: cfg.apps.filter((a) => a.id !== 'app-two') }, parts: ['lucky'], appId: 'app-demo' },
    OPS_PLAIN,
  );
  assert.equal(r3.status, 403, r3.text);
  assert.equal(fs.readFileSync(CFG, 'utf8'), before);

  // 普通配置字段仍可随部署保存（应用均停用 Lucky/ESA，不触网）
  const r4 = await postJson(
    '/api/deploy',
    { config: { panel: { theme: 'neon' } }, parts: ['lucky'], appId: 'app-demo' },
    OPS_PLAIN,
  );
  assert.notEqual(r4.status, 403, r4.text);
  assert.notEqual(r4.status, 401, r4.text);
  assert.equal(readCfgFile().panel.theme, 'neon');
});

// ======================== 2. read 作用域不能写 DNS ========================

test('作用域：POST /api/lucky/ddns/nas-task 与 /api/lucky/ddns/txt 要求 ops，read 令牌 403', async () => {
  assert.equal(scopesMod.resolveRequiredScope('POST', '/api/lucky/ddns/nas-task'), 'ops');
  assert.equal(scopesMod.resolveRequiredScope('POST', '/api/lucky/ddns/txt'), 'ops');

  state.tasks = [{ TaskKey: 'tk1', DNS: { Name: 'alidns' }, Records: [] }];
  state.taskDetailByKey = { tk1: { TaskKey: 'tk1', DNS: { Name: 'alidns' }, Records: [] } };

  const r1 = await postJson(
    '/api/lucky/ddns/txt',
    { subDomain: '_acme-challenge', content: 'evil', siteRoot: 'alanmaster.top' },
    READ_PLAIN,
  );
  assert.equal(r1.status, 403, r1.text);
  assert.equal(state.ddnsPuts.length, 0, 'read 令牌不得触发 Lucky DDNS 写入');

  const r2 = await postJson('/api/lucky/ddns/nas-task', { rootDomain: 'alanmaster.top' }, READ_PLAIN);
  assert.equal(r2.status, 403, r2.text);

  // ops 令牌可写 TXT
  const r3 = await postJson(
    '/api/lucky/ddns/txt',
    { subDomain: '_acme-challenge', content: 'ok-value', siteRoot: 'alanmaster.top' },
    OPS_PLAIN,
  );
  assert.equal(r3.status, 200, r3.text);
  assert.equal(r3.data.ok, true);
  assert.equal(state.ddnsPuts.length, 1);
});

test('DDNS 写入：siteRoot 限定为配置根域，域外根域被拒绝', async () => {
  state.tasks = [{ TaskKey: 'tk1', DNS: { Name: 'alidns' }, Records: [] }];
  state.taskDetailByKey = { tk1: { TaskKey: 'tk1', DNS: { Name: 'alidns' }, Records: [] } };
  const r = await postJson(
    '/api/lucky/ddns/txt',
    { subDomain: '_acme-challenge', content: 'evil', siteRoot: 'victim.example' },
    OPS_PLAIN,
  );
  assert.equal(r.status, 400, r.text);
  assert.equal(state.ddnsPuts.length, 0);
  assert.match(String(r.data.error), /根域|rootDomain|siteRoot/);
});

// ======================== 3. 面板口令类型与鉴权健壮性 ========================

test('mergeConfig：非字符串面板口令抛出 400，不落盘；HTTP 保存被拒绝', async () => {
  const existing = authConfig();
  for (const bad of [123456, true, { a: 1 }, ['x']]) {
    assert.throws(
      () => mergeConfig(existing, { panel: { token: bad } }, { validatePanelToken: true }),
      (error) => error && error.status === 400 && /字符串/.test(error.message),
      `非字符串口令 ${JSON.stringify(bad)} 应被拒绝`,
    );
  }
  // 空串 / 掩码仍表示不改口令
  assert.equal(mergeConfig(existing, { panel: { token: '' } }).panel.token, CURRENT_PANEL);
  assert.equal(mergeConfig(existing, { panel: { token: MASK } }).panel.token, CURRENT_PANEL);

  const r = await postJson('/api/config', { config: { panel: { token: 123456 } } }, CURRENT_PANEL);
  assert.equal(r.status, 400, r.text);
  assert.equal(readCfgFile().panel.token, CURRENT_PANEL);

  const r2 = await postJson('/api/deploy', { config: { panel: { token: 123456 } }, parts: ['lucky'], appId: 'app-demo' }, CURRENT_PANEL);
  assert.equal(r2.status, 400, r2.text);
  assert.equal(readCfgFile().panel.token, CURRENT_PANEL);
});

test('tokensEqual：损坏配置（非字符串口令）不抛错，按不匹配处理', () => {
  const { _tokensEqual } = require('../middleware/auth');
  for (const bad of [123456, true, { a: 1 }, ['x'], null, undefined, '']) {
    assert.equal(_tokensEqual('whatever-token', bad), false, `非字符串口令 ${JSON.stringify(bad)} 应不匹配`);
  }
  assert.equal(_tokensEqual(123456, 'whatever-token'), false);
  assert.equal(_tokensEqual('same-token', 'same-token'), true);
  assert.equal(_tokensEqual('same-token', 'other-token'), false);
});

test('鉴权：仅剩已吊销/过期 Token 且无面板口令时按未配置放行（避免锁死）；有有效 Token 仍强制认证', async () => {
  const cfg = baseConfig();
  cfg.panel.token = '';
  cfg.panel.tokens = [
    makeTokenRecord(READ_PLAIN, { id: 'rev-1', scopes: ['admin'], revokedAt: '2026-01-01T00:00:00.000Z' }),
    makeTokenRecord(OPS_PLAIN, { id: 'exp-1', scopes: ['admin'], expiresAt: '2020-01-01T00:00:00.000Z' }),
  ];
  writeCfg(cfg);
  const r1 = await http('/api/summary');
  assert.equal(r1.status, 200, '无有效凭据时按未配置口令放行');
  const r1b = await http('/api/summary', { headers: authHeaders(READ_PLAIN) });
  assert.equal(r1b.status, 200, '已吊销 Token 不作为有效凭据，但未配置口令时可直接访问');

  const cfg2 = baseConfig();
  cfg2.panel.token = '';
  cfg2.panel.tokens = [makeTokenRecord(READ_PLAIN, { id: 'ok-1', scopes: ['read'] })];
  writeCfg(cfg2);
  const r2 = await http('/api/summary');
  assert.equal(r2.status, 401, '存在有效 Token 时仍强制认证');
  const r3 = await http('/api/summary', { headers: authHeaders(READ_PLAIN) });
  assert.equal(r3.status, 200);
});

// ======================== 4. 通知 SSRF 防护 ========================

test('isSafeTarget：拦截 IPv4 转换/映射/6to4/Teredo/NAT64 与保留段，保留文档段放行', () => {
  const bad = [
    'http://[::ffff:0:127.0.0.1]/hook', // IPv4-translated
    'http://[64:ff9b::7f00:1]/hook', // NAT64 → 127.0.0.1
    'http://[64:ff9b::a9fe:a9fe]/hook', // NAT64 → 169.254.169.254
    'http://[2002:7f00:1::]/hook', // 6to4 → 127.0.0.1
    'http://[2002:c0a8:101::]/hook', // 6to4 → 192.168.1.1
    'http://[2001:0:4136:e378:8000:63bf:80ff:fffe]/hook', // Teredo → 127.0.0.1
    'http://198.18.0.1/hook', // 基准测试段
    'http://240.0.0.1/hook', // 保留段
    'http://[ff02::1]/hook', // 组播
  ];
  for (const url of bad) {
    const r = notifyLib.isSafeTarget(url);
    assert.equal(r.ok, false, `应拒绝 ${url}`);
  }
  // 既有放行集合不回归
  for (const url of [
    'http://203.0.113.10/push',
    'https://api.day.app/push',
    'http://[2001:db8::1]/',
    'http://172.15.0.1/',
  ]) {
    assert.deepEqual(notifyLib.isSafeTarget(url), { ok: true }, `应放行 ${url}`);
  }
});

test('sendToChannel：DNS 解析到私网/回环时拒绝发送；解析失败拒绝；重定向被拒绝且 redirect=manual', async () => {
  const cfgOff = { notifications: { allowPrivateTargets: false } };
  const origLookup = dns.lookup;
  const lookups = [];
  dns.lookup = (host, opts, cb) => {
    const callback = typeof opts === 'function' ? opts : cb;
    lookups.push(String(host));
    if (host === 'rebind.example') {
      callback(null, [{ address: '127.0.0.1', family: 4 }]);
      return;
    }
    if (host === 'metadata.example') {
      callback(null, [
        { address: '93.184.216.34', family: 4 },
        { address: '169.254.169.254', family: 4 },
      ]);
      return;
    }
    if (host === 'public.example') {
      callback(null, [{ address: '93.184.216.34', family: 4 }]);
      return;
    }
    if (host === 'v6private.example') {
      callback(null, [{ address: '::ffff:10.0.0.5', family: 6 }]);
      return;
    }
    const err = new Error('ENOTFOUND');
    err.code = 'ENOTFOUND';
    callback(err);
  };
  try {
    const ch = (url) => ({ id: 'c1', type: 'webhook', url, enabled: true });

    for (const url of [
      'http://rebind.example/hook',
      'http://metadata.example/hook',
      'http://v6private.example/hook',
      'http://nxdomain.example/hook',
    ]) {
      const r = await notifyLib.sendToChannel(ch(url), { event: 'test', title: 't', message: 'm' }, cfgOff);
      assert.equal(r.ok, false, `${url} 应拒绝发送`);
    }
    assert.equal(notifyCalls.length, 0, '被拒绝的目标不得发出请求');

    // 公网目标：正常发送，且强制 redirect:'manual'
    notifyResponder = () => ({ ok: true, status: 200, headers: new Headers() });
    const okRes = await notifyLib.sendToChannel(
      ch('http://public.example/hook'),
      { event: 'test', title: 't', message: 'm' },
      cfgOff,
    );
    assert.equal(okRes.ok, true);
    assert.equal(notifyCalls.length, 1);
    assert.equal(notifyCalls[0].opts.redirect, 'manual');

    // 3xx 重定向不跟随，按失败处理
    notifyCalls.length = 0;
    notifyResponder = () => ({
      ok: false,
      status: 307,
      headers: new Headers({ location: 'http://127.0.0.1:8787/api/summary' }),
    });
    const redir = await notifyLib.sendToChannel(
      ch('http://public.example/hook'),
      { event: 'test', title: 't', message: 'm' },
      cfgOff,
    );
    assert.equal(redir.ok, false);
    assert.match(String(redir.error), /307|重定向/);
    assert.equal(notifyCalls.length, 1, '不得跟随重定向发起第二次请求');

    // allowPrivateTargets=true：不做 DNS 私网校验（仍为 http/https）
    notifyResponder = () => ({ ok: true, status: 200, headers: new Headers() });
    notifyCalls.length = 0;
    const allowed = await notifyLib.sendToChannel(
      ch('http://rebind.example/hook'),
      { event: 'test', title: 't', message: 'm' },
      { notifications: { allowPrivateTargets: true } },
    );
    assert.equal(allowed.ok, true);
    assert.equal(notifyCalls.length, 1);
  } finally {
    dns.lookup = origLookup;
  }
  assert.ok(lookups.includes('rebind.example'));
});

// ======================== 5. 备份导入：鉴权先于大体积解析、上限覆盖 50MB ========================

test('备份导入：未认证的大体积请求先返回 401（鉴权先于 JSON 解析）', async () => {
  const cfg = authConfig();
  writeCfg(cfg);
  const bigInvalid = `{"bundle": ${'x'.repeat(2 * 1024 * 1024)}`;
  const r = await http('/api/backup/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: bigInvalid,
  });
  assert.equal(r.status, 401, `未认证应 401，实际 ${r.status}: ${r.text.slice(0, 120)}`);
});

test('备份导入：请求体上限覆盖 50MB 导出包（含 base64 加密膨胀），且 >1MB 合法包可导入', async () => {
  assert.ok(Number.isFinite(backupLib.MAX_IMPORT_BODY_BYTES));
  assert.ok(
    backupLib.MAX_IMPORT_BODY_BYTES >= Math.ceil((backupLib.MAX_TOTAL_BYTES * 4) / 3),
    '导入请求体上限应至少覆盖 50MB 总量经 base64 膨胀后的体积',
  );
  const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.match(serverSrc, /api\/backup\/import/, 'server.js 应保留备份导入解析器');

  // 2MB 合法 bundle（dryRun）通过 HTTP 导入
  const bigContent = JSON.stringify({ label: 'big', payload: 'y'.repeat(2 * 1024 * 1024) });
  const bundle = {
    manifest: { schemaVersion: 1, encrypted: false, appVersion: '0.1.0' },
    config: baseConfig(),
    snapshots: [{ name: 'snapshot-big-dry.json', content: bigContent }],
    healthHistory: null,
    operations: [],
  };
  const r = await postJson('/api/backup/import?dryRun=1', { bundle }, ADMIN_PLAIN);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.dryRun, true);
});
