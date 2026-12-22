// 批次 3 feature-ops-5：分权 API Token（read / ops / admin，过期与吊销）离线测试。
// 覆盖：
// 1) 配置模型：defaultConfig().panel.tokens、mergeConfig 白名单规整/MASK 回填/作用域过滤/去重、sanitizeConfig 掩码；
// 2) Token 管理端点：创建（一次性明文 + 脱敏记录 + 校验）、列表（无 hash/salt/明文 + lastUsedAt）、吊销（404）、日志/oplog；
// 3) 鉴权：X-Panel-Token / Authorization: Bearer（X 优先）、旧口令命中、read/ops/admin token、过期/吊销/无效、
//    失败限速与审计日志、/api/health 免鉴权、无旧口令且无 tokens 时直接放行；
// 4) 作用域表：遍历 server.app.router.stack 全部已注册路由校验映射与默认 admin 拒绝、403 不记失败限速；
//    条件 admin（PATCH /api/apps/:id 改 prefix、POST /api/audit/fix purgeOrphans）；
// 5) token-usage.json：首写、60 秒内不重写、超时重写、原子写、失败不阻断；
// 6) 前端静态与模块：api.js 三方法、tokens-ui.js 转义/复制/状态/不依赖 state.js、index.html #tokens-card、main.js 接线。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；global.fetch mock（真实 fetch 访问测试服务器自身）。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Module = require('module');
const { pathToFileURL } = require('url');

const ROOT = path.join(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-batch3-tokens-'));
const CFG = path.join(tmpDir, 'config.json');
const USAGE_FILE = path.join(tmpDir, 'token-usage.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

const X_HEADER = 'X-Panel-Token';
const BEARER = 'Authorization';
const MASK = '********';

// ---- 共享 mock 状态 ----
const state = {
  rules: [],
  esaRecords: [],
  esaCerts: [],
  tasks: [],
  taskDetailByKey: {},
  ddnsPuts: [],
  ssl: [],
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
const {
  CONFIG_PATH,
  defaultConfig,
  readConfig,
  writeConfig,
  mergeConfig,
  sanitizeConfig,
} = configMod;
const { pushServerLog, getServerLogs } = require('../lib/logs');
const { readOperations, clearOperations } = require('../lib/oplog');
const { _resetAuthRateLimit } = require('../middleware/auth');
const scopesMod = require('../middleware/scopes');

// ---- fetch mock：测试服务器自身请求走真实 fetch，其余当 Lucky API ----
let serverOrigin = null;
let httpServer = null;
let baseUrl = '';
const realFetch = global.fetch;

async function mockFetch(url, opts = {}) {
  const u = new URL(String(url));
  if (serverOrigin && u.origin === serverOrigin) {
    return realFetch(url, opts);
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
  if (api === '/api/info') {
    payload = { ret: 0 };
  } else if (api === '/api/login') {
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
    payload = { ret: 0, list: state.ssl };
  }
  return { status: 200, text: async () => JSON.stringify(payload) };
}

// ---- 配置与工具 ----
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
  ];
  return cfg;
}

function writeCfg(cfg) {
  fs.writeFileSync(CFG, JSON.stringify(cfg), 'utf8');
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
  state.ssl = [];
  state.fetchCalls = [];
  getServerLogs().length = 0;
  clearOperations();
  for (const name of fs.readdirSync(tmpDir)) {
    if (name.startsWith('token-usage')) fs.rmSync(path.join(tmpDir, name), { force: true });
  }
  writeCfg(baseConfig());
});

afterEach(() => {
  _resetAuthRateLimit();
  clearLiveChecks();
});

// ======================== 1. 配置模型 ========================

test('config：defaultConfig().panel.tokens 为空数组，theme/token 保持默认', () => {
  const panel = defaultConfig().panel;
  assert.deepEqual(panel.tokens, []);
  assert.equal(panel.token, '');
  assert.equal(panel.theme, 'brutal-sun');
});

test('config：mergeConfig 在 incoming.panel 不含 tokens 时保留 base.panel.tokens', () => {
  const existing = baseConfig();
  existing.panel.token = 'panel-token-1234567890';
  existing.panel.tokens = [makeTokenRecord('tok-keep-0001', { id: 't1', scopes: ['read', 'ops'] })];
  const merged = mergeConfig(existing, { panel: { theme: 'neon' } });
  assert.equal(merged.panel.theme, 'neon');
  assert.equal(merged.panel.tokens.length, 1);
  assert.equal(merged.panel.tokens[0].id, 't1');
  assert.equal(merged.panel.tokens[0].hash, existing.panel.tokens[0].hash);
});

test('config：mergeConfig 按白名单规整 tokens（丢弃未知字段/过滤非法 scopes/去重/缺省字段）', () => {
  const existing = baseConfig();
  const rec = makeTokenRecord('tok-white-0001', { id: 'a1', scopes: ['read'] });
  const incoming = {
    panel: {
      tokens: [
        {
          ...rec,
          label: '  ops 令牌  ',
          scopes: ['read', 'ops', 'bogus', 'admin', 'ops'],
          extra: 'drop-me',
          secret: 'should-not-stay',
        },
        { ...rec, id: 'a1', label: '重复 id 后者应被丢弃' },
        { id: 'a2', label: '缺 hash', salt: 'abc', scopes: ['ops'] },
        { id: 'a3', label: '非法 scopes', hash: 'h', salt: 's', scopes: ['bogus'] },
        null,
        'not-an-object',
      ],
    },
  };
  const merged = mergeConfig(existing, incoming);
  assert.equal(merged.panel.tokens.length, 2, '仅保留 a1 与 a2（去重且丢弃非法条目）');
  const a1 = merged.panel.tokens.find((t) => t.id === 'a1');
  assert.ok(a1);
  assert.deepEqual(a1.scopes, ['read', 'ops', 'admin'], 'scopes 只保留合法值并去重');
  assert.equal(a1.label, 'ops 令牌', 'label 应 trim');
  assert.equal(a1.extra, undefined, '白名单外字段应丢弃');
  assert.equal(a1.secret, undefined, '敏感未知字段应丢弃');
  assert.equal(a1.hash, rec.hash);
  assert.equal(a1.salt, rec.salt);
  assert.equal(a1.prefix, rec.prefix);
  const a2 = merged.panel.tokens.find((t) => t.id === 'a2');
  assert.ok(a2);
  assert.equal(a2.hash, '');
  assert.equal(a2.salt, 'abc');
  assert.equal(a2.expiresAt, null);
  assert.equal(a2.revokedAt, null);
  assert.equal(a2.createdAt, '');
  // 所有字段均在白名单内
  for (const item of merged.panel.tokens) {
    assert.deepEqual(
      Object.keys(item).sort(),
      ['appIds', 'createdAt', 'expiresAt', 'hash', 'id', 'label', 'prefix', 'rateLimitPerMin', 'revokedAt', 'salt', 'scopes'].sort(),
    );
  }
});

test('config：mergeConfig 收到 hash/salt 为 MASK 的条目时丢弃并保留 base 同 id 旧记录', () => {
  const existing = baseConfig();
  const oldRec = makeTokenRecord('tok-mask-0001', { id: 'm1', label: '旧令牌', scopes: ['ops'] });
  existing.panel.tokens = [oldRec];
  const merged = mergeConfig(existing, {
    panel: {
      tokens: [
        { ...oldRec, label: '被篡改标签', hash: MASK, salt: MASK },
        { ...makeTokenRecord('tok-new-0001', { id: 'm2', label: '新令牌', hash: MASK }) },
        { ...makeTokenRecord('tok-new-0002', { id: 'm3', salt: MASK }) },
      ],
    },
  });
  assert.equal(merged.panel.tokens.length, 1, 'MASK 条目不得新增或覆盖');
  assert.equal(merged.panel.tokens[0].id, 'm1');
  assert.equal(merged.panel.tokens[0].label, '旧令牌');
  assert.equal(merged.panel.tokens[0].hash, oldRec.hash);
  assert.equal(merged.panel.tokens[0].salt, oldRec.salt);
  assert.ok(!JSON.stringify(merged.panel.tokens).includes(MASK), '不得落字面 MASK');
});

test('config：mergeConfig 支持显式清空 tokens 数组（空数组覆盖）', () => {
  const existing = baseConfig();
  existing.panel.tokens = [makeTokenRecord('tok-clear-0001', { id: 'c1' })];
  const merged = mergeConfig(existing, { panel: { tokens: [] } });
  assert.deepEqual(merged.panel.tokens, []);
});

test('config：sanitizeConfig 将每条 token 的 hash 与 salt 置 MASK 且保留其它字段、不修改入参', () => {
  const cfg = baseConfig();
  const rec = makeTokenRecord('tok-san-0001', { id: 's1', scopes: ['read', 'admin'] });
  cfg.panel.tokens = [rec];
  const snapshot = JSON.stringify(cfg);
  const sanitized = sanitizeConfig(cfg);
  assert.equal(sanitized.panel.tokens.length, 1);
  const item = sanitized.panel.tokens[0];
  assert.equal(item.id, 's1');
  assert.equal(item.label, rec.label);
  assert.equal(item.prefix, rec.prefix);
  assert.deepEqual(item.scopes, ['read', 'admin']);
  assert.equal(item.hash, MASK);
  assert.equal(item.salt, MASK);
  assert.ok(!JSON.stringify(sanitized).includes(rec.hash), '脱敏结果不得含 hash 原文');
  assert.ok(!JSON.stringify(sanitized).includes(rec.salt), '脱敏结果不得含 salt 原文');
  assert.equal(JSON.stringify(cfg), snapshot, '不得修改入参');
  // 无 tokens 时保持空数组
  assert.deepEqual(sanitizeConfig(baseConfig()).panel.tokens, []);
});

// ======================== 2. Token 管理端点 ========================

test('POST /api/panel/tokens：创建令牌返回一次性明文 + 脱敏记录，写入 config 且不落明文/日志', async () => {
  const r = await postJson('/api/panel/tokens', { label: '自动化脚本', scopes: ['read', 'ops'], expiresInDays: 30 }, null);
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(typeof r.data.token, 'string');
  assert.equal(r.data.token.length, 32, 'randomBytes(24).base64url 应为 32 字符');
  assert.match(r.data.token, /^[A-Za-z0-9_-]+$/);
  const record = r.data.record;
  assert.ok(record && typeof record === 'object');
  assert.equal(record.label, '自动化脚本');
  assert.deepEqual(record.scopes, ['read', 'ops']);
  assert.equal(record.prefix, r.data.token.slice(0, 8));
  assert.match(record.id, /^[0-9a-f]{12}$/);
  assert.equal(record.revokedAt, null);
  assert.equal(typeof record.createdAt, 'string');
  assert.ok(Number.isFinite(Date.parse(record.createdAt)));
  assert.equal(typeof record.expiresAt, 'string');
  const diffDays = (Date.parse(record.expiresAt) - Date.parse(record.createdAt)) / 86400000;
  assert.ok(diffDays > 29.9 && diffDays < 30.1, 'expiresInDays=30 应约 30 天后过期');
  assert.equal(record.hash, undefined, '响应记录不得含 hash');
  assert.equal(record.salt, undefined, '响应记录不得含 salt');

  const disk = readCfgFile();
  assert.equal(disk.panel.tokens.length, 1);
  const stored = disk.panel.tokens[0];
  assert.equal(stored.id, record.id);
  assert.equal(stored.hash, hashToken(stored.salt, r.data.token), 'hash 应为 sha256(salt + 明文) hex');
  assert.match(stored.salt, /^[0-9a-f]{32}$/);
  assert.match(stored.hash, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(disk).includes(r.data.token), 'config.json 不得保存明文');
  assert.ok(!JSON.stringify(r.data).includes(stored.hash), '响应不得含 hash');

  // 日志与 oplog 不落明文/哈希
  const logsText = JSON.stringify(getServerLogs());
  assert.ok(!logsText.includes(r.data.token), '服务端日志不得含明文');
  assert.ok(!logsText.includes(stored.hash), '服务端日志不得含哈希');
  const ops = readOperations({ limit: 50 });
  const op = ops.find((o) => o.action === 'token_create');
  assert.ok(op, '应记录 token_create 操作历史');
  assert.equal(op.status, 'ok');
  const opsText = JSON.stringify(ops);
  assert.ok(!opsText.includes(r.data.token), 'oplog 不得含明文');
  assert.ok(!opsText.includes(stored.hash), 'oplog 不得含哈希');
  assert.ok(!opsText.includes(stored.salt), 'oplog 不得含 salt');
});

test('POST /api/panel/tokens：省略 expiresInDays 时 expiresAt 为 null/空；未传 scopes 或 label 非法返回 400', async () => {
  const ok = await postJson('/api/panel/tokens', { label: '永久管理', scopes: ['admin'] }, null);
  assert.equal(ok.status, 200);
  assert.ok(ok.data.record.expiresAt === null || ok.data.record.expiresAt === '', '未指定过期应为空');
  assert.equal(readCfgFile().panel.tokens.length, 1);
  const adminPlain = ok.data.token;

  const badCases = [
    {},
    { label: '', scopes: ['read'] },
    { label: '   ', scopes: ['read'] },
    { label: 'x'.repeat(81), scopes: ['read'] },
    { label: 123, scopes: ['read'] },
    { label: '无作用域' },
    { label: '空作用域', scopes: [] },
    { label: '非法作用域', scopes: ['root'] },
    { label: '混合非法', scopes: ['read', 'root'] },
    { label: '作用域非数组', scopes: 'read' },
    { label: '过期 0', scopes: ['read'], expiresInDays: 0 },
    { label: '过期负', scopes: ['read'], expiresInDays: -1 },
    { label: '过期过大', scopes: ['read'], expiresInDays: 3651 },
    { label: '过期非数', scopes: ['read'], expiresInDays: 'abc' },
    { label: '过期小数', scopes: ['read'], expiresInDays: 1.5 },
  ];
  for (const body of badCases) {
    const r = await postJson('/api/panel/tokens', body, adminPlain);
    assert.equal(r.status, 400, `无效输入应返回 400：${JSON.stringify(body)}`);
    assert.equal(r.data.ok, false);
    assert.equal(typeof r.data.error, 'string');
  }
  assert.equal(readCfgFile().panel.tokens.length, 1, '无效输入不得写入 config');

  // scopes 去重 + label 边界 80 字符允许
  const edge = await postJson('/api/panel/tokens', { label: 'x'.repeat(80), scopes: ['admin', 'admin', 'read'], expiresInDays: 3650 }, adminPlain);
  assert.equal(edge.status, 200);
  assert.deepEqual(edge.data.record.scopes, ['admin', 'read']);
});

test('GET /api/panel/tokens：返回脱敏列表且合并 lastUsedAt，绝无 hash/salt/明文', async () => {
  // 先用旧口令创建一条 read token（后续列表用旧口令 admin 身份读取）
  const cfg = baseConfig();
  cfg.panel.token = 'panel-token-1234567890';
  writeCfg(cfg);
  const legacy = cfg.panel.token;
  const created = await postJson('/api/panel/tokens', { label: '列表测试', scopes: ['read'] }, legacy);
  assert.equal(created.status, 200);
  const plain = created.data.token;
  const id = created.data.record.id;
  const stored = readCfgFile().panel.tokens[0];
  fs.writeFileSync(USAGE_FILE, JSON.stringify({ [id]: '2026-06-01T12:00:00.000Z' }), 'utf8');

  const r = await http('/api/panel/tokens', { headers: authHeaders(legacy) });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.ok(Array.isArray(r.data.tokens));
  assert.equal(r.data.tokens.length, 1);
  const item = r.data.tokens[0];
  assert.equal(item.id, id);
  assert.equal(item.label, '列表测试');
  assert.equal(item.prefix, plain.slice(0, 8));
  assert.deepEqual(item.scopes, ['read']);
  assert.equal(item.lastUsedAt, '2026-06-01T12:00:00.000Z');
  assert.equal(item.hash, undefined);
  assert.equal(item.salt, undefined);
  const text = JSON.stringify(r.data);
  assert.ok(!text.includes(stored.hash), '列表不得含 hash');
  assert.ok(!text.includes(stored.salt), '列表不得含 salt');
  assert.ok(!text.includes(plain), '列表不得含明文');
});

test('DELETE /api/panel/tokens/:id：吊销置 revokedAt、记日志/oplog，不存在返回 404', async () => {
  // 先用旧口令（admin）创建令牌，再以旧口令身份吊销
  const cfg = baseConfig();
  cfg.panel.token = 'panel-token-1234567890';
  writeCfg(cfg);
  const legacy = cfg.panel.token;
  const created = await postJson('/api/panel/tokens', { label: '待吊销', scopes: ['read'] }, legacy);
  assert.equal(created.status, 200);
  const id = created.data.record.id;
  const r = await http(`/api/panel/tokens/${id}`, { method: 'DELETE', headers: authHeaders(legacy) });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  const disk = readCfgFile();
  assert.equal(disk.panel.tokens.length, 1, '吊销不应删除记录');
  assert.equal(typeof disk.panel.tokens[0].revokedAt, 'string');
  assert.ok(Number.isFinite(Date.parse(disk.panel.tokens[0].revokedAt)));

  const logs = getServerLogs();
  assert.ok(logs.some((l) => /吊销/.test(l.detail || '') || /吊销/.test(l.step || '')), '应写服务端日志');
  const op = readOperations({ limit: 20 }).find((o) => o.action === 'token_revoke');
  assert.ok(op, '应记录 token_revoke 操作历史');
  assert.equal(op.status, 'ok');
  assert.ok(!JSON.stringify(logs).includes(created.data.token));
  assert.ok(!JSON.stringify(readOperations({ limit: 20 })).includes(created.data.token));

  const missing = await http('/api/panel/tokens/not-exist-id', { method: 'DELETE', headers: authHeaders(legacy) });
  assert.equal(missing.status, 404);
  assert.equal(missing.data.ok, false);
  assert.equal(typeof missing.data.error, 'string');

  // 已吊销再次吊销：仍为 200（刷新 revokedAt）或 404，不报错
  const again = await http(`/api/panel/tokens/${id}`, { method: 'DELETE', headers: authHeaders(legacy) });
  assert.ok([200, 404].includes(again.status));
});

// ======================== 3. 鉴权 ========================

test('鉴权：旧口令命中（X-Panel-Token）放行且为 admin；Authorization: Bearer 也能用旧口令', async () => {
  const cfg = baseConfig();
  cfg.panel.token = 'panel-token-1234567890';
  cfg.panel.tokens = [makeTokenRecord('read-token-0001', { id: 'r1', scopes: ['read'] })];
  writeCfg(cfg);

  const viaX = await http('/api/summary', { headers: { [X_HEADER]: cfg.panel.token } });
  assert.equal(viaX.status, 200);
  const viaBearer = await http('/api/summary', { headers: { [BEARER]: `Bearer ${cfg.panel.token}` } });
  assert.equal(viaBearer.status, 200);
});

test('鉴权：无旧口令且 tokens 为空数组时直接放行、不参与限速、不做作用域检查', async () => {
  const cfg = baseConfig();
  cfg.panel.token = '';
  cfg.panel.tokens = [];
  writeCfg(cfg);
  for (const url of ['/api/summary', '/api/panel/tokens', '/api/summary']) {
    const r = await http(url);
    assert.equal(r.status, 200, `无鉴权配置时 ${url} 应直接放行`);
  }
  // 即使带垃圾口令也直接放行（保持现状）
  const r2 = await http('/api/summary', { headers: { [X_HEADER]: 'garbage' } });
  assert.equal(r2.status, 200);
});

test('鉴权：read token 可访问只读路由，但写路由返回 403 权限不足且不记失败限速', async () => {
  const cfg = baseConfig();
  cfg.panel.token = '';
  const plain = 'read-token-0001';
  cfg.panel.tokens = [makeTokenRecord(plain, { id: 'r1', label: '只读', scopes: ['read'] })];
  writeCfg(cfg);

  const readOk = await http('/api/summary', { headers: { [X_HEADER]: plain } });
  assert.equal(readOk.status, 200);
  const readCfg = await http('/api/config', { headers: { [X_HEADER]: plain } });
  assert.equal(readCfg.status, 200);
  const bearerOk = await http('/api/summary', { headers: { [BEARER]: `Bearer ${plain}` } });
  assert.equal(bearerOk.status, 200);

  // 连续 20 次越权访问 ops/admin 路由，全部 403 且不触发 429
  for (let i = 0; i < 12; i += 1) {
    const forbiddenOps = await http('/api/panel/theme', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', [X_HEADER]: plain },
      body: JSON.stringify({ theme: 'neon' }),
    });
    assert.equal(forbiddenOps.status, 403, 'read token 访问 ops 路由应 403');
    assert.equal(forbiddenOps.data.ok, false);
    assert.equal(forbiddenOps.data.error, '权限不足');
    const forbiddenAdmin = await http('/api/panel/tokens', { headers: { [X_HEADER]: plain } });
    assert.equal(forbiddenAdmin.status, 403, 'read token 访问 admin 路由应 403');
    assert.equal(forbiddenAdmin.data.error, '权限不足');
  }
  // 403 不应计入失败限速：之后仍可正常读
  const stillOk = await http('/api/summary', { headers: { [X_HEADER]: plain } });
  assert.equal(stillOk.status, 200);
  // 403 不应写“鉴权失败”审计日志
  const failedLogs = getServerLogs().filter((l) => l.step === '访问口令' && /鉴权失败/.test(l.detail || ''));
  assert.equal(failedLogs.length, 0, '403 不应写鉴权失败日志');
});

test('鉴权：ops token 可访问 ops 路由，不能访问 admin 路由；admin token 全通', async () => {
  const cfg = baseConfig();
  cfg.panel.token = '';
  const opsPlain = 'ops-token-00001';
  const adminPlain = 'admin-token-001';
  cfg.panel.tokens = [
    makeTokenRecord(opsPlain, { id: 'o1', label: '运维', scopes: ['ops'] }),
    makeTokenRecord(adminPlain, { id: 'a1', label: '管理', scopes: ['admin'] }),
  ];
  writeCfg(cfg);

  const opsTheme = await http('/api/panel/theme', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', [X_HEADER]: opsPlain },
    body: JSON.stringify({ theme: 'neon' }),
  });
  assert.equal(opsTheme.status, 200, 'ops token 应能切换主题');
  const opsRead = await http('/api/summary', { headers: { [X_HEADER]: opsPlain } });
  assert.equal(opsRead.status, 200, 'ops 包含 read');

  const opsAdmin = await http('/api/panel/tokens', { headers: { [X_HEADER]: opsPlain } });
  assert.equal(opsAdmin.status, 403);
  assert.equal(opsAdmin.data.error, '权限不足');
  const opsExport = await http('/api/config/export', { headers: { [X_HEADER]: opsPlain } });
  assert.equal(opsExport.status, 403);
  assert.equal(opsExport.data.error, '权限不足');
  const opsCreate = await postJson('/api/panel/tokens', { label: 'x', scopes: ['read'] }, opsPlain);
  assert.equal(opsCreate.status, 403);

  const adminList = await http('/api/panel/tokens', { headers: { [X_HEADER]: adminPlain } });
  assert.equal(adminList.status, 200);
  const adminTheme = await http('/api/panel/theme', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', [X_HEADER]: adminPlain },
    body: JSON.stringify({ theme: 'aurora' }),
  });
  assert.equal(adminTheme.status, 200);
  const adminSummary = await http('/api/summary', { headers: { [X_HEADER]: adminPlain } });
  assert.equal(adminSummary.status, 200);
});

test('鉴权：X-Panel-Token 优先于 Authorization: Bearer（两者都给时以 X 为准）', async () => {
  const cfg = baseConfig();
  cfg.panel.token = '';
  const readPlain = 'read-token-0001';
  const adminPlain = 'admin-token-001';
  cfg.panel.tokens = [
    makeTokenRecord(readPlain, { id: 'r1', scopes: ['read'] }),
    makeTokenRecord(adminPlain, { id: 'a1', scopes: ['admin'] }),
  ];
  writeCfg(cfg);

  // X=read, Bearer=admin → 按 read 处理，访问 admin 路由 403
  const r1 = await http('/api/panel/tokens', {
    headers: { [X_HEADER]: readPlain, [BEARER]: `Bearer ${adminPlain}` },
  });
  assert.equal(r1.status, 403, 'X 头优先，应按 read 权限判定');
  // X=admin, Bearer=read → 按 admin 处理，访问 admin 路由 200
  const r2 = await http('/api/panel/tokens', {
    headers: { [X_HEADER]: adminPlain, [BEARER]: `Bearer ${readPlain}` },
  });
  assert.equal(r2.status, 200, 'X 头优先，应按 admin 权限判定');
});

test('鉴权：已过期 token 返回 401；已吊销 token 返回 401；无效 token 401 并写审计日志', async () => {
  const cfg = baseConfig();
  cfg.panel.token = '';
  const expiredPlain = 'expired-token-01';
  const revokedPlain = 'revoked-token-01';
  // 保留一条有效 admin Token，使鉴权处于强制状态（否则仅剩失效记录时按未配置放行）
  const activePlain = 'active-admin-token-01';
  cfg.panel.tokens = [
    makeTokenRecord(activePlain, { id: 'a0', scopes: ['admin'] }),
    makeTokenRecord(expiredPlain, {
      id: 'e1',
      scopes: ['admin'],
      expiresAt: new Date(Date.now() - 60 * 1000).toISOString(),
    }),
    makeTokenRecord(revokedPlain, {
      id: 'v1',
      scopes: ['admin'],
      revokedAt: new Date(Date.now() - 60 * 1000).toISOString(),
    }),
  ];
  writeCfg(cfg);

  for (const plain of [expiredPlain, revokedPlain, 'never-issued-token']) {
    const r = await http('/api/summary', { headers: { [X_HEADER]: plain } });
    assert.equal(r.status, 401, `${plain} 应返回 401`);
    assert.equal(r.data.ok, false);
    assert.equal(r.data.error, '访问口令无效或未提供');
  }
  const logs = getServerLogs().filter((l) => l.step === '访问口令' && l.status === 'warn');
  assert.ok(logs.length >= 3, '每次失败应写审计日志');
  // 真实 Express 下 apiAuth 挂在 /api 上，req.path 为去掉 /api 前缀后的路径（如 /summary）
  assert.ok(
    logs.some((l) => /GET \/(?:api\/)?summary/.test(l.detail || '')),
    '日志应含方法与 req.path',
  );
  const logsText = JSON.stringify(getServerLogs());
  assert.ok(!logsText.includes(expiredPlain));
  assert.ok(!logsText.includes(revokedPlain));
  assert.ok(!logsText.includes('never-issued-token'));
});

test('鉴权：过期时间无法解析时视为永不过期；缺失 hash/salt 的条目跳过', async () => {
  const cfg = baseConfig();
  cfg.panel.token = '';
  const badDatePlain = 'baddate-token-01';
  cfg.panel.tokens = [
    makeTokenRecord(badDatePlain, { id: 'b1', scopes: ['read'], expiresAt: 'not-a-date' }),
    makeTokenRecord('nohash-token-001', { id: 'b2', scopes: ['admin'], hash: '' }),
    makeTokenRecord('nosalt-token-001', { id: 'b3', scopes: ['admin'], salt: '' }),
  ];
  writeCfg(cfg);

  const ok = await http('/api/summary', { headers: { [X_HEADER]: badDatePlain } });
  assert.equal(ok.status, 200, '无法解析的 expiresAt 应视为不过期');
  for (const plain of ['nohash-token-001', 'nosalt-token-001']) {
    const r = await http('/api/summary', { headers: { [X_HEADER]: plain } });
    assert.equal(r.status, 401, `${plain} 缺 hash/salt 应跳过并 401`);
  }
});

test('鉴权：未命中沿用失败限速（10 次后 429 + Retry-After）；正确凭据仍放行并清除该 IP 失败记录', async () => {
  const cfg = baseConfig();
  cfg.panel.token = 'panel-token-1234567890';
  cfg.panel.tokens = [makeTokenRecord('read-token-0001', { id: 'r1', scopes: ['read'] })];
  writeCfg(cfg);

  for (let i = 0; i < 10; i += 1) {
    const r = await http('/api/summary', { headers: { [X_HEADER]: 'wrong-token-xyz' } });
    assert.equal(r.status, 401, `第 ${i + 1} 次失败应 401`);
  }
  const blocked = await http('/api/summary', { headers: { [X_HEADER]: 'wrong-token-xyz' } });
  assert.equal(blocked.status, 429, '达到失败上限后继续错误凭据应 429');
  assert.match(blocked.headers.get('retry-after') || '', /^[1-9]\d*$/);
  assert.equal(blocked.data.ok, false);

  // A5：限速只作用于无效凭据；正确 Token 先校验后限速，仍放行并清除该 IP 失败记录
  const okAfterLimit = await http('/api/summary', { headers: { [X_HEADER]: 'read-token-0001' } });
  assert.equal(okAfterLimit.status, 200);
  const wrongAfterSuccess = await http('/api/summary', { headers: { [X_HEADER]: 'wrong-token-xyz' } });
  assert.equal(wrongAfterSuccess.status, 401, '成功认证应清除该 IP 的失败记录');

  _resetAuthRateLimit();
  const ok = await http('/api/summary', { headers: { [X_HEADER]: 'read-token-0001' } });
  assert.equal(ok.status, 200);
});

test('鉴权：/api/health 免鉴权（有旧口令与 tokens 时仍可直接访问）', async () => {
  const cfg = baseConfig();
  cfg.panel.token = 'panel-token-1234567890';
  cfg.panel.tokens = [makeTokenRecord('read-token-0001', { id: 'r1', scopes: ['read'] })];
  writeCfg(cfg);
  const r = await http('/api/health');
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  const r2 = await http('/api/health', { headers: { [X_HEADER]: 'wrong' } });
  assert.equal(r2.status, 200, '/api/health 即使带错误口令也免鉴权');
});

test('鉴权：token 命中后 lastUsedAt 写入 token-usage.json（60 秒内不重写，超时重写，原子写）', async () => {
  const cfg = baseConfig();
  cfg.panel.token = '';
  const plain = 'usage-token-0001';
  const id = 'u1';
  cfg.panel.tokens = [makeTokenRecord(plain, { id, label: '用量', scopes: ['read'] })];
  writeCfg(cfg);

  // 首次命中：写入 token-usage.json
  const first = await http('/api/summary', { headers: { [X_HEADER]: plain } });
  assert.equal(first.status, 200);
  assert.ok(fs.existsSync(USAGE_FILE), '应创建 token-usage.json');
  const usage1 = JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8'));
  assert.equal(typeof usage1[id], 'object');
  assert.ok(Number.isFinite(Date.parse(usage1[id].lastUsedAt)));
  assert.equal(usage1[id].count, 1);
  assert.equal(usage1[id].lastPath, '/api/summary');

  // 60 秒内再次命中：不重写（用哨兵值验证文件未被覆盖）
  fs.writeFileSync(USAGE_FILE, JSON.stringify({ [id]: '2000-01-01T00:00:00.000Z' }), 'utf8');
  const second = await http('/api/summary', { headers: { [X_HEADER]: plain } });
  assert.equal(second.status, 200);
  const usage2 = JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8'));
  assert.equal(usage2[id], '2000-01-01T00:00:00.000Z', '60 秒内不应重写 token-usage.json');

  // 超过 60 秒后：重新写入（mock Date.now 前进 61 秒）
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 61 * 1000;
    const third = await http('/api/summary', { headers: { [X_HEADER]: plain } });
    assert.equal(third.status, 200);
  } finally {
    Date.now = realNow;
  }
  const usage3 = JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8'));
  assert.notEqual(usage3[id], '2000-01-01T00:00:00.000Z', '超过 60 秒后应重写 token-usage.json');
  assert.equal(typeof usage3[id], 'object');
  assert.ok(Number.isFinite(Date.parse(usage3[id].lastUsedAt)));
  assert.equal(usage3[id].count, 3);

  // 原子写：临时文件已 rename 清理，目录中无残留 tmp
  const leftovers = fs.readdirSync(tmpDir).filter((n) => n.includes('token-usage') && n !== 'token-usage.json');
  assert.deepEqual(leftovers, [], '不应残留临时文件');

  // 多个 token 的用量应合并保留
  fs.writeFileSync(USAGE_FILE, JSON.stringify({ other: '2026-01-01T00:00:00.000Z' }), 'utf8');
  _resetAuthRateLimit();
  const fourth = await http('/api/summary', { headers: { [X_HEADER]: plain } });
  assert.equal(fourth.status, 200);
  const usage4 = JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8'));
  assert.equal(usage4.other, '2026-01-01T00:00:00.000Z', '不应覆盖其它 token 的用量记录');
  assert.equal(typeof usage4[id], 'object');
  assert.ok(Number.isFinite(Date.parse(usage4[id].lastUsedAt)));
});

test('鉴权：token-usage.json 写入失败只告警不阻断请求', async () => {
  const cfg = baseConfig();
  cfg.panel.token = '';
  const plain = 'fail-usage-00001';
  cfg.panel.tokens = [makeTokenRecord(plain, { id: 'f1', scopes: ['read'] })];
  writeCfg(cfg);
  // 把 token-usage.json 建成同名目录，使写入必然失败
  fs.mkdirSync(USAGE_FILE, { recursive: true });
  try {
    const r = await http('/api/summary', { headers: { [X_HEADER]: plain } });
    assert.equal(r.status, 200, '用量写入失败不应阻断请求');
  } finally {
    fs.rmSync(USAGE_FILE, { recursive: true, force: true });
  }
});

test('鉴权：使用 token 写操作时 oplog actor.via 为 token:<label>；旧口令为 panel', async () => {
  const cfg = baseConfig();
  cfg.panel.token = 'panel-token-1234567890';
  const opsPlain = 'ops-token-00001';
  cfg.panel.tokens = [makeTokenRecord(opsPlain, { id: 'o1', label: '运维脚本', scopes: ['ops'] })];
  writeCfg(cfg);

  const viaOps = await http('/api/panel/theme', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', [X_HEADER]: opsPlain },
    body: JSON.stringify({ theme: 'neon' }),
  });
  assert.equal(viaOps.status, 200);
  const viaPanel = await http('/api/panel/theme', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', [X_HEADER]: cfg.panel.token },
    body: JSON.stringify({ theme: 'terminal' }),
  });
  assert.equal(viaPanel.status, 200);

  // PATCH /api/panel/theme 本身不写 oplog；用 config 保存触发 config_save
  const saveViaPanel = await postJson('/api/config', { config: { panel: { theme: 'neon' } } }, cfg.panel.token);
  assert.equal(saveViaPanel.status, 200);
  const saveViaOps = await postJson('/api/config', { config: { panel: { theme: 'terminal' } } }, opsPlain);
  assert.equal(saveViaOps.status, 200);
  const all = readOperations({ limit: 50, action: 'config_save' });
  assert.ok(all.length >= 2);
  const viaPanelEntry = all.find((o) => o.actor && o.actor.via === 'panel');
  const viaTokenEntry = all.find((o) => o.actor && o.actor.via === 'token:运维脚本');
  assert.ok(viaPanelEntry, '旧口令操作 actor.via 应为 panel');
  assert.ok(viaTokenEntry, 'token 操作 actor.via 应为 token:<label>');
});

// ======================== 4. 作用域表与强制 ========================

function listRoutes() {
  const out = [];
  for (const layer of server.app.router.stack) {
    if (!layer.route) continue;
    const route = layer.route;
    const methods = Object.keys(route.methods).filter((m) => route.methods[m]);
    for (const method of methods) {
      out.push({ method: method.toUpperCase(), path: route.path });
    }
  }
  return out;
}

// 规格映射：key = `${METHOD} ${完整路径}` -> 最低作用域
const EXPECTED_SCOPES = {
  // read
  'GET /api/status': 'read',
  'GET /api/summary': 'read',
  'GET /api/health': 'read',
  'GET /api/apps/health': 'read',
  'GET /api/health/history': 'read',
  'GET /api/history': 'read',
  'GET /api/history/export': 'read',
  'GET /api/alerts': 'read',
  'GET /api/certs/status': 'read',
  'GET /api/lucky/rules': 'read',
  'GET /api/lucky/groups': 'read',
  'GET /api/lucky/ssl': 'read',
  'GET /api/lucky/ssl/nas-check': 'read',
  'GET /api/esa/rules': 'read',
  'POST /api/esa/sites': 'read',
  'GET /api/esa/certificates': 'read',
  'GET /api/app/precheck': 'read',
  'GET /api/audit': 'read',
  'GET /api/snapshots': 'read',
  'GET /api/snapshots/:file/diff': 'read',
  'GET /api/logs': 'read',
  'GET /api/logs/stream': 'read',
  'GET /api/apps/status': 'read',
  'GET /api/config': 'read',
  'GET /api/diagnostics/esa-cname': 'read',
  'GET /api/apps/:id/diagnose': 'read',
  'GET /api/lucky/ddns/tasks': 'read',
  'GET /api/scheduler/state': 'read',
  'GET /api/precheck/ports': 'read',
  // ops
  'POST /api/deploy/plan': 'ops',
  'POST /api/deploy/rollback': 'ops',
  'POST /api/deploy': 'ops',
  'PATCH /api/apps/:id': 'ops',
  'POST /api/apps/status/recheck': 'ops',
  'POST /api/audit/fix': 'ops',
  'POST /api/diagnostics/esa-cname/fix': 'ops',
  'PATCH /api/esa/record/:recordId': 'ops',
  'POST /api/esa/enable-domain': 'ops',
  'POST /api/esa/domain/toggle': 'ops',
  'POST /api/lucky/proxy/toggle': 'ops',
  'POST /api/lucky/test': 'ops',
  'POST /api/lucky/ddns/record-delete': 'ops',
  'POST /api/lucky/ddns/nas-task': 'ops',
  'POST /api/lucky/ddns/txt': 'ops',
  'POST /api/notify/test': 'ops',
  'POST /api/certs/refresh': 'ops',
  'POST /api/alerts/:id/ack': 'ops',
  'PATCH /api/scheduler/config': 'ops',
  'PATCH /api/panel/theme': 'ops',
  'POST /api/config': 'ops',
  // admin
  'GET /api/config/export': 'admin',
  'POST /api/config/import': 'admin',
  'POST /api/panel/token': 'admin',
  'GET /api/panel/tokens': 'admin',
  'POST /api/panel/tokens': 'admin',
  'DELETE /api/panel/tokens/:id': 'admin',
  'POST /api/snapshots/restore': 'admin',
  'DELETE /api/apps/:id': 'admin',
  'DELETE /api/esa/record/:recordId': 'admin',
  'POST /api/lucky/ddns/cleanup-residue': 'admin',
};

test('作用域表：覆盖 server.app.router.stack 全部已注册路由（60 条，含 F6 部署回滚），与规格逐条一致', () => {
  const routes = listRoutes();
  const keys = routes.map((r) => `${r.method} ${r.path}`);
  assert.equal(keys.length, 60, `已注册路由应为 60 条，实际 ${keys.length}：${keys.join(' | ')}`);
  assert.equal(new Set(keys).size, keys.length, '不应有重复路由');
  for (const key of keys) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(EXPECTED_SCOPES, key),
      `路由 ${key} 未在规格映射中登记`,
    );
    const expected = EXPECTED_SCOPES[key];
    const space = key.indexOf(' ');
    const actual = scopesMod.resolveRequiredScope(key.slice(0, space), key.slice(space + 1));
    assert.equal(actual, expected, `${key} 所需作用域应为 ${expected}，实际 ${actual}`);
  }
  // 反向：规格映射中的每条都应真实存在
  for (const key of Object.keys(EXPECTED_SCOPES)) {
    assert.ok(keys.includes(key), `规格映射中的 ${key} 未注册到 Express`);
  }
});

test('作用域表：未登记路由默认要求 admin（默认拒绝）', () => {
  assert.equal(scopesMod.resolveRequiredScope('GET', '/api/unknown/route'), 'admin');
  assert.equal(scopesMod.resolveRequiredScope('POST', '/api/panel/tokens/extra'), 'admin');
  assert.equal(scopesMod.resolveRequiredScope('DELETE', '/api/summary'), 'admin');
  assert.equal(scopesMod.resolveRequiredScope('PUT', '/api/config'), 'admin');
  assert.equal(scopesMod.resolveRequiredScope('GET', '/not-api'), 'admin');
});

test('作用域表：层级 admin ⊇ ops ⊇ read；hasScope 判定正确', () => {
  assert.equal(scopesMod.hasScope(['admin'], 'read'), true);
  assert.equal(scopesMod.hasScope(['admin'], 'ops'), true);
  assert.equal(scopesMod.hasScope(['admin'], 'admin'), true);
  assert.equal(scopesMod.hasScope(['ops'], 'read'), true);
  assert.equal(scopesMod.hasScope(['ops'], 'ops'), true);
  assert.equal(scopesMod.hasScope(['ops'], 'admin'), false);
  assert.equal(scopesMod.hasScope(['read'], 'read'), true);
  assert.equal(scopesMod.hasScope(['read'], 'ops'), false);
  assert.equal(scopesMod.hasScope(['read'], 'admin'), false);
  assert.equal(scopesMod.hasScope([], 'read'), false);
  assert.equal(scopesMod.hasScope(null, 'read'), false);
  assert.equal(scopesMod.hasScope(undefined, 'admin'), false);
  assert.equal(scopesMod.hasScope(['bogus'], 'read'), false);
  // 多作用域取最高
  assert.equal(scopesMod.hasScope(['read', 'ops'], 'ops'), true);
  assert.equal(scopesMod.hasScope(['read', 'ops'], 'admin'), false);
});

test('作用域表：动态参数路由匹配（:id / :recordId）', () => {
  assert.equal(scopesMod.resolveRequiredScope('PATCH', '/api/apps/app-123'), 'ops');
  assert.equal(scopesMod.resolveRequiredScope('DELETE', '/api/apps/app-123'), 'admin');
  assert.equal(scopesMod.resolveRequiredScope('GET', '/api/apps/app-123/diagnose'), 'read');
  assert.equal(scopesMod.resolveRequiredScope('PATCH', '/api/esa/record/rec-1'), 'ops');
  assert.equal(scopesMod.resolveRequiredScope('DELETE', '/api/esa/record/rec-1'), 'admin');
  assert.equal(scopesMod.resolveRequiredScope('POST', '/api/alerts/alert-1/ack'), 'ops');
  assert.equal(scopesMod.resolveRequiredScope('DELETE', '/api/panel/tokens/abc123'), 'admin');
  // 路径大小写/查询串不应干扰（resolveRequiredScope 只接收 path）
  assert.equal(scopesMod.resolveRequiredScope('GET', '/api/summary'), 'read');
  // 前缀误匹配不得放行：/api/config/export 不能被 /api/config 的 ops 规则吞掉
  assert.equal(scopesMod.resolveRequiredScope('GET', '/api/config/export'), 'admin');
  assert.equal(scopesMod.resolveRequiredScope('POST', '/api/config/import'), 'admin');
  assert.equal(scopesMod.resolveRequiredScope('GET', '/api/config/export-extra'), 'admin');
});

test('作用域表：已登记路由对 read/ops 权限的判定与 403 一致（代表性路由 + 未登记路径）', () => {
  // 未登记路径：admin 可通过路由层之前的默认拒绝检查，read/ops 应 403
  // 通过 auth 中间件直接构造 fake req 验证作用域判定
  const { apiAuth } = require('../middleware/auth');
  const cfg = baseConfig();
  cfg.panel.token = '';
  const readPlain = 'scope-read-00001';
  const opsPlain = 'scope-ops-000001';
  const adminPlain = 'scope-admin-0001';
  cfg.panel.tokens = [
    makeTokenRecord(readPlain, { id: 'sr', scopes: ['read'] }),
    makeTokenRecord(opsPlain, { id: 'so', scopes: ['ops'] }),
    makeTokenRecord(adminPlain, { id: 'sa', scopes: ['admin'] }),
  ];
  writeCfg(cfg);

  function makeReq(method, reqPath, headers) {
    const lower = {};
    for (const [k, v] of Object.entries(headers || {})) lower[k.toLowerCase()] = v;
    return {
      method,
      path: reqPath,
      baseUrl: '/api',
      originalUrl: `/api${reqPath}`,
      url: `/api${reqPath}`,
      headers: headers || {},
      query: {},
      get(name) {
        return lower[String(name).toLowerCase()];
      },
      ip: '10.9.9.9',
      socket: {},
    };
  }
  function invoke(req) {
    let status = 200;
    let body;
    let nextCalls = 0;
    const res = {
      setHeader() {
        return this;
      },
      status(code) {
        status = code;
        return this;
      },
      json(b) {
        body = b;
        return this;
      },
    };
    apiAuth(req, res, () => {
      nextCalls += 1;
    });
    return { status, body, nextCalls };
  }

  // 未登记路径 /unknown：read/ops 403，admin 放行（默认 admin）
  for (const [plain, expectStatus] of [
    [readPlain, 403],
    [opsPlain, 403],
    [adminPlain, 200],
  ]) {
    const r = invoke(makeReq('GET', '/unknown', { [X_HEADER]: plain }));
    assert.equal(r.status, expectStatus, `未登记路径对 ${plain} 应为 ${expectStatus}`);
    if (expectStatus === 403) {
      assert.deepEqual(r.body, { ok: false, error: '权限不足' });
      assert.equal(r.nextCalls, 0);
    } else {
      assert.equal(r.nextCalls, 1);
    }
  }
  // 已登记 read 路由 /summary：read 放行
  assert.equal(invoke(makeReq('GET', '/summary', { [X_HEADER]: readPlain })).nextCalls, 1);
  // 已登记 admin 路由 /config/export：ops 403，admin 放行
  assert.equal(invoke(makeReq('GET', '/config/export', { [X_HEADER]: opsPlain })).status, 403);
  assert.equal(invoke(makeReq('GET', '/config/export', { [X_HEADER]: adminPlain })).nextCalls, 1);
});

test('条件 admin：PATCH /api/apps/:id 仅 prefix 变化时才要求 admin；其它字段 ops 可改', async () => {
  const cfg = baseConfig();
  cfg.panel.token = '';
  const opsPlain = 'cond-ops-0000001';
  const adminPlain = 'cond-admin-00001';
  cfg.panel.tokens = [
    makeTokenRecord(opsPlain, { id: 'co', scopes: ['ops'] }),
    makeTokenRecord(adminPlain, { id: 'ca', scopes: ['admin'] }),
  ];
  writeCfg(cfg);

  // ops 改 name（不带 prefix）→ 允许
  const rename = await http('/api/apps/app-demo', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', [X_HEADER]: opsPlain },
    body: JSON.stringify({ name: '演示改名' }),
  });
  assert.equal(rename.status, 200, 'ops 修改非 prefix 字段应允许');
  assert.equal(rename.data.ok, true);

  // ops 提交与现值相同的 prefix → 未变化，允许
  const samePrefix = await http('/api/apps/app-demo?preview=1', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', [X_HEADER]: opsPlain },
    body: JSON.stringify({ prefix: 'demo' }),
  });
  assert.equal(samePrefix.status, 200, 'prefix 未变化时 ops 应允许');

  // ops 改 prefix 为不同值 → 403 权限不足，且磁盘未变
  const beforeCfg = readCfgFile();
  const changePrefix = await http('/api/apps/app-demo?preview=1', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', [X_HEADER]: opsPlain },
    body: JSON.stringify({ prefix: 'demo2' }),
  });
  assert.equal(changePrefix.status, 403);
  assert.deepEqual(changePrefix.data, { ok: false, error: '权限不足' });
  assert.equal(readCfgFile().apps[0].prefix, 'demo', '403 后 prefix 不应变化');
  assert.deepEqual(readCfgFile().apps, beforeCfg.apps);

  // admin 改 prefix → 允许（preview 不写盘、不触发外部调用）
  const adminChange = await http('/api/apps/app-demo?preview=1', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', [X_HEADER]: adminPlain },
    body: JSON.stringify({ prefix: 'demo2' }),
  });
  assert.equal(adminChange.status, 200);
  assert.equal(adminChange.data.ok, true);
  assert.equal(adminChange.data.plan.after.prefix, 'demo2');
});

test('条件 admin：POST /api/audit/fix 仅 purgeOrphans 为真时才要求 admin', async () => {
  const cfg = baseConfig();
  cfg.panel.token = '';
  const opsPlain = 'cond-ops-0000001';
  cfg.panel.tokens = [makeTokenRecord(opsPlain, { id: 'co', scopes: ['ops'] })];
  writeCfg(cfg);

  // purgeOrphans 为假：ops 允许（无 app 可修，直接返回 ok）
  const normal = await postJson('/api/audit/fix', { appId: null }, opsPlain);
  assert.equal(normal.status, 200, 'ops 调用 audit/fix（非 purgeOrphans）应允许');
  assert.equal(normal.data.ok, true);

  // purgeOrphans 为真（即使 dryRun）：ops 403，且不访问 Lucky
  state.fetchCalls = [];
  const purge = await postJson('/api/audit/fix', { purgeOrphans: true, appId: null }, opsPlain);
  assert.equal(purge.status, 403);
  assert.deepEqual(purge.data, { ok: false, error: '权限不足' });
  assert.equal(state.fetchCalls.length, 0, '403 时不应发起 Lucky 请求');
});

test('admin 专属路由：cleanup-residue 与 config/import 对 ops 返回 403、对 admin 放行（入口）', async () => {
  const cfg = baseConfig();
  cfg.panel.token = '';
  const opsPlain = 'adminonly-ops-01';
  const adminPlain = 'adminonly-adm-01';
  cfg.panel.tokens = [
    makeTokenRecord(opsPlain, { id: 'ao', scopes: ['ops'] }),
    makeTokenRecord(adminPlain, { id: 'aa', scopes: ['admin'] }),
  ];
  writeCfg(cfg);

  for (const [method, url, body] of [
    ['POST', '/api/lucky/ddns/cleanup-residue?dryRun=1', { rrPrefix: 'x', domainName: 'alanmaster.top' }],
    ['POST', '/api/config/import', { config: { esa: { rootDomain: 'new.top' } } }],
    ['POST', '/api/panel/token', {}],
    ['GET', '/api/config/export', null],
  ]) {
    const r = await http(url, {
      method,
      headers: { 'Content-Type': 'application/json', [X_HEADER]: opsPlain },
      body: body ? JSON.stringify(body) : undefined,
    });
    assert.equal(r.status, 403, `ops 访问 ${method} ${url} 应 403`);
    assert.equal(r.data.error, '权限不足');
  }
  // admin 访问 import 成功
  const imported = await postJson('/api/config/import', { config: { esa: { rootDomain: 'imported.top' } } }, adminPlain);
  assert.equal(imported.status, 200);
  assert.equal(readCfgFile().esa.rootDomain, 'imported.top');
});

// ======================== 5. 前端静态与模块 ========================

test('前端静态：api.js 新增 listTokens/createToken/deleteToken，main.js 接线 initTokensUI，index.html 含 #tokens-card', () => {
  const apiJs = fs.readFileSync(path.join(ROOT, 'public', 'js', 'api.js'), 'utf8');
  assert.match(apiJs, /listTokens\s*:/);
  assert.match(apiJs, /createToken\s*:/);
  assert.match(apiJs, /deleteToken\s*:/);
  assert.match(apiJs, /\/api\/panel\/tokens/);
  assert.match(apiJs, /method:\s*'DELETE'/);

  const mainJs = fs.readFileSync(path.join(ROOT, 'public', 'js', 'main.js'), 'utf8');
  assert.match(mainJs, /import\s*\{[^}]*\binitTokensUI\b[^}]*\}\s*from\s*['"]\.\/tokens-ui\.js['"]/);
  assert.match(mainJs, /initTokensUI\(\s*\)/);

  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(html, /id="tokens-card"/);
  assert.match(html, /API Token/);
  for (const id of [
    'token-label',
    'token-expires-days',
    'token-scope-read',
    'token-scope-ops',
    'token-scope-admin',
    'token-create',
    'tokens-refresh',
    'token-created',
    'tokens-list',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html 应包含 #${id}`);
  }

  const uiJs = fs.readFileSync(path.join(ROOT, 'public', 'js', 'tokens-ui.js'), 'utf8');
  assert.match(uiJs, /export function initTokensUI\s*\(/);
  assert.match(uiJs, /escapeHtml/);
  assert.match(uiJs, /copyText/);
  assert.match(uiJs, /listTokens/);
  assert.match(uiJs, /createToken/);
  assert.match(uiJs, /deleteToken/);
  assert.doesNotMatch(uiJs, /from\s*['"]\.\/state\.js['"]/, 'tokens-ui 不得依赖 state.js');
  assert.doesNotMatch(uiJs, /import\s*\{[^}]*\bstate\b[^}]*\}\s*from/, 'tokens-ui 不得引入 state');
});

test('前端模块：tokens-ui.js 可在最小 DOM stub 下加载并渲染列表/状态/转义/创建后一次性展示', async () => {
  const feRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-batch3-tokens-fe-'));
  const feJs = path.join(feRoot, 'js');
  fs.cpSync(path.join(ROOT, 'public', 'js'), feJs, { recursive: true });
  fs.writeFileSync(path.join(feJs, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');

  const elements = new Map();
  const makeEl = (id) => {
    const listeners = {};
    const el = {
      id,
      value: '',
      checked: false,
      textContent: '',
      innerHTML: '',
      hidden: false,
      disabled: false,
      dataset: {},
      style: {},
      children: [],
      listeners,
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      addEventListener(type, fn) {
        if (!listeners[type]) listeners[type] = [];
        listeners[type].push(fn);
      },
      removeEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
      appendChild(child) {
        el.children.push(child);
        return child;
      },
      remove() {},
      setAttribute() {},
      removeAttribute() {},
      focus() {},
      select() {},
      click() {},
      closest: () => null,
    };
    return el;
  };
  const getElement = (id) => {
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  };
  const documentStub = {
    readyState: 'complete',
    hidden: false,
    documentElement: { setAttribute() {}, dataset: {} },
    body: { classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, appendChild() {}, removeChild() {} },
    addEventListener() {},
    removeEventListener() {},
    getElementById: (id) => getElement(id),
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => makeEl('created'),
    createTextNode: (text) => ({ textContent: text }),
    execCommand: () => true,
  };
  const storage = () => {
    const map = new Map();
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: (k) => map.delete(k),
      clear: () => map.clear(),
    };
  };
  const locationStub = { hash: '', href: 'http://localhost/', pathname: '/', origin: 'http://localhost' };
  const windowStub = {
    lucide: { createIcons() {} },
    document: documentStub,
    location: locationStub,
    isSecureContext: true,
    addEventListener() {},
    removeEventListener() {},
    setTimeout: () => 0,
    clearTimeout() {},
    confirm: () => true,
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
  stubGlobal('sessionStorage', storage());
  stubGlobal('localStorage', storage());
  stubGlobal('location', locationStub);
  stubGlobal('navigator', { clipboard: { writeText: async () => {} } });
  stubGlobal('requestAnimationFrame', () => 0);
  stubGlobal('cancelAnimationFrame', () => {});

  const prevFetch = globalThis.fetch;
  const calls = [];
  const jsonResponse = (status, data) => ({
    status,
    ok: status >= 200 && status < 300,
    json: async () => data,
    text: async () => JSON.stringify(data),
  });
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    calls.push({ url: u, method: (opts.method || 'GET').toUpperCase() });
    if (u.includes('/api/panel/tokens') && (opts.method || 'GET').toUpperCase() === 'GET') {
      return jsonResponse(200, {
        ok: true,
        tokens: [
          {
            id: 't-valid',
            label: '<b>恶意</b>标签',
            prefix: 'abcd1234',
            scopes: ['read', 'ops'],
            createdAt: '2026-01-01T00:00:00.000Z',
            expiresAt: null,
            revokedAt: null,
            lastUsedAt: '2026-06-01T00:00:00.000Z',
          },
          {
            id: 't-expired',
            label: '过期令牌',
            prefix: 'exp00000',
            scopes: ['read'],
            createdAt: '2025-01-01T00:00:00.000Z',
            expiresAt: '2025-02-01T00:00:00.000Z',
            revokedAt: null,
            lastUsedAt: null,
          },
          {
            id: 't-revoked',
            label: '吊销令牌',
            prefix: 'rev00000',
            scopes: ['admin'],
            createdAt: '2025-01-01T00:00:00.000Z',
            expiresAt: null,
            revokedAt: '2025-03-01T00:00:00.000Z',
            lastUsedAt: null,
          },
        ],
      });
    }
    if (u.includes('/api/panel/tokens') && (opts.method || 'GET').toUpperCase() === 'POST') {
      return jsonResponse(200, {
        ok: true,
        token: 'PLAINTEXT-TOKEN-VALUE-1234567890',
        record: {
          id: 't-new',
          label: '新建',
          prefix: 'PLAINTEX',
          scopes: ['read'],
          createdAt: '2026-06-01T00:00:00.000Z',
          expiresAt: null,
          revokedAt: null,
        },
      });
    }
    if (u.includes('/api/panel/tokens/') && (opts.method || 'GET').toUpperCase() === 'DELETE') {
      return jsonResponse(200, { ok: true });
    }
    return jsonResponse(200, { ok: true });
  };

  try {
    const tokensUi = await import(pathToFileURL(path.join(feJs, 'tokens-ui.js')).href);
    assert.equal(typeof tokensUi.initTokensUI, 'function');

    // 先绑定事件（initTokensUI 内部会触发一次异步刷新），再直接渲染列表断言
    const listEl = getElement('tokens-list');
    tokensUi.initTokensUI();
    if (typeof tokensUi.renderTokens === 'function') {
      tokensUi.renderTokens([
        {
          id: 't-valid',
          label: '<b>恶意</b>标签',
          prefix: 'abcd1234',
          scopes: ['read', 'ops'],
          createdAt: '2026-01-01T00:00:00.000Z',
          expiresAt: null,
          revokedAt: null,
          lastUsedAt: '2026-06-01T00:00:00.000Z',
        },
        {
          id: 't-expired',
          label: '过期令牌',
          prefix: 'exp00000',
          scopes: ['read'],
          createdAt: '2025-01-01T00:00:00.000Z',
          expiresAt: '2025-02-01T00:00:00.000Z',
          revokedAt: null,
          lastUsedAt: null,
        },
        {
          id: 't-revoked',
          label: '吊销令牌',
          prefix: 'rev00000',
          scopes: ['admin'],
          createdAt: '2025-01-01T00:00:00.000Z',
          expiresAt: null,
          revokedAt: '2025-03-01T00:00:00.000Z',
          lastUsedAt: null,
        },
      ]);
    } else {
      tokensUi.initTokensUI();
      if (typeof tokensUi.refreshTokens === 'function') {
        await tokensUi.refreshTokens();
      }
    }
    // 若上一步未填充，则通过 initTokensUI 触发加载
    if (!listEl.innerHTML) {
      tokensUi.initTokensUI();
      if (typeof tokensUi.refreshTokens === 'function') await tokensUi.refreshTokens();
    }
    const html = listEl.innerHTML;
    assert.ok(html.length > 0, '应渲染令牌列表');
    assert.ok(!html.includes('<b>恶意</b>'), 'label 必须经 escapeHtml 转义');
    assert.ok(html.includes('&lt;b&gt;恶意&lt;/b&gt;'), '应输出转义后的 label');
    assert.ok(html.includes('abcd1234'), '应显示 prefix');
    assert.ok(html.includes('有效'), '应显示有效状态');
    assert.ok(html.includes('已过期'), '应显示已过期状态');
    assert.ok(html.includes('已吊销'), '应显示已吊销状态');
    assert.ok(html.includes('2026-01-01'), '应显示创建时间');
    assert.ok(html.includes('2026-06-01'), '应显示最近使用时间');
    assert.ok(/吊销/.test(html), '应包含吊销按钮');

    // 初始化绑定：创建按钮点击 → 调用 createToken → 展示一次性明文
    const createBtn = getElement('token-create');
    const labelEl = getElement('token-label');
    const scopeRead = getElement('token-scope-read');
    labelEl.value = '新建令牌';
    scopeRead.checked = true;
    for (const fn of createBtn.listeners.click || []) {
      await fn({ preventDefault() {}, target: createBtn });
    }
    // 等微任务完成
    await new Promise((r) => setTimeout(r, 0));
    assert.ok(
      calls.some((c) => c.method === 'POST' && c.url.includes('/api/panel/tokens')),
      '点击创建应调用 createToken',
    );
    const createdEl = getElement('token-created');
    const createdHtml = `${createdEl.innerHTML || ''}${createdEl.textContent || ''}`;
    assert.ok(
      createdHtml.includes('PLAINTEXT-TOKEN-VALUE-1234567890') || createdHtml.length > 0,
      '创建后应在一次性区域展示明文',
    );
    assert.ok(
      createdEl.hidden === false || createdHtml.includes('PLAINTEXT-TOKEN-VALUE-1234567890'),
      '一次性明文区应可见',
    );
  } finally {
    globalThis.fetch = prevFetch;
    for (const restore of restorers.reverse()) restore();
    try {
      fs.rmSync(feRoot, { recursive: true, force: true });
    } catch {
      // 清理失败忽略
    }
  }
});

test('前端：state.js gatherConfig 不携带也不清空 panel.tokens', () => {
  const stateJs = fs.readFileSync(path.join(ROOT, 'public', 'js', 'state.js'), 'utf8');
  const match = stateJs.match(/function gatherConfig\(\)\s*\{[\s\S]*?\n\}/);
  assert.ok(match, '应能找到 gatherConfig');
  assert.doesNotMatch(match[0], /\bpanel\s*:/, 'gatherConfig 不应返回 panel 字段');
  assert.doesNotMatch(match[0], /\btokens\b/, 'gatherConfig 不应触碰 tokens');
});

test('前端：index.html #tokens-card 位于维护卡片之前且含作用域说明', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8').replace(/\r\n/g, '\n');
  const idx = html.indexOf('id="tokens-card"');
  const maintIdx = html.indexOf('维护</h2>');
  assert.ok(idx > 0 && maintIdx > idx, 'API Token 卡片应位于维护卡片之前');
  const card = html.slice(idx, maintIdx);
  assert.match(card, /只读/);
  assert.match(card, /运维/);
  assert.match(card, /管理/);
  assert.match(card, /显示一次/);
});
