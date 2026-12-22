// F6 引导式单应用故障诊断 / 自愈向导（离线行为测试）。
// 覆盖：GET /api/apps/:id/diagnose 的步骤齐全与固定顺序、凭据步骤、
//       Lucky 网关/子规则、ESA 加速域名与 CNAME、Lucky DDNS 记录、证书覆盖（过期/临期）、
//       CDN 探测、回源可达性（userinfo 打码）、只读性（配置/远端/status/oplog 均不变）、
//       不存在的应用 404、既有 /api/app/precheck 与 /api/diagnostics/esa-cname 响应不变、
//       前端 api.js/apps.js/main.js 接线与渲染/修复动作行为。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；
// global.fetch 区分测试服务器自身与 Lucky/探测目标（测试服务器请求走捕获的 realFetch）。
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-batch2-diagnose-'));
const CFG = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

const DAY_MS = 86400000;

// ---- 共享 mock 状态（每个测试 beforeEach 重置） ----
const state = {
  rules: [],
  rulesFail: false,
  rulePuts: [],
  rulePosts: [],
  esaRecords: [],
  esaCerts: [],
  esaError: '',
  esaCertError: '',
  esaCreates: [],
  esaRecordCalls: 0,
  esaCertCalls: 0,
  tasks: [],
  taskDetailByKey: {},
  ddnsPuts: [],
  ddnsManualSyncs: [],
  ddnsFail: false,
  ddnsDetailFail: false,
  ddnsDetailFailKeys: [],
  ssl: [],
  sslFail: false,
  probeStatus: {}, // host -> status | 'timeout' | 'error'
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
    state.esaRecordCalls += 1;
    if (state.esaError) throw new Error(state.esaError);
    return { body: { records: state.esaRecords } };
  }
  async listCertificates() {
    state.esaCertCalls += 1;
    if (state.esaCertError) throw new Error(state.esaCertError);
    return { body: { result: state.esaCerts } };
  }
  async createRecord(req) {
    state.esaCreates.push(req);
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
const { defaultConfig } = require('../lib/config');
const { readOperations, clearOperations } = require('../lib/oplog');
const { GATEWAY_RULE_NAME, PROXY_KEY_PREFIX, MASK } = require('../lib/constants');
const { _resetAuthRateLimit } = require('../middleware/auth');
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

function timeoutError() {
  const e = new Error('The operation was aborted due to timeout');
  e.name = 'TimeoutError';
  return e;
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
  // 探测目标（非 Lucky 端口）走独立分支
  if (u.port !== '16601') {
    const behavior = state.probeStatus[u.host] ?? state.probeStatus[u.hostname] ?? 200;
    if (behavior === 'timeout') throw timeoutError();
    if (behavior === 'error') {
      const e = new TypeError('fetch failed');
      e.cause = { code: 'ECONNREFUSED' };
      throw e;
    }
    if (typeof behavior === 'number') {
      return { status: behavior, ok: behavior >= 200 && behavior < 300, text: async () => '', json: async () => ({}) };
    }
    return { status: 200, ok: true, text: async () => '', json: async () => ({}) };
  }
  let payload = { ret: 0 };
  if (api === '/api/login') {
    payload = { ret: 0, token: 'mock-fresh-token' };
  } else if (api === '/api/info') {
    payload = { ret: 0 };
  } else if (api === '/api/webservice/rules' && method === 'GET') {
    payload = state.rulesFail ? { ret: 1, msg: 'Lucky 不可用' } : { ret: 0, ruleList: state.rules };
  } else if (api === '/api/webservice/rules' && method === 'POST') {
    state.rulePosts.push({ url: String(url), method, api, body });
    payload = { ret: 0, ruleKey: body?.RuleKey || 'created-rule-key' };
  } else if (/^\/api\/webservice\/rule\//.test(api) && method === 'PUT') {
    state.rulePuts.push({ url: String(url), method, api, body });
    payload = { ret: 0 };
  } else if (api === '/api/ddnstasklist') {
    payload = state.ddnsFail ? { ret: 1, msg: 'DDNS 任务读取失败' } : { ret: 0, data: state.tasks };
  } else if (/^\/api\/ddns\/task\//.test(api) && method === 'GET') {
    const key = decodeURIComponent(api.split('/').pop());
    payload = state.ddnsDetailFail || state.ddnsDetailFailKeys.includes(key)
      ? { ret: 1, msg: '任务明细读取失败' }
      : { ret: 0, task: state.taskDetailByKey[key] || { TaskKey: key, Records: [] } };
  } else if (api === '/api/ddns' && method === 'PUT') {
    state.ddnsPuts.push({ key: u.searchParams.get('key'), body });
    payload = { ret: 0 };
  } else if (api.startsWith('/api/ddns/manualSync/')) {
    state.ddnsManualSyncs.push(api);
    payload = { ret: 0 };
  } else if (api === '/api/ssl' && method === 'GET') {
    payload = state.sslFail ? { ret: 1, msg: 'SSL 列表不可用' } : { ret: 0, list: state.ssl };
  }
  return jsonResponse(200, payload);
}

function baseConfig() {
  const cfg = defaultConfig();
  cfg.lucky.baseUrl = 'http://192.168.1.107:16601';
  cfg.lucky.pathPrefix = '/master';
  cfg.lucky.openToken = 'lucky-open-token-value';
  cfg.esa.accessKeyId = 'esa-ak-id';
  cfg.esa.accessKeySecret = 'esa-access-secret-value';
  cfg.esa.siteId = 123;
  cfg.esa.rootDomain = 'alanmaster.top';
  cfg.gateway.ruleKey = 'gw-rule-key';
  return cfg;
}

function mkApp(id, prefix, overrides = {}) {
  return {
    id,
    prefix,
    name: overrides.name || `App ${prefix}`,
    target: overrides.target || 'http://192.168.1.50:8080',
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

function mkGatewayRule(proxies) {
  return {
    RuleKey: 'gw-rule-key',
    RuleName: GATEWAY_RULE_NAME,
    ListenPort: 8443,
    Network: 'tcp6',
    Enable: true,
    ProxyList: proxies,
  };
}

function mkManagedProxy(id, prefix, overrides = {}) {
  return {
    Key: managedKey(id),
    Enable: true,
    Locations: ['http://192.168.1.50:8080'],
    Domains: [`${prefix}.nas.alanmaster.top`],
    ...overrides,
  };
}

function esaRecord(name, cname, value = '') {
  return {
    recordId: `esa-${name}`,
    recordName: name,
    recordType: 'CNAME',
    data: { value: value || name.replace('.cdn.', '.nas.') },
    recordCname: cname,
    proxied: true,
  };
}

function ddnsTasksFixture(prefix, cname = 'appone.cdn.alanmaster.top.a1.inittt.com') {
  return [
    {
      TaskKey: 'T_CNAME',
      DNS: { Name: 'alidns' },
      Records: [
        {
          Key: 'c-1',
          SyncRecordData: {
            type: 'CNAME',
            DomainName: 'alanmaster.top',
            SubDomainName: `${prefix}.cdn`,
            fullDomainName: `${prefix}.cdn.alanmaster.top`,
            CNAMEContent: cname,
            remark: '',
          },
        },
      ],
    },
    {
      TaskKey: 'T_AAAA',
      DNS: { Name: 'alidns' },
      Records: [
        {
          Key: 'a-1',
          SyncRecordData: {
            type: 'AAAA',
            DomainName: 'alanmaster.top',
            SubDomainName: `${prefix}.nas`,
            fullDomainName: `${prefix}.nas.alanmaster.top`,
            ipv6Address: '{ipv6Addr}',
            remark: '',
          },
        },
      ],
    },
  ];
}

function fullHealthyFixture() {
  const cfg = baseConfig();
  cfg.apps = [mkApp('app-1', 'appone', { name: 'App One' })];
  writeCfg(cfg);
  state.rules = [mkGatewayRule([mkManagedProxy('app-1', 'appone')])];
  state.esaRecords = [esaRecord('appone.cdn.alanmaster.top', 'appone.cdn.alanmaster.top.a1.inittt.com')];
  state.esaCerts = [
    {
      id: 'cert-esa',
      name: 'wildcard-cdn',
      commonName: '*.cdn.alanmaster.top',
      sans: ['*.cdn.alanmaster.top'],
      notAfter: new Date(Date.now() + 90 * DAY_MS).toISOString(),
    },
  ];
  state.tasks = ddnsTasksFixture('appone');
  state.ssl = [
    {
      Key: 'ssl-1',
      Remark: '*.nas.alanmaster.top',
      ExtParams: { SubDomainList: ['*.nas.alanmaster.top'] },
      CertsInfo: { NotAfterTime: new Date(Date.now() + 60 * DAY_MS).toISOString() },
    },
  ];
  state.probeStatus = {};
  return cfg;
}

function clearLiveChecks() {
  for (const st of server.liveCheckState.values()) {
    if (st && st.timer) clearTimeout(st.timer);
  }
  server.liveCheckState.clear();
}

function clearOps() {
  clearOperations();
  try {
    fs.unlinkSync(path.join(tmpDir, 'operations.jsonl'));
  } catch {
    // 忽略
  }
}

const http = (url, opts = {}) =>
  realFetch(`${baseUrl}${url}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    body: opts.body && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body,
  }).then(async (r) => ({ status: r.status, data: await r.json() }));

const diagnose = (id) => http(`/api/apps/${encodeURIComponent(id)}/diagnose`);

function stepOf(data, key) {
  return (data.steps || []).find((s) => s.key === key);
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
  lucky.clearLuckyTokenCache();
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
  lucky.clearLuckyTokenCache();
  _resetAuthRateLimit();
  clearOps();
  state.rules = [];
  state.rulesFail = false;
  state.rulePuts = [];
  state.rulePosts = [];
  state.esaRecords = [];
  state.esaCerts = [];
  state.esaError = '';
  state.esaCertError = '';
  state.esaCreates = [];
  state.esaRecordCalls = 0;
  state.esaCertCalls = 0;
  state.tasks = [];
  state.taskDetailByKey = {};
  state.ddnsPuts = [];
  state.ddnsManualSyncs = [];
  state.ddnsFail = false;
  state.ddnsDetailFail = false;
  state.ddnsDetailFailKeys = [];
  state.ssl = [];
  state.sslFail = false;
  state.probeStatus = {};
  state.fetchCalls = [];
});

// ======================== 1. 结构：步骤齐全 + 固定顺序 ========================

const EXPECTED_STEPS = [
  ['creds', '配置凭据就绪'],
  ['lucky', 'Lucky 网关与托管子规则'],
  ['esa', 'ESA 加速域名与 CNAME'],
  ['ddns', 'Lucky DDNS 记录'],
  ['cert', '证书覆盖'],
  ['cdn', 'CDN 探测'],
  ['target', '回源可达性'],
];

test('GET /api/apps/:id/diagnose 返回步骤齐全、顺序固定、字段完整（健康应用全 ok）', async () => {
  fullHealthyFixture();
  const r = await diagnose('app-1');
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.appId, 'app-1');
  assert.deepEqual(r.data.app, { id: 'app-1', name: 'App One', prefix: 'appone' });
  assert.ok(Array.isArray(r.data.steps));
  assert.deepEqual(
    r.data.steps.map((s) => s.key),
    EXPECTED_STEPS.map(([key]) => key),
    '步骤 key 必须齐全且顺序固定',
  );
  assert.deepEqual(
    r.data.steps.map((s) => s.label),
    EXPECTED_STEPS.map(([, label]) => label),
    '步骤中文标题应与约定一致',
  );
  for (const step of r.data.steps) {
    assert.ok(['ok', 'fail', 'warn', 'skip'].includes(step.status), `非法 status: ${step.status}`);
    assert.equal(typeof step.detail, 'string');
    assert.ok(step.detail.length > 0, `${step.key} 应带可读 detail`);
    assert.equal(typeof step.fixable, 'boolean');
    assert.ok(step.fixAction === null || typeof step.fixAction === 'string', 'fixAction 应为 string 或 null');
  }
  assert.equal(typeof r.data.ready, 'boolean');
  assert.equal(r.data.ready, true, '健康应用 ready 应为 true');
  for (const step of r.data.steps) {
    assert.equal(step.status, 'ok', `${step.key} 应 ok：${step.detail}`);
    assert.equal(step.fixable, false);
  }
});

test('不存在的应用返回 404 JSON { ok:false, error }', async () => {
  fullHealthyFixture();
  const r = await diagnose('no-such-app');
  assert.equal(r.status, 404);
  assert.equal(r.data.ok, false);
  assert.match(String(r.data.error), /找不到应用/);
});

// ======================== 2. 凭据步骤 ========================

test('creds：Lucky/ESA 均未配置 → fail + 指向设置；已配置时输出不含任何凭据值', async () => {
  const cfg = baseConfig();
  cfg.lucky.baseUrl = '';
  cfg.lucky.openToken = '';
  cfg.lucky.account = '';
  cfg.esa.accessKeyId = '';
  cfg.esa.accessKeySecret = '';
  cfg.esa.siteId = '';
  cfg.apps = [mkApp('app-1', 'appone', { esaEnabled: false })];
  writeCfg(cfg);
  state.rules = [mkGatewayRule([mkManagedProxy('app-1', 'appone')])];
  state.probeStatus = { '192.168.1.50:8080': 200 };

  const r = await diagnose('app-1');
  assert.equal(r.status, 200);
  const creds = stepOf(r.data, 'creds');
  assert.equal(creds.status, 'fail');
  assert.equal(creds.fixable, true);
  assert.equal(creds.fixAction, 'settings');
  const luckyStep = stepOf(r.data, 'lucky');
  assert.equal(luckyStep.status, 'skip', '无 Lucky 凭据时 lucky 步骤应 skip');
  const esaStep = stepOf(r.data, 'esa');
  assert.equal(esaStep.status, 'skip', '未配置 ESA 站点时 esa 步骤应 skip');
  const ddnsStep = stepOf(r.data, 'ddns');
  assert.equal(ddnsStep.status, 'skip', '无 Lucky 凭据时 ddns 步骤应 skip');

  // 已配置：creds ok 且输出 JSON 不含任何凭据值
  fullHealthyFixture();
  const okRes = await diagnose('app-1');
  assert.equal(stepOf(okRes.data, 'creds').status, 'ok');
  const serialized = JSON.stringify(okRes.data);
  for (const secret of ['lucky-open-token-value', 'esa-access-secret-value', 'esa-ak-id']) {
    assert.ok(!serialized.includes(secret), `诊断输出不得包含凭据值 ${secret}`);
  }
  assert.ok(!serialized.includes(MASK), '诊断输出不应出现掩码凭据字面值');
});

test('creds：仅配置 Lucky（缺 ESA）→ warn 提示补齐；账号密码形式凭据也视为已配置', async () => {
  const cfg = baseConfig();
  cfg.lucky.openToken = '';
  cfg.lucky.account = 'admin';
  cfg.lucky.password = 'lucky-secret-pass';
  cfg.esa.accessKeyId = '';
  cfg.esa.accessKeySecret = '';
  cfg.esa.siteId = '';
  cfg.apps = [mkApp('app-1', 'appone', { esaEnabled: false })];
  writeCfg(cfg);
  state.rules = [mkGatewayRule([mkManagedProxy('app-1', 'appone')])];

  const r = await diagnose('app-1');
  const creds = stepOf(r.data, 'creds');
  assert.equal(creds.status, 'warn');
  assert.equal(creds.fixable, true);
  assert.equal(creds.fixAction, 'settings');
  assert.match(creds.detail, /ESA/);
  assert.equal(stepOf(r.data, 'lucky').status, 'ok', 'account+密码形式 Lucky 凭据可用');
  assert.ok(!JSON.stringify(r.data).includes('lucky-secret-pass'), '输出不得包含 Lucky 密码');
});

// ======================== 3. Lucky 步骤 ========================

test('lucky：未启用反代 → skip；网关缺失/子规则缺失/被禁用/Domains 不匹配 → fail 且 fixable deploy', async () => {
  fullHealthyFixture();
  let cfg = JSON.parse(fs.readFileSync(CFG, 'utf8'));
  cfg.apps = [mkApp('app-off', 'appoff', { luckyEnabled: false, esaEnabled: false })];
  writeCfg(cfg);
  let r = await diagnose('app-off');
  assert.equal(stepOf(r.data, 'lucky').status, 'skip');

  fullHealthyFixture();
  state.rules = [];
  r = await diagnose('app-1');
  let luckyStep = stepOf(r.data, 'lucky');
  assert.equal(luckyStep.status, 'fail');
  assert.equal(luckyStep.fixable, true);
  assert.equal(luckyStep.fixAction, 'deploy');
  assert.match(luckyStep.detail, /网关/);

  state.rules = [mkGatewayRule([])];
  r = await diagnose('app-1');
  luckyStep = stepOf(r.data, 'lucky');
  assert.equal(luckyStep.status, 'fail');
  assert.match(luckyStep.detail, /子规则/);
  assert.equal(luckyStep.fixable, true);
  assert.equal(luckyStep.fixAction, 'deploy');

  state.rules = [mkGatewayRule([mkManagedProxy('app-1', 'appone', { Enable: false })])];
  r = await diagnose('app-1');
  luckyStep = stepOf(r.data, 'lucky');
  assert.equal(luckyStep.status, 'fail');
  assert.match(luckyStep.detail, /禁用|停用/);

  state.rules = [mkGatewayRule([mkManagedProxy('app-1', 'appone', { Domains: ['wrong.nas.alanmaster.top'] })])];
  r = await diagnose('app-1');
  luckyStep = stepOf(r.data, 'lucky');
  assert.equal(luckyStep.status, 'fail');
  assert.match(luckyStep.detail, /Domains|域名/);
});

test('lucky：Lucky 不可达 → lucky/ddns fail 而其余步骤继续（creds/esa/cdn/target 仍 ok）', async () => {
  fullHealthyFixture();
  state.rulesFail = true;
  state.ddnsFail = true;
  state.sslFail = true;

  const r = await diagnose('app-1');
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  const luckyStep = stepOf(r.data, 'lucky');
  assert.equal(luckyStep.status, 'fail');
  assert.equal(luckyStep.fixable, true);
  assert.equal(luckyStep.fixAction, 'deploy');
  const ddnsStep = stepOf(r.data, 'ddns');
  assert.equal(ddnsStep.status, 'fail');
  assert.equal(stepOf(r.data, 'creds').status, 'ok', 'Lucky 不可达不应影响 creds');
  assert.equal(stepOf(r.data, 'esa').status, 'ok', 'Lucky 不可达不应影响 esa');
  assert.equal(stepOf(r.data, 'cdn').status, 'ok', 'Lucky 不可达不应影响 cdn 探测');
  assert.equal(stepOf(r.data, 'target').status, 'ok', 'Lucky 不可达不应影响 target 探测');
  const certStep = stepOf(r.data, 'cert');
  assert.equal(certStep.status, 'warn', 'Lucky SSL 查询失败时应为 warn 并在 detail 说明');
  assert.equal(r.data.ready, false);
});

// ======================== 4. ESA 步骤 ========================

test('esa：未启用 ESA 或无 prefix → skip；站点未配置 → skip；域名缺失 → fail esa-enable；缺 recordCname → warn', async () => {
  fullHealthyFixture();
  let cfg = JSON.parse(fs.readFileSync(CFG, 'utf8'));
  cfg.apps = [mkApp('app-noesa', 'noesa', { esaEnabled: false })];
  writeCfg(cfg);
  let r = await diagnose('app-noesa');
  assert.equal(stepOf(r.data, 'esa').status, 'skip');
  assert.equal(stepOf(r.data, 'cdn').status, 'skip', '未启用 ESA 时 cdn 探测应 skip');
  assert.equal(stepOf(r.data, 'ddns').status, 'skip', '未启用 ESA 时 DDNS 步骤应 skip');

  // 旧 externalDomain 导入应用无 prefix：esa/ddns skip，lucky 仍可检查
  cfg = JSON.parse(fs.readFileSync(CFG, 'utf8'));
  cfg.apps = [
    {
      id: 'legacy-1',
      name: 'Legacy',
      prefix: '',
      externalDomain: 'legacy.cdn.alanmaster.top',
      target: 'http://192.168.1.60:8080',
      luckyEnabled: true,
      esaEnabled: true,
    },
  ];
  writeCfg(cfg);
  r = await diagnose('legacy-1');
  assert.equal(stepOf(r.data, 'esa').status, 'skip');
  assert.equal(stepOf(r.data, 'ddns').status, 'skip');

  // 未配置 ESA siteId
  cfg = JSON.parse(fs.readFileSync(CFG, 'utf8'));
  cfg.apps = [mkApp('app-1', 'appone')];
  cfg.esa.siteId = '';
  writeCfg(cfg);
  r = await diagnose('app-1');
  assert.equal(stepOf(r.data, 'esa').status, 'skip');

  // 域名缺失 → fail fixable esa-enable
  fullHealthyFixture();
  state.esaRecords = [];
  r = await diagnose('app-1');
  let esaStep = stepOf(r.data, 'esa');
  assert.equal(esaStep.status, 'fail');
  assert.equal(esaStep.fixable, true);
  assert.equal(esaStep.fixAction, 'esa-enable');
  assert.match(esaStep.detail, /appone\.cdn\.alanmaster\.top/);

  // 缺 recordCname → warn
  state.esaRecords = [esaRecord('appone.cdn.alanmaster.top', '')];
  r = await diagnose('app-1');
  esaStep = stepOf(r.data, 'esa');
  assert.equal(esaStep.status, 'warn');
  assert.match(esaStep.detail, /recordCname|CNAME/);

  // ESA 不可达 → fail，但其余步骤继续
  state.esaRecords = [esaRecord('appone.cdn.alanmaster.top', 'appone.cdn.alanmaster.top.a1.inittt.com')];
  state.esaError = 'ESA 接口超时';
  r = await diagnose('app-1');
  esaStep = stepOf(r.data, 'esa');
  assert.equal(esaStep.status, 'fail');
  assert.match(esaStep.detail, /ESA/);
  assert.equal(stepOf(r.data, 'lucky').status, 'ok', 'ESA 不可达不应影响 lucky');
  assert.equal(stepOf(r.data, 'cdn').status, 'ok', 'ESA 不可达不应影响 cdn 探测');
});

// ======================== 5. DDNS 步骤 ========================

test('ddns：缺少 CNAME → fail fixable esa-cname-fix；仅缺 AAAA → warn fixable deploy；记录齐全 → ok', async () => {
  fullHealthyFixture();
  // 仅缺 CNAME
  state.tasks = [
    {
      TaskKey: 'T_AAAA',
      DNS: { Name: 'alidns' },
      Records: [
        {
          Key: 'a-1',
          SyncRecordData: {
            type: 'AAAA',
            DomainName: 'alanmaster.top',
            SubDomainName: 'appone.nas',
            ipv6Address: '{ipv6Addr}',
          },
        },
      ],
    },
  ];
  let r = await diagnose('app-1');
  let ddnsStep = stepOf(r.data, 'ddns');
  assert.equal(ddnsStep.status, 'fail');
  assert.equal(ddnsStep.fixable, true);
  assert.equal(ddnsStep.fixAction, 'esa-cname-fix');
  assert.match(ddnsStep.detail, /CNAME/);

  // 仅缺 AAAA
  state.tasks = [
    {
      TaskKey: 'T_CNAME',
      DNS: { Name: 'alidns' },
      Records: [
        {
          Key: 'c-1',
          SyncRecordData: {
            type: 'CNAME',
            DomainName: 'alanmaster.top',
            SubDomainName: 'appone.cdn',
            CNAMEContent: 'appone.cdn.alanmaster.top.a1.inittt.com',
          },
        },
      ],
    },
  ];
  r = await diagnose('app-1');
  ddnsStep = stepOf(r.data, 'ddns');
  assert.equal(ddnsStep.status, 'warn');
  assert.equal(ddnsStep.fixable, true);
  assert.equal(ddnsStep.fixAction, 'deploy');
  assert.match(ddnsStep.detail, /AAAA/);

  // 记录齐全
  state.tasks = ddnsTasksFixture('appone');
  r = await diagnose('app-1');
  ddnsStep = stepOf(r.data, 'ddns');
  assert.equal(ddnsStep.status, 'ok');
  assert.equal(ddnsStep.fixable, false);
});

test('ddns：真实 Lucky list 记录不含内容字段时按 Key 从任务明细补全，不误报空 CNAME', async () => {
  fullHealthyFixture();
  // 真实 /api/ddnstasklist 的 Records 只有扁平字段（无 SyncRecordData / CNAMEContent / fullDomainName），
  // 内容需查 /api/ddns/task/:key 明细（SyncRecordData）
  state.tasks = [
    {
      TaskKey: 'T_CNAME',
      DNS: { Name: 'alidns' },
      Records: [
        { Key: 'c-1', Type: 'CNAME', DomainName: 'alanmaster.top', SubDomain: 'appone.cdn', Remark: 'EdgeLink App One', Line: '', Enable: true },
      ],
    },
    {
      TaskKey: 'T_AAAA',
      DNS: { Name: 'alidns' },
      Records: [
        { Key: 'a-1', Type: 'AAAA', DomainName: 'alanmaster.top', SubDomain: 'appone.nas', Remark: 'EdgeLink App One', Line: '', Enable: true },
      ],
    },
  ];
  state.taskDetailByKey = {
    T_CNAME: {
      TaskKey: 'T_CNAME',
      Records: [
        {
          Key: 'c-1',
          SyncRecordData: {
            type: 'CNAME',
            DomainName: 'alanmaster.top',
            SubDomainName: 'appone.cdn',
            fullDomainName: 'appone.cdn.alanmaster.top',
            CNAMEContent: 'appone.cdn.alanmaster.top.a1.inittt.com',
            remark: '',
          },
        },
      ],
    },
    T_AAAA: {
      TaskKey: 'T_AAAA',
      Records: [
        {
          Key: 'a-1',
          SyncRecordData: {
            type: 'AAAA',
            DomainName: 'alanmaster.top',
            SubDomainName: 'appone.nas',
            fullDomainName: 'appone.nas.alanmaster.top',
            ipv6Address: '{ipv6Addr}',
            remark: '',
          },
        },
      ],
    },
  };
  let r = await diagnose('app-1');
  let ddnsStep = stepOf(r.data, 'ddns');
  assert.equal(ddnsStep.status, 'ok', `list 记录无内容时不应误报：${JSON.stringify(ddnsStep)}`);
  assert.equal(ddnsStep.fixable, false);

  // 明细里的 CNAME 指向旧节点时仍应 fail，并报告实际值（取自明细内容）
  state.taskDetailByKey.T_CNAME.Records[0].SyncRecordData.CNAMEContent = 'old.cdn.alanmaster.top';
  r = await diagnose('app-1');
  ddnsStep = stepOf(r.data, 'ddns');
  assert.equal(ddnsStep.status, 'fail');
  assert.equal(ddnsStep.fixable, true);
  assert.equal(ddnsStep.fixAction, 'esa-cname-fix');
  assert.match(ddnsStep.detail, /old\.cdn\.alanmaster\.top/);
  assert.match(ddnsStep.detail, /appone\.cdn\.alanmaster\.top\.a1\.inittt\.com/);
});

test('ddns：list 记录无内容且任务明细读取失败/为空时报读取失败，不误报 CNAME 为空', async () => {
  fullHealthyFixture();
  state.tasks = [
    {
      TaskKey: 'T_CNAME',
      DNS: { Name: 'alidns' },
      Records: [
        { Key: 'c-1', Type: 'CNAME', DomainName: 'alanmaster.top', SubDomain: 'appone.cdn', Remark: 'EdgeLink App One', Line: '', Enable: true },
      ],
    },
  ];
  // 明细接口失败
  state.ddnsDetailFail = true;
  let r = await diagnose('app-1');
  let ddnsStep = stepOf(r.data, 'ddns');
  assert.equal(ddnsStep.status, 'fail', JSON.stringify(ddnsStep));
  assert.equal(ddnsStep.fixable, true);
  assert.equal(ddnsStep.fixAction, 'deploy', '读取失败不应建议 esa-cname-fix');
  assert.match(ddnsStep.detail, /明细读取失败/);
  assert.doesNotMatch(ddnsStep.detail, /CNAME 指向/);

  // 明细接口成功但返回空记录
  state.ddnsDetailFail = false;
  r = await diagnose('app-1');
  ddnsStep = stepOf(r.data, 'ddns');
  assert.equal(ddnsStep.status, 'fail', JSON.stringify(ddnsStep));
  assert.equal(ddnsStep.fixAction, 'deploy');
  assert.match(ddnsStep.detail, /明细记录为空/);
  assert.doesNotMatch(ddnsStep.detail, /CNAME 指向/);
});

test('ddns：无关任务的明细读取失败不影响本应用诊断（仅补全相关任务）', async () => {
  fullHealthyFixture();
  state.tasks = [
    {
      TaskKey: 'T_CNAME',
      DNS: { Name: 'alidns' },
      Records: [
        { Key: 'c-1', Type: 'CNAME', DomainName: 'alanmaster.top', SubDomain: 'appone.cdn', Remark: 'EdgeLink App One', Line: '', Enable: true },
      ],
    },
    {
      TaskKey: 'T_AAAA',
      DNS: { Name: 'alidns' },
      Records: [
        { Key: 'a-1', Type: 'AAAA', DomainName: 'alanmaster.top', SubDomain: 'appone.nas', Remark: 'EdgeLink App One', Line: '', Enable: true },
      ],
    },
    {
      TaskKey: 'T_OTHER',
      DNS: { Name: 'alidns' },
      Records: [
        { Key: 'o-1', Type: 'CNAME', DomainName: 'alanmaster.top', SubDomain: 'unrelated.cdn', Remark: 'Other', Line: '', Enable: true },
      ],
    },
  ];
  state.taskDetailByKey = {
    T_CNAME: {
      TaskKey: 'T_CNAME',
      Records: [
        {
          Key: 'c-1',
          SyncRecordData: {
            type: 'CNAME',
            DomainName: 'alanmaster.top',
            SubDomainName: 'appone.cdn',
            fullDomainName: 'appone.cdn.alanmaster.top',
            CNAMEContent: 'appone.cdn.alanmaster.top.a1.inittt.com',
            remark: '',
          },
        },
      ],
    },
    T_AAAA: {
      TaskKey: 'T_AAAA',
      Records: [
        {
          Key: 'a-1',
          SyncRecordData: {
            type: 'AAAA',
            DomainName: 'alanmaster.top',
            SubDomainName: 'appone.nas',
            fullDomainName: 'appone.nas.alanmaster.top',
            ipv6Address: '{ipv6Addr}',
            remark: '',
          },
        },
      ],
    },
  };
  state.ddnsDetailFailKeys = ['T_OTHER'];
  const r = await diagnose('app-1');
  const ddnsStep = stepOf(r.data, 'ddns');
  assert.equal(ddnsStep.status, 'ok', `无关任务明细失败不应拖累本应用：${JSON.stringify(ddnsStep)}`);
  assert.equal(
    state.fetchCalls.some((c) => c.api === '/api/ddns/task/T_OTHER'),
    false,
    '无关任务不应请求明细',
  );
});

// ======================== 6. 证书步骤 ========================

test('cert：证书过期 → fail；剩余天数 <= criticalDays → fail；<= warnDays → warn；未配置 → skip', async () => {
  fullHealthyFixture();
  const now = Date.now();
  // 过期
  state.esaCerts = [
    { id: 'c', commonName: '*.cdn.alanmaster.top', sans: ['*.cdn.alanmaster.top'], notAfter: new Date(now - 2 * DAY_MS).toISOString() },
  ];
  let r = await diagnose('app-1');
  let certStep = stepOf(r.data, 'cert');
  assert.equal(certStep.status, 'fail');
  assert.match(certStep.detail, /过期/);
  assert.equal(certStep.fixable, false);

  // critical（<=7 天）
  state.esaCerts = [
    { id: 'c', commonName: '*.cdn.alanmaster.top', sans: ['*.cdn.alanmaster.top'], notAfter: new Date(now + 3 * DAY_MS).toISOString() },
  ];
  r = await diagnose('app-1');
  certStep = stepOf(r.data, 'cert');
  assert.equal(certStep.status, 'fail');
  assert.match(certStep.detail, /3\s*天|临界|即将过期/);

  // warn（<=30 天）
  state.esaCerts = [
    { id: 'c', commonName: '*.cdn.alanmaster.top', sans: ['*.cdn.alanmaster.top'], notAfter: new Date(now + 20 * DAY_MS).toISOString() },
  ];
  r = await diagnose('app-1');
  certStep = stepOf(r.data, 'cert');
  assert.equal(certStep.status, 'warn');
  assert.match(certStep.detail, /20\s*天|临期/);

  // 未配置证书来源（ESA 无站点 + Lucky 无凭据）→ skip
  const cfg = baseConfig();
  cfg.lucky.baseUrl = '';
  cfg.lucky.openToken = '';
  cfg.esa.accessKeyId = '';
  cfg.esa.accessKeySecret = '';
  cfg.esa.siteId = '';
  cfg.apps = [mkApp('app-1', 'appone', { esaEnabled: false })];
  writeCfg(cfg);
  state.esaCerts = [];
  state.ssl = [];
  r = await diagnose('app-1');
  certStep = stepOf(r.data, 'cert');
  assert.equal(certStep.status, 'skip');
});

test('cert：Lucky *.nas 证书临期也触发 warn；云 API 失败 → warn 并保留说明；输出无证书私钥字段', async () => {
  fullHealthyFixture();
  const now = Date.now();
  state.ssl = [
    {
      Key: 'ssl-1',
      Remark: '*.nas.alanmaster.top',
      ExtParams: { SubDomainList: ['*.nas.alanmaster.top'] },
      CertsInfo: { NotAfterTime: new Date(now + 12 * DAY_MS).toISOString() },
      PrivateKey: '-----BEGIN PRIVATE KEY-----secret-key-material-----END PRIVATE KEY-----',
    },
  ];
  let r = await diagnose('app-1');
  let certStep = stepOf(r.data, 'cert');
  assert.equal(certStep.status, 'warn');
  assert.ok(!JSON.stringify(r.data).includes('PRIVATE KEY'), '输出不得包含证书私钥');
  assert.ok(!JSON.stringify(r.data).includes('secret-key-material'));

  // ESA 证书 API 失败 → warn 且 detail 含失败说明
  fullHealthyFixture();
  state.esaCertError = 'ListCertificates 拒绝访问';
  r = await diagnose('app-1');
  certStep = stepOf(r.data, 'cert');
  assert.equal(certStep.status, 'warn');
  assert.match(certStep.detail, /ESA/);
  assert.match(certStep.detail, /拒绝访问|失败/);
});

// ======================== 7. CDN 与 target 步骤 ========================

test('cdn：探测失败 → fail fixable recheck；HTTP 502 同样 fail；探测成功 → ok', async () => {
  fullHealthyFixture();
  state.probeStatus = { 'appone.cdn.alanmaster.top': 502 };
  let r = await diagnose('app-1');
  let cdnStep = stepOf(r.data, 'cdn');
  assert.equal(cdnStep.status, 'fail');
  assert.equal(cdnStep.fixable, true);
  assert.equal(cdnStep.fixAction, 'recheck');
  assert.match(cdnStep.detail, /502|探测失败/);

  state.probeStatus = { 'appone.cdn.alanmaster.top': 200 };
  r = await diagnose('app-1');
  cdnStep = stepOf(r.data, 'cdn');
  assert.equal(cdnStep.status, 'ok');
  assert.equal(cdnStep.fixable, false);
});

test('target：回源不可达 → fail 且 fixable:false；非 http/https 或解析失败 → skip；userinfo 打码', async () => {
  fullHealthyFixture();
  state.probeStatus = { '192.168.1.50:8080': 'error' };
  let r = await diagnose('app-1');
  let targetStep = stepOf(r.data, 'target');
  assert.equal(targetStep.status, 'fail');
  assert.equal(targetStep.fixable, false);
  assert.equal(targetStep.fixAction, null);

  // 带 userinfo 的 target：输出必须打码（通过直调 route 内部 helper 覆盖，因 readConfig 会剥离 userinfo）
  const diag = require('../routes/diagnostics');
  assert.equal(typeof diag.maskTarget, 'function', 'diagnostics 应导出 maskTarget 供测试');
  const masked = diag.maskTarget('http://alice:super-secret-pass@192.168.1.50:8080/path?x=1');
  assert.equal(masked, 'http://alice:***@192.168.1.50:8080');
  assert.ok(!masked.includes('super-secret-pass'));
  assert.equal(diag.maskTarget('https://user:pw@nas.example.com:9443'), 'https://user:***@nas.example.com:9443');
  assert.equal(diag.maskTarget('http://192.168.1.50:8080'), 'http://192.168.1.50:8080');
  assert.equal(diag.maskTarget('not a url'), 'not a url');

  // 非 http/https：skip
  const cfg = JSON.parse(fs.readFileSync(CFG, 'utf8'));
  cfg.apps = [mkApp('app-1', 'appone', { target: 'ftp://192.168.1.50:21' })];
  fs.writeFileSync(CFG, JSON.stringify(cfg), 'utf8');
  // readConfig 会先 normalizeTarget 抛错，故直接验证 helper 行为 + 使用可解析的非 http 场景
  const check = diag._classifyTarget('ftp://192.168.1.50:21');
  assert.equal(check.skipped, true);
  assert.equal(diag._classifyTarget('not a url').skipped, true);
  assert.equal(diag._classifyTarget('http://192.168.1.50:8080').skipped, false);
});

test('诊断输出整体不含凭据/掩码值，且 target 输出不含 userinfo', async () => {
  fullHealthyFixture();
  const r = await diagnose('app-1');
  const serialized = JSON.stringify(r.data);
  for (const forbidden of [
    'lucky-open-token-value',
    'esa-access-secret-value',
    'esa-ak-id',
    'super-secret-pass',
    'PRIVATE KEY',
  ]) {
    assert.ok(!serialized.includes(forbidden), `诊断输出不应包含 ${forbidden}`);
  }
});

// ======================== 8. 只读性 ========================

test('diagnose 只读：配置不变、无写 API 调用、无新 oplog、不排健康探测、不改 app.status', async () => {
  fullHealthyFixture();
  // 让各步骤都走到真实远端读取（含 Lucky/ESA 读取）
  const beforeRaw = fs.readFileSync(CFG, 'utf8');
  const opsBefore = readOperations().length;
  const liveBefore = server.liveCheckState.size;
  const statusBefore = JSON.parse(beforeRaw).apps[0].status;

  const r = await diagnose('app-1');
  assert.equal(r.status, 200);
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, '诊断不得改写 config.json');
  assert.equal(readOperations().length, opsBefore, '诊断不得新增 oplog');
  assert.equal(server.liveCheckState.size, liveBefore, '诊断不得启动后台健康探测');
  assert.equal(state.rulePuts.length, 0, '诊断不得 PUT Lucky 规则');
  assert.equal(state.rulePosts.length, 0, '诊断不得 POST Lucky 规则');
  assert.equal(state.esaCreates.length, 0, '诊断不得创建 ESA 记录');
  assert.equal(state.ddnsPuts.length, 0, '诊断不得写 Lucky DDNS');
  assert.equal(state.ddnsManualSyncs.length, 0, '诊断不得触发 manualSync');
  assert.equal(JSON.parse(fs.readFileSync(CFG, 'utf8')).apps[0].status, statusBefore, '诊断不得改写 app.status');

  // 远端调用全部为 GET/HEAD 读请求（探测 HEAD/GET + Lucky GET，无 PUT/POST/DELETE 远端写）
  const remoteWrites = state.fetchCalls.filter(
    (c) => !['GET', 'HEAD'].includes(c.method) && c.api !== '/api/login',
  );
  assert.deepEqual(remoteWrites, [], `诊断不应有远端写调用：${JSON.stringify(remoteWrites)}`);

  // 凭据缺失时（全 skip 路径）同样只读
  const cfg = baseConfig();
  cfg.lucky.baseUrl = '';
  cfg.lucky.openToken = '';
  cfg.esa.accessKeyId = '';
  cfg.esa.accessKeySecret = '';
  cfg.esa.siteId = '';
  cfg.apps = [mkApp('app-1', 'appone', { esaEnabled: false })];
  writeCfg(cfg);
  const raw2 = fs.readFileSync(CFG, 'utf8');
  const ops2 = readOperations().length;
  const r2 = await diagnose('app-1');
  assert.equal(r2.status, 200);
  assert.equal(fs.readFileSync(CFG, 'utf8'), raw2);
  assert.equal(readOperations().length, ops2);
});

// ======================== 9. 既有端点兼容 ========================

test('既有 /api/app/precheck 与 /api/diagnostics/esa-cname 响应保持兼容', async () => {
  fullHealthyFixture();
  const pre = await http('/api/app/precheck?prefix=appone');
  assert.equal(pre.status, 200);
  assert.equal(pre.data.ok, true);
  assert.equal(typeof pre.data.precheck.ready, 'boolean');
  assert.equal(pre.data.precheck.prefix, 'appone');
  assert.equal(typeof pre.data.precheck.dns.ok, 'boolean');
  assert.equal(typeof pre.data.precheck.luckySsl.ok, 'boolean');
  assert.equal(typeof pre.data.precheck.esaSsl.ok, 'boolean');

  const diagRes = await http('/api/diagnostics/esa-cname');
  assert.equal(diagRes.status, 200);
  assert.equal(diagRes.data.ok, true);
  assert.equal(diagRes.data.rootDomain, 'alanmaster.top');
  assert.ok(Array.isArray(diagRes.data.items));
  const item = diagRes.data.items.find((i) => i.appId === 'app-1');
  assert.ok(item, '应返回应用诊断项');
  assert.equal(item.status, 'cname-missing', 'ESA 记录存在但无 alidns CNAME 时保持既有 cname-missing 判定');
});

// ======================== 10. 前端接线与行为 ========================

function readFrontend(rel) {
  return fs.readFileSync(path.join(ROOT, 'public', rel), 'utf8').replace(/\r\n/g, '\n');
}

test('前端静态：api.js 提供 diagnoseApp；apps.js 抽屉诊断区与动作按钮；main.js 绑定', () => {
  const apiSrc = readFrontend('js/api.js');
  assert.match(apiSrc, /diagnoseApp\s*[:=]/, 'api.js 应提供 diagnoseApp');
  assert.match(apiSrc, /\/api\/apps\/\$\{encodeURIComponent\(id\)\}\/diagnose/, 'diagnoseApp 应 GET /api/apps/:id/diagnose');

  const appsSrc = readFrontend('js/apps.js');
  assert.match(appsSrc, /data-drawer-action="diagnose"/, '抽屉应有诊断按钮');
  assert.match(appsSrc, /data-diagnose-action=/, '步骤应渲染动作按钮');
  assert.match(appsSrc, /diagnoseApp\(/, '应调用 api.diagnoseApp');
  assert.match(appsSrc, /escapeHtml\(/, '渲染文本应 escapeHtml');
  assert.match(appsSrc, /\bdeploy\s*:/, '应提供重新同步动作映射');
  assert.match(appsSrc, /['"]esa-enable['"]\s*:/, '应提供开通 ESA 动作映射');
  assert.match(appsSrc, /['"]esa-cname-fix['"]\s*:/, '应提供补 CNAME 动作映射');
  assert.match(appsSrc, /\brecheck\s*:/, '应提供重新探测动作映射');
  assert.match(appsSrc, /api\.deployPlan\(/, '重新同步应先 deployPlan');
  assert.match(appsSrc, /planHash/, '重新同步应带 planHash');
  assert.match(appsSrc, /api\.fixEsaCname\(/, '补 CNAME 应复用 /api/diagnostics/esa-cname/fix');
  assert.match(appsSrc, /api\.appRecheck\(/, '重新探测应复用 /api/apps/status/recheck');
  assert.match(appsSrc, /api\.enableDomain\(/, '开通 ESA 应复用 /api/esa/enable-domain');
  assert.match(appsSrc, /#\/settings/, '跳转设置应导航到 #/settings');
  assert.match(appsSrc, /confirmDialog\(/, '动作按钮应二次确认');

  const mainSrc = readFrontend('js/main.js');
  assert.match(mainSrc, /runAppDiagnose/, 'main.js 应引入 runAppDiagnose');
  assert.match(mainSrc, /handleDiagnoseAction/, 'main.js 应引入 handleDiagnoseAction');
  assert.match(mainSrc, /data-diagnose-action/, 'main.js 应处理步骤动作按钮点击');
});

test('前端行为：renderDiagnoseResult 渲染状态/标签/详情/动作并全部 escapeHtml', async () => {
  const jsDir = path.join(ROOT, 'public', 'js');
  const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-batch2-diagnose-fe-'));
  fs.cpSync(jsDir, copyDir, { recursive: true });
  fs.writeFileSync(path.join(copyDir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');

  const makeClassList = () => ({ add() {}, remove() {}, toggle() {}, contains: () => false });
  const createElementStub = (id) => ({
    id,
    value: '',
    checked: false,
    textContent: '',
    innerHTML: '',
    hidden: false,
    disabled: false,
    className: '',
    dataset: {},
    style: {},
    children: [],
    scrollTop: 0,
    scrollHeight: 0,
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
  });
  const elements = new Map();
  const getElement = (id) => {
    if (!elements.has(id)) elements.set(id, createElementStub(id));
    return elements.get(id);
  };
  const documentStub = {
    readyState: 'complete',
    hidden: false,
    documentElement: { setAttribute() {}, dataset: {} },
    body: { classList: makeClassList(), appendChild() {}, removeChild() {} },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => true,
    getElementById: (id) => getElement(id),
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: (tag) => createElementStub(tag),
    createTextNode: (text) => ({ textContent: text }),
    execCommand: () => false,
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
  stubGlobal('sessionStorage', storage());
  stubGlobal('localStorage', storage());
  stubGlobal('location', locationStub);
  stubGlobal('navigator', { clipboard: { writeText: async () => {} } });
  stubGlobal('requestAnimationFrame', () => 0);
  stubGlobal('cancelAnimationFrame', () => {});
  if (typeof globalThis.CustomEvent !== 'function') {
    stubGlobal('CustomEvent', class CustomEvent { constructor(type, opts = {}) { this.type = type; this.detail = opts.detail; } });
  }

  try {
    const apps = await import(pathToFileURL(path.join(copyDir, 'apps.js')).href);
    assert.equal(typeof apps.renderDiagnoseResult, 'function');
    assert.equal(typeof apps.runAppDiagnose, 'function');
    assert.equal(typeof apps.handleDiagnoseAction, 'function');

    const sample = {
      ok: true,
      appId: 'app-1',
      app: { id: 'app-1', name: 'App <One>', prefix: 'appone' },
      ready: false,
      steps: [
        { key: 'creds', label: '配置凭据就绪', status: 'ok', detail: 'Lucky 与 ESA 凭据已就绪', fixable: false, fixAction: null },
        { key: 'lucky', label: 'Lucky 网关与托管子规则', status: 'fail', detail: '缺少 <script>alert(1)</script> 子规则', fixable: true, fixAction: 'deploy' },
        { key: 'esa', label: 'ESA 加速域名与 CNAME', status: 'warn', detail: 'recordCname 为空', fixable: true, fixAction: 'esa-enable' },
        { key: 'ddns', label: 'Lucky DDNS 记录', status: 'fail', detail: '缺少 CNAME', fixable: true, fixAction: 'esa-cname-fix' },
        { key: 'cert', label: '证书覆盖', status: 'warn', detail: '证书临期 & 剩余 20 天', fixable: false, fixAction: null },
        { key: 'cdn', label: 'CDN 探测', status: 'fail', detail: 'HTTP 502 "bad"', fixable: true, fixAction: 'recheck' },
        { key: 'target', label: '回源可达性', status: 'skip', detail: '仅支持 http/https', fixable: false, fixAction: null },
      ],
    };
    const html = apps.renderDiagnoseResult(sample, 'app-1');
    assert.match(html, /诊断步骤|诊断/);
    assert.match(html, /配置凭据就绪/);
    assert.match(html, /Lucky 网关与托管子规则/);
    for (const cls of ['ok', 'fail', 'warn', 'skip']) {
      assert.match(html, new RegExp(`diagnose-step[^"]*\\b${cls}\\b`), `应渲染 ${cls} 状态样式`);
    }
    assert.ok(!html.includes('<script>alert(1)</script>'), 'detail 中的 HTML 必须被转义');
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), '应转义为实体');
    assert.ok(!html.includes('"bad"'), '双引号应转义');
    assert.match(html, /data-diagnose-action="deploy"/);
    assert.match(html, /data-diagnose-action="esa-enable"/);
    assert.match(html, /data-diagnose-action="esa-cname-fix"/);
    assert.match(html, /data-diagnose-action="recheck"/);
    assert.ok(!/data-diagnose-action="recheck"[^>]*disabled/.test(html), '可修复动作按钮不应禁用');
    assert.match(html, /data-app-id="app-1"/);

    // 状态为 ok/skip 且不可修复的步骤不应渲染动作按钮
    const okOnly = apps.renderDiagnoseResult({
      ok: true,
      appId: 'app-1',
      app: { id: 'app-1', name: 'A', prefix: 'a' },
      ready: true,
      steps: [{ key: 'creds', label: '配置凭据就绪', status: 'ok', detail: '已就绪', fixable: false, fixAction: null }],
    }, 'app-1');
    assert.ok(!okOnly.includes('data-diagnose-action='), '不可修复步骤不应渲染动作按钮');
    assert.match(okOnly, /全部通过|就绪/);
  } finally {
    for (const restore of restorers.reverse()) restore();
    try {
      fs.rmSync(copyDir, { recursive: true, force: true });
    } catch {
      // 忽略
    }
  }
});

test('前端行为：handleDiagnoseAction 复用写接口、二次确认并自动重新 diagnose', async () => {
  const jsDir = path.join(ROOT, 'public', 'js');
  const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-batch2-diagnose-act-'));
  fs.cpSync(jsDir, copyDir, { recursive: true });
  fs.writeFileSync(path.join(copyDir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');

  const makeClassList = () => ({ add() {}, remove() {}, toggle() {}, contains: () => false });
  const createElementStub = (id) => ({
    id,
    value: '',
    checked: false,
    textContent: '',
    innerHTML: '',
    hidden: false,
    disabled: false,
    className: '',
    dataset: {},
    style: {},
    children: [],
    scrollTop: 0,
    scrollHeight: 0,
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
  });
  const elements = new Map();
  const getElement = (id) => {
    if (!elements.has(id)) elements.set(id, createElementStub(id));
    return elements.get(id);
  };
  const documentStub = {
    readyState: 'complete',
    hidden: false,
    documentElement: { setAttribute() {}, dataset: {} },
    body: { classList: makeClassList(), appendChild() {}, removeChild() {} },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => true,
    getElementById: (id) => (id === 'confirm-modal' ? null : getElement(id)),
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: (tag) => createElementStub(tag),
    createTextNode: (text) => ({ textContent: text }),
    execCommand: () => false,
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
  let confirmResult = true;
  const confirmCalls = [];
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
    confirm: (msg) => {
      confirmCalls.push(msg);
      return confirmResult;
    },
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
  if (typeof globalThis.CustomEvent !== 'function') {
    stubGlobal('CustomEvent', class CustomEvent { constructor(type, opts = {}) { this.type = type; this.detail = opts.detail; } });
  }

  try {
    const apps = await import(pathToFileURL(path.join(copyDir, 'apps.js')).href);
    const stateNs = await import(pathToFileURL(path.join(copyDir, 'state.js')).href);
    const apiNs = await import(pathToFileURL(path.join(copyDir, 'api.js')).href);
    const { api } = apiNs;
    const calls = [];
    const originals = {};
    const patch = (obj, name, fn) => {
      originals[name] = obj[name];
      obj[name] = fn;
    };
    try {
      stateNs.state.config = {
        apps: [
          {
            id: 'app-1',
            name: 'App One',
            prefix: 'appone',
            target: 'http://192.168.1.50:8080',
            luckyEnabled: true,
            esaEnabled: true,
            status: 'failed',
          },
        ],
        lucky: { baseUrl: 'http://192.168.1.107:16601', openToken: 'tok' },
        esa: { rootDomain: 'alanmaster.top', siteId: 123, accessKeyId: 'ak', accessKeySecret: 'sk' },
        gateway: { listenIp: '::', listenPort: 8443, originScheme: 'http' },
      };
      stateNs.state.sites = [];
      // 表单输入（gatherConfig 会读取）
      getElement('lucky-base-url').value = 'http://192.168.1.107:16601';
      getElement('lucky-path-prefix').value = '/master';
      getElement('lucky-open-token').value = 'tok';
      getElement('esa-access-key-id').value = 'ak';
      getElement('esa-access-key-secret').value = 'sk';
      getElement('esa-site-id').value = '123';
      getElement('esa-root-domain').value = 'alanmaster.top';
      getElement('gateway-listen-ip').value = '::';
      getElement('gateway-listen-port').value = '8443';
      getElement('gateway-origin-scheme').value = 'http';
      getElement('gateway-origin-http-port').value = '8000';

      patch(api, 'diagnoseApp', async (id) => {
        calls.push(['diagnose', id]);
        return {
          ok: true,
          appId: id,
          app: { id, name: 'App One', prefix: 'appone' },
          ready: true,
          steps: [{ key: 'creds', label: '配置凭据就绪', status: 'ok', detail: '已就绪', fixable: false, fixAction: null }],
        };
      });
      patch(api, 'deployPlan', async (body) => {
        calls.push(['deployPlan', body]);
        return { ok: true, plan: { planHash: 'hash-1', lucky: {}, esa: {}, ddns: {}, blockingErrors: [], warnings: [] } };
      });
      patch(api, 'deploy', async (config, appId, parts, opts) => {
        calls.push(['deploy', appId, opts]);
        return { ok: true, config: stateNs.state.config, logs: [{ status: 'ok', detail: '完成' }] };
      });
      patch(api, 'enableDomain', async (domain, target) => {
        calls.push(['enableDomain', domain, target]);
        return { ok: true, created: true, message: 'ok' };
      });
      patch(api, 'fixEsaCname', async (id) => {
        calls.push(['fixEsaCname', id]);
        return { ok: true };
      });
      patch(api, 'appRecheck', async (id) => {
        calls.push(['appRecheck', id]);
        return { ok: true };
      });
      patch(api, 'fetchSummary', async () => ({ summary: { lucky: {} } }));
      patch(api, 'fetchEsaCnameDiagnostics', async () => ({ items: [] }));
      patch(api, 'appPrecheck', async () => ({ ok: true, precheck: { esaSsl: { ok: true } } }));
      patch(api, 'loadConfig', async () => ({ config: stateNs.state.config }));
      // 部署预演弹窗：默认确认
      const planModal = getElement('deploy-plan-modal');
      const okBtn = createElementStub('plan-ok');
      const cancelBtn = createElementStub('plan-cancel');
      const closeBtn = createElementStub('plan-close');
      planModal.querySelector = (sel) => {
        if (sel === '[data-deploy-plan-ok]') return okBtn;
        if (sel === '[data-deploy-plan-cancel]') return cancelBtn;
        if (sel === '[data-close-deploy-plan]') return closeBtn;
        return null;
      };
      planModal.classList = {
        add() {},
        remove() {
          // 模拟用户点击“确认执行”
          setTimeout(() => okBtn.onclick && okBtn.onclick(), 0);
        },
        toggle() {},
        contains: () => false,
      };

      // 1) deploy：先 plan 后 deploy(planHash+confirm)，完成后自动重新 diagnose
      calls.length = 0;
      confirmResult = true;
      const deployed = await apps.handleDiagnoseAction('deploy', 'app-1');
      assert.equal(deployed, true);
      assert.ok(calls.some((c) => c[0] === 'deployPlan' && Array.isArray(c[1].appIds) && c[1].appIds[0] === 'app-1'), 'deploy 应先 deployPlan({ appIds:[appId] })');
      const deployCall = calls.find((c) => c[0] === 'deploy');
      assert.ok(deployCall, '应调用 api.deploy');
      assert.equal(deployCall[1], 'app-1', '应单应用部署');
      assert.equal(deployCall[2].planHash, 'hash-1', '应带 planHash');
      assert.equal(deployCall[2].confirm, true, '应带 confirm:true');
      assert.ok(calls.some((c) => c[0] === 'diagnose' && c[1] === 'app-1'), '完成后应自动重新 diagnose');
      const planIdx = calls.findIndex((c) => c[0] === 'deployPlan');
      const deployIdx = calls.findIndex((c) => c[0] === 'deploy');
      const diagIdx = calls.findIndex((c) => c[0] === 'diagnose');
      assert.ok(planIdx < deployIdx && deployIdx < diagIdx, '顺序应为 plan → deploy → diagnose');

      // 2) deploy 取消：不执行 deploy，不重新 diagnose
      calls.length = 0;
      confirmResult = false;
      const cancelled = await apps.handleDiagnoseAction('deploy', 'app-1');
      assert.equal(cancelled, false);
      assert.equal(calls.filter((c) => c[0] === 'deploy').length, 0, '取消后不应执行部署');
      assert.equal(calls.filter((c) => c[0] === 'diagnose').length, 0, '取消后不应重新诊断');

      // 3) esa-enable：复用 api.enableDomain(cdn, nas)
      calls.length = 0;
      confirmResult = true;
      const enabled = await apps.handleDiagnoseAction('esa-enable', 'app-1');
      assert.equal(enabled, true);
      const enableCall = calls.find((c) => c[0] === 'enableDomain');
      assert.ok(enableCall, '应调用 api.enableDomain');
      assert.equal(enableCall[1], 'appone.cdn.alanmaster.top');
      assert.equal(enableCall[2], 'appone.nas.alanmaster.top');
      assert.ok(calls.some((c) => c[0] === 'diagnose' && c[1] === 'app-1'), '完成后应自动重新 diagnose');

      // 4) esa-cname-fix
      calls.length = 0;
      confirmResult = true;
      await apps.handleDiagnoseAction('esa-cname-fix', 'app-1');
      assert.ok(calls.some((c) => c[0] === 'fixEsaCname' && c[1] === 'app-1'));
      assert.ok(calls.some((c) => c[0] === 'diagnose' && c[1] === 'app-1'));

      // 5) recheck
      calls.length = 0;
      confirmResult = true;
      await apps.handleDiagnoseAction('recheck', 'app-1');
      assert.ok(calls.some((c) => c[0] === 'appRecheck' && c[1] === 'app-1'));
      assert.ok(calls.some((c) => c[0] === 'diagnose' && c[1] === 'app-1'));

      // 6) settings：导航到 #/settings
      calls.length = 0;
      locationStub.hash = '#/apps';
      await apps.handleDiagnoseAction('settings', 'app-1');
      assert.equal(locationStub.hash, '#/settings', 'settings 动作应导航到设置页');

      // 所有写动作都先经过 confirmDialog
      assert.ok(confirmCalls.length >= 5, '各写动作应弹二次确认');
    } finally {
      for (const [name, fn] of Object.entries(originals)) {
        // 仅恢复 api 上被 patch 的方法（通过重新赋值原引用）
        if (fn !== undefined) {
          try {
            api[name] = fn;
          } catch {
            // 忽略
          }
        }
      }
    }
  } finally {
    for (const restore of restorers.reverse()) restore();
    try {
      fs.rmSync(copyDir, { recursive: true, force: true });
    } catch {
      // 忽略
    }
  }
});
