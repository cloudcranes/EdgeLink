// F11 feature-ux-5 自定义域名（customDomain）+ 路径前缀门控（pathPrefix）离线测试。
// 覆盖：normalizeApp 字段/校验、nativeDomainOf/cdnDomainOf/frontHostsOf/isCustomDomainManaged、
//       validateDeployConfig/assertNoHostConflicts、buildLuckyProxy Domains/Locations 与 features 门控、
//       planDeploy（根域内/域外 customDomain）、PATCH preview/真实清理旧 host、DELETE dryRun/purge、
//       诊断 stepLucky/stepDdns/stepCert 与三键 app 投影、审计 Lucky/DDNS 识别、前端静态断言。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；
// global.fetch 区分测试服务器自身与 Lucky/探测目标（测试服务器请求走捕获的 realFetch）。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-batch4-custom-domain-'));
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
const normalize = require('../lib/normalize');
const deployLib = require('../lib/deploy');
const { defaultConfig, mergeConfig, sanitizeConfig } = require('../lib/config');
const { buildLuckyProxy, clearLuckyTokenCache } = require('../lib/lucky');
const { GATEWAY_RULE_NAME, PROXY_KEY_PREFIX } = require('../lib/constants');
const { _resetAuthRateLimit } = require('../middleware/auth');

const {
  normalizeApp,
  nativeDomainOf,
  cdnDomainOf,
  nasDomainOf,
  originHostOf,
  frontHostsOf,
  isCustomDomainManaged,
  assertNoHostConflicts,
  validateDeployConfig,
} = normalize;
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
  state.fetchCalls.push({ url: String(url), method, api, host: u.host, body });

  // Lucky API（测试配置 lucky.baseUrl 使用 192.168.1.107:16601）
  if (u.port !== '16601') {
    // 探测目标（cdn/target/DoH 等）返回 200
    const status = u.hostname === 'cloudflare-dns.com' ? 200 : 200;
    return { status, ok: true, text: async () => '', json: async () => ({}) };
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
  cfg.lucky.pathPrefix = '/master';
  cfg.lucky.openToken = 'lucky-open-token-value';
  cfg.lucky.ddnsTasks = { ipv6: 'T_AAAA', esa: 'T_CNAME', other: '' };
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

function esaCert(sans, days = 60) {
  return {
    id: `cert-${sans.join(',')}`,
    name: 'test-cert',
    commonName: sans[0] || '',
    sans,
    notAfter: new Date(Date.now() + days * 86400000).toISOString(),
    status: 'issued',
  };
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
  writeCfg(baseConfig());
});

afterEach(() => {
  clearLiveChecks();
});

// ======================== 1. normalizeApp 与派生函数 ========================

test('normalizeApp：customDomain/pathPrefix 默认空串，合法值规范化，legacy 字段保留', () => {
  const legacy = { id: 'a', prefix: 'blog', target: 'http://192.168.1.5:8080', externalDomain: 'blog.example.com', originDomain: 'home.example.com', originHostHeader: 'blog.example.com', enabled: true };
  const out = normalizeApp(legacy);
  assert.equal(out.customDomain, '');
  assert.equal(out.pathPrefix, '');
  assert.equal(out.externalDomain, 'blog.example.com');
  assert.equal(out.originDomain, 'home.example.com');
  assert.equal(out.originHostHeader, 'blog.example.com');
  assert.equal(out.enabled, undefined);

  const custom = normalizeApp({
    id: 'b',
    prefix: 'git',
    target: 'http://192.168.1.6:8080',
    customDomain: 'Git.Example.COM',
    pathPrefix: '/git/',
  });
  assert.equal(custom.customDomain, 'git.example.com');
  assert.equal(custom.pathPrefix, '/git');
  assert.equal(normalizeApp({ id: 'c', prefix: 'x', target: 'http://1.2.3.4', pathPrefix: '/' }).pathPrefix, '');
});

test('normalizeApp：非法 customDomain（泛域名/格式）与 pathPrefix 抛中文错误', () => {
  const base = { id: 'a', prefix: 'git', target: 'http://192.168.1.5:8080' };
  assert.throws(() => normalizeApp({ ...base, customDomain: '*.example.com' }), /自定义域名/);
  assert.throws(() => normalizeApp({ ...base, customDomain: 'not a domain' }), /自定义域名/);
  assert.throws(() => normalizeApp({ ...base, customDomain: 'git.example.com/path' }), /自定义域名/);
  assert.throws(() => normalizeApp({ ...base, pathPrefix: 'git' }), /路径前缀/);
  assert.throws(() => normalizeApp({ ...base, pathPrefix: '/a/b' }), /路径前缀/);
  assert.throws(() => normalizeApp({ ...base, pathPrefix: '/bad?x=1' }), /路径前缀/);
});

test('派生函数：nativeDomainOf/cdnDomainOf/frontHostsOf/isCustomDomainManaged 与 legacy 优先级', () => {
  const config = { esa: { rootDomain: 'alanmaster.top' } };
  const managed = { id: 'a', prefix: 'site', customDomain: 'git.alanmaster.top', target: 'http://x' };
  assert.equal(nasDomainOf(managed, config), 'site.nas.alanmaster.top', 'nasDomainOf 不变，仍按 prefix 派生');
  assert.equal(cdnDomainOf(managed, config), 'git.alanmaster.top');
  assert.equal(nativeDomainOf(managed, config), 'git.alanmaster.top');
  assert.deepEqual(frontHostsOf(managed, config), ['git.alanmaster.top']);
  assert.equal(isCustomDomainManaged(managed, config), true);

  const outside = { id: 'b', prefix: 'site', customDomain: 'git.other.com', target: 'http://x' };
  assert.equal(nativeDomainOf(outside, config), 'git.other.com');
  assert.equal(cdnDomainOf(outside, config), 'git.other.com');
  assert.deepEqual(frontHostsOf(outside, config), ['git.other.com']);
  assert.equal(isCustomDomainManaged(outside, config), false);

  const rootItself = { id: 'c', prefix: 'site', customDomain: 'alanmaster.top', target: 'http://x' };
  assert.equal(isCustomDomainManaged(rootItself, config), false, '根域本身不算托管自定义子域');

  const plain = { id: 'd', prefix: 'git', target: 'http://x' };
  assert.equal(nativeDomainOf(plain, config), 'git.nas.alanmaster.top');
  assert.equal(cdnDomainOf(plain, config), 'git.cdn.alanmaster.top');
  assert.deepEqual(frontHostsOf(plain, config), ['git.cdn.alanmaster.top']);

  const legacy = {
    id: 'e',
    prefix: 'blog',
    externalDomain: 'blog.example.com',
    originDomain: 'home.example.com',
    originHostHeader: 'blog.example.com',
    target: 'http://x',
  };
  assert.equal(cdnDomainOf(legacy, config), 'blog.example.com');
  assert.equal(nativeDomainOf(legacy, config), 'home.example.com', '未设 customDomain 时等同 nasDomainOf（legacy originDomain 优先）');
  assert.equal(originHostOf(legacy, config), 'blog.example.com');
  assert.deepEqual(frontHostsOf(legacy, config), ['blog.example.com']);
  assert.equal(isCustomDomainManaged(legacy, config), false);

  const customOverridesLegacy = { id: 'f', prefix: 'blog', customDomain: 'docs.example.com', externalDomain: 'old.example.com', originDomain: 'old.home.com', target: 'http://x' };
  assert.equal(cdnDomainOf(customOverridesLegacy, config), 'docs.example.com');
  assert.equal(nativeDomainOf(customOverridesLegacy, config), 'docs.example.com');
});

// ======================== 2. 冲突校验 ========================

test('assertNoHostConflicts/validateDeployConfig：customDomain 冲突、裸根域、泛域名均拒绝（含域名与应用名）', () => {
  const rootConfig = () => {
    const cfg = baseConfig();
    cfg.apps = [];
    return cfg;
  };

  // 与其它应用的 cdnDomainOf 冲突
  let cfg = rootConfig();
  cfg.apps = [
    mkApp('a', 'appone'),
    { ...mkApp('b', 'apptwo'), customDomain: 'appone.cdn.alanmaster.top' },
  ];
  assert.throws(() => validateDeployConfig(cfg), (err) => /自定义域名/.test(err.message) && /appone\.cdn\.alanmaster\.top/.test(err.message) && /App apptwo|apptwo/.test(err.message));

  // 与其它应用的 nasDomainOf 冲突
  cfg = rootConfig();
  cfg.apps = [
    mkApp('a', 'appone'),
    { ...mkApp('b', 'apptwo'), customDomain: 'appone.nas.alanmaster.top' },
  ];
  assert.throws(() => assertNoHostConflicts(cfg.apps, cfg), (err) => err.status === 400 && /自定义域名/.test(err.message) && /appone\.nas\.alanmaster\.top/.test(err.message));

  // 与其它应用 customDomain 冲突
  cfg = rootConfig();
  cfg.apps = [
    { ...mkApp('a', 'a'), customDomain: 'dup.example.com' },
    { ...mkApp('b', 'b'), customDomain: 'dup.example.com' },
  ];
  assert.throws(() => validateDeployConfig(cfg), /自定义域名|冲突/);

  // 裸根域
  cfg = rootConfig();
  cfg.apps = [{ ...mkApp('a', 'a'), customDomain: 'alanmaster.top' }];
  assert.throws(() => validateDeployConfig(cfg), (err) => /自定义域名/.test(err.message) && /根域/.test(err.message));

  // 泛域名（绕过 normalizeApp 直接传入原始对象）
  cfg = rootConfig();
  cfg.apps = [{ ...mkApp('a', 'a'), customDomain: '*.alanmaster.top' }];
  assert.throws(() => assertNoHostConflicts(cfg.apps, cfg), (err) => err.status === 400 && /自定义域名/.test(err.message) && /泛域名/.test(err.message));

  // 合法 customDomain 通过
  cfg = rootConfig();
  cfg.apps = [
    mkApp('a', 'appone'),
    { ...mkApp('b', 'apptwo'), customDomain: 'git.alanmaster.top' },
  ];
  assert.doesNotThrow(() => validateDeployConfig(cfg));
  assert.doesNotThrow(() => assertNoHostConflicts(cfg.apps, cfg));

  // legacy 无 customDomain：重复外网域名仍报原有错误
  cfg = rootConfig();
  cfg.apps = [
    { ...mkApp('a', 'same'), externalDomain: 'same.example.com' },
    { ...mkApp('b', 'other'), externalDomain: 'same.example.com' },
  ];
  assert.throws(() => validateDeployConfig(cfg), /外网域名不能重复/);
});

// ======================== 3. features 门控与 buildLuckyProxy ========================

test('config.features：默认 luckyLocationPath=false；mergeConfig 严格布尔化且缺省保留 base；sanitizeConfig 原样保留', () => {
  assert.deepEqual(defaultConfig().features, { luckyLocationPath: false });
  const def = defaultConfig();
  assert.equal(mergeConfig(def, {}).features.luckyLocationPath, false);
  assert.equal(mergeConfig(def, { features: { luckyLocationPath: 'true' } }).features.luckyLocationPath, false);
  assert.equal(mergeConfig(def, { features: { luckyLocationPath: 1 } }).features.luckyLocationPath, false);
  assert.equal(mergeConfig(def, { features: { luckyLocationPath: true } }).features.luckyLocationPath, true);
  const existing = mergeConfig(def, { features: { luckyLocationPath: true } });
  assert.equal(mergeConfig(existing, {}).features.luckyLocationPath, true, 'incoming 未带 features 时保留 base');
  assert.equal(mergeConfig(existing, { esa: { rootDomain: 'keep.top' } }).features.luckyLocationPath, true);
  const sanitized = sanitizeConfig(existing);
  assert.deepEqual(sanitized.features, { luckyLocationPath: true });
  assert.deepEqual(existing.features, { luckyLocationPath: true }, 'sanitizeConfig 不修改原配置');
});

test('buildLuckyProxy：无 customDomain 行为不变；有 customDomain 用其作 Domains；pathPrefix 仅门控开启时生效', () => {
  const config = { esa: { rootDomain: 'alanmaster.top' }, lucky: {}, features: { luckyLocationPath: false } };
  const plain = { id: 'p1', name: 'Plain', prefix: 'demo', target: 'http://192.168.1.5:8080', luckyEnabled: true };
  let proxy = buildLuckyProxy(plain, config);
  assert.deepEqual(proxy.Domains, ['demo.nas.alanmaster.top']);
  assert.deepEqual(proxy.Locations, ['http://192.168.1.5:8080']);

  const withPrefix = { ...plain, pathPrefix: '/git' };
  proxy = buildLuckyProxy(withPrefix, config);
  assert.deepEqual(proxy.Locations, ['http://192.168.1.5:8080'], '门控关闭时忽略 pathPrefix 且不抛错');

  const gateOffMissing = buildLuckyProxy({ ...plain, pathPrefix: 'not-valid' }, { ...config, features: {} });
  assert.deepEqual(gateOffMissing.Locations, ['http://192.168.1.5:8080'], '门控缺省关闭时忽略非法 pathPrefix');

  const gateOn = { ...config, features: { luckyLocationPath: true } };
  proxy = buildLuckyProxy(withPrefix, gateOn);
  assert.deepEqual(proxy.Locations, ['http://192.168.1.5:8080/git']);

  proxy = buildLuckyProxy({ ...withPrefix, target: 'http://192.168.1.5:8080/' }, gateOn);
  assert.deepEqual(proxy.Locations, ['http://192.168.1.5:8080/git'], 'target 末尾斜杠规范化避免 //');

  const custom = { ...plain, prefix: 'site', customDomain: 'git.alanmaster.top' };
  proxy = buildLuckyProxy(custom, gateOn);
  assert.deepEqual(proxy.Domains, ['git.alanmaster.top'], 'customDomain 成为 Lucky Domains');
  assert.deepEqual(proxy.Locations, ['http://192.168.1.5:8080'], '未设 pathPrefix 时 Locations 仍为 target');
});

// ======================== 4. planDeploy ========================

test('planDeploy：根域内 customDomain 用其作 ESA 域名，CNAME sub 相对根域，AAAA 仍按 prefix 派生', async () => {
  const cfg = baseConfig();
  cfg.apps = [mkApp('app-cd', 'site', { name: 'Git App', customDomain: 'git.alanmaster.top' })];
  writeCfg(cfg);
  state.rules = [gatewayRule([])];
  state.esaCerts = [esaCert(['git.alanmaster.top'])];
  state.esaRecords = [
    esaRecord('git.alanmaster.top', 'git.alanmaster.top.a1.inittt.com', 'site.nas.alanmaster.top'),
  ];
  state.tasks = [
    { TaskKey: 'T_CNAME', DNS: { Name: 'alidns' }, Records: [] },
    { TaskKey: 'T_AAAA', DNS: { Name: 'alidns' }, Records: [] },
  ];
  state.taskDetailByKey = { T_CNAME: { TaskKey: 'T_CNAME', Records: [] }, T_AAAA: { TaskKey: 'T_AAAA', Records: [] } };

  const plan = await deployLib.planDeploy(cfg, { parts: ['esa'] });
  assert.deepEqual(plan.blockingErrors, []);
  assert.deepEqual(plan.esa.domainsCreate, []);
  assert.equal(plan.esa.domainsExist[0].domain, 'git.alanmaster.top');
  const cnameAdd = plan.ddns.add.find((x) => x.type === 'CNAME');
  assert.ok(cnameAdd, '应产生 CNAME add 期望');
  assert.equal(cnameAdd.sub, 'git', '根域内 customDomain 的 CNAME sub 应为相对根域子域');
  assert.equal(cnameAdd.siteRoot, 'alanmaster.top');
  assert.equal(cnameAdd.domain, 'git.alanmaster.top');
  assert.equal(cnameAdd.target, 'git.alanmaster.top.a1.inittt.com');
  const aaaaAdd = plan.ddns.add.find((x) => x.type === 'AAAA');
  assert.ok(aaaaAdd, 'AAAA 仍按 prefix 派生');
  assert.equal(aaaaAdd.sub, 'site.nas');
  assert.equal(aaaaAdd.siteRoot, 'alanmaster.top');
  assert.equal(plan.warnings.length, 0);
  const cnameEntry = plan.esa.cnames.find((x) => x.appId === 'app-cd');
  assert.equal(cnameEntry.sub, 'git');
  assert.equal(cnameEntry.status, 'add');
  const aaaaEntry = plan.esa.aaaa.find((x) => x.appId === 'app-cd');
  assert.equal(aaaaEntry.sub, 'site.nas');
  assert.equal(aaaaEntry.status, 'add');
});

test('planDeploy：域外 customDomain 不产生 CNAME 期望、给手动 warning、不阻断，AAAA 仍按 prefix', async () => {
  const cfg = baseConfig();
  cfg.apps = [mkApp('app-out', 'site', { name: 'Outside', customDomain: 'git.other.com' })];
  writeCfg(cfg);
  state.rules = [gatewayRule([])];
  state.esaCerts = [esaCert(['git.other.com'])];
  state.esaRecords = [
    esaRecord('git.other.com', 'git.other.com.a1.inittt.com', 'site.nas.alanmaster.top'),
  ];
  state.tasks = [
    { TaskKey: 'T_CNAME', DNS: { Name: 'alidns' }, Records: [] },
    { TaskKey: 'T_AAAA', DNS: { Name: 'alidns' }, Records: [] },
  ];

  const plan = await deployLib.planDeploy(cfg, { parts: ['esa'] });
  assert.deepEqual(plan.blockingErrors, [], '域外 customDomain 不阻断');
  assert.equal(plan.ddns.add.some((x) => x.type === 'CNAME'), false, '不产生 CNAME add 期望');
  assert.equal(plan.ddns.update.some((x) => x.type === 'CNAME'), false, '不产生 CNAME update 期望');
  assert.ok(
    plan.warnings.some((w) => /自定义域名 git\.other\.com 不在根域 alanmaster\.top 下/.test(w) && /CNAME/.test(w) && /site\.nas\.alanmaster\.top/.test(w)),
    `应包含手动 CNAME 警告：${JSON.stringify(plan.warnings)}`,
  );
  assert.equal(plan.esa.domainsExist[0].domain, 'git.other.com');
  const aaaaAdd = plan.ddns.add.find((x) => x.type === 'AAAA');
  assert.ok(aaaaAdd, 'AAAA 仍按 prefix 处理');
  assert.equal(aaaaAdd.sub, 'site.nas');
});

// ======================== 5. PATCH /api/apps/:id ========================

test('PATCH preview：报告 oldHost/newHost 与 willDeleteOldCdn/willDeleteOldDdnsCname，changed 含新字段且不写盘不调用远端', async () => {
  const cfg = baseConfig();
  cfg.apps = [mkApp('app-cd', 'site', { name: 'Git App', customDomain: 'old.alanmaster.top', status: 'live' })];
  writeCfg(cfg);
  state.rules = [gatewayRule([])];
  state.esaRecords = [
    esaRecord('old.alanmaster.top', 'old.alanmaster.top.a1.inittt.com', 'site.nas.alanmaster.top'),
  ];
  const beforeRaw = fs.readFileSync(CFG, 'utf8');

  const r = await http('/api/apps/app-cd?preview=1', {
    method: 'PATCH',
    body: { customDomain: 'new.alanmaster.top' },
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.preview, true);
  assert.equal(r.data.plan.oldHost, 'old.alanmaster.top');
  assert.equal(r.data.plan.newHost, 'new.alanmaster.top');
  assert.equal(r.data.plan.willDeleteOldCdn, true);
  assert.equal(r.data.plan.willDeleteOldDdnsCname, true);
  assert.ok(r.data.plan.changed.includes('customDomain'));
  assert.ok(r.data.plan.changed.includes('pathPrefix') === false);
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, 'preview 不应写盘');
  assert.equal(state.esaDeletes.length, 0, 'preview 不应删除 ESA 域名');
  assert.equal(state.ddnsPuts.length, 0, 'preview 不应改写 DDNS');
  assert.equal(state.rulePuts.length, 0, 'preview 不应调用 Lucky');

  // 仅改 pathPrefix 也可预览，changed 含 pathPrefix
  const r2 = await http('/api/apps/app-cd?preview=1', {
    method: 'PATCH',
    body: { pathPrefix: '/git' },
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.data.plan.after.pathPrefix, '/git');
  assert.ok(r2.data.plan.changed.includes('pathPrefix'));
  assert.equal(r2.data.plan.willDeleteOldCdn, false, '仅 pathPrefix 变更不应删除旧域名');
  assert.equal(r2.data.plan.willDeleteOldDdnsCname, false);
});

test('PATCH 真实改 customDomain：清理旧 ESA 域名与旧 DDNS 记录且不误删新 host，部署写入新 host', async () => {
  const cfg = baseConfig();
  cfg.apps = [mkApp('app-cd', 'site', { name: 'Git App', customDomain: 'old.alanmaster.top', status: 'live' })];
  writeCfg(cfg);
  state.rules = [gatewayRule([])];
  state.esaCerts = [esaCert(['new.alanmaster.top'])];
  state.esaRecords = [
    esaRecord('old.alanmaster.top', 'old.alanmaster.top.a1.inittt.com', 'site.nas.alanmaster.top'),
  ];
  state.tasks = [
    { TaskKey: 'T_CNAME', DNS: { Name: 'alidns' }, Records: [] },
    { TaskKey: 'T_AAAA', DNS: { Name: 'alidns' }, Records: [] },
  ];
  state.taskDetailByKey = {
    T_CNAME: {
      TaskKey: 'T_CNAME',
      Records: [
        nestedRecord('CNAME', 'old', { CNAMEContent: 'old.alanmaster.top.a1.inittt.com' }),
        nestedRecord('CNAME', 'keep', { CNAMEContent: 'keep.alanmaster.top.a1.inittt.com' }),
      ],
    },
    T_AAAA: {
      TaskKey: 'T_AAAA',
      Records: [nestedRecord('AAAA', 'site.nas', { ipv6Address: '{ipv6Addr}' })],
    },
  };
  state.tasks[0].Records = state.taskDetailByKey.T_CNAME.Records;
  state.tasks[1].Records = state.taskDetailByKey.T_AAAA.Records;

  const r = await http('/api/apps/app-cd', {
    method: 'PATCH',
    body: { customDomain: 'new.alanmaster.top' },
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(readCfgFile().apps[0].customDomain, 'new.alanmaster.top');

  // 旧 ESA 域名按 recordId 删除
  assert.ok(state.esaDeletes.includes('esa-old.alanmaster.top'), `应删除旧 ESA 域名：${JSON.stringify(state.esaDeletes)}`);
  // 旧 DDNS 记录清理：CNAME sub=old（相对子域）；prefix 未变，旧 prefix 派生 site.nas 与
  // 新配置实际写入目标相同（部署幂等更新），不先删；不删除新 host
  const cleanupPut = state.ddnsPuts[0];
  assert.ok(cleanupPut, '应至少 PUT 一次 DDNS 清理旧记录');
  const removedTargets = r.data.logs.find((l) => /DDNS/.test(String(l.step)));
  assert.ok(removedTargets && removedTargets.status === 'ok', '日志应记录 DDNS 旧记录已删除');
  assert.match(String(removedTargets.detail), /old \(CNAME\)/);
  assert.doesNotMatch(String(removedTargets.detail), /site\.nas/);
  assert.doesNotMatch(String(removedTargets.detail), /new/);

  // 部署后新 host 生效：Lucky 托管子规则 Domains=[new...]，ESA 新建 new 记录
  const lastPut = state.rulePuts[state.rulePuts.length - 1];
  const managed = (lastPut?.ProxyList || []).find((p) => p.Key === managedKey('app-cd'));
  assert.ok(managed, 'PUT 应包含托管子规则');
  assert.deepEqual(managed.Domains, ['new.alanmaster.top']);
  assert.ok(state.esaCreates.some((c) => c.recordName === 'new.alanmaster.top'), '应创建新 ESA 域名');
  // 最终 DDNS：新 CNAME sub=new 已写入，旧 old 已删除，keep 保留
  const cnameTask = state.taskDetailByKey.T_CNAME;
  const subs = cnameTask.Records.map((x) => x.SyncRecordData?.SubDomainName || x.SubDomain || '');
  assert.ok(!subs.includes('old'), '旧 CNAME old 应被清理');
  assert.ok(subs.includes('new'), '新 CNAME new 应写入');
  assert.ok(subs.includes('keep'), '其它 CNAME 应保留');
  const aaaaSubs = state.taskDetailByKey.T_AAAA.Records.map((x) => x.SyncRecordData?.SubDomainName || x.SubDomain || '');
  assert.ok(aaaaSubs.includes('site.nas'), 'AAAA 应按 prefix 重新同步');
});

test('PATCH 校验与冲突：非法 pathPrefix/customDomain 返回 400；与其它应用冲突返回 400；强口令请求头放行', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    mkApp('app-a', 'appa', { customDomain: 'a.example.com' }),
    mkApp('app-b', 'appb', { customDomain: 'b.example.com' }),
  ];
  writeCfg(cfg);

  let r = await http('/api/apps/app-b?preview=1', {
    method: 'PATCH',
    body: { customDomain: 'a.example.com' },
  });
  assert.equal(r.status, 400);
  assert.equal(r.data.ok, false);
  assert.match(String(r.data.error), /自定义域名|冲突|a\.example\.com/);

  r = await http('/api/apps/app-b?preview=1', {
    method: 'PATCH',
    body: { pathPrefix: '/bad/path' },
  });
  assert.equal(r.status, 400);
  assert.match(String(r.data.error), /路径前缀/);

  r = await http('/api/apps/app-b?preview=1', {
    method: 'PATCH',
    body: { customDomain: '*.example.com' },
  });
  assert.equal(r.status, 400);
  assert.match(String(r.data.error), /自定义域名/);

  // 强口令：不带请求头 401；带正确请求头可预览；弱口令不再此配置
  cfg.panel.token = STRONG_TOKEN;
  writeCfg(cfg);
  _resetAuthRateLimit();
  r = await http('/api/apps/app-b?preview=1', {
    method: 'PATCH',
    body: { pathPrefix: '/git' },
  });
  assert.equal(r.status, 401);
  r = await http('/api/apps/app-b?preview=1', {
    method: 'PATCH',
    headers: { [X_HEADER]: STRONG_TOKEN },
    body: { pathPrefix: '/git' },
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.plan.after.pathPrefix, '/git');
});

// ======================== 6. DELETE /api/apps/:id ========================

test('DELETE dryRun+purge：ESA 域名用 cdnDomainOf，DDNS targets 按显式 host 推导', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    mkApp('app-cd', 'site', { name: 'Git App', customDomain: 'git.alanmaster.top', luckyEnabled: false }),
  ];
  writeCfg(cfg);
  state.rules = [gatewayRule([])];

  const r = await http('/api/apps/app-cd?purge=1&dryRun=1', { method: 'DELETE' });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.dryRun, true);
  assert.equal(r.data.plan.willRemove.esaDomain, 'git.alanmaster.top');
  assert.equal(r.data.plan.willRemove.ddnsRecord, 'git (CNAME) + site.nas (AAAA)');

  // legacy 无 customDomain：行为保持
  const cfgLegacy = baseConfig();
  cfgLegacy.apps = [mkApp('app-1', 'app1', { luckyEnabled: false })];
  writeCfg(cfgLegacy);
  const legacy = await http('/api/apps/app-1?purge=1&dryRun=1', { method: 'DELETE' });
  assert.equal(legacy.data.plan.willRemove.esaDomain, 'app1.cdn.alanmaster.top');
  assert.equal(legacy.data.plan.willRemove.ddnsRecord, 'app1.cdn (CNAME) + app1.nas (AAAA)');
});

test('DELETE purge 真实执行：按显式 host 删除 ESA 与 DDNS CNAME/AAAA', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    mkApp('app-cd', 'site', { name: 'Git App', customDomain: 'git.alanmaster.top', luckyEnabled: false }),
  ];
  writeCfg(cfg);
  state.rules = [gatewayRule([])];
  state.esaRecords = [
    esaRecord('git.alanmaster.top', 'git.alanmaster.top.a1.inittt.com', 'site.nas.alanmaster.top'),
  ];
  state.tasks = [
    { TaskKey: 'T_CNAME', DNS: { Name: 'alidns' }, Records: [] },
    { TaskKey: 'T_AAAA', DNS: { Name: 'alidns' }, Records: [] },
  ];
  state.taskDetailByKey = {
    T_CNAME: {
      TaskKey: 'T_CNAME',
      Records: [
        nestedRecord('CNAME', 'git', { CNAMEContent: 'git.alanmaster.top.a1.inittt.com' }),
        nestedRecord('CNAME', 'keep', { CNAMEContent: 'keep.alanmaster.top.a1.inittt.com' }),
      ],
    },
    T_AAAA: {
      TaskKey: 'T_AAAA',
      Records: [
        nestedRecord('AAAA', 'site.nas', { ipv6Address: '{ipv6Addr}' }),
        nestedRecord('AAAA', 'keep.nas', { ipv6Address: '{ipv6Addr}' }),
      ],
    },
  };
  state.tasks[0].Records = state.taskDetailByKey.T_CNAME.Records;
  state.tasks[1].Records = state.taskDetailByKey.T_AAAA.Records;

  const r = await http('/api/apps/app-cd?purge=1&confirm=app-cd', { method: 'DELETE' });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.esaRemoved, true);
  assert.equal(r.data.ddnsRemoved, true);
  assert.ok(state.esaDeletes.includes('esa-git.alanmaster.top'));
  const subs = (key) =>
    state.taskDetailByKey[key].Records.map((x) => x.SyncRecordData?.SubDomainName || x.SubDomain || '');
  assert.deepEqual(subs('T_CNAME'), ['keep'], '仅删除 git CNAME');
  assert.deepEqual(subs('T_AAAA'), ['keep.nas'], '仅删除 site.nas AAAA');
  assert.equal(readCfgFile().apps.length, 0, '配置中应移除应用');
});

// ======================== 7. 诊断 ========================

function diagnoseFixture(customDomain, { outside = false } = {}) {
  const cfg = baseConfig();
  cfg.apps = [mkApp('app-cd', 'site', { name: 'Git App', customDomain, target: 'http://192.168.1.50:8080' })];
  writeCfg(cfg);
  state.rules = [
    gatewayRule([
      {
        Key: managedKey('app-cd'),
        Enable: true,
        Domains: [customDomain],
        Locations: ['http://192.168.1.50:8080'],
      },
    ]),
  ];
  state.esaRecords = [esaRecord(customDomain, `${customDomain}.a1.inittt.com`, 'site.nas.alanmaster.top')];
  state.esaCerts = [
    {
      id: 'cert-esa',
      commonName: customDomain,
      sans: [customDomain],
      notAfter: new Date(Date.now() + 90 * 86400000).toISOString(),
    },
  ];
  state.ssl = [
    {
      Key: 'ssl-1',
      Remark: '*.nas.alanmaster.top',
      ExtParams: { SubDomainList: ['*.nas.alanmaster.top'] },
      CertsInfo: { NotAfterTime: new Date(Date.now() + 60 * 86400000).toISOString() },
    },
  ];
  state.tasks = [
    {
      TaskKey: 'T_CNAME',
      DNS: { Name: 'alidns' },
      Records: outside
        ? []
        : [nestedRecord('CNAME', 'git', { CNAMEContent: `${customDomain}.a1.inittt.com` })],
    },
    {
      TaskKey: 'T_AAAA',
      DNS: { Name: 'alidns' },
      Records: [nestedRecord('AAAA', 'site.nas', { ipv6Address: '{ipv6Addr}' })],
    },
  ];
  return cfg;
}

test('诊断：根域内 customDomain 应用 stepLucky 期望 customDomain、stepEsa/stepDdns/stepCert 正常，app 投影仍三键', async () => {
  diagnoseFixture('git.alanmaster.top');
  const r = await http('/api/apps/app-cd/diagnose');
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.deepEqual(r.data.app, { id: 'app-cd', name: 'Git App', prefix: 'site' });
  assert.deepEqual(Object.keys(r.data.app).sort(), ['id', 'name', 'prefix']);
  const step = (key) => r.data.steps.find((s) => s.key === key);
  assert.equal(step('lucky').status, 'ok');
  assert.match(step('lucky').detail, /git\.alanmaster\.top/);
  assert.equal(step('esa').status, 'ok');
  assert.match(step('esa').detail, /git\.alanmaster\.top/);
  assert.equal(step('ddns').status, 'ok');
  assert.match(step('ddns').detail, /git\.alanmaster\.top/);
  assert.match(step('ddns').detail, /site\.nas\.alanmaster\.top/);
  assert.equal(step('cert').status, 'ok');
  assert.equal(step('cdn').status, 'ok');
  assert.equal(step('target').status, 'ok');
});

test('诊断：域外 customDomain stepDdns 不误报 fail（提示手动配置），app 投影仍三键', async () => {
  diagnoseFixture('git.other.com', { outside: true });
  const r = await http('/api/apps/app-cd/diagnose');
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.app, { id: 'app-cd', name: 'Git App', prefix: 'site' });
  const step = (key) => r.data.steps.find((s) => s.key === key);
  assert.equal(step('lucky').status, 'ok');
  assert.equal(step('esa').status, 'ok');
  const ddns = step('ddns');
  assert.notEqual(ddns.status, 'fail', '域外自定义域名不应误报 fail');
  assert.ok(['warn', 'skip'].includes(ddns.status), `期望 warn/skip，实际 ${ddns.status}`);
  assert.match(ddns.detail, /手动|不在根域|自定义域名/);
  assert.match(ddns.detail, /git\.other\.com/);
});

// ======================== 8. 审计 ========================

test('GET /api/audit：customDomain 应用 Lucky 子规则与 DDNS CNAME 被正确识别，不报缺失', async () => {
  const cfg = baseConfig();
  cfg.apps = [mkApp('app-cd', 'site', { name: 'Git App', customDomain: 'git.alanmaster.top' })];
  writeCfg(cfg);
  state.rules = [
    gatewayRule([
      {
        Key: managedKey('app-cd'),
        Enable: true,
        WebAuth: false,
        Domains: ['git.alanmaster.top'],
        Locations: ['http://192.168.1.50:8080'],
      },
    ]),
  ];
  state.esaRecords = [
    esaRecord('git.alanmaster.top', 'git.alanmaster.top.a1.inittt.com', 'site.nas.alanmaster.top'),
  ];
  state.tasks = [
    {
      TaskKey: 'T_CNAME',
      DNS: { Name: 'alidns' },
      Records: [
        { Key: 'c-1', Type: 'CNAME', DomainName: 'alanmaster.top', SubDomain: 'git', CNAMEContent: 'git.alanmaster.top.a1.inittt.com' },
      ],
    },
  ];

  const r = await http('/api/audit');
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  const types = (r.data.issues || []).map((i) => i.type);
  assert.equal(types.includes('lucky-missing'), false, `不应报 lucky-missing：${JSON.stringify(r.data.issues)}`);
  assert.equal(types.includes('lucky-cname-missing'), false, `不应报 lucky-cname-missing：${JSON.stringify(r.data.issues)}`);
  assert.equal(types.includes('esa-missing'), false);
  assert.deepEqual(types, []);
});

// ======================== 9. 前端静态 ========================

function readFrontend(rel) {
  return fs.readFileSync(path.join(ROOT, 'public', rel), 'utf8').replace(/\r\n/g, '\n');
}

test('前端静态：index.html 高级区含 #app-custom-domain/#app-path-prefix 与门控提示', () => {
  const html = readFrontend('index.html');
  assert.ok(html.includes('id="app-custom-domain"'), '应包含 #app-custom-domain');
  assert.ok(html.includes('id="app-path-prefix"'), '应包含 #app-path-prefix');
  assert.ok(html.includes('git.example.com'), '自定义域名 placeholder 应给示例');
  assert.match(html, /<input[^>]*id="app-path-prefix"[^>]*disabled/, '路径前缀默认 disabled');
  assert.ok(
    html.includes('路径前缀需 Lucky 路径匹配实测后开启（config.features.luckyLocationPath=true）'),
    '路径前缀应提示门控开关',
  );
  assert.match(html, /<details[^>]*id="app-advanced"/, '应有高级折叠区');
  assert.match(html, /留空则使用 \{prefix\}\.cdn\.\{root\}|留空则使用/, '应说明留空默认域名规则');
});

test('前端静态：state.js cdnDomainFor 优先 customDomain；apps.js 在 reset 前读取新字段并支持编辑回填/门控', () => {
  const stateSrc = readFrontend('js/state.js');
  const cdnStart = stateSrc.indexOf('export function cdnDomainFor');
  assert.notEqual(cdnStart, -1);
  const cdnEnd = stateSrc.indexOf('export function originHostFor', cdnStart);
  const cdnRegion = stateSrc.slice(cdnStart, cdnEnd);
  assert.match(cdnRegion, /app\.customDomain/, 'cdnDomainFor 应检查 customDomain');
  assert.ok(
    cdnRegion.indexOf('customDomain') < cdnRegion.indexOf('externalDomain'),
    'customDomain 应优先于 legacy externalDomain',
  );

  const appsSrc = readFrontend('js/apps.js');
  const addStart = appsSrc.indexOf('export async function addOrUpdateApp(');
  const editStart = appsSrc.indexOf('export function editApp(', addStart);
  const region = appsSrc.slice(addStart, editStart);
  const resetIdx = region.search(/['"]app-form['"]\)\s*\.reset\(\)/);
  assert.notEqual(resetIdx, -1, '应能找到 app-form.reset()');
  const customRead = region.search(/\$\(\s*['"]app-custom-domain['"]\s*\)\s*\.value/);
  const prefixRead = region.search(/\$\(\s*['"]app-path-prefix['"]\s*\)\s*\.value/);
  assert.ok(customRead > -1 && customRead < resetIdx, '应在 reset 之前读取 customDomain');
  assert.ok(prefixRead > -1 && prefixRead < resetIdx, '应在 reset 之前读取 pathPrefix');
  assert.doesNotMatch(region.slice(resetIdx), /app-custom-domain/, 'reset 之后不应再读取 app-custom-domain');
  assert.match(region, /customDomain/, '保存/previewBody 应携带 customDomain');
  assert.match(region, /pathPrefix/, '保存/previewBody 应携带 pathPrefix');
  assert.doesNotMatch(region, /escapeHtml\(/, '确认框文案由 confirmDialog 以 textContent 渲染，不应预先做 HTML 转义');
  assert.match(region, /自定义域名/, '同步预览应展示自定义域名');
  assert.match(region, /路径前缀/, '同步预览应展示路径前缀');

  const editRegion = appsSrc.slice(editStart, appsSrc.indexOf('export async function deleteApp(', editStart));
  assert.match(editRegion, /app-custom-domain/, 'editApp 应回填 customDomain');
  assert.match(editRegion, /app-path-prefix/, 'editApp 应回填 pathPrefix');
  assert.match(editRegion, /\.open\s*=\s*true/, 'editApp 应展开高级区');
  assert.match(editRegion, /luckyLocationPath/, 'editApp/门控应检查 luckyLocationPath');

  assert.match(appsSrc, /app\.customDomain/, 'renderApps 搜索 hay 应包含 customDomain');
  assert.match(appsSrc, /cdnDomainFor/, 'renderApps 应使用 cdnDomainFor（优先 customDomain）');
  assert.match(appsSrc, /addOrUpdateApp[\s\S]*?legacy|\bexternalDomain\b/, '编辑模式应保留 legacy externalDomain 处理');
});
