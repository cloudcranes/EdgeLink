// R2 后端安全修复回归（A1–A5，离线）：
// A1 敏感配置仅 admin 可改；候选配置合并不得覆盖凭据/连接地址；通知渠道 URL 变更不复用旧 token。
// A2 重复应用 ID 在写入/部署/恢复入口返回 400；权限比较不得被重复 ID 的 last-wins 绕过。
// A3 esa.rootDomain/siteId 仅 admin 可改且不可清空；DDNS 写接口要求已配置根域；enable-domain 严格校验。
// A4 通知 SSRF 在连接层固定 DNS 校验地址、禁止重定向跟随；allowPrivateTargets 仅 admin 可开。
// A5 全局失败窗口不阻断正确凭据；错误凭据仍按 IP/全局限速；默认不信任 X-Forwarded-For。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；global.fetch mock。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Module = require('module');
const dns = require('node:dns');
const httpMod = require('node:http');

const ROOT = path.join(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-r2-security-'));
const CFG = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

const X_HEADER = 'X-Panel-Token';
const MASK = '********';
const READ_PLAIN = 'r2-read-token-plain-0001';
const OPS_PLAIN = 'r2-ops-token-plain-0001';
const ADMIN_PLAIN = 'r2-admin-token-plain-0001';
const SAVED_LUCKY_BASE = 'http://192.168.1.107:16601';
const SAVED_LUCKY_TOKEN = 'saved-lucky-open-token-r2';

const state = {
  esaSites: [],
  esaRecords: [],
  esaCreates: [],
  esaUpdates: [],
  esaClientConfigs: [],
  alidnsRecords: [],
  alidnsQueries: [],
  alidnsDeletes: [],
  alidnsClients: [],
  luckyRules: [],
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
  constructor(clientConfig) {
    state.esaClientConfigs.push(clientConfig || {});
  }
  async listSites() {
    return { body: { sites: state.esaSites } };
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
  async createRecord(req) {
    state.esaCreates.push(req);
    const name = req && req.recordName;
    state.esaRecords.push({
      recordId: `esa-${name}`,
      recordName: name,
      recordType: (req && req.type) || 'CNAME',
      data: { value: (req && req.data && req.data.value) || '' },
      recordCname: `${name}.a1.inittt.com`,
      proxied: true,
      hostPolicy: (req && req.hostPolicy) || 'follow_origin_domain',
      ttl: (req && req.ttl) ?? 1,
      recordSourceType: (req && req.sourceType) || 'Domain',
      bizName: (req && req.bizName) || 'web',
    });
    return { body: {} };
  }
  async updateRecord(req) {
    state.esaUpdates.push(req);
    return { body: {} };
  }
  async deleteRecord() {
    return { body: {} };
  }
}

class MockAlidnsClient {
  constructor(clientConfig) {
    state.alidnsClients.push(clientConfig || {});
  }
  async describeDomainRecords() {
    state.alidnsQueries.push(1);
    return { body: { domainRecords: { record: state.alidnsRecords } } };
  }
  async deleteDomainRecord(req) {
    state.alidnsDeletes.push(req && req.recordId);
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
const deployLib = require('../lib/deploy');
const notifyLib = require('../lib/notify');
const backupLib = require('../lib/backup');
const scopesMod = require('../middleware/scopes');
const authMod = require('../middleware/auth');
const { clearLuckyTokenCache } = require('../lib/lucky');
const { clearOperations } = require('../lib/oplog');
const { getServerLogs } = require('../lib/logs');
const {
  CONFIG_PATH,
  defaultConfig,
  mergeConfig,
  readConfig,
  findPrivilegedConfigChanges,
} = configMod;

let serverOrigin = null;
let httpServer = null;
let baseUrl = '';
const realFetch = global.fetch;
const origLookup = dns.lookup;

function jsonResponse(payload, status = 200) {
  const text = JSON.stringify(payload);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers(),
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

function clone(value) {
  return value == null ? undefined : JSON.parse(JSON.stringify(value));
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
  state.fetchCalls.push({
    url: String(url),
    origin: u.origin,
    pathname: u.pathname,
    method,
    headers: opts.headers || {},
    body,
  });
  let payload = { ret: 0 };
  if (u.pathname.endsWith('/api/login') && method === 'POST') {
    payload = { ret: 0, token: 'r2-lucky-fresh-token' };
  } else if (u.pathname.endsWith('/api/info')) {
    payload = { ret: 0 };
  } else if (u.pathname.endsWith('/api/webservice/rules') && method === 'GET') {
    payload = { ret: 0, ruleList: clone(state.luckyRules) || [] };
  } else if (/\/api\/webservice\/rule\//.test(u.pathname) && method === 'PUT') {
    payload = { ret: 0 };
  } else if (u.pathname.endsWith('/api/ddnstasklist') && method === 'GET') {
    payload = { ret: 0, data: clone(state.tasks) || [] };
  } else if (/\/api\/ddns\/task\//.test(u.pathname) && method === 'GET') {
    const key = decodeURIComponent(u.pathname.split('/').pop());
    const detail = state.taskDetailByKey[key] || {
      TaskKey: key,
      DNS: { Name: 'alidns' },
      Records: [],
    };
    payload = { ret: 0, task: clone(detail) };
  } else if (u.pathname.endsWith('/api/ddns') && method === 'PUT') {
    state.ddnsPuts.push({ key: u.searchParams.get('key'), body: clone(body) });
    payload = { ret: 0 };
  } else if (/\/api\/ddns\/manualSync\//.test(u.pathname)) {
    payload = { ret: 0 };
  }
  return jsonResponse(payload);
}

function hashToken(salt, plain) {
  return crypto.createHash('sha256').update(String(salt) + String(plain), 'utf8').digest('hex');
}

function makeTokenRecord(plain, { id, label, scopes }) {
  const salt = crypto.randomBytes(16).toString('hex');
  return {
    id,
    label: label || '测试令牌',
    hash: hashToken(salt, plain),
    salt,
    scopes: scopes || ['read'],
    createdAt: '2026-01-01T00:00:00.000Z',
    expiresAt: null,
    revokedAt: null,
    prefix: String(plain).slice(0, 8),
  };
}

function mkApp(id, prefix, extra = {}) {
  return {
    id,
    name: `应用-${prefix}`,
    prefix,
    target: 'http://127.0.0.1:8000',
    group: '默认',
    luckyEnabled: false,
    esaEnabled: true,
    webAuth: false,
    ...extra,
  };
}

function baseConfig() {
  const cfg = defaultConfig();
  cfg.lucky.baseUrl = SAVED_LUCKY_BASE;
  cfg.lucky.openToken = SAVED_LUCKY_TOKEN;
  cfg.lucky.account = 'saved-account';
  cfg.lucky.password = 'saved-lucky-password';
  cfg.esa.accessKeyId = 'saved-ak-id';
  cfg.esa.accessKeySecret = 'saved-ak-secret';
  cfg.esa.siteId = 123;
  cfg.esa.siteName = 'saved-site';
  cfg.esa.rootDomain = 'alanmaster.top';
  cfg.apps = [mkApp('app-demo', 'demo')];
  return cfg;
}

function authConfig() {
  const cfg = baseConfig();
  cfg.panel.token = '';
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

function authHeaders(token, extra = {}) {
  if (!token) return { ...extra };
  return { [X_HEADER]: token, ...extra };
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
  authMod._resetAuthRateLimit();
  clearLiveChecks();
  clearLuckyTokenCache();
  global.fetch = realFetch;
  Module._load = origLoad;
  dns.lookup = origLookup;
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
  authMod._resetAuthRateLimit();
  clearLiveChecks();
  clearLuckyTokenCache();
  clearOperations();
  getServerLogs().length = 0;
  notifyLib.clearNotificationState();
  dns.lookup = origLookup;
  state.esaSites = [];
  state.esaRecords = [];
  state.esaCreates = [];
  state.esaUpdates = [];
  state.esaClientConfigs = [];
  state.alidnsRecords = [];
  state.alidnsQueries = [];
  state.alidnsDeletes = [];
  state.alidnsClients = [];
  state.luckyRules = [];
  state.tasks = [];
  state.taskDetailByKey = {};
  state.ddnsPuts = [];
  state.fetchCalls = [];
  assert.equal(CONFIG_PATH, path.resolve(CFG), '配置路径必须位于临时目录');
  writeCfg(authConfig());
});

afterEach(() => {
  authMod._resetAuthRateLimit();
  clearLiveChecks();
  clearLuckyTokenCache();
  dns.lookup = origLookup;
  global.fetch = mockFetch;
});

// ======================== A1：敏感配置与候选配置 ========================

test('A1 mergeConfig：通知渠道 URL 变更时不复用旧 token；URL 未变/MASK 仍复用', () => {
  const existing = defaultConfig();
  existing.notifications = {
    enabled: true,
    cooldownSec: 300,
    allowPrivateTargets: false,
    channels: [
      {
        id: 'ch-hook',
        type: 'webhook',
        name: '旧钩子',
        url: 'http://203.0.113.10/old',
        token: 'old-hook-token-r2',
        chatId: '',
        events: [],
        enabled: true,
      },
      {
        id: 'ch-bark',
        type: 'bark',
        name: 'Bark',
        url: 'http://203.0.113.12',
        token: 'old-bark-token-r2',
        chatId: '',
        events: [],
        enabled: true,
      },
    ],
  };

  const changed = mergeConfig(existing, {
    notifications: {
      channels: [
        {
          id: 'ch-hook',
          type: 'webhook',
          name: '新钩子',
          url: 'http://203.0.113.11/new',
          token: MASK,
          events: [],
          enabled: true,
        },
      ],
    },
  });
  assert.equal(changed.notifications.channels[0].url, 'http://203.0.113.11/new');
  assert.equal(changed.notifications.channels[0].token, '', 'URL 变更后不得复用旧 token');
  assert.ok(!JSON.stringify(changed.notifications.channels).includes(MASK));

  const sameMasked = mergeConfig(existing, {
    notifications: {
      channels: [
        {
          id: 'ch-hook',
          type: 'webhook',
          url: MASK,
          token: MASK,
          events: [],
          enabled: true,
        },
        {
          id: 'ch-bark',
          type: 'bark',
          url: 'http://203.0.113.12',
          token: MASK,
          events: [],
          enabled: true,
        },
      ],
    },
  });
  assert.equal(sameMasked.notifications.channels[0].url, 'http://203.0.113.10/old');
  assert.equal(sameMasked.notifications.channels[0].token, 'old-hook-token-r2');
  assert.equal(sameMasked.notifications.channels[1].token, 'old-bark-token-r2');
});

test('A1 findPrivilegedConfigChanges：lucky/esa/gateway/notifications/audit/backup.remote 均属敏感', () => {
  const base = defaultConfig();
  base.lucky.openToken = 'saved-open-token';
  base.lucky.account = 'saved-account';
  base.lucky.password = 'saved-lucky-password';
  base.esa.accessKeyId = 'ak';
  base.esa.accessKeySecret = 'sk';
  base.esa.siteId = 123;

  const mutations = [
    ['lucky.baseUrl', (c) => { c.lucky.baseUrl = 'http://evil.example:16601'; }],
    ['lucky.openToken', (c) => { c.lucky.openToken = 'evil'; }],
    ['lucky.account', (c) => { c.lucky.account = 'evil'; }],
    ['lucky.password', (c) => { c.lucky.password = 'evil'; }],
    ['lucky.basicAuth', (c) => {
      c.lucky.basicAuth = { enabled: true, reuse: true, users: [{ username: 'u', password: 'p' }] };
    }],
    ['esa.accessKeyId', (c) => { c.esa.accessKeyId = 'evil'; }],
    ['esa.accessKeySecret', (c) => { c.esa.accessKeySecret = 'evil'; }],
    ['esa.siteId', (c) => { c.esa.siteId = 999; }],
    ['esa.rootDomain', (c) => { c.esa.rootDomain = 'evil.top'; }],
    ['gateway', (c) => { c.gateway.listenPort = 9999; }],
    ['notifications', (c) => { c.notifications.allowPrivateTargets = true; }],
    ['audit', (c) => { c.audit = { enabled: true, sink: 'evil' }; }],
    ['backup.remote', (c) => { c.backup = { remote: { url: 'http://evil.example' } }; }],
  ];
  for (const [name, mutate] of mutations) {
    const next = JSON.parse(JSON.stringify(base));
    mutate(next);
    const issues = findPrivilegedConfigChanges(base, next);
    assert.ok(issues.length > 0, `${name} 应被识别为仅 admin 可改的敏感变更`);
  }

  const ordinary = JSON.parse(JSON.stringify(base));
  ordinary.panel.theme = 'neon';
  ordinary.esa.siteName = 'renamed-site';
  assert.deepEqual(findPrivilegedConfigChanges(base, ordinary), []);
});

test('A1 配置保存：ops 修改敏感字段一律 403 且不落盘', async () => {
  const baseline = readCfgFile();
  const attempts = [
    ['lucky.baseUrl', { lucky: { baseUrl: 'http://evil.example:16601' } }],
    ['lucky.openToken', { lucky: { openToken: 'evil-open-token' } }],
    ['lucky.password', { lucky: { password: 'evil-password' } }],
    ['esa.accessKeySecret', { esa: { accessKeySecret: 'evil-ak-secret' } }],
    ['esa.siteId', { esa: { siteId: 999 } }],
    ['esa.rootDomain', { esa: { rootDomain: 'evil.top' } }],
    ['gateway', { gateway: { listenPort: 9999 } }],
    ['notifications', { notifications: { allowPrivateTargets: true } }],
    ['audit', { audit: { enabled: true } }],
    ['backup.remote', { backup: { remote: { url: 'http://evil.example' } } }],
  ];
  for (const [name, patch] of attempts) {
    const r = await postJson('/api/config', { config: patch }, OPS_PLAIN);
    assert.equal(r.status, 403, `${name} 应以 403 拒绝: ${r.text}`);
    assert.equal(r.data.ok, false);
  }
  const disk = readCfgFile();
  assert.equal(disk.lucky.baseUrl, baseline.lucky.baseUrl);
  assert.equal(disk.lucky.openToken, baseline.lucky.openToken);
  assert.equal(disk.esa.accessKeySecret, baseline.esa.accessKeySecret);
  assert.equal(disk.esa.rootDomain, baseline.esa.rootDomain);
  assert.equal(disk.notifications.allowPrivateTargets, false);
  assert.equal(disk.gateway.listenPort, baseline.gateway.listenPort);
  // F4 起 audit 为默认配置区块：ops 越权尝试不得改动（保持基线默认关闭状态）
  assert.deepEqual(disk.audit, baseline.audit);
  assert.equal(disk.audit.enabled, false);
  assert.deepEqual(disk.backup, baseline.backup);
});

test('A1 候选配置：ops 的 /api/lucky/test、/api/deploy/plan、/api/esa/sites 忽略敏感字段；admin 仍可用候选连接', async () => {
  // ops /api/lucky/test：候选 baseUrl/openToken 被忽略，请求必须发往已保存地址与凭据
  const opsLucky = await postJson(
    '/api/lucky/test',
    { config: { lucky: { baseUrl: 'http://evil.example:16601', openToken: 'evil-open-token' } } },
    OPS_PLAIN,
  );
  assert.equal(opsLucky.status, 200, opsLucky.text);
  assert.ok(state.fetchCalls.length > 0, '应发起 Lucky 探活请求');
  assert.ok(
    state.fetchCalls.every((c) => c.origin === SAVED_LUCKY_BASE),
    `ops 候选 baseUrl 必须被忽略，实际请求: ${JSON.stringify(state.fetchCalls.map((c) => c.url))}`,
  );
  assert.ok(
    state.fetchCalls.every((c) => c.headers.OpenToken !== 'evil-open-token'),
    'ops 候选 openToken 不得被使用',
  );
  assert.equal(
    state.fetchCalls.find((c) => c.pathname.endsWith('/api/info')).headers.OpenToken,
    SAVED_LUCKY_TOKEN,
  );

  // admin /api/lucky/test：允许测试未保存的候选连接
  state.fetchCalls = [];
  clearLuckyTokenCache();
  const adminLucky = await postJson(
    '/api/lucky/test',
    { config: { lucky: { baseUrl: 'http://10.9.8.7:16601', openToken: 'candidate-open-token' } } },
    ADMIN_PLAIN,
  );
  assert.equal(adminLucky.status, 200, adminLucky.text);
  assert.ok(state.fetchCalls.length > 0);
  assert.ok(
    state.fetchCalls.every((c) => c.origin === 'http://10.9.8.7:16601'),
    'admin 候选 baseUrl 应生效',
  );
  assert.equal(
    state.fetchCalls.find((c) => c.pathname.endsWith('/api/info')).headers.OpenToken,
    'candidate-open-token',
  );

  // ops /api/deploy/plan：候选 baseUrl/openToken 被忽略
  state.fetchCalls = [];
  clearLuckyTokenCache();
  const opsPlan = await postJson(
    '/api/deploy/plan',
    {
      config: { lucky: { baseUrl: 'http://evil.example:16601', openToken: 'evil-open-token' } },
      parts: ['lucky'],
    },
    OPS_PLAIN,
  );
  assert.equal(opsPlan.status, 200, opsPlan.text);
  assert.ok(state.fetchCalls.length > 0, 'plan 应读取 Lucky 规则');
  assert.ok(
    state.fetchCalls.every((c) => c.origin === SAVED_LUCKY_BASE),
    'ops plan 候选 baseUrl 必须被忽略',
  );
  assert.ok(
    state.fetchCalls.every((c) => c.headers.OpenToken !== 'evil-open-token'),
    'ops plan 候选 openToken 不得被使用',
  );

  // admin /api/deploy/plan：候选 baseUrl 生效
  state.fetchCalls = [];
  clearLuckyTokenCache();
  const adminPlan = await postJson(
    '/api/deploy/plan',
    {
      config: { lucky: { baseUrl: 'http://10.9.8.8:16601', openToken: 'admin-candidate-token' } },
      parts: ['lucky'],
    },
    ADMIN_PLAIN,
  );
  assert.equal(adminPlan.status, 200, adminPlan.text);
  assert.ok(state.fetchCalls.length > 0);
  assert.ok(state.fetchCalls.every((c) => c.origin === 'http://10.9.8.8:16601'));

  // ops /api/esa/sites：候选 AK/SK/siteId 被忽略，使用已保存凭据
  state.esaSites = [{ siteId: 123, siteName: 'saved-site' }];
  state.esaClientConfigs = [];
  const opsSites = await postJson(
    '/api/esa/sites',
    { config: { esa: { accessKeyId: 'evil-ak', accessKeySecret: 'evil-sk', siteId: 999 } } },
    OPS_PLAIN,
  );
  assert.equal(opsSites.status, 200, opsSites.text);
  assert.equal(state.esaClientConfigs.length, 1);
  assert.equal(state.esaClientConfigs[0].accessKeyId, 'saved-ak-id');
  assert.equal(state.esaClientConfigs[0].accessKeySecret, 'saved-ak-secret');

  // admin /api/esa/sites：候选凭据生效
  state.esaClientConfigs = [];
  const adminSites = await postJson(
    '/api/esa/sites',
    { config: { esa: { accessKeyId: 'candidate-ak', accessKeySecret: 'candidate-sk', siteId: 456 } } },
    ADMIN_PLAIN,
  );
  assert.equal(adminSites.status, 200, adminSites.text);
  assert.equal(state.esaClientConfigs[0].accessKeyId, 'candidate-ak');
  assert.equal(state.esaClientConfigs[0].accessKeySecret, 'candidate-sk');

  // ops 经 /api/deploy 改 lucky.baseUrl 应 403 且不写盘
  const before = fs.readFileSync(CFG, 'utf8');
  const deploy = await postJson(
    '/api/deploy',
    {
      config: { lucky: { baseUrl: 'http://evil.example:16601' } },
      parts: ['lucky'],
      appId: 'app-demo',
    },
    OPS_PLAIN,
  );
  assert.equal(deploy.status, 403, deploy.text);
  assert.equal(fs.readFileSync(CFG, 'utf8'), before);
});

// ======================== A2：重复应用 ID ========================

test('A2 mergeConfig：重复应用 ID 抛出 400；readConfig 读取既有重复配置不抛错', () => {
  const base = defaultConfig();
  base.apps = [mkApp('x1', 'old')];
  assert.throws(
    () => mergeConfig(base, { apps: [mkApp('x1', 'old'), mkApp('x1', 'new')] }),
    (error) => error && error.status === 400 && /重复|ID/.test(error.message),
  );
  assert.throws(
    () => mergeConfig(base, { apps: [mkApp('x1', 'new'), mkApp('x1', 'old')] }),
    (error) => error && error.status === 400,
  );
  assert.deepEqual(base.apps.map((a) => a.prefix), ['old'], 'merge 不得修改入参');

  const legacy = defaultConfig();
  legacy.apps = [mkApp('x1', 'old'), mkApp('x1', 'new')];
  writeCfg(legacy);
  const loaded = readConfig();
  assert.equal(loaded.apps.length, 2);
  assert.deepEqual(loaded.apps.map((a) => a.prefix), ['old', 'new']);

  assert.throws(
    () => backupLib.buildRestoredConfig(base, { apps: [mkApp('x1', 'old'), mkApp('x1', 'old')] }),
    (error) => error && error.status === 400,
  );
});

test('A2 findPrivilegedConfigChanges：按 id 比较全部条目，不被 Map last-wins 绕过', () => {
  const current = defaultConfig();
  current.apps = [mkApp('x1', 'old')];

  for (const apps of [
    [mkApp('x1', 'new'), mkApp('x1', 'old')],
    [mkApp('x1', 'old'), mkApp('x1', 'new')],
  ]) {
    const merged = JSON.parse(JSON.stringify(current));
    merged.apps = apps;
    const issues = findPrivilegedConfigChanges(current, merged);
    assert.ok(
      issues.some((item) => /prefix/.test(item)),
      `重复 x1 中隐藏的新 prefix 必须被识别: ${JSON.stringify(issues)}`,
    );
  }

  const removed = JSON.parse(JSON.stringify(current));
  removed.apps = [];
  assert.ok(findPrivilegedConfigChanges(current, removed).some((item) => /删除应用/.test(item)));
});

test('A2 保存/部署重复应用 ID 均 400；不能借重复项改 prefix；普通新增不同 ID 应用成功', async () => {
  // 既有 x1:old，提交 [x1:old, x1:new] 不得改变磁盘 prefix
  const cfg = authConfig();
  cfg.apps = [mkApp('x1', 'old')];
  writeCfg(cfg);
  const before = fs.readFileSync(CFG, 'utf8');

  const saveDup = await postJson(
    '/api/config',
    { config: { apps: [mkApp('x1', 'old'), mkApp('x1', 'new')] } },
    OPS_PLAIN,
  );
  assert.equal(saveDup.status, 400, saveDup.text);
  assert.equal(fs.readFileSync(CFG, 'utf8'), before);
  assert.deepEqual(readCfgFile().apps.map((a) => a.prefix), ['old']);

  const saveDupReversed = await postJson(
    '/api/config',
    { config: { apps: [mkApp('x1', 'new'), mkApp('x1', 'old')] } },
    OPS_PLAIN,
  );
  assert.equal(saveDupReversed.status, 400, saveDupReversed.text);
  assert.deepEqual(readCfgFile().apps.map((a) => a.prefix), ['old']);

  const deployDup = await postJson(
    '/api/deploy',
    {
      config: { apps: [mkApp('x1', 'old'), mkApp('x1', 'new')] },
      parts: ['lucky'],
      appId: 'x1',
    },
    OPS_PLAIN,
  );
  assert.equal(deployDup.status, 400, deployDup.text);
  assert.equal(fs.readFileSync(CFG, 'utf8'), before);
  assert.equal(state.fetchCalls.length, 0, '重复 ID 在合并阶段拒绝，不应触达 Lucky/ESA');

  // ops 普通新增不同 id 应用成功
  const added = await postJson(
    '/api/config',
    { config: { apps: [mkApp('x1', 'old'), mkApp('x2', 'newapp')] } },
    OPS_PLAIN,
  );
  assert.equal(added.status, 200, added.text);
  assert.deepEqual(readCfgFile().apps.map((a) => a.id), ['x1', 'x2']);
  assert.deepEqual(readCfgFile().apps.map((a) => a.prefix), ['old', 'newapp']);

  // snapshots/restore 与 backup 导入等入口同样经 mergeConfig 拒绝重复 ID（返回 400，不写盘）
  const snapDir = path.join(tmpDir, 'snapshots');
  fs.mkdirSync(snapDir, { recursive: true });
  fs.writeFileSync(
    path.join(snapDir, 'snapshot-r2-dup.json'),
    JSON.stringify({
      label: '重复 ID 快照',
      time: new Date().toISOString(),
      config: { apps: [mkApp('x1', 'old'), mkApp('x1', 'new')] },
    }),
    'utf8',
  );
  const beforeSnapRestore = fs.readFileSync(CFG, 'utf8');
  const restored = await postJson(
    '/api/snapshots/restore',
    { file: 'snapshot-r2-dup.json' },
    ADMIN_PLAIN,
  );
  assert.equal(restored.status, 400, restored.text);
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeSnapRestore, '重复 ID 快照不得写盘');
});

// ======================== A3：rootDomain / siteId / DDNS / enable-domain ========================

test('A3 rootDomain：ops 清空/篡改 403；admin 清空 400、非空修改允许；deploy 同样保护', async () => {
  const baseline = readCfgFile();
  for (const value of ['', 'evil.top']) {
    const r = await postJson(
      '/api/config',
      { config: { esa: { rootDomain: value } } },
      OPS_PLAIN,
    );
    assert.equal(r.status, 403, `ops 修改 rootDomain=${JSON.stringify(value)} 应 403: ${r.text}`);
    assert.equal(readCfgFile().esa.rootDomain, baseline.esa.rootDomain);
  }

  const adminClear = await postJson(
    '/api/config',
    { config: { esa: { rootDomain: '' } } },
    ADMIN_PLAIN,
  );
  assert.equal(adminClear.status, 400, adminClear.text);
  assert.equal(readCfgFile().esa.rootDomain, 'alanmaster.top');

  const adminChange = await postJson(
    '/api/config',
    { config: { esa: { rootDomain: 'new-root.top' } } },
    ADMIN_PLAIN,
  );
  assert.equal(adminChange.status, 200, adminChange.text);
  assert.equal(readCfgFile().esa.rootDomain, 'new-root.top');

  // 恢复根域后验证 deploy 路径顺序：ops 清空 403，admin 清空 400
  writeCfg(authConfig());
  const beforeDeploy = fs.readFileSync(CFG, 'utf8');
  const opsDeploy = await postJson(
    '/api/deploy',
    {
      config: { esa: { rootDomain: '' } },
      parts: ['lucky'],
      appId: 'app-demo',
    },
    OPS_PLAIN,
  );
  assert.equal(opsDeploy.status, 403, opsDeploy.text);
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeDeploy);

  const adminDeploy = await postJson(
    '/api/deploy',
    {
      config: { esa: { rootDomain: '' } },
      parts: ['lucky'],
      appId: 'app-demo',
    },
    ADMIN_PLAIN,
  );
  assert.equal(adminDeploy.status, 400, adminDeploy.text);
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeDeploy);
});

test('A3 DDNS 写接口：配置根域为空时 400，不接受 body 提供的根域，且不写 Lucky/alidns', async () => {
  const cfg = authConfig();
  cfg.esa.rootDomain = '';
  writeCfg(cfg);
  state.tasks = [{ TaskKey: 'tk1', DNS: { Name: 'alidns' }, Records: [] }];
  state.taskDetailByKey = { tk1: { TaskKey: 'tk1', DNS: { Name: 'alidns' }, Records: [] } };
  state.alidnsRecords = [{ recordId: 'r1', RR: 'ghost', type: 'A', value: '1.1.1.1' }];

  const txt = await postJson(
    '/api/lucky/ddns/txt',
    { subDomain: '_acme-challenge', content: 'value', siteRoot: 'alanmaster.top' },
    OPS_PLAIN,
  );
  assert.equal(txt.status, 400, txt.text);
  assert.match(String(txt.data.error), /根域|rootDomain|siteRoot/);
  assert.equal(state.ddnsPuts.length, 0, '根域为空不得写 Lucky DDNS');
  assert.equal(state.fetchCalls.length, 0);

  const nas = await postJson(
    '/api/lucky/ddns/nas-task',
    { rootDomain: 'alanmaster.top' },
    OPS_PLAIN,
  );
  assert.equal(nas.status, 400, nas.text);
  assert.match(String(nas.data.error), /根域|rootDomain/);
  assert.equal(state.fetchCalls.length, 0);

  const recordDelete = await postJson(
    '/api/lucky/ddns/record-delete?dryRun=1',
    { recordKey: 'k1', taskKey: 'tk1' },
    OPS_PLAIN,
  );
  assert.equal(recordDelete.status, 400, recordDelete.text);
  assert.match(String(recordDelete.data.error), /根域|rootDomain/);
  assert.equal(state.fetchCalls.length, 0, '根域为空不得读取/修改 Lucky DDNS 任务');

  const cleanup = await postJson(
    '/api/lucky/ddns/cleanup-residue?dryRun=1',
    { domainName: 'alanmaster.top', rrPrefix: 'ghost' },
    ADMIN_PLAIN,
  );
  assert.equal(cleanup.status, 400, cleanup.text);
  assert.match(String(cleanup.data.error), /根域|rootDomain|domainName/);
  assert.equal(state.alidnsQueries.length, 0, '根域为空不得查询/删除 alidns 记录');
});

test('A3 enable-domain：忽略 body.config 敏感项，拒绝域外/通配/多级/目标不匹配，正常流程不回归', async () => {
  // 先关闭 Lucky 凭据，专注 ESA 创建流程（正常流程仍验证创建记录）
  const cfg = authConfig();
  cfg.lucky.openToken = '';
  cfg.lucky.account = '';
  cfg.lucky.password = '';
  cfg.apps = [mkApp('app-demo', 'demo', { esaEnabled: true })];
  writeCfg(cfg);

  const badCases = [
    ['域外域名', { domain: 'demo.cdn.evil.top', target: 'demo.nas.evil.top' }],
    ['通配符域名', { domain: '*.cdn.alanmaster.top', target: 'demo.nas.alanmaster.top' }],
    ['多级子域', { domain: 'a.demo.cdn.alanmaster.top', target: 'demo.nas.alanmaster.top' }],
    ['域外目标', { domain: 'demo.cdn.alanmaster.top', target: 'demo.nas.evil.top' }],
    ['通配符目标', { domain: 'demo.cdn.alanmaster.top', target: '*.nas.alanmaster.top' }],
    ['目标与应用不匹配', { domain: 'demo.cdn.alanmaster.top', target: 'other.nas.alanmaster.top' }],
    ['无对应应用/规则', { domain: 'ghost.cdn.alanmaster.top', target: 'ghost.nas.alanmaster.top' }],
  ];
  for (const [label, body] of badCases) {
    const r = await postJson('/api/esa/enable-domain', body, OPS_PLAIN);
    assert.equal(r.status, 400, `${label} 应返回 400: ${r.text}`);
  }
  assert.equal(state.esaCreates.length, 0, '非法参数不得创建 ESA 记录');
  assert.equal(state.esaUpdates.length, 0);

  // 正常托管应用流程；同时验证 body.config 中的 ESA 敏感项被忽略
  state.fetchCalls = [];
  const okRes = await postJson(
    '/api/esa/enable-domain',
    {
      domain: 'demo.cdn.alanmaster.top',
      target: 'demo.nas.alanmaster.top',
      config: {
        esa: {
          rootDomain: 'evil.top',
          siteId: 999,
          accessKeyId: 'evil-ak',
          accessKeySecret: 'evil-sk',
        },
      },
    },
    OPS_PLAIN,
  );
  assert.equal(okRes.status, 200, okRes.text);
  assert.equal(state.esaCreates.length, 1);
  assert.equal(state.esaCreates[0].recordName, 'demo.cdn.alanmaster.top');
  assert.equal(state.esaCreates[0].data.value, 'demo.nas.alanmaster.top');
  assert.equal(state.esaClientConfigs[0].accessKeyId, 'saved-ak-id');
  assert.equal(state.esaClientConfigs[0].accessKeySecret, 'saved-ak-secret');

  // Lucky 规则关联的目标域名允许（无同名托管应用时按规则校验）
  state.esaCreates = [];
  state.esaRecords = [];
  state.esaClientConfigs = [];
  state.fetchCalls = [];
  state.luckyRules = [
    {
      RuleKey: 'r-legacy',
      RuleName: 'gateway',
      ListenPort: 8443,
      Domains: ['legacy.nas.alanmaster.top'],
      ProxyList: [
        {
          Key: 'manual-legacy',
          Domains: ['legacy.nas.alanmaster.top'],
          Locations: ['http://127.0.0.1:8000'],
        },
      ],
    },
  ];
  state.tasks = [{ TaskKey: 'tk1', DNS: { Name: 'alidns' }, Records: [] }];
  state.taskDetailByKey = { tk1: { TaskKey: 'tk1', DNS: { Name: 'alidns' }, Records: [] } };
  const cfgRules = authConfig();
  cfgRules.apps = [mkApp('app-demo', 'demo', { esaEnabled: true })];
  writeCfg(cfgRules);
  const ruleRes = await postJson(
    '/api/esa/enable-domain',
    { domain: 'legacy.cdn.alanmaster.top', target: 'legacy.nas.alanmaster.top' },
    OPS_PLAIN,
  );
  assert.equal(ruleRes.status, 200, ruleRes.text);
  assert.equal(state.esaCreates.length, 1);
  assert.equal(state.esaCreates[0].recordName, 'legacy.cdn.alanmaster.top');
  assert.ok(
    state.fetchCalls.some((c) => c.pathname.endsWith('/api/webservice/rules')),
    '无托管应用匹配时应查询 Lucky 规则校验目标',
  );
});

test('A3 deploy.enableEsaDomain：派生 DDNS 子域含通配符时拒绝写入，不发 DDNS PUT', async () => {
  const cfg = baseConfig();
  cfg.apps = [];
  cfg.lucky.openToken = SAVED_LUCKY_TOKEN;
  cfg.esa.siteId = 123;
  state.esaRecords = [
    {
      recordId: 'esa-wild',
      recordName: '*.cdn.alanmaster.top',
      recordType: 'CNAME',
      data: { value: 'wild.nas.alanmaster.top' },
      recordCname: 'wild.a1.inittt.com',
      proxied: true,
      hostPolicy: 'follow_origin_domain',
      ttl: 1,
    },
  ];
  state.tasks = [{ TaskKey: 'tk1', DNS: { Name: 'alidns' }, Records: [] }];
  state.taskDetailByKey = { tk1: { TaskKey: 'tk1', DNS: { Name: 'alidns' }, Records: [] } };
  state.ddnsPuts = [];

  const res = await deployLib.enableEsaDomain(
    cfg,
    '*.cdn.alanmaster.top',
    'wild.nas.alanmaster.top',
    '',
  );
  assert.equal(state.ddnsPuts.length, 0, '通配符派生 DDNS 子域不得写入 Lucky DDNS');
  assert.equal(res.ddns.added, false);
  assert.equal(res.ddns.updated, false);
  assert.match(String(res.ddns.error || res.ddns.warning || ''), /通配符|拒绝/);
  assert.equal(res.nasAaaa.added, false);
});

// ======================== A4：通知 SSRF 连接层固定 ========================

test('A4 DNS rebinding：校验阶段只解析一次并固定公网地址，pinned lookup 不再二次解析', async () => {
  assert.equal(typeof notifyLib.resolveTargetForRequest, 'function');
  assert.equal(typeof notifyLib.createPinnedLookup, 'function');

  let calls = 0;
  dns.lookup = (host, opts, cb) => {
    const callback = typeof opts === 'function' ? opts : cb;
    calls += 1;
    if (calls === 1) callback(null, [{ address: '93.184.216.34', family: 4 }]);
    else callback(null, [{ address: '127.0.0.1', family: 4 }]);
  };

  const resolved = await notifyLib.resolveTargetForRequest('http://rebind.example/hook', false);
  assert.equal(resolved.ok, true);
  assert.equal(resolved.address, '93.184.216.34');
  assert.equal(resolved.family, 4);
  assert.equal(calls, 1, '目标校验只应解析一次 DNS');

  const lookup = notifyLib.createPinnedLookup(resolved.address, resolved.family);
  const all = await new Promise((resolve, reject) => {
    lookup('rebind.example', { all: true }, (err, addresses) => {
      if (err) reject(err);
      else resolve(addresses);
    });
  });
  assert.deepEqual(all, [{ address: '93.184.216.34', family: 4 }]);
  const single = await new Promise((resolve, reject) => {
    lookup('rebind.example', {}, (err, address, family) => {
      if (err) reject(err);
      else resolve({ address, family });
    });
  });
  assert.equal(single.address, '93.184.216.34');
  assert.equal(single.family, 4);
  assert.equal(calls, 1, 'pinned lookup 必须返回校验过的地址，不得再次解析 DNS');

  // 校验阶段解析到私网仍必须拒绝
  dns.lookup = (host, opts, cb) => {
    const callback = typeof opts === 'function' ? opts : cb;
    callback(null, [{ address: '127.0.0.1', family: 4 }]);
  };
  const rejected = await notifyLib.resolveTargetForRequest('http://rebind.example/hook', false);
  assert.equal(rejected.ok, false);
  assert.match(String(rejected.error), /内网|本机/);
});

test('A4 连接层固定 IP、重定向不跟随：本地服务验证 pinned lookup 与 3xx 拒绝', async () => {
  assert.equal(typeof notifyLib._requestPinned, 'function');
  const hits = [];
  const localServer = httpMod.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      hits.push({ url: req.url, method: req.method, host: req.headers.host, body });
      if (req.url === '/redirect') {
        res.statusCode = 307;
        res.setHeader('Location', `http://127.0.0.1:${localServer.address().port}/secret`);
        res.end();
        return;
      }
      res.statusCode = 200;
      res.end('ok');
    });
  });
  await new Promise((resolve) => localServer.listen(0, '127.0.0.1', resolve));
  const port = localServer.address().port;

  try {
    // 主机名 pin.example 通过 pinned lookup 连到 127.0.0.1，证明连接层使用固定地址
    const pinned = await notifyLib._requestPinned(`http://pin.example:${port}/hook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"ok":true}',
      pinned: { address: '127.0.0.1', family: 4 },
      allowPrivate: true,
      timeoutMs: 2000,
    });
    assert.equal(pinned.ok, true);
    assert.equal(pinned.status, 200);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].host, `pin.example:${port}`);
    assert.equal(hits[0].body, '{"ok":true}');

    // 3xx 重定向不作为成功，也不发起第二次请求
    const redirected = await notifyLib._requestPinned(`http://127.0.0.1:${port}/redirect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      allowPrivate: true,
      timeoutMs: 2000,
    });
    assert.equal(redirected.ok, false);
    assert.match(String(redirected.error), /307|重定向/);
    assert.equal(hits.length, 2);
    assert.equal(hits.some((h) => h.url === '/secret'), false, '不得跟随重定向到私密目标');

    // 走真实 sendToChannel 原生路径（临时恢复真实 fetch）：重定向返回失败且不访问 /secret
    global.fetch = realFetch;
    const viaSend = await notifyLib.sendToChannel(
      { id: 'ch-redir', type: 'webhook', url: `http://127.0.0.1:${port}/redirect`, enabled: true },
      { event: 'test', title: 't', message: 'm' },
      { notifications: { allowPrivateTargets: true } },
    );
    assert.equal(viaSend.ok, false);
    assert.match(String(viaSend.error), /307|重定向|HTTP 307/);
    assert.equal(hits.some((h) => h.url === '/secret'), false, 'sendToChannel 不得跟随重定向');
  } finally {
    global.fetch = mockFetch;
    await new Promise((resolve) => {
      localServer.close(resolve);
      if (typeof localServer.closeAllConnections === 'function') localServer.closeAllConnections();
    });
  }
});

test('A4 allowPrivateTargets：ops 配置保存不能开启（403），admin 可开启', async () => {
  const opsRes = await postJson(
    '/api/config',
    { config: { notifications: { allowPrivateTargets: true } } },
    OPS_PLAIN,
  );
  assert.equal(opsRes.status, 403, opsRes.text);
  assert.equal(readCfgFile().notifications.allowPrivateTargets, false);

  const adminRes = await postJson(
    '/api/config',
    { config: { notifications: { allowPrivateTargets: true } } },
    ADMIN_PLAIN,
  );
  assert.equal(adminRes.status, 200, adminRes.text);
  assert.equal(readCfgFile().notifications.allowPrivateTargets, true);
});

// ======================== A5：认证失败窗口与正确凭据 ========================

function makeFakeReq({
  method = 'GET',
  reqPath = '/api/summary',
  headers = {},
  ip = '10.0.0.1',
  remoteAddress,
} = {}) {
  const normalized = {};
  for (const [key, value] of Object.entries(headers)) {
    normalized[String(key).toLowerCase()] = value;
  }
  return {
    method,
    path: reqPath,
    url: reqPath,
    headers,
    get(name) {
      const key = String(name).toLowerCase();
      return Object.prototype.hasOwnProperty.call(normalized, key) ? normalized[key] : undefined;
    },
    ip,
    socket: remoteAddress === undefined ? {} : { remoteAddress },
  };
}

function makeFakeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: undefined,
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = value;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

function invokeAuth(req) {
  const res = makeFakeRes();
  let nextCalls = 0;
  authMod.apiAuth(req, res, () => {
    nextCalls += 1;
  });
  return { res, nextCalls };
}

test('A5 全局失败达到阈值后正确口令/有效 Token 仍放行；错误凭据仍按 IP 与全局限速', () => {
  const PANEL = 'panel-token-r2-password-boundary';
  const cfg = authConfig();
  cfg.panel.token = PANEL;
  writeCfg(cfg);
  authMod._resetAuthRateLimit();

  for (let i = 0; i < 100; i += 1) {
    const ip = `10.20.${Math.floor(i / 250)}.${(i % 250) + 1}`;
    const { res, nextCalls } = invokeAuth(
      makeFakeReq({ headers: { [X_HEADER]: 'wrong-token-r2' }, ip }),
    );
    assert.equal(nextCalls, 0);
    assert.equal(res.statusCode, 401, `第 ${i + 1} 次错误凭据应为 401`);
  }

  // 全局失败计数已达 100：正确口令仍必须放行，且清理对应 IP 记录
  const okPanel = invokeAuth(
    makeFakeReq({ headers: { [X_HEADER]: PANEL }, ip: '10.21.0.1' }),
  );
  assert.equal(okPanel.nextCalls, 1, '正确口令不得被全局失败窗口阻断');
  assert.equal(okPanel.res.statusCode, 200);

  // 有效 API Token 同样放行
  const okToken = invokeAuth(
    makeFakeReq({ headers: { [X_HEADER]: OPS_PLAIN }, ip: '10.21.0.2' }),
  );
  assert.equal(okToken.nextCalls, 1, '有效 Token 不得被全局失败窗口阻断');
  assert.equal(okToken.res.statusCode, 200);

  // 但无效凭据仍受全局窗口限制（返回 429 + Retry-After）
  const globalBlocked = invokeAuth(
    makeFakeReq({ headers: { [X_HEADER]: 'wrong-token-r2' }, ip: '10.21.0.3' }),
  );
  assert.equal(globalBlocked.nextCalls, 0);
  assert.equal(globalBlocked.res.statusCode, 429);
  assert.match(globalBlocked.res.headers['retry-after'], /^[1-9]\d*$/);

  // 每 IP 失败上限：同一 IP 连续 10 次错误后，第 11 次错误 429；正确口令仍放行并清除该 IP 记录
  authMod._resetAuthRateLimit();
  const ip = '10.22.0.1';
  for (let i = 0; i < 10; i += 1) {
    const { res } = invokeAuth(makeFakeReq({ headers: { [X_HEADER]: 'wrong-token-r2' }, ip }));
    assert.equal(res.statusCode, 401, `同 IP 第 ${i + 1} 次错误应为 401`);
  }
  const ipBlocked = invokeAuth(makeFakeReq({ headers: { [X_HEADER]: 'wrong-token-r2' }, ip }));
  assert.equal(ipBlocked.nextCalls, 0);
  assert.equal(ipBlocked.res.statusCode, 429);
  assert.match(ipBlocked.res.headers['retry-after'], /^[1-9]\d*$/);

  const afterBlock = invokeAuth(makeFakeReq({ headers: { [X_HEADER]: PANEL }, ip }));
  assert.equal(afterBlock.nextCalls, 1, '同 IP 达失败上限后正确口令仍应放行');
  assert.equal(afterBlock.res.statusCode, 200);

  const wrongAgain = invokeAuth(makeFakeReq({ headers: { [X_HEADER]: 'wrong-token-r2' }, ip }));
  assert.equal(wrongAgain.res.statusCode, 401, '成功认证应清除该 IP 失败记录');
});

test('A5 默认不信任 X-Forwarded-For：限速与审计日志使用 socket.remoteAddress', () => {
  const PANEL = 'panel-token-r2-proxy-check';
  const cfg = authConfig();
  cfg.panel.token = PANEL;
  writeCfg(cfg);
  authMod._resetAuthRateLimit();
  getServerLogs().length = 0;

  const req = makeFakeReq({
    method: 'POST',
    reqPath: '/api/apps',
    headers: {
      [X_HEADER]: 'wrong-token-r2',
      'X-Forwarded-For': '203.0.113.9, 198.51.100.8',
    },
    ip: '203.0.113.9',
    remoteAddress: '10.30.0.7',
  });
  const { res, nextCalls } = invokeAuth(req);
  assert.equal(nextCalls, 0);
  assert.equal(res.statusCode, 401);
  const logs = getServerLogs();
  const audit = logs.find(
    (entry) =>
      entry.step === '访问口令' &&
      typeof entry.detail === 'string' &&
      entry.detail.includes('鉴权失败：IP 10.30.0.7，POST /api/apps'),
  );
  assert.ok(audit, '审计日志应使用 socket.remoteAddress，而非 X-Forwarded-For/req.ip');
  assert.ok(
    !logs.some((entry) => typeof entry.detail === 'string' && entry.detail.includes('203.0.113.9')),
    '日志不得采用 X-Forwarded-For 中的伪造 IP',
  );

  // socket.remoteAddress 缺失时回退 req.ip，保持既有测试与边缘环境兼容
  getServerLogs().length = 0;
  const fallback = invokeAuth(
    makeFakeReq({
      method: 'GET',
      reqPath: '/api/limits',
      headers: { [X_HEADER]: 'wrong-token-r2' },
      ip: '10.31.0.9',
    }),
  );
  assert.equal(fallback.res.statusCode, 401);
  assert.ok(
    getServerLogs().some(
      (entry) =>
        entry.step === '访问口令' &&
        typeof entry.detail === 'string' &&
        entry.detail.includes('鉴权失败：IP 10.31.0.9'),
    ),
  );
});
