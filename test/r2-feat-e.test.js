// R2 新功能后端 F5 验收（分权 API Token：按应用授权、每令牌限流、使用审计）。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；
// global.fetch mock（测试服务器自身请求走真实 fetch）；收尾关闭 server、恢复 Module._load 与 fetch、
// 清定时器、删临时目录。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-r2-feat-e-'));
const CFG = path.join(tmpDir, 'config.json');
const USAGE_FILE = path.join(tmpDir, 'token-usage.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;
const origTrustProxy = process.env.EDGELINK_TRUST_PROXY;
delete process.env.EDGELINK_TRUST_PROXY;

const MASK = '********';
const X_HEADER = 'X-Panel-Token';
const BEARER = 'Authorization';

const PANEL_PLAIN = 'feat-e-panel-plain-0001';
const RESTRICTED_OPS_PLAIN = 'feat-e-restricted-ops-plain-0001';
const RESTRICTED_ADMIN_PLAIN = 'feat-e-restricted-admin-plain-0001';
const OLD_ALL_PLAIN = 'feat-e-old-all-plain-0001';

const state = {
  esaRecords: [],
  nextRecordId: 501,
  esaCalls: [],
  esaCerts: [],
  rules: [],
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
    const record = {
      recordId: state.nextRecordId++,
      recordName: request.recordName,
      recordType: request.type || 'CNAME',
      data: request.data ? { ...request.data } : { value: '' },
      recordCname: request.recordCname || 'cname.mock.test',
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
    const record = state.esaRecords.find((item) => Number(item.recordId) === Number(request.recordId));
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
const authMod = require('../middleware/auth');
const scopesMod = require('../middleware/scopes');
const luckyLib = require('../lib/lucky');
const snapshotsLib = require('../lib/snapshots');
const { getServerLogs } = require('../lib/logs');
const { clearOperations } = require('../lib/oplog');

const {
  CONFIG_PATH,
  defaultConfig,
  readConfig,
  mergeConfig,
  sanitizeConfig,
  findPrivilegedConfigChanges,
} = configMod;

const realFetch = global.fetch;
let serverOrigin = null;
let httpServer = null;
let baseUrl = '';

async function mockFetch(url, opts = {}) {
  const u = new URL(String(url));
  if (serverOrigin && u.origin === serverOrigin) {
    return realFetch(url, opts);
  }
  const method = String(opts.method || 'GET').toUpperCase();
  let body;
  if (opts.body) {
    try {
      body = JSON.parse(opts.body);
    } catch {
      body = opts.body;
    }
  }
  const api = u.pathname.includes('/api')
    ? u.pathname.slice(u.pathname.indexOf('/api'))
    : u.pathname;
  state.fetchCalls.push({ url: String(url), method, api, body });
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
    payload = { ret: 0, ruleKey: rule.RuleKey };
  } else if (/^\/api\/webservice\/rule\//.test(api) && method === 'PUT') {
    const ruleKey = decodeURIComponent(api.slice('/api/webservice/rule/'.length));
    const idx = state.rules.findIndex((rule) => rule && rule.RuleKey === ruleKey);
    if (idx >= 0) state.rules[idx] = body;
    else state.rules.push(body);
    payload = { ret: 0 };
  } else if (api === '/api/ddnstasklist') {
    payload = { ret: 0, data: [] };
  } else if (api === '/api/ssl') {
    payload = { ret: 0, list: [] };
  } else if (api === '/api/webservice/groups') {
    payload = { ret: 0, list: [] };
  }
  return { status: 200, text: async () => JSON.stringify(payload) };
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
    name: `应用 ${id}`,
    prefix,
    target: `http://127.0.0.1:${id === 'app-a' ? 8000 : 8001}`,
    group: '默认',
    luckyEnabled: false,
    esaEnabled: false,
    webAuth: false,
    ...overrides,
  };
}

function makeConfig(opts = {}) {
  const cfg = defaultConfig();
  cfg.panel.token = PANEL_PLAIN;
  cfg.lucky.baseUrl = 'http://192.168.1.107:16601';
  cfg.lucky.openToken = opts.luckyCreds === false ? '' : 'feat-e-lucky-open-token';
  cfg.lucky.account = '';
  cfg.lucky.password = '';
  cfg.esa.accessKeyId = 'ak';
  cfg.esa.accessKeySecret = 'sk';
  cfg.esa.siteId = 123;
  cfg.esa.siteName = 'test';
  cfg.esa.rootDomain = 'alanmaster.top';
  cfg.apps = [makeApp('app-a', 'appa'), makeApp('app-b', 'appb')];
  cfg.panel.tokens = [
    makeTokenRecord(RESTRICTED_OPS_PLAIN, {
      id: 'ops-a',
      label: '运维 A',
      scopes: ['ops'],
      appIds: ['app-a'],
      rateLimitPerMin: 0,
    }),
    makeTokenRecord(RESTRICTED_ADMIN_PLAIN, {
      id: 'admin-a',
      label: '管理员 A',
      scopes: ['admin'],
      appIds: ['app-a'],
      rateLimitPerMin: 0,
    }),
    // 旧令牌：原始配置里没有 appIds / rateLimitPerMin，读取后应归一为全部应用、不限流
    makeTokenRecord(OLD_ALL_PLAIN, {
      id: 'old-all',
      label: '旧令牌',
      scopes: ['read', 'ops', 'admin'],
    }),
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

function patchJson(url, body, token) {
  return http(url, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...authHeaders(token) },
    body: JSON.stringify(body),
  });
}

function setAuthContext(req, ctx) {
  req.auth = ctx;
  return req;
}

function getAuthContext(req) {
  return req.auth;
}

async function expectForbidden(promise, pattern = /权限不足|未授权|受限/) {
  const res = await promise;
  assert.equal(res.status, 403, `应返回 403，实际 ${res.status}: ${res.text}`);
  assert.equal(res.data.ok, false);
  assert.match(String(res.data.error), pattern);
  return res;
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
  authMod._resetTokenRateLimitsForTests();
  clearLiveChecks();
  luckyLib.clearLuckyTokenCache();
  global.fetch = realFetch;
  Module._load = origLoad;
  if (origTrustProxy === undefined) delete process.env.EDGELINK_TRUST_PROXY;
  else process.env.EDGELINK_TRUST_PROXY = origTrustProxy;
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
  state.esaRecords = [];
  state.nextRecordId = 501;
  state.esaCalls = [];
  state.esaCerts = [];
  state.rules = [];
  state.fetchCalls = [];
  getServerLogs().length = 0;
  clearOperations();
  assert.equal(CONFIG_PATH, path.resolve(CFG), '配置路径必须位于临时目录');
  for (const name of fs.readdirSync(tmpDir)) {
    if (name.startsWith('token-usage')) fs.rmSync(path.join(tmpDir, name), { force: true });
  }
  writeCfg(makeConfig());
});

afterEach(() => {
  authMod._resetAuthRateLimit();
  authMod._resetTokenRateLimitsForTests();
  clearLiveChecks();
  luckyLib.clearLuckyTokenCache();
});

// ======================== 1. 配置模型 ========================

test('F5 config：Token 记录规整 appIds/rateLimitPerMin、MASK 复用、sanitize 掩码与特权变更比较', () => {
  const raw = makeTokenRecord('feat-e-config-0001', {
    id: 't1',
    label: '范围限流',
    scopes: ['read'],
    appIds: ['app-a', ' app-a ', '', 7, 'app-b'],
    rateLimitPerMin: 30,
  });
  const merged = mergeConfig(defaultConfig(), { panel: { tokens: [raw] } });
  assert.equal(merged.panel.tokens.length, 1);
  const rec = merged.panel.tokens[0];
  assert.deepEqual(rec.appIds, ['app-a', 'app-b']);
  assert.equal(rec.rateLimitPerMin, 30);

  const invalid = mergeConfig(defaultConfig(), {
    panel: {
      tokens: [
        makeTokenRecord('feat-e-config-0002', {
          id: 't2',
          scopes: ['read'],
          appIds: 'app-a',
          rateLimitPerMin: 601,
        }),
        makeTokenRecord('feat-e-config-0003', {
          id: 't3',
          scopes: ['read'],
          appIds: ['app-a'],
          rateLimitPerMin: -1,
        }),
        makeTokenRecord('feat-e-config-0004', {
          id: 't4',
          scopes: ['read'],
          appIds: ['app-a'],
          rateLimitPerMin: 1.5,
        }),
        makeTokenRecord('feat-e-config-0005', {
          id: 't5',
          scopes: ['read'],
          appIds: ['app-a'],
          rateLimitPerMin: 600,
        }),
      ],
    },
  });
  assert.deepEqual(invalid.panel.tokens.find((item) => item.id === 't2').appIds, []);
  assert.equal(invalid.panel.tokens.find((item) => item.id === 't2').rateLimitPerMin, 0);
  assert.equal(invalid.panel.tokens.find((item) => item.id === 't3').rateLimitPerMin, 0);
  assert.equal(invalid.panel.tokens.find((item) => item.id === 't4').rateLimitPerMin, 0);
  assert.equal(invalid.panel.tokens.find((item) => item.id === 't5').rateLimitPerMin, 600);

  // MASK hash/salt：按同 id 复用旧记录，忽略入参对 appIds/rateLimitPerMin 的篡改
  const existing = makeConfig();
  existing.panel.tokens = [
    makeTokenRecord('feat-e-mask-0001', {
      id: 'm1',
      label: '旧范围',
      scopes: ['ops'],
      appIds: ['app-a'],
      rateLimitPerMin: 25,
    }),
  ];
  const oldRec = existing.panel.tokens[0];
  const masked = mergeConfig(existing, {
    panel: {
      tokens: [
        {
          ...oldRec,
          label: '被篡改',
          appIds: ['app-b'],
          rateLimitPerMin: 99,
          hash: MASK,
          salt: MASK,
        },
      ],
    },
  });
  const kept = masked.panel.tokens[0];
  assert.equal(kept.label, '旧范围');
  assert.deepEqual(kept.appIds, ['app-a']);
  assert.equal(kept.rateLimitPerMin, 25);

  // 旧记录本身没有新字段时，MASK 复用后补默认值
  const oldOnly = makeConfig();
  oldOnly.panel.tokens = [makeTokenRecord('feat-e-mask-0002', { id: 'm2', label: '无新字段', scopes: ['read'] })];
  const oldOnlyRec = oldOnly.panel.tokens[0];
  const maskedOld = mergeConfig(oldOnly, {
    panel: { tokens: [{ ...oldOnlyRec, hash: MASK, salt: MASK }] },
  });
  assert.deepEqual(maskedOld.panel.tokens[0].appIds, []);
  assert.equal(maskedOld.panel.tokens[0].rateLimitPerMin, 0);

  // sanitizeConfig：hash/salt 掩码，保留并规整新字段，不改入参
  const sanitized = sanitizeConfig(merged);
  assert.equal(sanitized.panel.tokens[0].hash, MASK);
  assert.equal(sanitized.panel.tokens[0].salt, MASK);
  assert.deepEqual(sanitized.panel.tokens[0].appIds, ['app-a', 'app-b']);
  assert.equal(sanitized.panel.tokens[0].rateLimitPerMin, 30);
  assert.deepEqual(merged.panel.tokens[0].appIds, ['app-a', 'app-b']);

  // findPrivilegedConfigChanges：appIds 或 rateLimitPerMin 变化均属仅 admin 可改的 Token 表
  const before = makeConfig();
  const afterIds = JSON.parse(JSON.stringify(before));
  afterIds.panel.tokens.find((item) => item.id === 'ops-a').appIds = ['app-a', 'app-b'];
  assert.ok(findPrivilegedConfigChanges(before, afterIds).includes('修改 API Token 表'));
  const afterRate = JSON.parse(JSON.stringify(before));
  afterRate.panel.tokens.find((item) => item.id === 'ops-a').rateLimitPerMin = 10;
  assert.ok(findPrivilegedConfigChanges(before, afterRate).includes('修改 API Token 表'));
});

// ======================== 2. matchApiToken 与应用授权 helper ========================

test('F5 auth：matchApiToken 返回 appIds/rateLimitPerMin；应用授权 helper 判定正确', () => {
  const plain = 'feat-e-match-plain-0001';
  const restricted = makeTokenRecord(plain, {
    id: 'match-r',
    label: '受限',
    scopes: ['ops'],
    appIds: ['app-a'],
    rateLimitPerMin: 15,
  });
  const matched = authMod.matchApiToken(plain, [restricted], Date.now());
  assert.ok(matched);
  assert.equal(matched.via, 'token');
  assert.equal(matched.id, 'match-r');
  assert.equal(matched.label, '受限');
  assert.deepEqual(matched.scopes, ['ops']);
  assert.deepEqual(matched.appIds, ['app-a']);
  assert.equal(matched.rateLimitPerMin, 15);

  const legacy = makeTokenRecord(plain, { id: 'match-l', label: '旧', scopes: ['read'] });
  const matchedLegacy = authMod.matchApiToken(plain, [legacy], Date.now());
  assert.ok(matchedLegacy);
  assert.deepEqual(matchedLegacy.appIds, []);
  assert.equal(matchedLegacy.rateLimitPerMin, 0);

  assert.equal(typeof scopesMod.tokenAllowsApp, 'function');
  assert.equal(typeof scopesMod.assertTokenAppAccess, 'function');

  // 无鉴权上下文 / 面板口令 / 空 appIds 均视为全部应用（向后兼容）
  assert.equal(scopesMod.tokenAllowsApp({}, 'app-a'), true);
  const panelReq = setAuthContext({}, { via: 'panel', appIds: ['only-x'] });
  assert.equal(scopesMod.tokenAllowsApp(panelReq, 'app-a'), true);
  const allReq = setAuthContext({}, { via: 'token', appIds: [] });
  assert.equal(scopesMod.tokenAllowsApp(allReq, 'app-a'), true);
  assert.equal(scopesMod.tokenAllowsApp(allReq, 'app-b'), true);

  // 受限令牌：仅命中授权列表；空目标视为未授权
  const req = setAuthContext({}, { via: 'token', appIds: ['app-a'] });
  assert.equal(scopesMod.tokenAllowsApp(req, 'app-a'), true);
  assert.equal(scopesMod.tokenAllowsApp(req, 'app-b'), false);
  assert.equal(scopesMod.tokenAllowsApp(req, ''), false);
  assert.equal(scopesMod.tokenAllowsApp(req, null), false);
  assert.doesNotThrow(() => scopesMod.assertTokenAppAccess(req, 'app-a'));
  assert.throws(
    () => scopesMod.assertTokenAppAccess(req, 'app-b'),
    (error) =>
      error &&
      error.status === 403 &&
      /权限不足/.test(error.message) &&
      /未授权/.test(error.message),
  );
});

// ======================== 3. 鉴权上下文、限流与使用审计 ========================

test('F5 auth：命中受限 Token 后鉴权上下文携带 id/scopes/appIds/rateLimitPerMin/label', () => {
  const cfg = makeConfig();
  cfg.panel.tokens.push(
    makeTokenRecord('feat-e-context-plain-0001', {
      id: 'ctx-1',
      label: '上下文令牌',
      scopes: ['ops'],
      appIds: ['app-a'],
      rateLimitPerMin: 12,
    }),
  );
  writeCfg(cfg);

  const req = {
    method: 'GET',
    path: '/summary',
    baseUrl: '/api',
    originalUrl: '/api/summary?x=1',
    url: '/api/summary?x=1',
    headers: { [X_HEADER]: 'feat-e-context-plain-0001' },
    socket: { remoteAddress: '127.0.0.1' },
    get(name) {
      const lower = String(name || '').toLowerCase();
      if (lower === X_HEADER.toLowerCase()) return this.headers[X_HEADER];
      return this.headers[name] || '';
    },
  };
  let status = 0;
  let body = null;
  let nextCalled = 0;
  const res = {
    headers: {},
    setHeader(k, v) {
      this.headers[String(k).toLowerCase()] = String(v);
    },
    status(code) {
      status = code;
      return this;
    },
    json(payload) {
      body = payload;
      return this;
    },
  };
  authMod.apiAuth(req, res, () => {
    nextCalled += 1;
  });
  assert.equal(nextCalled, 1, `应放行，实际 status=${status} body=${JSON.stringify(body)}`);
  assert.equal(status, 0);
  const ctx = getAuthContext(req);
  assert.equal(ctx.via, 'token');
  assert.equal(ctx.id, 'ctx-1');
  assert.equal(ctx.label, '上下文令牌');
  assert.deepEqual(ctx.scopes, ['ops']);
  assert.deepEqual(ctx.appIds, ['app-a']);
  assert.equal(ctx.rateLimitPerMin, 12);
});

test('F5 限流：超出每令牌每分钟上限返回 429 + Retry-After，窗口滑出恢复，面板口令不受影响', async () => {
  const cfg = makeConfig();
  const rlPlain = 'feat-e-rate-limit-plain-0001';
  cfg.panel.tokens.push(
    makeTokenRecord(rlPlain, {
      id: 'rl1',
      label: '限流器',
      scopes: ['read'],
      appIds: [],
      rateLimitPerMin: 2,
    }),
  );
  writeCfg(cfg);

  const first = await http('/api/summary', { headers: { [X_HEADER]: rlPlain } });
  assert.equal(first.status, 200, first.text);
  const second = await http('/api/summary', { headers: { [X_HEADER]: rlPlain } });
  assert.equal(second.status, 200, second.text);
  const third = await http('/api/summary', { headers: { [X_HEADER]: rlPlain } });
  assert.equal(third.status, 429, third.text);
  assert.equal(third.data.ok, false);
  assert.match(String(third.data.error), /频繁|限流/);
  const retryAfter = Number(third.headers.get('retry-after'));
  assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 60, `Retry-After=${retryAfter}`);

  // 面板口令路径不消耗/不受令牌限流影响
  const panel = await http('/api/summary', { headers: { [X_HEADER]: PANEL_PLAIN } });
  assert.equal(panel.status, 200, panel.text);
  // 其它未限流令牌不受影响
  const other = await http('/api/summary', { headers: { [X_HEADER]: RESTRICTED_OPS_PLAIN } });
  assert.equal(other.status, 200, other.text);

  // 测试重置导出：清空后重新获得配额
  assert.equal(typeof authMod._resetTokenRateLimitsForTests, 'function');
  authMod._resetTokenRateLimitsForTests();
  assert.equal((await http('/api/summary', { headers: { [X_HEADER]: rlPlain } })).status, 200);
  assert.equal((await http('/api/summary', { headers: { [X_HEADER]: rlPlain } })).status, 200);
  assert.equal((await http('/api/summary', { headers: { [X_HEADER]: rlPlain } })).status, 429);

  // 滑动窗口：30 秒时仍限流，61 秒后旧时间戳滑出窗口恢复
  const realNow = Date.now;
  let offset = 0;
  Date.now = () => realNow() + offset;
  try {
    offset = 30 * 1000;
    const stillBlocked = await http('/api/summary', { headers: { [X_HEADER]: rlPlain } });
    assert.equal(stillBlocked.status, 429, stillBlocked.text);
    const waitMid = Number(stillBlocked.headers.get('retry-after'));
    assert.ok(Number.isInteger(waitMid) && waitMid >= 1 && waitMid <= 30, `Retry-After=${waitMid}`);

    offset = 61 * 1000;
    const recovered = await http('/api/summary', { headers: { [X_HEADER]: rlPlain } });
    assert.equal(recovered.status, 200, recovered.text);
    const recovered2 = await http('/api/summary', { headers: { [X_HEADER]: rlPlain } });
    assert.equal(recovered2.status, 200, recovered2.text);
    const againLimited = await http('/api/summary', { headers: { [X_HEADER]: rlPlain } });
    assert.equal(againLimited.status, 429, againLimited.text);
  } finally {
    Date.now = realNow;
  }
});

test('F5 usage：记录对象含 lastUsedAt/lastIp/count/lastPath，不信任伪造 XFF，路径不含查询串', async () => {
  const cfg = makeConfig();
  const usagePlain = 'feat-e-usage-plain-0001';
  cfg.panel.tokens.push(
    makeTokenRecord(usagePlain, {
      id: 'u1',
      label: '用量令牌',
      scopes: ['read'],
      appIds: ['app-a'],
      rateLimitPerMin: 0,
    }),
  );
  writeCfg(cfg);

  const r1 = await http('/api/summary?secret=query-value', {
    headers: { [X_HEADER]: usagePlain, 'X-Forwarded-For': '203.0.113.77' },
  });
  assert.equal(r1.status, 200, r1.text);
  const r2 = await http('/api/apps/status?foo=bar', {
    headers: { [X_HEADER]: usagePlain, 'X-Forwarded-For': '203.0.113.88' },
  });
  assert.equal(r2.status, 200, r2.text);

  assert.ok(fs.existsSync(USAGE_FILE), '应创建 token-usage.json');
  const raw = JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8'));
  const entry = raw.u1;
  assert.ok(entry && typeof entry === 'object' && !Array.isArray(entry));
  assert.ok(Number.isFinite(Date.parse(entry.lastUsedAt)));
  assert.equal(entry.count, 2);
  assert.equal(entry.lastPath, '/api/apps/status');
  assert.ok(typeof entry.lastIp === 'string' && entry.lastIp.length > 0);
  assert.ok(!entry.lastIp.includes('203.0.113.77'), '不得信任默认 X-Forwarded-For');
  assert.ok(!entry.lastIp.includes('203.0.113.88'), '不得信任默认 X-Forwarded-For');

  const list = await http('/api/panel/tokens', { headers: { [X_HEADER]: PANEL_PLAIN } });
  assert.equal(list.status, 200, list.text);
  const item = list.data.tokens.find((token) => token.id === 'u1');
  assert.ok(item);
  assert.deepEqual(item.appIds, ['app-a']);
  assert.equal(item.rateLimitPerMin, 0);
  assert.equal(item.lastUsedAt, entry.lastUsedAt);
  assert.deepEqual(item.usage, {
    lastIp: entry.lastIp,
    count: 2,
    lastPath: '/api/apps/status',
  });
  assert.ok(!JSON.stringify(list.data).includes(usagePlain), '列表不得含明文');
});

test('F5 usage：旧 usage 字符串兼容、60 秒节流不重写、超时重写并保留其它旧条目', async () => {
  writeCfg(makeConfig());
  fs.writeFileSync(
    USAGE_FILE,
    JSON.stringify({
      'old-all': '2026-05-01T00:00:00.000Z',
      other: '2026-01-01T00:00:00.000Z',
    }),
    'utf8',
  );

  // 旧 usage 字符串按 { lastUsedAt } 兼容读取
  const list0 = await http('/api/panel/tokens', { headers: { [X_HEADER]: PANEL_PLAIN } });
  const oldItem = list0.data.tokens.find((token) => token.id === 'old-all');
  assert.ok(oldItem);
  assert.equal(oldItem.lastUsedAt, '2026-05-01T00:00:00.000Z');
  assert.deepEqual(oldItem.appIds, []);
  assert.equal(oldItem.rateLimitPerMin, 0);
  assert.ok(oldItem.usage && typeof oldItem.usage === 'object');
  assert.equal(oldItem.usage.lastIp, '');
  assert.equal(oldItem.usage.count, 0);
  assert.equal(oldItem.usage.lastPath, '');

  // 首次命中：旧条目升级为对象，其它旧条目原样保留
  const first = await http('/api/summary', { headers: { [X_HEADER]: OLD_ALL_PLAIN } });
  assert.equal(first.status, 200, first.text);
  let raw = JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8'));
  assert.equal(raw.other, '2026-01-01T00:00:00.000Z', '其它旧条目应保持原样');
  assert.ok(raw['old-all'] && typeof raw['old-all'] === 'object');
  assert.equal(raw['old-all'].count, 1);
  assert.ok(Number.isFinite(Date.parse(raw['old-all'].lastUsedAt)));
  assert.equal(raw['old-all'].lastPath, '/api/summary');

  // 60 秒内同路径同 IP 再次命中：不重写文件（用哨兵字符串验证）
  fs.writeFileSync(
    USAGE_FILE,
    JSON.stringify({
      'old-all': '2000-01-01T00:00:00.000Z',
      other: '2026-01-01T00:00:00.000Z',
    }),
    'utf8',
  );
  const second = await http('/api/summary', { headers: { [X_HEADER]: OLD_ALL_PLAIN } });
  assert.equal(second.status, 200, second.text);
  raw = JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8'));
  assert.equal(raw['old-all'], '2000-01-01T00:00:00.000Z', '60 秒内同路径不应重写 token-usage.json');

  // 但内存合并的用量应立即反映最新次数与路径
  const list1 = await http('/api/panel/tokens', { headers: { [X_HEADER]: PANEL_PLAIN } });
  const item1 = list1.data.tokens.find((token) => token.id === 'old-all');
  assert.equal(item1.usage.count, 2);
  assert.equal(item1.usage.lastPath, '/api/summary');

  // 超过 60 秒后重写为对象，且保留其它条目
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 61 * 1000;
    const third = await http('/api/summary', { headers: { [X_HEADER]: OLD_ALL_PLAIN } });
    assert.equal(third.status, 200, third.text);
  } finally {
    Date.now = realNow;
  }
  raw = JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8'));
  assert.equal(raw.other, '2026-01-01T00:00:00.000Z');
  assert.ok(raw['old-all'] && typeof raw['old-all'] === 'object');
  assert.equal(raw['old-all'].count, 3);
  assert.ok(Number.isFinite(Date.parse(raw['old-all'].lastUsedAt)));
  assert.ok(raw['old-all'].lastIp);
  assert.equal(raw['old-all'].lastPath, '/api/summary');

  // 原子写：不应残留 tmp 文件
  const leftovers = fs
    .readdirSync(tmpDir)
    .filter((name) => name.includes('token-usage') && name !== 'token-usage.json');
  assert.deepEqual(leftovers, []);
});

// ======================== 4. 面板创建校验与列表 ========================

test('F5 panel：创建校验 appIds/rateLimitPerMin，列表返回应用范围/限流/usage 且保持脱敏', async () => {
  const created = await postJson(
    '/api/panel/tokens',
    {
      label: '范围令牌',
      scopes: ['read'],
      appIds: ['app-a', 'app-a', 'app-b'],
      rateLimitPerMin: 45,
    },
    PANEL_PLAIN,
  );
  assert.equal(created.status, 200, created.text);
  const rec = created.data.record;
  assert.deepEqual(rec.appIds, ['app-a', 'app-b']);
  assert.equal(rec.rateLimitPerMin, 45);
  assert.equal(rec.lastUsedAt, null);
  assert.equal(rec.usage, null);
  assert.equal(rec.hash, undefined);
  assert.equal(rec.salt, undefined);
  assert.equal(typeof created.data.token, 'string');

  const disk = readCfgFile();
  const stored = disk.panel.tokens.find((token) => token.id === rec.id);
  assert.ok(stored);
  assert.deepEqual(stored.appIds, ['app-a', 'app-b']);
  assert.equal(stored.rateLimitPerMin, 45);
  assert.ok(!JSON.stringify(disk).includes(created.data.token), 'config.json 不得保存明文');

  // 省略新字段：默认 [] 与 0（保持旧前端兼容）
  const defaults = await postJson('/api/panel/tokens', { label: '默认范围', scopes: ['read'] }, PANEL_PLAIN);
  assert.equal(defaults.status, 200, defaults.text);
  assert.deepEqual(defaults.data.record.appIds, []);
  assert.equal(defaults.data.record.rateLimitPerMin, 0);
  assert.equal(defaults.data.record.usage, null);

  // 非法 appIds / rateLimitPerMin 一律 400 且不写盘
  const beforeCount = readCfgFile().panel.tokens.length;
  const badBodies = [
    { label: 'x', scopes: ['read'], appIds: 'app-a' },
    { label: 'x', scopes: ['read'], appIds: ['app-a', 7] },
    { label: 'x', scopes: ['read'], appIds: ['app-a', 'ghost'] },
    { label: 'x', scopes: ['read'], appIds: [''] },
    { label: 'x', scopes: ['read'], rateLimitPerMin: -1 },
    { label: 'x', scopes: ['read'], rateLimitPerMin: 601 },
    { label: 'x', scopes: ['read'], rateLimitPerMin: 1.5 },
    { label: 'x', scopes: ['read'], rateLimitPerMin: '30' },
    { label: 'x', scopes: ['read'], rateLimitPerMin: null },
  ];
  for (const body of badBodies) {
    const res = await postJson('/api/panel/tokens', body, PANEL_PLAIN);
    assert.equal(res.status, 400, `无效输入应返回 400：${JSON.stringify(body)} -> ${res.text}`);
    assert.equal(res.data.ok, false);
    assert.match(String(res.data.error), /appIds|应用|rateLimitPerMin|0~600|0-600|整数/);
  }
  assert.equal(readCfgFile().panel.tokens.length, beforeCount, '无效输入不得写入 config');

  // 列表返回新字段与 usage 结构
  const list = await http('/api/panel/tokens', { headers: { [X_HEADER]: PANEL_PLAIN } });
  assert.equal(list.status, 200, list.text);
  const listed = list.data.tokens.find((token) => token.id === rec.id);
  assert.ok(listed);
  assert.deepEqual(listed.appIds, ['app-a', 'app-b']);
  assert.equal(listed.rateLimitPerMin, 45);
  assert.ok(Object.prototype.hasOwnProperty.call(listed, 'lastUsedAt'));
  assert.ok(Object.prototype.hasOwnProperty.call(listed, 'usage'));
  assert.equal(listed.usage, null);
  assert.ok(!JSON.stringify(list.data).includes(created.data.token));
  assert.ok(!JSON.stringify(list.data).includes(stored.hash));
  assert.ok(!JSON.stringify(list.data).includes(stored.salt));
});

// ======================== 5. 逐路由应用授权 ========================

test('F5 路由 apps：PATCH/DELETE 限制应用范围，授权应用放行，旧令牌兼容全部应用', async () => {
  const beforeRaw = fs.readFileSync(CFG, 'utf8');

  // 未授权 PATCH：403 且不写盘
  await expectForbidden(
    patchJson('/api/apps/app-b', { name: '越权修改' }, RESTRICTED_OPS_PLAIN),
    /权限不足|未授权/,
  );
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, '未授权 PATCH 不得写盘');

  // 授权 PATCH：允许
  const okPatch = await patchJson('/api/apps/app-a', { name: '已授权修改' }, RESTRICTED_OPS_PLAIN);
  assert.equal(okPatch.status, 200, okPatch.text);
  assert.equal(readCfgFile().apps.find((app) => app.id === 'app-a').name, '已授权修改');

  // 旧令牌 appIds=[]：可访问全部应用
  const legacyPatch = await patchJson('/api/apps/app-b', { name: '旧令牌修改' }, OLD_ALL_PLAIN);
  assert.equal(legacyPatch.status, 200, legacyPatch.text);
  assert.equal(readCfgFile().apps.find((app) => app.id === 'app-b').name, '旧令牌修改');

  // 未授权 DELETE（dryRun 预览也拒绝）
  state.fetchCalls = [];
  await expectForbidden(
    http('/api/apps/app-b?dryRun=1', {
      method: 'DELETE',
      headers: authHeaders(RESTRICTED_ADMIN_PLAIN),
    }),
    /权限不足|未授权/,
  );
  assert.ok(readCfgFile().apps.some((app) => app.id === 'app-b'), '未授权 DELETE 不得删除应用');
  assert.deepEqual(state.fetchCalls, [], '未授权 DELETE 不应访问 Lucky');

  // 授权 DELETE dryRun：放行
  const okDelete = await http('/api/apps/app-a?dryRun=1', {
    method: 'DELETE',
    headers: authHeaders(RESTRICTED_ADMIN_PLAIN),
  });
  assert.equal(okDelete.status, 200, okDelete.text);
  assert.equal(okDelete.data.dryRun, true);
  assert.ok(readCfgFile().apps.some((app) => app.id === 'app-a'));
});

test('F5 路由 apps：status/recheck 单应用与批量全部校验，任一越权整批 403 不写入', async () => {
  const beforeRaw = fs.readFileSync(CFG, 'utf8');

  await expectForbidden(
    postJson('/api/apps/status/recheck', { appId: 'app-b' }, RESTRICTED_OPS_PLAIN),
    /权限不足|未授权/,
  );
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw);

  await expectForbidden(
    postJson('/api/apps/status/recheck', { appIds: ['app-a', 'app-b'] }, RESTRICTED_OPS_PLAIN),
    /权限不足|未授权/,
  );
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, '批量含越权应用不得产生写入');

  await expectForbidden(
    postJson('/api/apps/status/recheck', { appIds: ['app-b'] }, RESTRICTED_OPS_PLAIN),
    /权限不足|未授权/,
  );
  // 空 body=全部应用：受限令牌必然覆盖未授权应用，整批拒绝
  await expectForbidden(
    postJson('/api/apps/status/recheck', {}, RESTRICTED_OPS_PLAIN),
    /权限不足|未授权/,
  );
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw);

  // 授权单应用（esaEnabled=false 返回业务失败但 HTTP 200，不触发探测写状态）
  const singleOk = await postJson('/api/apps/status/recheck', { appId: 'app-a' }, RESTRICTED_OPS_PLAIN);
  assert.equal(singleOk.status, 200, singleOk.text);
  // 授权批量
  const batchOk = await postJson('/api/apps/status/recheck', { appIds: ['app-a'] }, RESTRICTED_OPS_PLAIN);
  assert.equal(batchOk.status, 200, batchOk.text);
  assert.equal(batchOk.data.items[0].appId, 'app-a');

  // 旧令牌 appIds=[]：可访问 app-b
  const legacy = await postJson('/api/apps/status/recheck', { appId: 'app-b' }, OLD_ALL_PLAIN);
  assert.equal(legacy.status, 200, legacy.text);
});

test('F5 路由 apps：batch-patch/batch-delete/export 限制范围且越权整批不写盘', async () => {
  const beforeRaw = fs.readFileSync(CFG, 'utf8');

  await expectForbidden(
    postJson('/api/apps/batch-patch', { appIds: ['app-a', 'app-b'], patch: { group: '越权组' } }, RESTRICTED_OPS_PLAIN),
    /权限不足|未授权/,
  );
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw);
  await expectForbidden(
    postJson('/api/apps/batch-patch', { appIds: ['app-b'], patch: { group: '越权组' } }, RESTRICTED_OPS_PLAIN),
    /权限不足|未授权/,
  );
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw);

  const batchPatchOk = await postJson(
    '/api/apps/batch-patch',
    { appIds: ['app-a'], patch: { group: '新组' } },
    RESTRICTED_OPS_PLAIN,
  );
  assert.equal(batchPatchOk.status, 200, batchPatchOk.text);
  assert.equal(readCfgFile().apps.find((app) => app.id === 'app-a').group, '新组');

  const afterPatchRaw = fs.readFileSync(CFG, 'utf8');
  await expectForbidden(
    postJson('/api/apps/batch-delete', { appIds: ['app-a', 'app-b'], dryRun: true }, RESTRICTED_ADMIN_PLAIN),
    /权限不足|未授权/,
  );
  assert.equal(fs.readFileSync(CFG, 'utf8'), afterPatchRaw);
  await expectForbidden(
    postJson('/api/apps/batch-delete', { appIds: ['app-b'], dryRun: true }, RESTRICTED_ADMIN_PLAIN),
    /权限不足|未授权/,
  );
  assert.equal(fs.readFileSync(CFG, 'utf8'), afterPatchRaw);

  const deleteDryRun = await postJson(
    '/api/apps/batch-delete',
    { appIds: ['app-a'], dryRun: true },
    RESTRICTED_ADMIN_PLAIN,
  );
  assert.equal(deleteDryRun.status, 200, deleteDryRun.text);
  assert.equal(deleteDryRun.data.dryRun, true);
  assert.equal(typeof deleteDryRun.data.confirmToken, 'string');
  assert.equal(fs.readFileSync(CFG, 'utf8'), afterPatchRaw);

  await expectForbidden(
    postJson('/api/apps/export', { appIds: ['app-b'] }, RESTRICTED_OPS_PLAIN),
    /权限不足|未授权/,
  );
  await expectForbidden(
    postJson('/api/apps/export', { appIds: ['app-a', 'app-b'] }, RESTRICTED_OPS_PLAIN),
    /权限不足|未授权/,
  );
  const exported = await postJson('/api/apps/export', { appIds: ['app-a'] }, RESTRICTED_OPS_PLAIN);
  assert.equal(exported.status, 200, exported.text);
  assert.equal(exported.data.apps.length, 1);
  assert.equal(exported.data.apps[0].prefix, 'appa');
});

test('F5 部署：受限令牌必须显式 appIds 且不得全量/越权，plan 与部署一致；显式子集放行', async () => {
  // plan：缺失 / 空数组 / 只有 appId / 越权
  await expectForbidden(
    postJson('/api/deploy/plan', { parts: ['lucky'] }, RESTRICTED_OPS_PLAIN),
    /受限令牌须显式指定 appIds 且不得全量部署/,
  );
  await expectForbidden(
    postJson('/api/deploy/plan', { appIds: [], parts: ['lucky'] }, RESTRICTED_OPS_PLAIN),
    /受限令牌须显式指定 appIds 且不得全量部署/,
  );
  await expectForbidden(
    postJson('/api/deploy/plan', { appId: 'app-a', parts: ['lucky'] }, RESTRICTED_OPS_PLAIN),
    /受限令牌须显式指定 appIds 且不得全量部署/,
  );
  await expectForbidden(
    postJson('/api/deploy/plan', { appIds: ['app-b'], parts: ['lucky'] }, RESTRICTED_OPS_PLAIN),
    /权限不足|未授权/,
  );

  // 显式授权子集：plan 允许并返回 planHash
  const plan = await postJson('/api/deploy/plan', { appIds: ['app-a'], parts: ['lucky'] }, RESTRICTED_OPS_PLAIN);
  assert.equal(plan.status, 200, plan.text);
  assert.equal(plan.data.ok, true);
  const planHash = plan.data.plan.planHash;
  assert.equal(typeof planHash, 'string');
  assert.ok(planHash.length > 0);

  const beforeRaw = fs.readFileSync(CFG, 'utf8');
  await expectForbidden(
    postJson('/api/deploy', { parts: ['lucky'] }, RESTRICTED_OPS_PLAIN),
    /受限令牌须显式指定 appIds 且不得全量部署/,
  );
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, '全量部署被拒不得写盘');
  await expectForbidden(
    postJson('/api/deploy', { appIds: [], parts: ['lucky'] }, RESTRICTED_OPS_PLAIN),
    /受限令牌须显式指定 appIds 且不得全量部署/,
  );
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw);
  await expectForbidden(
    postJson(
      '/api/deploy',
      { appIds: ['app-b'], parts: ['lucky'], confirm: true, planHash: 'deadbeef' },
      RESTRICTED_OPS_PLAIN,
    ),
    /权限不足|未授权/,
  );
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw);

  // 显式授权子集部署：放行，仅同步 app-a 的托管子规则
  state.fetchCalls = [];
  const deployed = await postJson(
    '/api/deploy',
    { appIds: ['app-a'], parts: ['lucky'], confirm: true, planHash },
    RESTRICTED_OPS_PLAIN,
  );
  assert.equal(deployed.status, 200, deployed.text);
  assert.equal(deployed.data.ok, true);
  const proxyKeys = state.rules.flatMap((rule) => (rule.ProxyList || []).map((proxy) => proxy.Key));
  assert.ok(proxyKeys.includes(luckyLib.managedProxyKey('app-a')), '应同步授权应用 app-a');
  assert.ok(!proxyKeys.includes(luckyLib.managedProxyKey('app-b')), '不得同步未授权应用 app-b');

  // 旧令牌 appIds=[]：省略 appIds 仍可全量预演（兼容）
  const legacyPlan = await postJson('/api/deploy/plan', { parts: ['lucky'] }, OLD_ALL_PLAIN);
  assert.equal(legacyPlan.status, 200, legacyPlan.text);
});

test('F5 路由 audit/diagnostics：fix 按 appId/ids 校验，越权 403 且无远端调用；授权放行', async () => {
  const beforeRaw = fs.readFileSync(CFG, 'utf8');
  state.fetchCalls = [];

  await expectForbidden(postJson('/api/audit/fix', { appId: 'app-b' }, RESTRICTED_OPS_PLAIN), /权限不足|未授权/);
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw);
  assert.deepEqual(state.fetchCalls, [], '未授权 audit/fix 不应调用 Lucky');

  await expectForbidden(postJson('/api/audit/fix', { ids: ['app-b'] }, RESTRICTED_OPS_PLAIN), /权限不足|未授权/);
  await expectForbidden(postJson('/api/audit/fix', { appId: null }, RESTRICTED_OPS_PLAIN), /权限不足|未授权/);
  await expectForbidden(postJson('/api/audit/fix', {}, RESTRICTED_OPS_PLAIN), /权限不足|未授权/);
  assert.deepEqual(state.fetchCalls, [], '未授权 audit/fix 不得产生任何远端请求');

  // 授权 appId 与 ids：放行（无越权 403）
  const auditOk = await postJson('/api/audit/fix', { appId: 'app-a' }, RESTRICTED_OPS_PLAIN);
  assert.equal(auditOk.status, 200, auditOk.text);
  const auditIdsOk = await postJson('/api/audit/fix', { ids: ['app-a'] }, RESTRICTED_OPS_PLAIN);
  assert.equal(auditIdsOk.status, 200, auditIdsOk.text);

  // diagnostics fix：越权 403 且不写盘
  const diagBeforeRaw = fs.readFileSync(CFG, 'utf8');
  await expectForbidden(
    postJson('/api/diagnostics/esa-cname/fix', { appId: 'app-b' }, RESTRICTED_OPS_PLAIN),
    /权限不足|未授权/,
  );
  assert.equal(fs.readFileSync(CFG, 'utf8'), diagBeforeRaw);

  // diagnostics fix：授权应用放行（ESA 记录已就绪且未配置 Lucky，跳过 DDNS）
  const cfg = makeConfig({ luckyCreds: false });
  cfg.apps.find((app) => app.id === 'app-a').esaEnabled = true;
  writeCfg(cfg);
  authMod._resetTokenRateLimitsForTests();
  state.esaRecords = [
    {
      recordId: 301,
      recordName: 'appa.cdn.alanmaster.top',
      recordType: 'CNAME',
      data: { value: 'appa.nas.alanmaster.top' },
      recordCname: 'cname.mock.test',
      proxied: true,
      hostPolicy: 'follow_origin_domain',
      ttl: 1,
      recordSourceType: 'Domain',
      bizName: 'web',
      comment: '',
    },
  ];
  const diagOk = await postJson(
    '/api/diagnostics/esa-cname/fix',
    { appId: 'app-a' },
    RESTRICTED_OPS_PLAIN,
  );
  assert.equal(diagOk.status, 200, diagOk.text);
  assert.equal(diagOk.data.fixedAppId, 'app-a');
  assert.equal(diagOk.data.fixed, true);
});

test('F5 路由 esa：enable-domain/toggle/record 写操作按应用授权，无法解析应用时拒绝', async () => {
  const cfg = makeConfig({ luckyCreds: false });
  writeCfg(cfg);
  state.esaRecords = [];
  state.esaCalls = [];

  // enable-domain 越权 prefix 与非法 appId：403，且无 ESA 调用
  await expectForbidden(
    postJson('/api/esa/enable-domain', { prefix: 'appb', target: 'appb.nas.alanmaster.top' }, RESTRICTED_OPS_PLAIN),
    /权限不足|未授权/,
  );
  assert.equal(state.esaCalls.length, 0, '越权 enable-domain 不应访问 ESA');
  await expectForbidden(
    postJson('/api/esa/enable-domain', { appId: 'app-b' }, RESTRICTED_OPS_PLAIN),
    /权限不足|未授权/,
  );
  await expectForbidden(
    postJson(
      '/api/esa/enable-domain',
      { domain: 'manual.cdn.alanmaster.top', target: 'manual.nas.alanmaster.top' },
      RESTRICTED_OPS_PLAIN,
    ),
    /权限不足|未授权|无法|未找到/,
  );
  assert.equal(state.esaCalls.length, 0);

  // enable-domain 授权 prefix 放行（创建 ESA 记录，不配置 Lucky 则跳过 DDNS）
  const enabled = await postJson(
    '/api/esa/enable-domain',
    { prefix: 'appa', target: 'appa.nas.alanmaster.top' },
    RESTRICTED_OPS_PLAIN,
  );
  assert.equal(enabled.status, 200, enabled.text);
  assert.ok(state.esaRecords.some((record) => record.recordName === 'appa.cdn.alanmaster.top'));

  // domain toggle：越权/无法解析 403 且无 ESA 调用；授权放行
  state.esaRecords = [
    {
      recordId: 301,
      recordName: 'appa.cdn.alanmaster.top',
      recordType: 'CNAME',
      data: { value: 'appa.nas.alanmaster.top' },
      recordCname: 'cname.mock.test',
      proxied: true,
      hostPolicy: 'follow_origin_domain',
      ttl: 1,
      recordSourceType: 'Domain',
      bizName: 'web',
      comment: '',
    },
    {
      recordId: 302,
      recordName: 'appb.cdn.alanmaster.top',
      recordType: 'CNAME',
      data: { value: 'appb.nas.alanmaster.top' },
      recordCname: 'cname.mock.test',
      proxied: true,
      hostPolicy: 'follow_origin_domain',
      ttl: 1,
      recordSourceType: 'Domain',
      bizName: 'web',
      comment: '',
    },
    {
      recordId: 303,
      recordName: 'manual.cdn.alanmaster.top',
      recordType: 'CNAME',
      data: { value: 'manual.nas.alanmaster.top' },
      recordCname: 'cname.mock.test',
      proxied: true,
      hostPolicy: 'follow_origin_domain',
      ttl: 1,
      recordSourceType: 'Domain',
      bizName: 'web',
      comment: '',
    },
  ];
  state.esaCalls = [];

  await expectForbidden(
    postJson('/api/esa/domain/toggle', { domain: 'appb.cdn.alanmaster.top', value: true }, RESTRICTED_OPS_PLAIN),
    /权限不足|未授权/,
  );
  await expectForbidden(
    postJson('/api/esa/domain/toggle', { domain: 'manual.cdn.alanmaster.top', value: true }, RESTRICTED_OPS_PLAIN),
    /权限不足|未授权|无法|未找到/,
  );
  assert.equal(
    state.esaCalls.filter((call) => call.method === 'updateRecord').length,
    0,
    '越权 toggle 不应调用 ESA 写接口',
  );
  assert.deepEqual(
    state.esaCalls.filter((call) => call.method === 'listRecords'),
    [],
    '越权 toggle 应在访问 ESA 前拒绝',
  );

  const toggled = await postJson(
    '/api/esa/domain/toggle',
    { domain: 'appa.cdn.alanmaster.top', value: false },
    RESTRICTED_OPS_PLAIN,
  );
  assert.equal(toggled.status, 200, toggled.text);
  assert.ok(
    state.esaCalls.some(
      (call) => call.method === 'updateRecord' && Number(call.request.recordId) === 301,
    ),
  );
  assert.equal(state.esaRecords.find((record) => record.recordId === 301).proxied, false);

  // ESA record PATCH：越权 403，授权 dryRun 放行
  state.esaCalls = [];
  await expectForbidden(
    http('/api/esa/record/302?dryRun=1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...authHeaders(RESTRICTED_OPS_PLAIN) },
      body: JSON.stringify({ proxied: true }),
    }),
    /权限不足|未授权/,
  );
  assert.equal(
    state.esaCalls.filter((call) => call.method === 'updateRecord').length,
    0,
    '越权 PATCH 不应调用 ESA 更新',
  );
  const patchDryRun = await http('/api/esa/record/301?dryRun=1', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...authHeaders(RESTRICTED_OPS_PLAIN) },
    body: JSON.stringify({ proxied: true }),
  });
  assert.equal(patchDryRun.status, 200, patchDryRun.text);
  assert.equal(patchDryRun.data.dryRun, true);

  // ESA record DELETE：越权 403，授权 dryRun 放行（admin 作用域使用受限 admin 令牌）
  state.esaCalls = [];
  await expectForbidden(
    http('/api/esa/record/302?dryRun=1', {
      method: 'DELETE',
      headers: authHeaders(RESTRICTED_ADMIN_PLAIN),
    }),
    /权限不足|未授权/,
  );
  assert.equal(
    state.esaCalls.filter((call) => call.method === 'deleteRecord').length,
    0,
    '越权 DELETE 不应调用 ESA 删除',
  );
  const deleteDryRun = await http('/api/esa/record/301?dryRun=1', {
    method: 'DELETE',
    headers: authHeaders(RESTRICTED_ADMIN_PLAIN),
  });
  assert.equal(deleteDryRun.status, 200, deleteDryRun.text);
  assert.equal(deleteDryRun.data.dryRun, true);
});

test('F5 路由 lucky/snapshots：proxy toggle 按应用授权，快照恢复限制范围', async () => {
  writeCfg(makeConfig());
  const keyA = luckyLib.managedProxyKey('app-a');
  const keyB = luckyLib.managedProxyKey('app-b');
  state.rules = [
    {
      RuleKey: 'gw-rule',
      RuleName: 'Gateway',
      ListenPort: 8443,
      ProxyList: [
        { Key: keyA, Domains: ['appa.nas.alanmaster.top'], Locations: [], Enable: false },
        { Key: keyB, Domains: ['appb.nas.alanmaster.top'], Locations: [], Enable: false },
        { Key: 'manual-key', Domains: ['manual.nas.alanmaster.top'], Locations: [], Enable: false },
      ],
    },
  ];
  state.fetchCalls = [];

  await expectForbidden(
    postJson(
      '/api/lucky/proxy/toggle',
      { proxyKey: keyB, field: 'luckyEnabled', value: true },
      RESTRICTED_OPS_PLAIN,
    ),
    /权限不足|未授权/,
  );
  assert.deepEqual(state.fetchCalls, [], '未授权 proxy toggle 不应访问 Lucky');
  await expectForbidden(
    postJson(
      '/api/lucky/proxy/toggle',
      { proxyKey: 'manual-key', field: 'luckyEnabled', value: true },
      RESTRICTED_OPS_PLAIN,
    ),
    /权限不足|未授权/,
  );
  await expectForbidden(
    postJson(
      '/api/lucky/proxy/toggle',
      { proxyKey: 'manual-key', field: 'luckyEnabled', value: true, appId: 'app-b' },
      RESTRICTED_OPS_PLAIN,
    ),
    /权限不足|未授权/,
  );
  assert.deepEqual(state.fetchCalls, [], '无法解析/未授权目标不应访问 Lucky');

  const toggled = await postJson(
    '/api/lucky/proxy/toggle',
    { proxyKey: keyA, field: 'luckyEnabled', value: true },
    RESTRICTED_OPS_PLAIN,
  );
  assert.equal(toggled.status, 200, toggled.text);
  assert.ok(state.fetchCalls.some((call) => call.api === '/api/webservice/rules' && call.method === 'GET'));
  assert.ok(state.fetchCalls.some((call) => call.method === 'PUT'));
  assert.equal(state.rules[0].ProxyList.find((proxy) => proxy.Key === keyA).Enable, true);

  // 快照恢复：受限令牌不得全量恢复或选择未授权应用；显式授权子集 dryRun 放行
  const snapshotPath = snapshotsLib.saveSnapshot(readConfig(), 'F5 快照');
  const snapshotFile = path.basename(snapshotPath);

  await expectForbidden(
    postJson('/api/snapshots/restore', { file: snapshotFile, dryRun: true }, RESTRICTED_ADMIN_PLAIN),
    /受限|appIds|权限不足|未授权/,
  );
  await expectForbidden(
    postJson(
      '/api/snapshots/restore',
      { file: snapshotFile, appIds: [], dryRun: true },
      RESTRICTED_ADMIN_PLAIN,
    ),
    /受限|appIds|权限不足|未授权/,
  );
  await expectForbidden(
    postJson(
      '/api/snapshots/restore',
      { file: snapshotFile, appIds: ['app-b'], dryRun: true },
      RESTRICTED_ADMIN_PLAIN,
    ),
    /权限不足|未授权/,
  );
  const restoreOk = await postJson(
    '/api/snapshots/restore',
    { file: snapshotFile, appIds: ['app-a'], dryRun: true },
    RESTRICTED_ADMIN_PLAIN,
  );
  assert.equal(restoreOk.status, 200, restoreOk.text);
  assert.equal(restoreOk.data.dryRun, true);
});
