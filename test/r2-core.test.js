// R2 核心正确性修复回归（B1–B4、E1、C4，离线）：
// B1 GET /api/audit 缺 Lucky 子规则不崩溃且继续后续检查，停用 Lucky 应用不误报；
// B2 deploy() 传 Set 给 validateDeployConfig 的校验口径修复（仅部分部署不校验未选凭据）；
// B3 POST /api/deploy 证书预检跳过 esaEnabled=false；
// B4 证书监控按 frontHostsOf / 具体 nas 主机覆盖匹配，兼容旧通配 target；
// E1 deploy.sh 启动失败统一回滚与 curl --max-time；
// C4 健康历史上限提升至 5040，24h/7d 可用率窗口正确。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；
// global.fetch mock（测试服务器自身请求走 realFetch）；收尾关闭 server、恢复 Module._load 与 fetch、
// 清定时器、删临时目录。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-r2-core-'));
const CFG = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

const DAY = 86400000;
const state = {
  esaRecords: [],
  esaCerts: [],
  esaCertsError: '',
  rules: [],
  tasks: [],
  ssl: [],
  rulePuts: [],
  rulePosts: [],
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
    if (state.esaCertsError) throw new Error(state.esaCertsError);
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
const certs = require('../lib/certs');
const alerts = require('../lib/alerts');
const health = require('../lib/health');
const constants = require('../lib/constants');
const deployLib = require('../lib/deploy');
const normalize = require('../lib/normalize');
const notify = require('../lib/notify');
const scheduler = require('../lib/scheduler');
const { _resetAuthRateLimit } = require('../middleware/auth');

const { defaultConfig } = configMod;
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
  state.fetchCalls.push({ url: String(url), method, body, host: u.hostname, pathname: u.pathname });
  if (u.hostname === 'cloudflare-dns.com') {
    return jsonResponse(200, { Status: 0, Answer: [] });
  }
  const api = u.pathname.includes('/api') ? u.pathname.slice(u.pathname.indexOf('/api')) : u.pathname;
  let payload = { ret: 0 };
  if (api === '/api/info') {
    payload = { ret: 0 };
  } else if (api === '/api/login') {
    payload = { ret: 0, token: 'mock-fresh-token' };
  } else if (api === '/api/webservice/rules' && method === 'GET') {
    payload = { ret: 0, ruleList: state.rules };
  } else if (api === '/api/webservice/rules' && method === 'POST') {
    state.rulePosts.push(body);
    payload = { ret: 0, ruleKey: 'created-rule-key' };
  } else if (/^\/api\/webservice\/rule\//.test(api) && method === 'PUT') {
    state.rulePuts.push(body);
    payload = { ret: 0 };
  } else if (api === '/api/ddnstasklist') {
    payload = { ret: 0, data: state.tasks };
  } else if (api === '/api/ssl' && method === 'GET') {
    payload = { ret: 0, list: state.ssl };
  } else if (/^\/api\/ddns\/task\//.test(api)) {
    const key = api.slice('/api/ddns/task/'.length);
    const task = state.tasks.find((t) => t.TaskKey === key) || { TaskKey: key, Records: [] };
    payload = { ret: 0, task };
  }
  return jsonResponse(200, payload);
}

const http = (url, opts = {}) =>
  realFetch(`${baseUrl}${url}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    body: opts.body && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body,
  }).then(async (r) => {
    const text = await r.text();
    let data = {};
    try {
      data = JSON.parse(text);
    } catch {
      data = {};
    }
    return { status: r.status, data, text };
  });

function baseConfig() {
  const cfg = defaultConfig();
  cfg.lucky.baseUrl = 'http://192.168.1.107:16601';
  cfg.lucky.pathPrefix = '/master';
  cfg.lucky.openToken = 'mock-open-token';
  cfg.esa.accessKeyId = 'ak';
  cfg.esa.accessKeySecret = 'sk';
  cfg.esa.siteId = 123;
  cfg.esa.rootDomain = 'alanmaster.top';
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

function readCfgFile() {
  return JSON.parse(fs.readFileSync(CFG, 'utf8'));
}

function mkEsaCert(notAfter, sans, commonName = '') {
  return { id: 'cert-1', name: 'esa cert', commonName: commonName || sans[0] || '', sans, notAfter };
}

function mkLuckySslCert(notAfter, opts = {}) {
  return {
    Key: opts.key || 'ssl-1',
    Remark: opts.remark || '',
    ExtParams: opts.ext === undefined ? '' : opts.ext,
    CertsInfo: opts.info === undefined ? `@{NotAfterTime=${notAfter}}` : opts.info,
    NotAfterTime: notAfter,
  };
}

function clearTmpFiles() {
  for (const name of fs.readdirSync(tmpDir)) {
    try {
      fs.rmSync(path.join(tmpDir, name), { recursive: true, force: true });
    } catch {
      // 清理失败忽略
    }
  }
}

function readRepoFile(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
}

const originalMaxPoints = constants.HEALTH_H_MAX_POINTS;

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
  constants.HEALTH_H_MAX_POINTS = originalMaxPoints;
  scheduler._resetForTests();
  health.clearLiveCheckState();
  notify.clearNotificationState();
  certs._resetCertsCache();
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
    // 清理临时目录失败忽略
  }
});

beforeEach(() => {
  scheduler._resetForTests();
  health.clearLiveCheckState();
  notify.clearNotificationState();
  certs._resetCertsCache();
  _resetAuthRateLimit();
  clearTmpFiles();
  state.esaRecords = [];
  state.esaCerts = [];
  state.esaCertsError = '';
  state.rules = [];
  state.tasks = [];
  state.ssl = [];
  state.rulePuts = [];
  state.rulePosts = [];
  state.fetchCalls = [];
  writeCfg(baseConfig());
});

afterEach(() => {
  health.clearLiveCheckState();
});

// ======================== B1 /api/audit ========================

test('B1 GET /api/audit：缺 Lucky 子规则不崩溃、继续端口冲突扫描，停用 Lucky 的应用不误报', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    mkApp('app-a', 'appa', { name: 'App A', luckyEnabled: true, esaEnabled: false, status: 'live' }),
    mkApp('app-b', 'appb', { name: 'App B', luckyEnabled: false, esaEnabled: false, status: 'live' }),
  ];
  writeCfg(cfg);
  // 两条规则均无 ProxyList：App A 缺子规则；重复监听端口用于验证后续端口冲突扫描仍执行
  state.rules = [
    { RuleKey: 'gw-1', RuleName: '规则一', ListenPort: 8443, Network: 'tcp6', ProxyList: [] },
    { RuleKey: 'gw-2', RuleName: '规则二', ListenPort: 8443, Network: 'tcp6', ProxyList: [] },
  ];

  const r = await http('/api/audit');
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  const issues = r.data.issues || [];
  const types = issues.map((i) => i.type);
  assert.ok(!types.includes('lucky-error'), `不应出现 lucky-error：${JSON.stringify(issues)}`);
  assert.ok(
    !issues.some((i) => /TypeError/i.test(String(i.detail || ''))),
    `不应把 TypeError 包装为读取失败：${JSON.stringify(issues)}`,
  );
  const missing = issues.find((i) => i.type === 'lucky-missing' && i.app === 'App A');
  assert.ok(missing, `应报告 App A 缺少 Lucky 子规则：${JSON.stringify(issues)}`);
  assert.match(String(missing.detail), /appa\.nas\.alanmaster\.top/);
  assert.equal(
    issues.some((i) => i.type === 'lucky-missing' && i.app === 'App B'),
    false,
    'luckyEnabled=false 的应用不应误报 lucky-missing',
  );
  assert.ok(
    issues.some((i) => i.type === 'port-conflict' && /8443\/tcp6/.test(String(i.detail))),
    `缺子规则后仍应继续端口冲突扫描：${JSON.stringify(issues)}`,
  );
});

// ======================== B2 deploy() 校验 parts ========================

test('B2 deploy()：仅部署 lucky 时不校验 ESA 凭据，validateDeployConfig 接受 Set', async () => {
  const cfg = baseConfig();
  cfg.esa.accessKeyId = '';
  cfg.esa.accessKeySecret = '';
  cfg.esa.siteId = '';
  cfg.apps = [mkApp('app-l', 'appl', { name: 'Lucky Only', luckyEnabled: true, esaEnabled: false, status: 'pending' })];
  writeCfg(cfg);
  state.rules = [
    {
      RuleKey: 'gw-main',
      RuleName: 'lucky-esa-gateway',
      ListenPort: 8443,
      Network: 'tcp6',
      Enable: true,
      ProxyList: [],
    },
  ];

  assert.doesNotThrow(() => normalize.validateDeployConfig(cfg, new Set(['lucky'])));

  const logs = [];
  const result = await deployLib.deploy(cfg, null, ['lucky'], logs, {
    skipSnapshot: true,
    record: false,
    notify: false,
  });
  assert.equal(result.hasError, false, `部署不应失败：${JSON.stringify(logs)}`);
  assert.ok(logs.some((l) => l.status === 'ok' && l.step === 'Lucky 反向代理'));
  assert.equal(state.rulePuts.length >= 1, true, '应实际调用 Lucky PUT 执行部署');
});

test('B2 deploy()：仅部署 esa 且未配置 Lucky 时通过校验并执行；未传 parts 仍校验双凭据', async () => {
  const cfg = baseConfig();
  cfg.lucky.baseUrl = '';
  cfg.lucky.openToken = '';
  cfg.apps = [mkApp('app-e', 'appe', { name: 'Esa Only', luckyEnabled: false, esaEnabled: true, status: 'pending' })];
  state.esaRecords = [
    {
      recordId: 'rec-1',
      recordName: 'appe.cdn.alanmaster.top',
      recordType: 'CNAME',
      data: { value: 'appe.nas.alanmaster.top' },
      recordCname: 'appe.cdn.alanmaster.top.a1.inittt.com',
      proxied: true,
    },
  ];
  writeCfg(cfg);

  assert.doesNotThrow(() => normalize.validateDeployConfig(cfg, new Set(['esa'])));
  const logs = [];
  const result = await deployLib.deploy(cfg, null, ['esa'], logs, {
    skipSnapshot: true,
    record: false,
    notify: false,
  });
  assert.equal(result.hasError, false, `未配置 Lucky 的 ESA 部署不应失败：${JSON.stringify(logs)}`);
  assert.ok(logs.some((l) => /ESA 加速域名/.test(String(l.step))));

  // 旧行为：未传 parts 时仍按双凭据校验
  assert.throws(() => normalize.validateDeployConfig(cfg, undefined), /Lucky 后台地址/);
  await assert.rejects(
    () => deployLib.deploy(cfg, null, undefined, [], { skipSnapshot: true, record: false, notify: false }),
    /Lucky 后台地址/,
  );
});

// ======================== B3 POST /api/deploy 证书预检 ========================

test('B3 POST /api/deploy：证书预检跳过 esaEnabled=false 的应用', async () => {
  const now = Date.now();
  const cfg = baseConfig();
  cfg.lucky.baseUrl = '';
  cfg.lucky.openToken = '';
  cfg.apps = [
    mkApp('app-1', 'app1', { name: 'ESA On', luckyEnabled: false, esaEnabled: true }),
    mkApp('app-2', 'app2', { name: 'ESA Off', luckyEnabled: false, esaEnabled: false }),
  ];
  writeCfg(cfg);
  // 仅签发 app1 精确域名证书；app2 的 app2.cdn.alanmaster.top 不在覆盖范围（但其未启用 ESA）
  state.esaCerts = [
    mkEsaCert(new Date(now + 60 * DAY).toISOString(), ['app1.cdn.alanmaster.top'], 'app1.cdn.alanmaster.top'),
  ];
  state.esaRecords = [
    {
      recordId: 'rec-1',
      recordName: 'app1.cdn.alanmaster.top',
      recordType: 'CNAME',
      data: { value: 'app1.nas.alanmaster.top' },
      recordCname: 'app1.cdn.alanmaster.top.a1.inittt.com',
      proxied: true,
    },
  ];

  const r = await http('/api/deploy', { method: 'POST', body: { parts: ['esa'] } });
  assert.equal(r.status, 200, `部署不应被未启用 ESA 的应用阻断：${r.status} ${r.text}`);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.status, 'ok');
  assert.equal(
    /ESA 证书未覆盖/.test(String(r.data.error || '')),
    false,
    '不应把 esaEnabled=false 应用计入证书未覆盖',
  );
});

// ======================== B4 证书监控覆盖匹配 ========================

test('B4 matchEsaCert/matchLuckyCert：精确域名与单级通配覆盖、多证书取最晚到期', () => {
  const now = Date.UTC(2026, 5, 1);
  const exact = { sans: ['app1.cdn.alanmaster.top'], commonName: 'app1.cdn.alanmaster.top', notAfter: new Date(now + 12 * DAY).toISOString() };
  const wildcard = { sans: ['*.cdn.alanmaster.top'], commonName: '*.cdn.alanmaster.top', notAfter: new Date(now + 30 * DAY).toISOString() };
  const later = { sans: ['app1.cdn.alanmaster.top'], commonName: '', notAfter: new Date(now + 45 * DAY).toISOString() };

  // 仅精确域名证书可匹配对应主机
  const exactOnly = certs.matchEsaCert([exact], 'app1.cdn.alanmaster.top', now);
  assert.equal(exactOnly.matched, true);
  assert.equal(exactOnly.daysLeft, 12);
  // 通配证书覆盖单级具体主机
  const wildcardCover = certs.matchEsaCert([wildcard], 'app1.cdn.alanmaster.top', now);
  assert.equal(wildcardCover.matched, true);
  assert.equal(wildcardCover.daysLeft, 30);
  // 精确证书不覆盖其它主机，也不覆盖字面通配目标
  assert.equal(certs.matchEsaCert([exact], 'app2.cdn.alanmaster.top', now).matched, false);
  assert.equal(certs.matchEsaCert([exact], '*.cdn.alanmaster.top', now).matched, false);
  // 多证书覆盖同一主机取最晚到期
  const multi = certs.matchEsaCert([exact, later], 'app1.cdn.alanmaster.top', now);
  assert.equal(multi.matched, true);
  assert.equal(multi.daysLeft, 45);

  // Lucky：通配 *.nas 覆盖单级 {prefix}.nas；精确 Remark/SAN 匹配具体主机
  const luckyWildcard = mkLuckySslCert(new Date(now + 20 * DAY).toISOString(), { remark: '*.nas.alanmaster.top' });
  assert.equal(certs.matchLuckyCert([luckyWildcard], 'app1.nas.alanmaster.top', now).matched, true);
  assert.equal(certs.matchLuckyCert([luckyWildcard], 'a.b.nas.alanmaster.top', now).matched, false);
  const luckySpecific = mkLuckySslCert(new Date(now + 18 * DAY).toISOString(), { remark: 'app1.nas.alanmaster.top' });
  const specificMatch = certs.matchLuckyCert([luckySpecific], 'app1.nas.alanmaster.top', now);
  assert.equal(specificMatch.matched, true);
  assert.equal(specificMatch.daysLeft, 18);
  assert.equal(certs.matchLuckyCert([luckySpecific], '*.nas.alanmaster.top', now).matched, false);
});

test('B4 collectCertStatus：仅精确域名证书即可匹配应用主机（含 Lucky 具体 nas 主机）', async () => {
  const now = Date.UTC(2026, 5, 1);
  const cfg = baseConfig();
  cfg.apps = [mkApp('app-1', 'app1', { name: 'Exact App', luckyEnabled: true, esaEnabled: true })];
  state.esaCerts = [mkEsaCert(new Date(now + 12 * DAY).toISOString(), ['app1.cdn.alanmaster.top'], 'app1.cdn.alanmaster.top')];
  state.ssl = [mkLuckySslCert(new Date(now + 20 * DAY).toISOString(), { remark: 'app1.nas.alanmaster.top' })];

  const status = await certs.collectCertStatus(cfg, { now });
  const esaEntry = status.certs.find((c) => c.kind === 'esa-cdn' && c.domain === 'app1.cdn.alanmaster.top');
  assert.ok(esaEntry, `应包含应用具体前端主机条目：${JSON.stringify(status.certs)}`);
  assert.equal(esaEntry.matched, true);
  assert.equal(esaEntry.daysLeft, 12);
  const luckyEntry = status.certs.find((c) => c.kind === 'lucky-nas' && c.domain === 'app1.nas.alanmaster.top');
  assert.ok(luckyEntry, `应包含具体 nas 主机条目：${JSON.stringify(status.certs)}`);
  assert.equal(luckyEntry.matched, true);
  assert.equal(luckyEntry.daysLeft, 20);
});

test('B4 runCertCheck：customDomain 主机证书被监控并触发 cert_expiry 告警', async () => {
  const now = Date.UTC(2026, 5, 1);
  const cfg = baseConfig();
  cfg.apps = [
    mkApp('app-git', 'gitapp', {
      name: 'Git App',
      customDomain: 'git.alanmaster.top',
      luckyEnabled: true,
      esaEnabled: true,
    }),
  ];
  state.esaCerts = [mkEsaCert(new Date(now + 10 * DAY).toISOString(), ['git.alanmaster.top'], 'git.alanmaster.top')];
  state.ssl = [mkLuckySslCert(new Date(now + 60 * DAY).toISOString(), { remark: '*.nas.alanmaster.top' })];

  const r = await certs.runCertCheck(cfg, { now });
  assert.equal(
    r.alerts.some((a) => a.target === 'esa-cdn:git.alanmaster.top' && a.action === 'created'),
    true,
    `应创建 customDomain 证书告警：${JSON.stringify(r.alerts)}`,
  );
  const active = alerts.readAlerts().find((a) => a.kind === 'cert_expiry' && a.target === 'esa-cdn:git.alanmaster.top');
  assert.ok(active, 'alerts.json 应保存 customDomain 证书告警');
  assert.equal(active.status, 'active');
  assert.equal(active.level, 'warn');
  assert.equal(r.summary.level, 'warn');
  assert.equal(r.summary.worstDaysLeft, 10);
});

test('B4 computeSummaryFromLists：按每应用主机取最晚覆盖证书，再取全局最差', () => {
  const now = Date.UTC(2026, 5, 1);
  const cfg = baseConfig();
  cfg.apps = [
    mkApp('app-1', 'app1', { luckyEnabled: false, esaEnabled: true }),
    mkApp('app-2', 'app2', { luckyEnabled: false, esaEnabled: true }),
  ];
  const certsList = [
    mkEsaCert(new Date(now + 10 * DAY).toISOString(), ['app1.cdn.alanmaster.top']),
    mkEsaCert(new Date(now + 30 * DAY).toISOString(), ['app1.cdn.alanmaster.top']),
    mkEsaCert(new Date(now + 20 * DAY).toISOString(), ['app2.cdn.alanmaster.top']),
  ];
  const summary = certs.computeSummaryFromLists(certsList, null, cfg, now);
  assert.equal(summary.esaCdnDaysLeft, 20, 'app1 取最晚 30 天，与 app2 的 20 天取最差');
  assert.equal(summary.luckyNasDaysLeft, null);
  assert.equal(summary.level, 'warn');

  const customCfg = baseConfig();
  customCfg.apps = [mkApp('app-c', 'site', { customDomain: 'git.alanmaster.top', luckyEnabled: false, esaEnabled: true })];
  const customSummary = certs.computeSummaryFromLists(
    [mkEsaCert(new Date(now + 25 * DAY).toISOString(), ['git.alanmaster.top'])],
    null,
    customCfg,
    now,
  );
  assert.equal(customSummary.esaCdnDaysLeft, 25);
});

test('B4 /api/summary：customDomain 精确证书与具体 nas 证书使概览证书齐备', async () => {
  const now = Date.now();
  const cfg = baseConfig();
  cfg.apps = [
    mkApp('app-git', 'gitapp', {
      name: 'Git App',
      customDomain: 'git.alanmaster.top',
      luckyEnabled: true,
      esaEnabled: true,
    }),
  ];
  writeCfg(cfg);
  state.esaCerts = [mkEsaCert(new Date(now + 18 * DAY).toISOString(), ['git.alanmaster.top'], 'git.alanmaster.top')];
  state.ssl = [mkLuckySslCert(new Date(now + 40 * DAY).toISOString(), { remark: 'gitapp.nas.alanmaster.top' })];

  const r = await http('/api/summary');
  assert.equal(r.status, 200);
  const s = r.data.summary;
  assert.equal(s.esaCdnCertificate, true, '精确 customDomain 证书应判为 ESA 证书就绪');
  assert.equal(s.luckyNasSsl, true, '具体 nas 证书应判为 Lucky 证书就绪');
  assert.equal(s.certs.esaCdnDaysLeft, 18);
  assert.equal(s.certs.luckyNasDaysLeft, 40);
});

test('B4 /api/app/precheck：复用匹配函数识别具体 nas 证书与通配覆盖', async () => {
  const now = Date.now();
  const cfg = baseConfig();
  cfg.apps = [mkApp('app-1', 'appone', { name: 'Precheck App', luckyEnabled: true, esaEnabled: true })];
  writeCfg(cfg);
  state.esaCerts = [mkEsaCert(new Date(now + 30 * DAY).toISOString(), ['appone.cdn.alanmaster.top'], 'appone.cdn.alanmaster.top')];
  state.ssl = [mkLuckySslCert(new Date(now + 30 * DAY).toISOString(), { remark: 'appone.nas.alanmaster.top' })];
  state.tasks = [
    {
      TaskKey: 't-aaaa',
      DNS: { Name: 'alidns' },
      Records: [{ Key: 'r1', SyncRecordData: { type: 'AAAA', DomainName: 'alanmaster.top', SubDomainName: 'appone.nas' } }],
    },
  ];

  const r1 = await http('/api/app/precheck?prefix=appone');
  assert.equal(r1.status, 200);
  assert.equal(r1.data.precheck.esaSsl.ok, true);
  assert.equal(r1.data.precheck.luckySsl.ok, true, `具体 nas 证书应被匹配：${JSON.stringify(r1.data.precheck.luckySsl)}`);
  assert.equal(r1.data.precheck.ready, true);

  // 通配 *.nas.{root} 仍覆盖单级 {prefix}.nas.{root}
  state.ssl = [mkLuckySslCert(new Date(now + 30 * DAY).toISOString(), { remark: '*.nas.alanmaster.top' })];
  const r2 = await http('/api/app/precheck?prefix=appone');
  assert.equal(r2.data.precheck.luckySsl.ok, true, '通配 nas 证书应覆盖单级主机');
});

test('B4 旧通配告警兼容：无应用时保留 *.cdn / *.nas 汇总 target 且根域变更可收敛', async () => {
  const now = Date.UTC(2026, 5, 1);
  const cfg = baseConfig();
  cfg.apps = [];
  state.esaCerts = [mkEsaCert(new Date(now + 5 * DAY).toISOString(), ['*.cdn.alanmaster.top'])];
  state.ssl = [mkLuckySslCert(new Date(now + 60 * DAY).toISOString(), { remark: '*.nas.alanmaster.top' })];

  const r1 = await certs.runCertCheck(cfg, { now });
  assert.equal(
    r1.alerts.some((a) => a.target === 'esa-cdn:*.cdn.alanmaster.top' && a.action === 'created'),
    true,
    `无应用时应保留旧通配 target：${JSON.stringify(r1.alerts)}`,
  );

  const cfgNew = baseConfig();
  cfgNew.esa.rootDomain = 'new.top';
  state.esaCerts = [mkEsaCert(new Date(now + 80 * DAY).toISOString(), ['*.cdn.new.top'])];
  state.ssl = [mkLuckySslCert(new Date(now + 80 * DAY).toISOString(), { remark: '*.nas.new.top' })];
  const r2 = await certs.runCertCheck(cfgNew, { now: now + 1000 });
  assert.equal(
    r2.alerts.some((a) => a.target === 'esa-cdn:*.cdn.alanmaster.top' && a.action === 'recovered'),
    true,
    `根域变更后旧通配告警应恢复：${JSON.stringify(r2.alerts)}`,
  );
});

// ======================== E1 deploy.sh ========================

test('E1 deploy.sh：统一回滚分支（docker run/rename 失败）与 curl --max-time 3', () => {
  const deploy = readRepoFile('deploy.sh');

  const curlMatches = [...deploy.matchAll(/curl\s+-fsS\s+--max-time\s+3\b/g)];
  assert.ok(curlMatches.length >= 2, `所有健康检查 curl 应带 --max-time 3：${curlMatches.length}`);

  assert.match(deploy, /rollback_to_old\(\)\s*\{/, '应抽取统一回滚函数');
  assert.match(
    deploy,
    /if\s+!\s+sudo\s+docker\s+run\b[\s\S]*?;\s*then[\s\S]{0,600}?rollback_to_old/,
    'docker run 失败时应进入回滚',
  );
  assert.match(
    deploy,
    /if\s+sudo\s+docker\s+rename\s+"\$CONTAINER"\s+"\$OLD_CONTAINER"[\s\S]{0,500}?rollback_to_old/,
    '旧容器改名失败时应恢复旧容器',
  );
  assert.match(deploy, /--security-opt=no-new-privileges:true/);
  assert.match(deploy, /--cap-drop=ALL/);
});

test('E1 deploy.sh：bash -n 语法校验通过', (t) => {
  const res = spawnSync('bash', ['-n', path.join(ROOT, 'deploy.sh')], { encoding: 'utf8' });
  if (res.error && res.error.code === 'ENOENT') {
    t.skip('未找到 bash，跳过语法校验');
    return;
  }
  assert.equal(res.status, 0, `bash -n 失败：${res.stderr || res.error || ''}`);
});

// ======================== C4 健康历史 ========================

test('C4 HEALTH_H_MAX_POINTS=5040，序列追加超过上限后截断保留最新 5040 点', () => {
  assert.equal(constants.HEALTH_H_MAX_POINTS, 5040);
  const max = constants.HEALTH_H_MAX_POINTS;
  const samples = Array.from({ length: max }, (_, i) => ({
    t: i * 1000,
    status: 200,
    latency: 1,
    ok: true,
  }));
  fs.writeFileSync(health.HEALTH_HISTORY_FILE, JSON.stringify({ series: { 's:cdn': samples } }), 'utf8');

  health.appendHealthHistory(
    [{ id: 's', checks: [{ label: 'cdn', latency: 2, status: 200, ok: true }] }],
    new Date(max * 1000).toISOString(),
  );

  const data = JSON.parse(fs.readFileSync(health.HEALTH_HISTORY_FILE, 'utf8'));
  const series = data.series['s:cdn'];
  assert.equal(series.length, 5040, '应保留 5040 点');
  assert.equal(series[0].t, 1000, '最旧 1 点应被截断');
  assert.equal(series[series.length - 1].t, max * 1000);
  assert.equal(series[series.length - 1].latency, 2);
});

test('C4 summarizeAppHistory：7 天内分散样本的 24h/7d 可用率、延迟与窗口边界正确', () => {
  const T = Date.UTC(2026, 5, 1, 0, 0, 0);
  const seriesMap = {
    'apph:cdn': [
      { t: T - 8 * DAY, ok: false, status: 503, latency: 5 },
      { t: T - 6 * DAY, ok: false, status: 503, latency: 10 },
      { t: T - 3 * DAY, ok: true, status: 200, latency: 20 },
      { t: T - 2 * 3600 * 1000, ok: true, status: 200, latency: 30 },
      { t: T - 1 * 3600 * 1000, ok: true, status: 200, latency: 40 },
    ],
  };

  const h24 = health.summarizeAppHistory(seriesMap, 'apph', '24h', T);
  assert.equal(h24.samples, 2);
  assert.equal(h24.uptime, 1);
  assert.equal(h24.avgLatency, 35);
  assert.equal(h24.p95Latency, 40);
  assert.deepEqual(h24.failures, []);

  const h7 = health.summarizeAppHistory(seriesMap, 'apph', '7d', T);
  assert.equal(h7.samples, 4);
  assert.equal(h7.uptime, 0.75);
  assert.equal(h7.avgLatency, 25);
  assert.equal(h7.p95Latency, 40);
  assert.equal(h7.failures.length, 1);
  assert.equal(h7.failures[0].from, T - 6 * DAY);
  assert.equal(h7.failures[0].to, T - 6 * DAY);

  // 窗口边界：恰好 7d 前样本计入，早 1ms 不计入
  const boundaryIn = health.summarizeAppHistory(
    { 'b:cdn': [{ t: T - 7 * DAY, ok: true, status: 200, latency: 1 }] },
    'b',
    '7d',
    T,
  );
  assert.equal(boundaryIn.samples, 1);
  const boundaryOut = health.summarizeAppHistory(
    { 'b:cdn': [{ t: T - 7 * DAY - 1, ok: true, status: 200, latency: 1 }] },
    'b',
    '7d',
    T,
  );
  assert.equal(boundaryOut.samples, 0);
});

test('C4 路由：/api/health/history maxPoints=5040，/api/apps/:id/history 窗口可用率正确', async () => {
  const now = Date.now();
  const cfg = baseConfig();
  cfg.apps = [mkApp('hist-1', 'hist', { name: 'History App', luckyEnabled: true, esaEnabled: true })];
  writeCfg(cfg);
  fs.writeFileSync(
    health.HEALTH_HISTORY_FILE,
    JSON.stringify({
      series: {
        'hist-1:cdn': [
          { t: now - 6 * DAY, status: 503, latency: 20, ok: false, error: 'HTTP 503' },
          { t: now - 2 * 3600 * 1000, status: 200, latency: 30, ok: true },
        ],
      },
    }),
    'utf8',
  );

  const hist = await http('/api/health/history');
  assert.equal(hist.status, 200);
  assert.equal(hist.data.maxPoints, 5040);

  const h24 = await http('/api/apps/hist-1/history?window=24h');
  assert.equal(h24.status, 200);
  assert.equal(h24.data.samples, 1);
  assert.equal(h24.data.uptime, 1);
  const h7 = await http('/api/apps/hist-1/history?window=7d');
  assert.equal(h7.status, 200);
  assert.equal(h7.data.samples, 2);
  assert.equal(h7.data.uptime, 0.5);
});
