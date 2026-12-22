// F12 feature-ux-6 应用模板/预设与单应用导入导出离线测试。
// 覆盖：
// 1) lib/templates：BUILTIN_PRESETS、normalizeTemplate、sanitizeAppExport、parseAppImport；
// 2) config：defaultConfig().appTemplates、mergeConfig 保留/规整/去重/截断、sanitizeConfig 保留；
// 3) HTTP：GET /api/apps/presets、模板增删、GET /api/apps/:id/export（含 404 与 webAuth note）、
//    POST /api/apps/import（新 id/不覆盖/prefix 冲突/host 冲突/deploy:false 不触网/deploy:true 走部署及失败不 500）、oplog；
// 4) 作用域：read token 可访问 presets/export，模板与导入写接口对 read 403、ops 放行；强口令请求头；
// 5) 前端：api.js 方法、apps.js 预设/导入/导出接线与 escapeHtml、index.html 元素、main.js 接线；动态模块测试。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；global.fetch mock
// （测试服务器自身请求用捕获的 realFetch，其余按 Lucky API / 探测目标返回）。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Module = require('module');
const { pathToFileURL } = require('url');

const ROOT = path.join(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-batch4-templates-'));
const CFG = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

const X_HEADER = 'X-Panel-Token';
const STRONG_TOKEN = 'test-admin-token-0123456789';

// ---- 共享 mock 状态（每个测试 beforeEach 重置） ----
const state = {
  rules: [],
  rulePuts: [],
  rulePosts: [],
  esaRecords: [],
  esaCerts: [],
  esaCreates: [],
  esaDeletes: [],
  tasks: [],
  taskDetailByKey: {},
  ddnsPuts: [],
  ssl: [],
  fetchCalls: [],
  failLucky: false,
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
  async createRecord(req) {
    state.esaCreates.push(req);
    const record = {
      recordId: `created-${state.esaCreates.length}`,
      recordName: req.recordName,
      recordType: req.type || 'CNAME',
      data: { value: req.data?.value || '' },
      recordCname: `${req.recordName}.a1.inittt.com`,
      proxied: true,
      hostPolicy: 'follow_origin_domain',
    };
    state.esaRecords.push(record);
    return { body: {} };
  }
  async updateRecord() {
    return { body: {} };
  }
  async deleteRecord(req) {
    state.esaDeletes.push(req.recordId);
    const idx = state.esaRecords.findIndex((r) => String(r.recordId) === String(req.recordId));
    if (idx >= 0) state.esaRecords.splice(idx, 1);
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
const {
  defaultConfig,
  mergeConfig,
  sanitizeConfig,
} = require('../lib/config');
const {
  BUILTIN_PRESETS,
  normalizeTemplate,
  sanitizeAppExport,
  parseAppImport,
} = require('../lib/templates');
const { buildLuckyProxy, clearLuckyTokenCache } = require('../lib/lucky');
const { GATEWAY_RULE_NAME, PROXY_KEY_PREFIX } = require('../lib/constants');
const { readOperations, clearOperations } = require('../lib/oplog');
const { _resetAuthRateLimit } = require('../middleware/auth');
const scopesMod = require('../middleware/scopes');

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
  state.fetchCalls.push({ url: String(url), method, api, host: u.host, body });
  if (state.failLucky && u.port === '16601') {
    return jsonResponse(200, { ret: -1, msg: '模拟 Lucky 失败' });
  }
  if (u.port !== '16601') {
    // 探测目标 / DoH 等返回 200
    return jsonResponse(200, {});
  }
  let payload = { ret: 0 };
  if (api === '/api/login') {
    payload = { ret: 0, token: 'fresh-token-batch2' };
  } else if (api === '/api/info') {
    payload = { ret: 0 };
  } else if (api === '/api/webservice/rules' && method === 'GET') {
    payload = { ret: 0, ruleList: state.rules };
  } else if (api === '/api/webservice/rules' && method === 'POST') {
    state.rulePosts.push(body);
    payload = { ret: 0, ruleKey: body?.RuleKey || 'created-rule-key' };
  } else if (/^\/api\/webservice\/rule\//.test(api) && method === 'PUT') {
    state.rulePuts.push(body);
    const key = decodeURIComponent(api.slice('/api/webservice/rule/'.length));
    const idx = state.rules.findIndex((r) => r.RuleKey === body?.RuleKey || r.RuleKey === key);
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
    if (state.taskDetailByKey[key]) state.taskDetailByKey[key].Records = body.Records;
    const task = state.tasks.find((t) => t.TaskKey === key);
    if (task) task.Records = body.Records;
    payload = { ret: 0 };
  } else if (api.startsWith('/api/ddns/manualSync/')) {
    payload = { ret: 0 };
  } else if (api === '/api/ssl' && method === 'GET') {
    payload = { ret: 0, list: state.ssl };
  }
  return jsonResponse(200, payload);
}

function baseConfig() {
  const cfg = defaultConfig();
  cfg.lucky.baseUrl = 'http://192.168.1.107:16601';
  cfg.lucky.pathPrefix = '';
  cfg.lucky.openToken = 'lucky-open-token-value';
  cfg.lucky.ddnsTasks = { ipv6: 'T_AAAA', esa: 'T_CNAME', other: '' };
  cfg.esa.accessKeyId = 'esa-ak-id';
  cfg.esa.accessKeySecret = 'esa-access-secret-value';
  cfg.esa.siteId = 123;
  cfg.esa.rootDomain = 'alanmaster.top';
  cfg.gateway.ruleKey = 'gw-rule-key';
  cfg.apps = [
    {
      id: 'app-alpha',
      name: 'Alpha',
      prefix: 'alpha',
      target: 'http://192.168.1.10:8080',
      group: '家庭',
      luckyEnabled: true,
      esaEnabled: true,
      webAuth: false,
      customDomain: '',
      pathPrefix: '',
      status: 'live',
      lastError: 'old-error',
      lastCheckedAt: '2026-01-01T00:00:00.000Z',
      cdnUrl: 'https://legacy-alpha.example.com',
      externalDomain: 'legacy-alpha.example.com',
      webAuthUsers: ['admin'],
      basicAuth: { enabled: true, users: [{ username: 'admin', password: 'secret' }] },
      secret: 'should-not-export',
    },
    {
      id: 'app-beta',
      name: 'Beta',
      prefix: 'beta',
      target: 'http://192.168.1.11:8080',
      group: '工具',
      luckyEnabled: true,
      esaEnabled: true,
      webAuth: false,
      customDomain: 'custom.alanmaster.top',
      pathPrefix: '/beta',
      status: 'live',
    },
  ];
  return cfg;
}

function writeCfg(cfg) {
  fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2), 'utf8');
}

function readCfgFile() {
  return JSON.parse(fs.readFileSync(CFG, 'utf8'));
}

function gatewayRule(proxies = []) {
  return {
    RuleKey: 'gw-rule-key',
    RuleName: GATEWAY_RULE_NAME,
    ListenPort: 8443,
    Network: 'tcp6',
    Enable: true,
    ProxyList: proxies,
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

function clearLiveChecks() {
  for (const st of server.liveCheckState.values()) {
    if (st && st.timer) clearTimeout(st.timer);
  }
  server.liveCheckState.clear();
}

const http = (url, opts = {}) =>
  realFetch(`${baseUrl}${url}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    body: opts.body && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body,
  }).then(async (r) => ({ status: r.status, data: await r.json() }));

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
    createdAt: '2026-01-01T00:00:00.000Z',
    expiresAt: null,
    revokedAt: null,
    prefix: String(plain).slice(0, 8),
  };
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
  clearLuckyTokenCache();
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
    // 清理临时目录失败不影响测试结果
  }
});

beforeEach(() => {
  clearLiveChecks();
  clearLuckyTokenCache();
  _resetAuthRateLimit();
  clearOperations();
  state.rules = [];
  state.rulePuts = [];
  state.rulePosts = [];
  state.esaRecords = [];
  state.esaCerts = [];
  state.esaCreates = [];
  state.esaDeletes = [];
  state.tasks = [];
  state.taskDetailByKey = {};
  state.ddnsPuts = [];
  state.ssl = [];
  state.fetchCalls = [];
  state.failLucky = false;
  writeCfg(baseConfig());
});

afterEach(() => {
  clearLiveChecks();
});

// ======================== 1. lib/templates.js ========================

test('BUILTIN_PRESETS：至少 4 条、字段合法且覆盖常规 Web / 面板自反代 / 影音 / 网页认证', () => {
  assert.ok(Array.isArray(BUILTIN_PRESETS));
  assert.ok(BUILTIN_PRESETS.length >= 4, `预设至少 4 条，实际 ${BUILTIN_PRESETS.length}`);
  const ids = new Set();
  for (const preset of BUILTIN_PRESETS) {
    assert.equal(typeof preset.id, 'string');
    assert.ok(preset.id.startsWith('builtin:'), `内置预设 id 应以 builtin: 开头：${preset.id}`);
    assert.equal(ids.has(preset.id), false, `内置预设 id 不得重复：${preset.id}`);
    ids.add(preset.id);
    assert.equal(typeof preset.name, 'string');
    assert.ok(preset.name.trim().length > 0 && preset.name.length <= 60);
    assert.equal(typeof preset.group, 'string');
    assert.equal(typeof preset.luckyEnabled, 'boolean');
    assert.equal(typeof preset.esaEnabled, 'boolean');
    assert.equal(typeof preset.webAuth, 'boolean');
    if (preset.pathPrefix !== undefined) {
      assert.match(preset.pathPrefix, /^\/[A-Za-z0-9._~-]+$/);
    }
    if (preset.targetHint !== undefined) {
      assert.equal(typeof preset.targetHint, 'string');
      assert.ok(preset.targetHint.length <= 120);
    }
  }
  assert.ok(
    BUILTIN_PRESETS.some(
      (p) => p.luckyEnabled === true && p.esaEnabled === true && p.webAuth === false && p.group === '',
    ),
    '应包含常规 Web 预设（lucky/esa 开、webAuth 关、无分组）',
  );
  assert.ok(
    BUILTIN_PRESETS.some((p) => p.group === '工具' && p.targetHint === 'http://127.0.0.1:8787'),
    '应包含面板自反代预设（group=工具，targetHint=http://127.0.0.1:8787）',
  );
  assert.ok(
    BUILTIN_PRESETS.some((p) => p.group === '影音'),
    '应包含 WebSocket/流媒体预设（group=影音）',
  );
  assert.ok(
    BUILTIN_PRESETS.some((p) => p.webAuth === true),
    '应包含带网页认证预设（webAuth=true）',
  );
});

test('normalizeTemplate：白名单、trim、布尔严格化、默认值、id 生成与校验错误', () => {
  const tpl = normalizeTemplate({
    name: '  我的模板  ',
    group: '  工具  ',
    esaEnabled: true,
    pathPrefix: '/git/',
    targetHint: '  http://127.0.0.1:9000  ',
    extra: 'drop-me',
    secret: 'nope',
  });
  assert.match(tpl.id, /^[0-9a-f]{12}$/, '缺省 id 应为 6 字节 hex');
  assert.equal(tpl.name, '我的模板');
  assert.equal(tpl.group, '工具');
  assert.equal(tpl.luckyEnabled, true, 'luckyEnabled 缺省为 true');
  assert.equal(tpl.esaEnabled, true);
  assert.equal(tpl.webAuth, false, 'webAuth 缺省为 false');
  assert.equal(tpl.pathPrefix, '/git');
  assert.equal(tpl.targetHint, 'http://127.0.0.1:9000');
  assert.equal(tpl.extra, undefined, '白名单外字段应丢弃');
  assert.equal(tpl.secret, undefined, '白名单外字段应丢弃');
  assert.deepEqual(
    Object.keys(tpl).sort(),
    ['group', 'id', 'luckyEnabled', 'name', 'pathPrefix', 'targetHint', 'webAuth', 'esaEnabled', 'customDomain'].sort(),
  );

  const defaults = normalizeTemplate({ name: 'minimal' });
  assert.equal(defaults.luckyEnabled, true);
  assert.equal(defaults.esaEnabled, false);
  assert.equal(defaults.webAuth, false);
  assert.equal(defaults.group, '');
  assert.equal(defaults.pathPrefix, '', '缺省路径前缀为空串');
  assert.equal(defaults.targetHint, '', '缺省 targetHint 为空串');

  const strict = normalizeTemplate({
    id: 'custom-1',
    name: 'strict',
    luckyEnabled: 'true',
    esaEnabled: 1,
    webAuth: 'yes',
    pathPrefix: '/',
  });
  assert.equal(strict.id, 'custom-1', '显式 id 保留');
  assert.equal(strict.luckyEnabled, false, '仅字面 true 才视为开启');
  assert.equal(strict.esaEnabled, false);
  assert.equal(strict.webAuth, false);
  assert.equal(strict.pathPrefix, '', '根路径前缀视作空串');

  assert.throws(
    () => normalizeTemplate({ name: '   ' }),
    (err) => err.status === 400 && /名称/.test(err.message),
  );
  assert.throws(
    () => normalizeTemplate({ name: 'x'.repeat(61) }),
    (err) => err.status === 400 && /60/.test(err.message),
  );
  assert.throws(
    () => normalizeTemplate({ name: 'ok', targetHint: 'h'.repeat(121) }),
    (err) => err.status === 400 && /120/.test(err.message),
  );
  assert.throws(
    () => normalizeTemplate({ name: 'ok', pathPrefix: 'bad' }),
    (err) => err.status === 400 && /路径前缀/.test(err.message),
  );
  assert.throws(
    () => normalizeTemplate({ name: 'ok', pathPrefix: '/a/b' }),
    (err) => err.status === 400 && /路径前缀/.test(err.message),
  );
  assert.throws(() => normalizeTemplate(null), (err) => err.status === 400);
  assert.throws(() => normalizeTemplate([]), (err) => err.status === 400);
});

test('sanitizeAppExport：纯白名单，不含 id/status/lastError/凭据，自定义域名/路径前缀仅在有值时附加', () => {
  const rawApp = {
    id: 'app-alpha',
    name: 'Alpha',
    prefix: 'alpha',
    target: 'http://192.168.1.10:8080',
    group: '家庭',
    luckyEnabled: true,
    esaEnabled: false,
    webAuth: true,
    customDomain: '',
    pathPrefix: '',
    status: 'failed',
    lastError: 'boom',
    lastCheckedAt: '2026-01-01T00:00:00.000Z',
    cdnUrl: 'https://alpha.cdn.alanmaster.top',
    externalDomain: 'legacy.example.com',
    originDomain: 'legacy.nas.example.com',
    webAuthUsers: [{ username: 'u', password: 'cred-pw-unique' }],
    basicAuth: { enabled: true, users: [{ username: 'u', password: 'cred-pw-unique' }] },
    secret: 'token-value',
    unknownField: 'drop',
  };
  const exported = sanitizeAppExport(rawApp);
  assert.equal(exported.schema, 'edgelink-app/v1');
  assert.equal(exported.name, 'Alpha');
  assert.equal(exported.prefix, 'alpha');
  assert.equal(exported.target, 'http://192.168.1.10:8080');
  assert.equal(exported.group, '家庭');
  assert.equal(exported.luckyEnabled, true);
  assert.equal(exported.esaEnabled, false);
  assert.equal(exported.webAuth, true);
  assert.equal('customDomain' in exported, false, '空 customDomain 不应导出');
  assert.equal('pathPrefix' in exported, false, '空 pathPrefix 不应导出');
  assert.deepEqual(
    Object.keys(exported).sort(),
    ['schema', 'name', 'prefix', 'target', 'group', 'luckyEnabled', 'esaEnabled', 'webAuth'].sort(),
  );
  const text = JSON.stringify(exported);
  for (const forbidden of ['app-alpha', 'failed', 'boom', 'lastCheckedAt', 'cdnUrl', 'legacy.example.com', 'webAuthUsers', 'basicAuth', 'secret', 'unknownField', 'cred-pw-unique']) {
    assert.equal(text.includes(forbidden), false, `导出对象不应包含 ${forbidden}`);
  }

  const full = sanitizeAppExport({
    ...rawApp,
    customDomain: 'git.alanmaster.top',
    pathPrefix: '/git',
  });
  assert.equal(full.customDomain, 'git.alanmaster.top');
  assert.equal(full.pathPrefix, '/git');
  assert.equal(full.schema, 'edgelink-app/v1');
  assert.equal(JSON.stringify(full).includes('webAuthUsers'), false);
});

test('parseAppImport：schema 校验 400、白名单与未知字段 warnings、支持直接对象与 { app } 包装', () => {
  const input = {
    schema: 'edgelink-app/v1',
    name: '博客',
    prefix: 'blog',
    target: 'http://192.168.1.5:8080',
    group: '家庭',
    luckyEnabled: true,
    esaEnabled: false,
    webAuth: false,
    customDomain: 'blog.alanmaster.top',
    pathPrefix: '/blog',
    id: 'should-ignore',
    status: 'live',
    lastError: 'x',
    secret: 's',
  };
  const parsed = parseAppImport(input);
  assert.equal(parsed.raw.schema, undefined, 'raw 仅保留应用字段，不含协议标记 schema');
  assert.equal(parsed.raw.name, '博客');
  assert.equal(parsed.raw.prefix, 'blog');
  assert.equal(parsed.raw.target, 'http://192.168.1.5:8080');
  assert.equal(parsed.raw.customDomain, 'blog.alanmaster.top');
  assert.equal(parsed.raw.pathPrefix, '/blog');
  assert.equal(parsed.raw.id, undefined, 'id 不属于导出白名单');
  assert.equal(parsed.raw.status, undefined);
  assert.equal(parsed.raw.secret, undefined);
  assert.deepEqual([...parsed.warnings].sort(), ['id', 'lastError', 'secret', 'status'].sort());

  const wrapped = parseAppImport({
    app: {
      schema: 'edgelink-app/v1',
      name: 'Git',
      prefix: 'git',
      target: 'http://192.168.1.6:3000',
      evil: 'x',
    },
  });
  assert.equal(wrapped.raw.prefix, 'git');
  assert.ok(wrapped.warnings.includes('evil'));

  for (const bad of [
    null,
    [],
    'string',
    {},
    { app: null },
    { app: {} },
    { schema: 'edgelink-app/v2', name: 'x', prefix: 'x', target: 'http://x' },
    { app: { schema: 'other', name: 'x', prefix: 'x', target: 'http://x' } },
  ]) {
    assert.throws(
      () => parseAppImport(bad),
      (err) => err.status === 400 && /不支持的导入格式/.test(err.message),
      `非法导入应抛 400：${JSON.stringify(bad)}`,
    );
  }
});

// ======================== 2. 配置模型 ========================

test('config：defaultConfig().appTemplates 为空数组；mergeConfig 缺省保留/规整去重/丢弃非法/截断 50；sanitizeConfig 保留', () => {
  assert.deepEqual(defaultConfig().appTemplates, []);

  const existing = defaultConfig();
  existing.appTemplates = [
    { id: 'keep-1', name: '保留模板', group: '工具', luckyEnabled: true, esaEnabled: false, webAuth: false },
  ];
  const kept = mergeConfig(existing, { esa: { rootDomain: 'keep.top' } });
  assert.equal(kept.appTemplates.length, 1);
  assert.equal(kept.appTemplates[0].id, 'keep-1');
  assert.equal(kept.appTemplates[0].name, '保留模板');

  const merged = mergeConfig(existing, {
    appTemplates: [
      { id: 't1', name: '  模板 A  ', group: ' 工具 ', luckyEnabled: false, esaEnabled: true, webAuth: true, evil: 'drop' },
      { id: 't1', name: '重复 id 应丢弃' },
      { name: '' },
      { name: '坏前缀', pathPrefix: '/a/b' },
      { id: 't2', name: '模板 B', targetHint: '  http://127.0.0.1:8787 ' },
      null,
      'not-object',
    ],
  });
  assert.equal(merged.appTemplates.length, 2, '仅保留 t1、t2');
  const t1 = merged.appTemplates.find((t) => t.id === 't1');
  assert.equal(t1.name, '模板 A');
  assert.equal(t1.group, '工具');
  assert.equal(t1.luckyEnabled, false);
  assert.equal(t1.esaEnabled, true);
  assert.equal(t1.webAuth, true);
  assert.equal(t1.evil, undefined, '白名单外字段丢弃');
  const t2 = merged.appTemplates.find((t) => t.id === 't2');
  assert.equal(t2.name, '模板 B');
  assert.equal(t2.luckyEnabled, true, '缺省 luckyEnabled=true');
  assert.equal(t2.esaEnabled, false);
  assert.equal(t2.targetHint, 'http://127.0.0.1:8787');

  const many = Array.from({ length: 55 }, (_, i) => ({ id: `id-${i}`, name: `模板 ${i}` }));
  const truncated = mergeConfig(defaultConfig(), { appTemplates: many });
  assert.equal(truncated.appTemplates.length, 50, '超过 50 条应截断');
  assert.equal(truncated.appTemplates[0].id, 'id-0');
  assert.equal(truncated.appTemplates[49].id, 'id-49');

  const cfgWithTpl = baseConfig();
  cfgWithTpl.appTemplates = [
    { id: 't1', name: '模板 A', group: '', luckyEnabled: true, esaEnabled: false, webAuth: false },
  ];
  const sanitized = sanitizeConfig(cfgWithTpl);
  assert.deepEqual(sanitized.appTemplates, cfgWithTpl.appTemplates, 'appTemplates 原样保留');
  assert.equal(JSON.stringify(sanitized.appTemplates).includes('MASK'), false);
});

// ======================== 3. HTTP 接口 ========================

test('GET /api/apps/presets：返回内置预设与配置中的自定义模板', async () => {
  const cfg = baseConfig();
  cfg.appTemplates = [
    { id: 'custom-1', name: '我的模板', group: '测试', luckyEnabled: true, esaEnabled: false, webAuth: false },
  ];
  writeCfg(cfg);
  const r = await http('/api/apps/presets');
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.deepEqual(r.data.builtin, BUILTIN_PRESETS);
  assert.equal(Array.isArray(r.data.custom), true);
  assert.equal(r.data.custom.length, 1);
  assert.equal(r.data.custom[0].id, 'custom-1');
  assert.equal(r.data.custom[0].name, '我的模板');
});

test('POST /api/apps/templates 与 DELETE：生成新 id、写入 config、oplog 记录、校验与 404', async () => {
  const cfg = baseConfig();
  writeCfg(cfg);
  const create = await http('/api/apps/templates', {
    method: 'POST',
    body: {
      id: 'forged-id',
      name: '  流媒体模板  ',
      group: ' 影音 ',
      luckyEnabled: true,
      esaEnabled: true,
      webAuth: false,
      targetHint: ' http://192.168.1.88:8096 ',
      pathPrefix: '/media/',
    },
  });
  assert.equal(create.status, 200);
  assert.equal(create.data.ok, true);
  const template = create.data.template;
  assert.notEqual(template.id, 'forged-id', '应由 normalizeTemplate 生成新 id');
  assert.match(template.id, /^[0-9a-f]{12}$/);
  assert.equal(template.name, '流媒体模板');
  assert.equal(template.group, '影音');
  assert.equal(template.targetHint, 'http://192.168.1.88:8096');
  assert.equal(template.pathPrefix, '/media');
  assert.equal(create.data.templates.length, 1);
  assert.equal(readCfgFile().appTemplates.length, 1);
  assert.equal(readCfgFile().appTemplates[0].id, template.id);
  let ops = readOperations({ limit: 20, action: 'template_save' });
  assert.equal(ops.length, 1, '应写入 template_save oplog');
  assert.equal(ops[0].status, 'ok');
  assert.equal(ops[0].target, template.id);

  // 第二个模板
  const second = await http('/api/apps/templates', {
    method: 'POST',
    body: { name: '第二个', esaEnabled: true },
  });
  assert.equal(second.status, 200);
  assert.equal(second.data.templates.length, 2);
  assert.equal(readCfgFile().appTemplates.length, 2);

  // 校验失败 400，不写入
  for (const body of [{}, { name: '   ' }, { name: 'x'.repeat(61) }, { name: 'ok', pathPrefix: '/bad/path' }]) {
    const bad = await http('/api/apps/templates', { method: 'POST', body });
    assert.equal(bad.status, 400, `非法模板应 400：${JSON.stringify(body)}`);
    assert.equal(bad.data.ok, false);
  }
  assert.equal(readCfgFile().appTemplates.length, 2, '非法模板不得写入 config');

  // 删除
  const del = await http(`/api/apps/templates/${encodeURIComponent(template.id)}`, { method: 'DELETE' });
  assert.equal(del.status, 200);
  assert.equal(del.data.ok, true);
  assert.equal(del.data.templates.length, 1);
  assert.equal(del.data.templates[0].name, '第二个');
  assert.equal(readCfgFile().appTemplates.length, 1);
  ops = readOperations({ limit: 20, action: 'template_delete' });
  assert.equal(ops.length, 1, '应写入 template_delete oplog');
  assert.equal(ops[0].target, template.id);

  const missing = await http('/api/apps/templates/no-such-template', { method: 'DELETE' });
  assert.equal(missing.status, 404);
  assert.equal(missing.data.ok, false);
});

test('GET /api/apps/:id/export：纯白名单、404、webAuth note 不影响导出对象', async () => {
  const cfg = baseConfig();
  writeCfg(cfg);

  // 常规应用：无 customDomain/pathPrefix
  const alpha = await http('/api/apps/app-alpha/export');
  assert.equal(alpha.status, 200);
  assert.equal(alpha.data.ok, true);
  assert.equal(alpha.data.note, undefined, 'webAuth=false 不应附带 note');
  const alphaExport = alpha.data.export;
  assert.deepEqual(
    Object.keys(alphaExport).sort(),
    ['schema', 'name', 'prefix', 'target', 'group', 'luckyEnabled', 'esaEnabled', 'webAuth'].sort(),
  );
  assert.equal(alphaExport.schema, 'edgelink-app/v1');
  assert.equal(alphaExport.name, 'Alpha');
  assert.equal(alphaExport.prefix, 'alpha');
  assert.equal(alphaExport.luckyEnabled, true);
  assert.equal(alphaExport.esaEnabled, true);
  assert.equal(alphaExport.webAuth, false);
  const alphaText = JSON.stringify(alpha.data);
  for (const forbidden of ['app-alpha', 'old-error', 'legacy-alpha.example.com', 'webAuthUsers', 'secret', 'status', 'cdnUrl']) {
    assert.equal(alphaText.includes(forbidden), false, `响应不应泄露 ${forbidden}`);
  }

  // 带 customDomain/pathPrefix
  const beta = await http('/api/apps/app-beta/export');
  assert.equal(beta.status, 200);
  assert.equal(beta.data.export.customDomain, 'custom.alanmaster.top');
  assert.equal(beta.data.export.pathPrefix, '/beta');
  assert.equal(beta.data.export.id, undefined);

  // webAuth=true：顶层 note 提示，不污染 export
  cfg.apps[0].webAuth = true;
  writeCfg(cfg);
  const auth = await http('/api/apps/app-alpha/export');
  assert.equal(auth.status, 200);
  assert.equal(auth.data.ok, true);
  assert.equal(typeof auth.data.note, 'string');
  assert.match(auth.data.note, /目标面板需自备认证用户/);
  assert.equal(auth.data.export.schema, 'edgelink-app/v1');
  assert.equal('note' in auth.data.export, false, 'note 不得放进导出对象');
  assert.equal('webAuthUsers' in auth.data.export, false);

  // 不存在应用 404
  const missing = await http('/api/apps/not-exist/export');
  assert.equal(missing.status, 404);
  assert.equal(missing.data.ok, false);
  assert.match(String(missing.data.error), /应用|找不到/);
});

test('POST /api/apps/import：新 id 生成、不覆盖已有、未知字段 warnings、deploy:false 不触网、oplog 记录', async () => {
  const cfg = baseConfig();
  writeCfg(cfg);
  const beforeCfg = readCfgFile();
  const payload = {
    app: {
      schema: 'edgelink-app/v1',
      name: 'Gamma 应用',
      prefix: 'gamma',
      target: 'http://192.168.1.30:9000',
      group: '新组',
      luckyEnabled: false,
      esaEnabled: false,
      webAuth: false,
      id: 'app-alpha',
      status: 'live',
      lastError: 'injected',
      secret: 'should-not-store',
    },
    deploy: false,
  };
  const r = await http('/api/apps/import', { method: 'POST', body: payload });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.ok(r.data.app, '应返回新应用');
  assert.notEqual(r.data.app.id, 'app-alpha', '不得使用入参 id 覆盖已有应用');
  assert.match(r.data.app.id, /^[0-9a-f]{12}$/);
  assert.equal(r.data.app.prefix, 'gamma');
  assert.equal(r.data.app.name, 'Gamma 应用');
  assert.equal(r.data.app.target, 'http://192.168.1.30:9000');
  assert.equal(r.data.app.status, 'pending');
  assert.equal(r.data.app.secret, undefined);
  assert.equal(r.data.app.lastError, undefined);
  assert.ok(Array.isArray(r.data.warnings));
  for (const field of ['id', 'status', 'lastError', 'secret']) {
    assert.ok(r.data.warnings.includes(field), `warnings 应列出未知字段 ${field}：${JSON.stringify(r.data.warnings)}`);
  }
  assert.equal(r.data.logs, undefined, 'deploy:false 不应返回部署 logs');
  assert.equal(r.data.config.apps.length, 3, '返回的 config 应包含新应用');
  assert.equal(r.data.config.apps.filter((a) => a.prefix === 'gamma').length, 1);

  const disk = readCfgFile();
  assert.equal(disk.apps.length, 3);
  assert.deepEqual(disk.apps[0], beforeCfg.apps[0], '不得修改/覆盖已有应用 alpha');
  assert.deepEqual(disk.apps[1], beforeCfg.apps[1], '不得修改/覆盖已有应用 beta');
  assert.equal(disk.apps[2].id, r.data.app.id);
  assert.equal(disk.apps[2].secret, undefined);
  assert.equal(state.fetchCalls.length, 0, 'deploy:false 不应发起任何外部请求');

  const ops = readOperations({ limit: 20, action: 'app_import' });
  assert.equal(ops.length, 1, '应写入 app_import oplog');
  assert.equal(ops[0].status, 'ok');
  assert.equal(ops[0].target.appId, r.data.app.id);

  // 直接传导出对象（非包装）也应支持
  const direct = await http('/api/apps/import', {
    method: 'POST',
    body: {
      schema: 'edgelink-app/v1',
      name: 'Delta',
      prefix: 'delta',
      target: 'http://192.168.1.31:9001',
      luckyEnabled: false,
      esaEnabled: false,
    },
  });
  assert.equal(direct.status, 200);
  assert.equal(direct.data.app.prefix, 'delta');
  assert.match(direct.data.app.id, /^[0-9a-f]{12}$/);
  assert.equal(readCfgFile().apps.length, 4);
});

test('POST /api/apps/import：schema 非法/缺 target 400；prefix 冲突 400；host 冲突 400；不写入 config', async () => {
  const cfg = baseConfig();
  writeCfg(cfg);
  const beforeApps = JSON.stringify(readCfgFile().apps);

  const badSchema = await http('/api/apps/import', {
    method: 'POST',
    body: { app: { schema: 'wrong', name: 'X', prefix: 'x', target: 'http://192.168.1.40:8080' } },
  });
  assert.equal(badSchema.status, 400);
  assert.equal(badSchema.data.ok, false);
  assert.match(String(badSchema.data.error), /不支持的导入格式/);

  const missingTarget = await http('/api/apps/import', {
    method: 'POST',
    body: { app: { schema: 'edgelink-app/v1', name: 'X', prefix: 'x' } },
  });
  assert.equal(missingTarget.status, 400);
  assert.equal(missingTarget.data.ok, false);

  // prefix 冲突（与现有 alpha 相同）
  const prefixConflict = await http('/api/apps/import', {
    method: 'POST',
    body: {
      app: {
        schema: 'edgelink-app/v1',
        name: '重复前缀',
        prefix: 'alpha',
        target: 'http://192.168.1.41:8080',
        luckyEnabled: false,
        esaEnabled: false,
      },
    },
  });
  assert.equal(prefixConflict.status, 400);
  assert.equal(prefixConflict.data.ok, false);
  assert.match(String(prefixConflict.data.error), /已存在|冲突/);
  assert.match(String(prefixConflict.data.error), /alpha/);

  // host 冲突（customDomain 与现有 beta 的 customDomain 相同）
  const hostConflict = await http('/api/apps/import', {
    method: 'POST',
    body: {
      app: {
        schema: 'edgelink-app/v1',
        name: '域名冲突',
        prefix: 'epsilon',
        target: 'http://192.168.1.42:8080',
        customDomain: 'custom.alanmaster.top',
        luckyEnabled: false,
        esaEnabled: false,
      },
    },
  });
  assert.equal(hostConflict.status, 400);
  assert.equal(hostConflict.data.ok, false);
  assert.match(String(hostConflict.data.error), /已存在|冲突/);
  assert.match(String(hostConflict.data.error), /custom\.alanmaster\.top/);

  // 非法自定义域名（泛域名/格式）也应 400
  const wildcard = await http('/api/apps/import', {
    method: 'POST',
    body: {
      app: {
        schema: 'edgelink-app/v1',
        name: '泛域名',
        prefix: 'zeta',
        target: 'http://192.168.1.43:8080',
        customDomain: '*.alanmaster.top',
      },
    },
  });
  assert.equal(wildcard.status, 400);
  assert.equal(wildcard.data.ok, false);

  assert.equal(JSON.stringify(readCfgFile().apps), beforeApps, '失败导入不得修改 config.apps');
});

test('POST /api/apps/import deploy:true：调用 deployFn 走 mock Lucky/ESA 并返回 logs，失败不 500', async () => {
  const cfg = baseConfig();
  writeCfg(cfg);
  state.rules = [gatewayRule([])];
  state.tasks = [
    { TaskKey: 'T_CNAME', DNS: { Name: 'alidns' }, Records: [] },
    { TaskKey: 'T_AAAA', DNS: { Name: 'alidns' }, Records: [] },
  ];
  state.taskDetailByKey = {
    T_CNAME: { TaskKey: 'T_CNAME', Records: [] },
    T_AAAA: { TaskKey: 'T_AAAA', Records: [] },
  };
  state.esaCerts = [
    {
      id: 'cert-gamma',
      name: 'wildcard-cdn',
      commonName: '*.cdn.alanmaster.top',
      sans: ['*.cdn.alanmaster.top'],
      notAfter: new Date(Date.now() + 60 * 86400000).toISOString(),
      status: 'issued',
    },
  ];

  const r = await http('/api/apps/import', {
    method: 'POST',
    body: {
      app: {
        schema: 'edgelink-app/v1',
        name: 'Gamma',
        prefix: 'gamma',
        target: 'http://192.168.1.30:9000',
        group: '工具',
        luckyEnabled: true,
        esaEnabled: true,
        webAuth: false,
      },
      deploy: true,
    },
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true, '部署失败前导入仍应 ok');
  assert.equal(r.data.status, 'ok', `部署应成功，实际 logs：${JSON.stringify(r.data.logs)}`);
  assert.ok(Array.isArray(r.data.logs) && r.data.logs.length > 0, '应返回部署 logs');
  assert.equal(r.data.logs.some((l) => l.status === 'error'), false, `不应有错误步骤：${JSON.stringify(r.data.logs)}`);
  assert.ok(r.data.logs.some((l) => /Lucky/.test(String(l.step)) && l.status === 'ok'), '应包含 Lucky 同步步骤');
  assert.ok(r.data.logs.some((l) => /ESA/.test(String(l.step)) && l.status === 'ok'), '应包含 ESA 同步步骤');
  assert.ok(state.rulePuts.length > 0 || state.rulePosts.length > 0, '应调用 Lucky 写入规则');
  assert.ok(state.esaCreates.length > 0, '应调用 ESA 创建加速域名');
  assert.equal(readCfgFile().apps.some((a) => a.prefix === 'gamma'), true);
  const diskApp = readCfgFile().apps.find((a) => a.prefix === 'gamma');
  assert.equal(diskApp.id, r.data.app.id);
  const ops = readOperations({ limit: 20, action: 'app_import' });
  assert.equal(ops.length, 1);
  assert.equal(ops[0].status, 'ok');

  // 失败场景：ESA 配置不完整时 deployFn 抛错，不应 500，而应保留配置并返回 error logs
  clearLiveChecks();
  const failCfg = readCfgFile();
  failCfg.esa.siteId = '';
  writeCfg(failCfg);
  const failRes = await http('/api/apps/import', {
    method: 'POST',
    body: {
      app: {
        schema: 'edgelink-app/v1',
        name: 'Eps',
        prefix: 'eps',
        target: 'http://192.168.1.32:9002',
        luckyEnabled: true,
        esaEnabled: true,
      },
      deploy: true,
    },
  });
  assert.equal(failRes.status, 200, '部署失败不应返回 500');
  assert.equal(failRes.data.ok, true, '应用已导入，ok 仍为 true');
  assert.equal(failRes.data.status, 'failed');
  assert.ok(Array.isArray(failRes.data.logs));
  assert.ok(failRes.data.logs.some((l) => l.status === 'error'), '应记录部署错误步骤');
  assert.equal(readCfgFile().apps.some((a) => a.prefix === 'eps'), true, '即使部署失败，应用配置应已保存');
});

// ======================== 4. 作用域与鉴权 ========================

test('作用域表：presets/export 为 read；templates/import 为 ops；静态匹配正确', () => {
  assert.equal(scopesMod.resolveRequiredScope('GET', '/api/apps/presets'), 'read');
  assert.equal(scopesMod.resolveRequiredScope('GET', '/api/apps/app-123/export'), 'read');
  assert.equal(scopesMod.resolveRequiredScope('POST', '/api/apps/templates'), 'ops');
  assert.equal(scopesMod.resolveRequiredScope('DELETE', '/api/apps/templates/tpl-123'), 'ops');
  assert.equal(scopesMod.resolveRequiredScope('POST', '/api/apps/import'), 'ops');
  // 既有规则不被破坏
  assert.equal(scopesMod.resolveRequiredScope('GET', '/api/apps/app-123/diagnose'), 'read');
  assert.equal(scopesMod.resolveRequiredScope('DELETE', '/api/apps/app-123'), 'admin');
  assert.equal(scopesMod.resolveRequiredScope('PATCH', '/api/apps/app-123'), 'ops');
});

test('鉴权：read token 可读 presets/export，写模板与导入 403；ops token 可写；强口令请求头可管理', async () => {
  const cfg = baseConfig();
  cfg.panel.token = STRONG_TOKEN;
  const readPlain = 'batch4-read-token-01';
  const opsPlain = 'batch4-ops-token-001';
  cfg.panel.tokens = [
    makeTokenRecord(readPlain, { id: 'r1', label: '只读', scopes: ['read'] }),
    makeTokenRecord(opsPlain, { id: 'o1', label: '运维', scopes: ['ops'] }),
  ];
  writeCfg(cfg);
  _resetAuthRateLimit();

  // 无凭据 401
  const noAuth = await http('/api/apps/presets');
  assert.equal(noAuth.status, 401);

  // 强口令通过 X 请求头
  const panelPresets = await http('/api/apps/presets', { headers: { [X_HEADER]: STRONG_TOKEN } });
  assert.equal(panelPresets.status, 200);

  // read token：read 可读
  const readPresets = await http('/api/apps/presets', { headers: { [X_HEADER]: readPlain } });
  assert.equal(readPresets.status, 200);
  assert.equal(readPresets.data.ok, true);
  const readExport = await http('/api/apps/app-alpha/export', { headers: { [X_HEADER]: readPlain } });
  assert.equal(readExport.status, 200);
  assert.equal(readExport.data.export.prefix, 'alpha');

  // read token：ops 写接口 403
  const readTpl = await http('/api/apps/templates', {
    method: 'POST',
    headers: { [X_HEADER]: readPlain },
    body: { name: '只读不可写' },
  });
  assert.equal(readTpl.status, 403);
  const readImport = await http('/api/apps/import', {
    method: 'POST',
    headers: { [X_HEADER]: readPlain },
    body: { app: { schema: 'edgelink-app/v1', name: 'X', prefix: 'xx', target: 'http://1.2.3.4:80' } },
  });
  assert.equal(readImport.status, 403);
  const readDeleteTpl = await http('/api/apps/templates/whatever', {
    method: 'DELETE',
    headers: { [X_HEADER]: readPlain },
  });
  assert.equal(readDeleteTpl.status, 403);
  assert.equal(readCfgFile().appTemplates.length, 0, '403 不得写入模板');
  assert.equal(readCfgFile().apps.length, 2, '403 不得写入应用');

  // ops token：写模板 / 导入 / 删除模板 200 且生效
  const opsTpl = await http('/api/apps/templates', {
    method: 'POST',
    headers: { [X_HEADER]: opsPlain },
    body: { name: '运维模板', group: '工具', esaEnabled: true },
  });
  assert.equal(opsTpl.status, 200);
  assert.equal(opsTpl.data.ok, true);
  const templateId = opsTpl.data.template.id;
  assert.equal(readCfgFile().appTemplates.length, 1);

  const opsImport = await http('/api/apps/import', {
    method: 'POST',
    headers: { [X_HEADER]: opsPlain },
    body: {
      app: {
        schema: 'edgelink-app/v1',
        name: '运维导入',
        prefix: 'opsapp',
        target: 'http://192.168.1.60:8080',
        luckyEnabled: false,
        esaEnabled: false,
      },
      deploy: false,
    },
  });
  assert.equal(opsImport.status, 200);
  assert.equal(opsImport.data.ok, true);
  assert.equal(readCfgFile().apps.some((a) => a.prefix === 'opsapp'), true);

  const opsDelete = await http(`/api/apps/templates/${encodeURIComponent(templateId)}`, {
    method: 'DELETE',
    headers: { [X_HEADER]: opsPlain },
  });
  assert.equal(opsDelete.status, 200);
  assert.equal(readCfgFile().appTemplates.length, 0);

  // 强口令请求头也可写模板（admin 兼容）
  const panelTpl = await http('/api/apps/templates', {
    method: 'POST',
    headers: { [X_HEADER]: STRONG_TOKEN },
    body: { name: '口令模板' },
  });
  assert.equal(panelTpl.status, 200);
  assert.equal(readCfgFile().appTemplates.length, 1);
});

// ======================== 5. 前端静态 ========================

function readFrontend(rel) {
  return fs.readFileSync(path.join(ROOT, 'public', rel), 'utf8').replace(/\r\n/g, '\n');
}

test('前端静态：api.js 5 个方法、apps.js 接线与 escapeHtml、index.html 元素、main.js 接线', () => {
  const apiSrc = readFrontend('js/api.js');
  for (const name of ['listPresets', 'saveTemplate', 'deleteTemplate', 'exportApp', 'importApp']) {
    assert.match(apiSrc, new RegExp(`\\b${name}\\b`), `api.js 应包含 ${name}`);
  }
  assert.match(apiSrc, /\/api\/apps\/presets/);
  assert.match(apiSrc, /\/api\/apps\/templates/);
  assert.match(apiSrc, /\/api\/apps\/import/);
  assert.match(apiSrc, /\/api\/apps\/\$\{[^}]+\}\/export/);
  assert.match(apiSrc, /method:\s*'DELETE'/);

  const appsSrc = readFrontend('js/apps.js');
  // 预设行与另存模板
  assert.match(appsSrc, /app-preset-select/);
  assert.match(appsSrc, /promptDialog\(/);
  assert.match(appsSrc, /api\.saveTemplate\(/);
  assert.match(appsSrc, /loadPresets/);
  assert.match(appsSrc, /api\.listPresets\(/);
  assert.match(appsSrc, /applyPreset/);
  // 导出按钮与下载
  assert.match(appsSrc, /data-drawer-action="export-app"/);
  assert.match(appsSrc, /api\.exportApp\(/);
  assert.match(appsSrc, /Blob\(/);
  assert.match(appsSrc, /edgelink-app-/);
  assert.match(appsSrc, /URL\.createObjectURL/);
  assert.match(appsSrc, /data\.note/);
  // 导入弹窗与确认
  assert.match(appsSrc, /app-import-text/);
  assert.match(appsSrc, /app-import-file/);
  assert.match(appsSrc, /app-import-preview/);
  assert.match(appsSrc, /api\.importApp\([^)]*deploy:\s*false/);
  assert.match(appsSrc, /confirmDialog\(/);
  assert.match(appsSrc, /setConfig\(data\.config\)/);
  assert.match(appsSrc, /renderApps\(\)/);
  assert.match(appsSrc, /escapeHtml\(/);
  assert.match(appsSrc, /refreshIcons\(\)/);
  // 新增动态文本均应 escapeHtml
  const previewRegion = appsSrc.slice(appsSrc.indexOf('export function renderImportPreview'), appsSrc.indexOf('export function refreshImportPreview'));
  assert.ok(previewRegion.length > 0, '应存在 renderImportPreview');
  assert.match(previewRegion, /escapeHtml\(/);
  assert.doesNotMatch(previewRegion, /\$\{\s*src\.(name|prefix|target|group)\s*\}/, '导入预览不得直接插值未转义字段');

  const html = readFrontend('index.html');
  for (const id of [
    'app-preset-select',
    'app-save-template',
    'app-import-btn',
    'app-import-modal',
    'app-import-text',
    'app-import-file',
    'app-import-preview',
    'app-import-confirm',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html 应包含 #${id}`);
  }
  assert.ok(html.includes('选择预设…'), '预设下拉应有默认「选择预设…」');
  assert.ok(html.includes('另存为模板'), '应有「另存为模板」按钮文案');
  // 预设行应位于 app-form 内最上方（早于 app-name）
  const formStart = html.indexOf('id=\"app-form\"');
  const presetPos = html.indexOf('id=\"app-preset-select\"');
  const namePos = html.indexOf('id=\"app-name\"');
  assert.ok(formStart > -1 && presetPos > formStart && presetPos < namePos, '预设行应位于 app-form 内、应用名称之前');
  // 导入按钮位于应用工具区，导入弹窗包含取消/确认
  assert.ok(html.indexOf('id=\"app-import-btn\"') < html.indexOf('id=\"app-form\"'), '导入按钮应位于应用工具区');
  assert.match(html, /data-close-app-import/);

  const mainSrc = readFrontend('js/main.js');
  assert.match(
    mainSrc,
    /import\s*\{[^}]*\bapplyPreset\b[^}]*\}\s*from\s*['"]\.\/apps\.js['"]/,
    'main.js 应从 apps.js 引入 applyPreset',
  );
  assert.match(
    mainSrc,
    /import\s*\{[^}]*\bexportAppFile\b[^}]*\}\s*from\s*['"]\.\/apps\.js['"]/,
    'main.js 应从 apps.js 引入 exportAppFile',
  );
  assert.match(
    mainSrc,
    /import\s*\{[^}]*\bloadPresets\b[^}]*\}\s*from\s*['"]\.\/apps\.js['"]/,
    'main.js 应从 apps.js 引入 loadPresets',
  );
  assert.match(
    mainSrc,
    /import\s*\{[^}]*\bopenImportModal\b[^}]*\}\s*from\s*['"]\.\/apps\.js['"]/,
    'main.js 应从 apps.js 引入 openImportModal',
  );
  assert.match(mainSrc, /data-drawer-action/, 'main.js 应处理抽屉 data-drawer-action');
  assert.match(mainSrc, /action\s*===\s*['"]export-app['"]/);
  assert.match(mainSrc, /exportAppFile\(/);
  assert.match(mainSrc, /app-preset-select/);
  assert.match(mainSrc, /applyPreset\(/);
  assert.match(mainSrc, /app-save-template/);
  assert.match(mainSrc, /saveTemplateFromForm/);
  assert.match(mainSrc, /app-import-btn/);
  assert.match(mainSrc, /openImportModal/);
  assert.match(mainSrc, /app-import-modal/);
  assert.match(mainSrc, /app-import-confirm/);
  assert.match(mainSrc, /confirmImportApp/);
  assert.match(mainSrc, /app-import-file/);
  assert.match(mainSrc, /app-import-text/);
  assert.match(mainSrc, /loadPresets\(/);
  assert.match(mainSrc, /config-changed/, 'config-changed 时应刷新预设');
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
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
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
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    createElement(tag) {
      return createElementStub(tag);
    },
    createTextNode(text) {
      return { textContent: text };
    },
    execCommand() {
      return false;
    },
  };
  const memoryStorage = () => {
    const map = new Map();
    return {
      getItem: (key) => (map.has(key) ? map.get(key) : null),
      setItem: (key, value) => {
        map.set(key, String(value));
      },
      removeItem: (key) => {
        map.delete(key);
      },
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
    getElementById: getElement,
    restore() {
      for (const restore of restorers.reverse()) restore();
    },
  };
}

test('前端模块：apps.js applyPreset 仅预填分组/开关/路径前缀/target 占位符，不清空 name/prefix/target；导入解析与预览转义', async () => {
  const env = installDomStubs();
  const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-batch4-templates-fe-'));
  let appsNs = null;
  let stateNs = null;
  try {
    fs.cpSync(path.join(ROOT, 'public', 'js'), copyDir, { recursive: true });
    fs.writeFileSync(path.join(copyDir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
    appsNs = await import(pathToFileURL(path.join(copyDir, 'apps.js')).href);
    stateNs = await import(pathToFileURL(path.join(copyDir, 'state.js')).href);

    const el = env.getElementById;
    el('app-name').value = '保留名称';
    el('app-prefix').value = 'keep';
    el('app-target').value = '192.168.1.99:8888';
    el('app-group').value = '旧分组';

    const ok = appsNs.applyPreset({
      id: 'builtin:panel',
      name: '面板自反代',
      group: '工具',
      luckyEnabled: true,
      esaEnabled: true,
      webAuth: false,
      pathPrefix: '/panel',
      targetHint: 'http://127.0.0.1:8787',
    });
    assert.equal(ok, true);
    assert.equal(el('app-group').value, '工具');
    assert.equal(el('app-lucky-enabled').checked, true);
    assert.equal(el('app-esa-enabled').checked, true);
    assert.equal(el('app-web-auth').checked, false);
    assert.equal(el('app-path-prefix').value, '/panel');
    assert.equal(el('app-target').placeholder, 'http://127.0.0.1:8787');
    assert.equal(el('app-name').value, '保留名称', '选择预设不得清空 name');
    assert.equal(el('app-prefix').value, 'keep', '选择预设不得清空 prefix');
    assert.equal(el('app-target').value, '192.168.1.99:8888', '选择预设不得覆盖 target');

    // 无 targetHint 的预设恢复默认 placeholder；布尔 false 正确写入
    appsNs.applyPreset({ id: 'x', group: '', luckyEnabled: false, esaEnabled: false, webAuth: true });
    assert.equal(el('app-group').value, '');
    assert.equal(el('app-lucky-enabled').checked, false);
    assert.equal(el('app-esa-enabled').checked, false);
    assert.equal(el('app-web-auth').checked, true);
    assert.equal(el('app-target').placeholder, '192.168.1.5:8080');

    // 导入解析
    const parsed = appsNs.parseImportJson(
      JSON.stringify({
        schema: 'edgelink-app/v1',
        name: '<img src=x onerror=1>',
        prefix: 'blog',
        target: 'http://192.168.1.5:8080',
        luckyEnabled: true,
        esaEnabled: false,
      }),
    );
    assert.equal(parsed.prefix, 'blog');
    assert.throws(() => appsNs.parseImportJson('not-json'), /JSON/);
    assert.throws(
      () => appsNs.parseImportJson(JSON.stringify({ schema: 'bad', prefix: 'x' })),
      /不支持的导入格式/,
    );
    const wrapped = appsNs.parseImportJson(JSON.stringify({ app: parsed }));
    assert.equal(wrapped.prefix, 'blog');

    const html = appsNs.renderImportPreview(parsed);
    assert.match(html, /&lt;img src=x onerror=1&gt;/, '预览应对动态文本 escapeHtml');
    assert.equal(html.includes('<img'), false, '预览不得输出未转义 HTML');

    // 预览区刷新失败时展示转义后的错误
    el('app-import-text').value = '{bad json';
    const badPreview = appsNs.refreshImportPreview();
    assert.equal(badPreview, null);
    assert.match(el('app-import-preview').innerHTML, /escapeHtml|JSON|解析/);
    assert.ok(el('app-import-preview').innerHTML.includes('app-import-error'));

    // 预设选项渲染使用内置/自定义并转义
    stateNs.state.presets = {
      builtin: [{ id: 'builtin:a', name: '<b>内置</b>' }],
      custom: [{ id: 'c1', name: '自定义' }],
    };
    appsNs.renderPresetOptions();
    const selectHtml = el('app-preset-select').innerHTML;
    assert.match(selectHtml, /选择预设…/);
    assert.match(selectHtml, /&lt;b&gt;内置&lt;\/b&gt;/);
    assert.match(selectHtml, /自定义/);
  } finally {
    env.restore();
    try {
      fs.rmSync(copyDir, { recursive: true, force: true });
    } catch {
      // 临时目录清理失败不影响测试结果
    }
  }
});
