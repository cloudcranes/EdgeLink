// 批次 3 feature-ops-6：Prometheus / JSON 指标端点（离线回归）。
// 覆盖：
// 1) /api/metrics 与 /api/metrics/prometheus：health-history、证书、scheduler state、oplog 汇总；
//    标签转义、未知值不输出、无 target/URL/凭据泄露、HELP/TYPE；
// 2) 缓存 TTL 60s、过期刷新、单飞、采集失败保留旧缓存/空指标集、原子写；
// 3) config.metrics.enabled 布尔化与关闭返回 404；
// 4) 作用域表登记为 read，read token 可访问，/api/health 保持免鉴权；
// 5) scheduler health/cert 任务成功后刷新指标缓存，audit 结果按 level 持久化。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；
// global.fetch mock（真实 fetch 访问测试服务器自身）。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-batch3-metrics-'));
const CFG = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

const X_HEADER = 'X-Panel-Token';
const DAY = 86400000;
const NOW_MS = Date.UTC(2026, 5, 1, 0, 0, 0);

// ---- 共享 mock 状态（每个测试 beforeEach 重置） ----
const state = {
  esaCerts: [],
  ssl: [],
  rules: [],
  probeStatus: {},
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
    return { body: { records: [] } };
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
const { defaultConfig, mergeConfig, readConfig } = configMod;
const health = require('../lib/health');
const certs = require('../lib/certs');
const oplog = require('../lib/oplog');
const scheduler = require('../lib/scheduler');
const notify = require('../lib/notify');
const scopesMod = require('../middleware/scopes');
const metricsApi = require('../lib/metrics');
const { _resetAuthRateLimit } = require('../middleware/auth');
const { GATEWAY_RULE_NAME } = require('../lib/constants');

// ---- fetch mock：测试服务器自身请求走真实 fetch，其余按用途 mock ----
let serverOrigin = null;
let httpServer = null;
let baseUrl = '';
const realFetch = global.fetch;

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
  state.fetchCalls.push({ url: String(url), method, host: u.hostname, pathname: u.pathname });
  if (Object.prototype.hasOwnProperty.call(state.probeStatus, u.hostname)) {
    const value = state.probeStatus[u.hostname];
    if (value === 'error') {
      const err = new Error('fetch failed');
      err.cause = { code: 'ECONNREFUSED' };
      throw err;
    }
    return {
      status: value,
      ok: value >= 200 && value < 300,
      text: async () => '',
      json: async () => ({}),
    };
  }
  const api = u.pathname.includes('/api') ? u.pathname.slice(u.pathname.indexOf('/api')) : u.pathname;
  let payload = { ret: 0 };
  if (api === '/api/login') {
    payload = { ret: 0, token: '{{SECRET_03v0hw1d}}' };
  } else if (api === '/api/info') {
    payload = { ret: 0 };
  } else if (api === '/api/webservice/rules' && method === 'GET') {
    payload = { ret: 0, ruleList: state.rules };
  } else if (api === '/api/ssl' && method === 'GET') {
    payload = { ret: 0, list: state.ssl };
  }
  return jsonResponse(200, payload);
}

function baseConfig() {
  const cfg = defaultConfig();
  cfg.lucky.baseUrl = 'http://192.168.1.107:16601';
  cfg.lucky.pathPrefix = '/master';
  cfg.lucky.openToken = 'OPEN-TOKEN-LEAK-SENTINEL';
  cfg.lucky.account = 'leak-user';
  cfg.lucky.password = 'LUCKY-PASSWORD-LEAK-SENTINEL';
  cfg.esa.accessKeyId = 'AKID-LEAK-SENTINEL';
  cfg.esa.accessKeySecret = 'AKSECRET-LEAK-SENTINEL';
  cfg.esa.siteId = 123;
  cfg.esa.rootDomain = 'alanmaster.top';
  return cfg;
}

function simpleConfig() {
  const cfg = defaultConfig();
  cfg.apps = [];
  return cfg;
}

function makeApp(overrides = {}) {
  return {
    id: 'app1',
    prefix: 'app1',
    name: 'App1',
    target: 'http://127.0.0.1:8000',
    luckyEnabled: false,
    esaEnabled: false,
    webAuth: false,
    ...overrides,
  };
}

function writeCfg(cfg) {
  fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2), 'utf8');
}

function writeHistory(series) {
  fs.writeFileSync(health.HEALTH_HISTORY_FILE, JSON.stringify({ series }), 'utf8');
}

function writeSchedulerState(payload) {
  fs.writeFileSync(scheduler.STATE_FILE, JSON.stringify(payload, null, 2), 'utf8');
}

function removeMetricsCache() {
  try {
    fs.rmSync(metricsApi.METRICS_CACHE_FILE, { force: true });
  } catch {
    // 不存在忽略
  }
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
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  return { status: res.status, data, text, headers: res.headers };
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
  scheduler._resetForTests();
  clearLiveChecks();
  notify.clearNotificationState();
  certs._resetCertsCache();
  _resetAuthRateLimit();
  if (typeof metricsApi._resetMetricsInFlightForTests === 'function') {
    metricsApi._resetMetricsInFlightForTests();
  }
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
    // 清理失败忽略
  }
});

beforeEach(() => {
  _resetAuthRateLimit();
  scheduler._resetForTests();
  clearLiveChecks();
  notify.clearNotificationState();
  certs._resetCertsCache();
  if (typeof metricsApi._resetMetricsInFlightForTests === 'function') {
    metricsApi._resetMetricsInFlightForTests();
  }
  oplog.clearOperations();
  for (const name of [
    'metrics-cache.json',
    'health-history.json',
    'scheduler-state.json',
    'alerts.json',
    'notify-state.json',
    'token-usage.json',
    'operations.jsonl',
  ]) {
    try {
      fs.rmSync(path.join(tmpDir, name), { force: true });
    } catch {
      // 忽略
    }
  }
  state.esaCerts = [];
  state.ssl = [];
  state.rules = [];
  state.probeStatus = {};
  state.fetchCalls = [];
  writeCfg(simpleConfig());
});

afterEach(() => {
  if (typeof metricsApi._resetMetricsInFlightForTests === 'function') {
    metricsApi._resetMetricsInFlightForTests();
  }
});

// ======================== 1. 配置模型 ========================

test('config：metrics.enabled 默认 true；mergeConfig 严格布尔化且缺省保持 true', () => {
  assert.deepEqual(defaultConfig().metrics, { enabled: true });
  assert.equal(mergeConfig(defaultConfig(), {}).metrics.enabled, true, 'incoming 无 metrics 时保持默认开启');
  assert.equal(
    mergeConfig(defaultConfig(), { metrics: { enabled: 'true' } }).metrics.enabled,
    false,
    'enabled 严格布尔化：非字面 true 一律 false',
  );
  assert.equal(
    mergeConfig(defaultConfig(), { metrics: { enabled: 1 } }).metrics.enabled,
    false,
  );
  assert.equal(
    mergeConfig(defaultConfig(), { metrics: { enabled: false } }).metrics.enabled,
    false,
  );
  const existing = defaultConfig();
  existing.metrics = { enabled: false };
  assert.equal(mergeConfig(existing, {}).metrics.enabled, false, 'incoming 未带 metrics 时保留已有 false');
  assert.equal(
    mergeConfig(existing, { metrics: { enabled: true } }).metrics.enabled,
    true,
  );
});

test('config.metrics.enabled=false：两条指标路由均返回 404 指标端点已关闭', async () => {
  const cfg = simpleConfig();
  cfg.metrics = { enabled: false };
  writeCfg(cfg);
  for (const url of ['/api/metrics', '/api/metrics/prometheus']) {
    const r = await http(url);
    assert.equal(r.status, 404, `${url} 应返回 404`);
    assert.equal(r.data.ok, false);
    assert.equal(r.data.error, '指标端点已关闭');
  }
  assert.equal(fs.existsSync(metricsApi.METRICS_CACHE_FILE), false, '关闭时不应采集/写缓存');
});

// ======================== 2. 指标输出与转义 ========================

test('GET /api/metrics 与 /api/metrics/prometheus 汇总健康/证书/巡检/部署指标并转义标签', async () => {
  assert.equal(
    path.dirname(metricsApi.METRICS_CACHE_FILE),
    tmpDir,
    'metrics-cache.json 必须跟随 CONFIG_PATH 所在目录',
  );
  assert.equal(path.dirname(health.HEALTH_HISTORY_FILE), tmpDir);

  const weirdId = 'weird"app\\x\nline';
  const weirdPrefix = 'w"e\\x';
  const apps = [
    makeApp({ id: 'app-ok', prefix: 'ok', name: 'OK' }),
    makeApp({ id: 'app-bad', prefix: 'bad', name: 'BAD' }),
    makeApp({ id: 'app-nolat', prefix: 'nolat', name: 'NoLat' }),
    makeApp({ id: 'app-none', prefix: 'none', name: 'None' }),
    makeApp({ id: weirdId, prefix: weirdPrefix, name: 'Weird' }),
  ];
  const cfg = baseConfig();
  cfg.apps = apps;
  writeCfg(cfg);

  // health-history：app-ok 取最新样本延迟 7，app-bad 失败，app-nolat 无 latency，app-none 无样本
  writeHistory({
    'app-ok:cdn': [
      { t: NOW_MS - 30000, status: 200, latency: 50, ok: true },
      { t: NOW_MS, status: 200, latency: 7, ok: true },
    ],
    'app-bad:cdn': [{ t: NOW_MS - 1000, status: 503, latency: 33, ok: false }],
    'app-nolat:cdn': [{ t: NOW_MS - 2000, status: 200, ok: true }],
    [`${weirdId}:cdn`]: [{ t: NOW_MS - 3000, status: 200, latency: 2, ok: true }],
  });

  // certs 缓存：ESA 命中 12 天；Lucky 无匹配（daysLeft null 不输出）
  state.esaCerts = [
    {
      id: 'cert-1',
      commonName: '*.cdn.alanmaster.top',
      sans: ['*.cdn.alanmaster.top'],
      notAfter: new Date(NOW_MS + 12 * DAY).toISOString(),
    },
  ];
  state.ssl = [];
  await certs.runCertCheck(readConfig(), { now: NOW_MS });

  // scheduler state：audit 按 level 记录问题数；health lastRunAt 早于 health-history 最新样本
  writeSchedulerState({
    tasks: {
      health: { lastRunAt: '2026-05-31T23:59:00.000Z' },
      audit: { lastRunAt: '2026-06-01T00:00:00.000Z', issuesByLevel: { error: 2, warn: 1 } },
      cert: { lastRunAt: '2026-06-01T00:00:00.000Z' },
    },
  });

  // oplog：最近一次成功的 deploy（忽略失败 deploy 与其它动作）
  oplog.appendOperation({ action: 'deploy', status: 'ok', time: '2026-05-31T20:00:00.000Z', summary: '旧部署' });
  oplog.appendOperation({ action: 'deploy', status: 'ok', time: '2026-06-01T01:00:00.000Z', summary: '新部署' });
  oplog.appendOperation({ action: 'deploy', status: 'failed', time: '2026-06-01T02:00:00.000Z', summary: '失败部署' });
  oplog.appendOperation({ action: 'config_save', status: 'ok', time: '2026-06-01T03:00:00.000Z', summary: '保存配置' });

  removeMetricsCache();
  const jsonRes = await http('/api/metrics');
  assert.equal(jsonRes.status, 200);
  assert.equal(jsonRes.data.ok, true);
  assert.ok(Number.isFinite(Date.parse(jsonRes.data.generatedAt)), 'generatedAt 应为可解析时间');
  const m = jsonRes.data.metrics;
  assert.ok(m && typeof m === 'object');

  const upOf = (app) => m.appUp.find((item) => item.app === app);
  assert.equal(upOf('app-ok').value, 1);
  assert.equal(upOf('app-ok').prefix, 'ok');
  assert.equal(upOf('app-bad').value, 0);
  assert.equal(upOf('app-nolat').value, 1);
  assert.equal(upOf(weirdId).value, 1);
  assert.equal(upOf('app-none'), undefined, '无探测样本不应输出 app_up');
  assert.equal(m.probeLatencyMs.find((i) => i.app === 'app-ok').value, 7);
  assert.equal(m.probeLatencyMs.find((i) => i.app === 'app-bad').value, 33);
  assert.equal(m.probeLatencyMs.find((i) => i.app === 'app-nolat'), undefined, '无延迟不输出延迟指标');
  assert.equal(m.probeLatencyMs.find((i) => i.app === 'app-none'), undefined);

  const esaCert = m.certDaysLeft.find((c) => c.kind === 'esa-cdn');
  assert.ok(esaCert);
  assert.equal(esaCert.domain, '*.cdn.alanmaster.top');
  assert.equal(esaCert.value, 12);
  assert.equal(m.certDaysLeft.some((c) => c.kind === 'lucky-nas'), false, 'daysLeft=null 不应输出');

  assert.equal(m.auditIssues.find((i) => i.level === 'error').value, 2);
  assert.equal(m.auditIssues.find((i) => i.level === 'warn').value, 1);

  assert.equal(m.lastDeploySuccessTimestamp, Date.parse('2026-06-01T01:00:00.000Z') / 1000);
  assert.equal(m.healthLastCheckTimestamp, NOW_MS / 1000, '取 health-history 最新样本与 health.lastRunAt 中较新者');

  // Prometheus 文本输出
  const promRes = await http('/api/metrics/prometheus');
  assert.equal(promRes.status, 200);
  assert.match(
    promRes.headers.get('content-type') || '',
    /^text\/plain;\s*version=0\.0\.4;\s*charset=utf-8$/i,
  );
  const prom = promRes.text;
  for (const name of [
    'edgelink_app_up',
    'edgelink_probe_latency_ms',
    'edgelink_cert_days_left',
    'edgelink_audit_issues',
    'edgelink_last_deploy_success_timestamp',
    'edgelink_health_last_check_timestamp',
  ]) {
    assert.ok(prom.includes(`# HELP ${name} `), `应包含 ${name} 的 HELP`);
    assert.ok(prom.includes(`# TYPE ${name} gauge`), `应包含 ${name} 的 TYPE`);
  }
  assert.ok(prom.includes('edgelink_app_up{app="app-ok",prefix="ok"} 1'));
  assert.ok(prom.includes('edgelink_app_up{app="app-bad",prefix="bad"} 0'));
  assert.ok(prom.includes('edgelink_probe_latency_ms{app="app-ok"} 7'));
  assert.ok(!/edgelink_probe_latency_ms\{app="app-nolat"/.test(prom), '无延迟不应输出样本行');
  assert.ok(!/app="app-none"/.test(prom), '无探测样本不应输出 app 指标');
  assert.ok(
    prom.includes('edgelink_cert_days_left{kind="esa-cdn",domain="*.cdn.alanmaster.top"} 12'),
  );
  assert.ok(!/kind="lucky-nas"/.test(prom), '证书 daysLeft 未知不应输出');
  assert.ok(prom.includes('edgelink_audit_issues{level="error"} 2'));
  assert.ok(prom.includes('edgelink_audit_issues{level="warn"} 1'));
  assert.ok(
    prom.includes(`edgelink_last_deploy_success_timestamp ${Date.parse('2026-06-01T01:00:00.000Z') / 1000}`),
  );
  assert.ok(prom.includes(`edgelink_health_last_check_timestamp ${NOW_MS / 1000}`));
  // 标签转义：反斜杠、双引号、换行必须转义为 \\ \" \n，且样本行不得被换行截断
  const weirdExpected =
    'edgelink_app_up{app="weird\\"app\\\\x\\nline",prefix="w\\"e\\\\x"} 1';
  assert.ok(prom.includes(weirdExpected), `应转义特殊标签，实际输出：\n${prom}`);
  const weirdLine = prom.split('\n').find((line) => line.startsWith('edgelink_app_up{app="weird'));
  assert.equal(weirdLine, weirdExpected, '含换行的标签值必须保持在同一行');

  // 不输出 target/URL 标签，不泄露凭据
  const allOutput = `${jsonRes.text}\n${prom}`;
  assert.ok(!/target=|url=/.test(prom), '不得输出 target/URL 标签');
  assert.ok(!allOutput.includes('http://127.0.0.1:8000'), '不得输出应用 target URL');
  for (const secret of [
    'AKID-LEAK-SENTINEL',
    'AKSECRET-LEAK-SENTINEL',
    'OPEN-TOKEN-LEAK-SENTINEL',
    'LUCKY-PASSWORD-LEAK-SENTINEL',
  ]) {
    assert.ok(!allOutput.includes(secret), `指标输出不得包含凭据 ${secret}`);
  }
  const cacheRaw = fs.readFileSync(metricsApi.METRICS_CACHE_FILE, 'utf8');
  assert.ok(!cacheRaw.includes('AKSECRET-LEAK-SENTINEL'), 'metrics-cache.json 不得包含凭据');
  assert.ok(!cacheRaw.includes('LUCKY-PASSWORD-LEAK-SENTINEL'), 'metrics-cache.json 不得包含口令');
  const tmpLeftovers = fs.readdirSync(tmpDir).filter((n) => n.startsWith('metrics-cache.json.tmp-'));
  assert.deepEqual(tmpLeftovers, [], '原子写完成后不应残留临时文件');
});

test('未知值不输出：空数据输出空指标集；仅有 scheduler health lastRunAt 时输出健康检查时间', async () => {
  certs._resetCertsCache();
  const emptyJson = await http('/api/metrics');
  assert.equal(emptyJson.status, 200);
  assert.equal(emptyJson.data.ok, true);
  const m = emptyJson.data.metrics;
  assert.deepEqual(m.appUp, []);
  assert.deepEqual(m.probeLatencyMs, []);
  assert.deepEqual(m.certDaysLeft, []);
  assert.deepEqual(m.auditIssues, []);
  assert.equal(m.lastDeploySuccessTimestamp, null);
  assert.equal(m.healthLastCheckTimestamp, null);

  const emptyProm = await http('/api/metrics/prometheus');
  assert.equal(emptyProm.status, 200);
  const sampleLines = emptyProm.text
    .split('\n')
    .filter((line) => line && !line.startsWith('#'));
  assert.deepEqual(
    sampleLines,
    [`edgelink_build_info{version="${require('../package.json').version}"} 1`],
    '无业务样本时仅输出构建信息样本行',
  );

  // 仅有 scheduler health lastRunAt 时：仍输出 health_last_check_timestamp
  writeSchedulerState({ tasks: { health: { lastRunAt: '2026-06-02T00:00:00.000Z' } } });
  removeMetricsCache();
  const schedulerOnly = await http('/api/metrics');
  assert.equal(
    schedulerOnly.data.metrics.healthLastCheckTimestamp,
    Date.parse('2026-06-02T00:00:00.000Z') / 1000,
  );
  const prom2 = await http('/api/metrics/prometheus');
  assert.ok(
    prom2.text.includes(
      `edgelink_health_last_check_timestamp ${Date.parse('2026-06-02T00:00:00.000Z') / 1000}`,
    ),
  );
});

test('escapeLabelValue 与 renderPrometheus：反斜杠/双引号/换行按 Prometheus 规范转义', () => {
  const esc = metricsApi.escapeLabelValue;
  assert.equal(esc('a\\b"c\nd'), 'a\\\\b\\"c\\nd');
  const kind = 'k"1\\\n2';
  const domain = 'd\\"x\ny';
  const text = metricsApi.renderPrometheus({
    appUp: [],
    probeLatencyMs: [],
    certDaysLeft: [{ kind, domain, value: 4 }],
    auditIssues: [],
    lastDeploySuccessTimestamp: null,
    healthLastCheckTimestamp: null,
  });
  const line = text.split('\n').find((l) => l.startsWith('edgelink_cert_days_left{'));
  assert.equal(
    line,
    `edgelink_cert_days_left{kind="${esc(kind)}",domain="${esc(domain)}"} 4`,
  );
  assert.ok(text.includes('# HELP edgelink_cert_days_left '));
  assert.ok(text.includes('# TYPE edgelink_cert_days_left gauge'));
});

// ======================== 3. 缓存 TTL / 单飞 / 失败兜底 ========================

test('缓存 TTL：60s 内复用缓存不重新采集；修改文件时间戳或 collectedAt 过期后刷新；无 tmp 残留', async () => {
  const cfg = simpleConfig();
  cfg.apps = [makeApp({ id: 'c1', prefix: 'c1' })];
  writeCfg(cfg);
  writeHistory({
    'c1:cdn': [{ t: NOW_MS, status: 200, latency: 10, ok: true }],
  });
  removeMetricsCache();

  const first = await http('/api/metrics');
  assert.equal(first.status, 200);
  assert.equal(first.data.metrics.probeLatencyMs.find((i) => i.app === 'c1').value, 10);
  assert.ok(fs.existsSync(metricsApi.METRICS_CACHE_FILE), '首次采集应写入 metrics-cache.json');
  const firstGenerated = first.data.generatedAt;

  // 缓存有效期内修改 health-history：仍命中缓存
  writeHistory({
    'c1:cdn': [{ t: NOW_MS + 1000, status: 200, latency: 99, ok: true }],
  });
  const second = await http('/api/metrics');
  assert.equal(second.data.metrics.probeLatencyMs.find((i) => i.app === 'c1').value, 10, '60s 内应复用缓存');
  assert.equal(second.data.generatedAt, firstGenerated);

  // 修改缓存文件 mtime 为 61 秒前：过期后重新采集
  const oldTime = new Date(Date.now() - 61 * 1000);
  fs.utimesSync(metricsApi.METRICS_CACHE_FILE, oldTime, oldTime);
  const third = await http('/api/metrics');
  assert.equal(third.data.metrics.probeLatencyMs.find((i) => i.app === 'c1').value, 99, '过期后应刷新');

  // 修改缓存内 collectedAt 为过期（mtime 为当前）：同样刷新
  const cached = JSON.parse(fs.readFileSync(metricsApi.METRICS_CACHE_FILE, 'utf8'));
  cached.collectedAt = Date.now() - 120 * 1000;
  fs.writeFileSync(metricsApi.METRICS_CACHE_FILE, JSON.stringify(cached), 'utf8');
  writeHistory({
    'c1:cdn': [{ t: NOW_MS + 2000, status: 200, latency: 77, ok: true }],
  });
  const fourth = await http('/api/metrics');
  assert.equal(fourth.data.metrics.probeLatencyMs.find((i) => i.app === 'c1').value, 77, 'collectedAt 过期也应刷新');

  const tmpLeftovers = fs.readdirSync(tmpDir).filter((n) => n.startsWith('metrics-cache.json.tmp-'));
  assert.deepEqual(tmpLeftovers, [], '不应残留临时文件');
});

test('并发 scrape 单飞：共享同一采集 Promise，只采集一次且 generatedAt 一致', async () => {
  const cfg = simpleConfig();
  cfg.apps = [makeApp({ id: 'sf', prefix: 'sf' })];
  writeCfg(cfg);
  removeMetricsCache();
  certs._resetCertsCache();

  const orig = certs.getCachedCertStatus;
  let calls = 0;
  certs.getCachedCertStatus = async () => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 100));
    return {
      checkedAt: new Date().toISOString(),
      certs: [{ kind: 'esa-cdn', domain: '*.cdn.alanmaster.top', daysLeft: 3, configured: true, matched: true }],
    };
  };
  try {
    const responses = await Promise.all(
      Array.from({ length: 6 }, () => http('/api/metrics')),
    );
    for (const r of responses) {
      assert.equal(r.status, 200);
      assert.equal(r.data.ok, true);
    }
    assert.equal(calls, 1, '并发 scrape 应复用同一采集 Promise');
    const gens = new Set(responses.map((r) => r.data.generatedAt));
    assert.equal(gens.size, 1, '并发响应应共享同一 generatedAt');
    assert.ok(responses[0].data.metrics.certDaysLeft.some((c) => c.value === 3));
  } finally {
    certs.getCachedCertStatus = orig;
  }
});

test('采集失败：保留旧缓存并照常输出（不 500）；无旧缓存输出空指标集且不写缓存', async () => {
  const oldSnapshot = {
    version: 1,
    generatedAt: '2026-01-02T03:04:05.000Z',
    collectedAt: Date.now() - 120 * 1000,
    metrics: {
      appUp: [{ app: 'old-app', prefix: 'old', value: 0 }],
      probeLatencyMs: [{ app: 'old-app', value: 123 }],
      certDaysLeft: [],
      auditIssues: [],
      lastDeploySuccessTimestamp: 1700000000,
      healthLastCheckTimestamp: 1700000000,
    },
  };
  fs.writeFileSync(metricsApi.METRICS_CACHE_FILE, JSON.stringify(oldSnapshot), 'utf8');
  const oldTime = new Date(Date.now() - 120 * 1000);
  fs.utimesSync(metricsApi.METRICS_CACHE_FILE, oldTime, oldTime);

  const orig = certs.getCachedCertStatus;
  const origWarn = console.warn;
  certs.getCachedCertStatus = async () => {
    throw new Error('模拟证书采集失败');
  };
  console.warn = () => {};
  try {
    const r = await http('/api/metrics');
    assert.equal(r.status, 200, '采集失败不得返回 500');
    assert.equal(r.data.ok, true);
    assert.equal(r.data.generatedAt, oldSnapshot.generatedAt, '应输出旧缓存 generatedAt');
    assert.equal(r.data.metrics.appUp[0].app, 'old-app');
    assert.equal(r.data.metrics.probeLatencyMs[0].value, 123);
    const stillOld = JSON.parse(fs.readFileSync(metricsApi.METRICS_CACHE_FILE, 'utf8'));
    assert.equal(stillOld.generatedAt, oldSnapshot.generatedAt, '失败后不得覆盖旧缓存');

    // 无旧缓存：输出空指标集，不抛 500，不写缓存
    removeMetricsCache();
    if (typeof metricsApi._resetMetricsInFlightForTests === 'function') {
      metricsApi._resetMetricsInFlightForTests();
    }
    const r2 = await http('/api/metrics');
    assert.equal(r2.status, 200);
    assert.equal(r2.data.ok, true);
    assert.deepEqual(r2.data.metrics.appUp, []);
    assert.deepEqual(r2.data.metrics.certDaysLeft, []);
    assert.equal(r2.data.metrics.lastDeploySuccessTimestamp, null);
    assert.equal(fs.existsSync(metricsApi.METRICS_CACHE_FILE), false, '采集失败不应写空缓存');

    const prom = await http('/api/metrics/prometheus');
    assert.equal(prom.status, 200);
    assert.equal(
      prom.text.split('\n').filter((l) => l && !l.startsWith('#')).length,
      0,
      '空指标集不应输出样本行',
    );
  } finally {
    certs.getCachedCertStatus = orig;
    console.warn = origWarn;
  }
});

// ======================== 4. 作用域与 metrics token ========================

test('作用域表：两条指标路由登记为 metrics；read token 可访问，无 token 401，/api/health 免鉴权', async () => {
  assert.equal(scopesMod.resolveRequiredScope('GET', '/api/metrics'), 'metrics');
  assert.equal(scopesMod.resolveRequiredScope('GET', '/api/metrics/prometheus'), 'metrics');
  assert.equal(scopesMod.ROUTE_SCOPES['GET /api/metrics'], 'metrics');
  assert.equal(scopesMod.ROUTE_SCOPES['GET /api/metrics/prometheus'], 'metrics');

  const cfg = baseConfig();
  cfg.apps = [];
  writeCfg(cfg);
  // 未配置口令/Token 时可直接创建令牌（与 batch3-tokens 用例一致）
  const created = await http('/api/panel/tokens', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: '只读监控', scopes: ['read'] }),
  });
  assert.equal(created.status, 200);
  assert.equal(created.data.ok, true);
  const plain = created.data.token;
  assert.ok(plain && plain.length > 0);

  const denied = await http('/api/metrics');
  assert.equal(denied.status, 401);

  const readJson = await http('/api/metrics', { headers: { [X_HEADER]: plain } });
  assert.equal(readJson.status, 200);
  assert.equal(readJson.data.ok, true);
  const readProm = await http('/api/metrics/prometheus', { headers: { [X_HEADER]: plain } });
  assert.equal(readProm.status, 200);
  assert.match(readProm.headers.get('content-type') || '', /text\/plain/);

  // /api/health 仍免鉴权且只返回 { ok:true }
  const healthRes = await http('/api/health');
  assert.equal(healthRes.status, 200);
  assert.deepEqual(healthRes.data, { ok: true });
});

// ======================== 5. scheduler 配合 ========================

test('scheduler health 成功后刷新指标缓存：应用 up/延迟写入且 scrape 命中缓存', async () => {
  const cfg = baseConfig();
  cfg.apps = [makeApp({ id: 'sched-app', prefix: 'sched', esaEnabled: true, luckyEnabled: false })];
  writeCfg(cfg);
  state.probeStatus['sched.cdn.alanmaster.top'] = 200;
  removeMetricsCache();

  const result = await scheduler.runOnce('health');
  assert.deepEqual(result, { apps: 1, ok: 1, failed: 0 });
  assert.ok(fs.existsSync(metricsApi.METRICS_CACHE_FILE), 'health 任务成功后应刷新 metrics-cache.json');
  const cached = JSON.parse(fs.readFileSync(metricsApi.METRICS_CACHE_FILE, 'utf8'));
  const up = cached.metrics.appUp.find((i) => i.app === 'sched-app');
  assert.ok(up, '缓存应含 appUp');
  assert.equal(up.prefix, 'sched');
  assert.equal(up.value, 1);
  assert.ok(cached.metrics.probeLatencyMs.some((i) => i.app === 'sched-app' && typeof i.value === 'number'));

  const scrape = await http('/api/metrics');
  assert.equal(scrape.status, 200);
  assert.equal(scrape.data.generatedAt, cached.generatedAt, '60s 内 scrape 应直接使用调度器刷新的缓存');
  assert.equal(scrape.data.metrics.appUp.find((i) => i.app === 'sched-app').value, 1);
});

test('调度器关闭时 scrape 仍触发带缓存的按需采集', async () => {
  const cfg = simpleConfig();
  cfg.scheduler = { ...cfg.scheduler, enabled: false };
  cfg.apps = [makeApp({ id: 'manual', prefix: 'manual' })];
  writeCfg(cfg);
  writeHistory({ 'manual:cdn': [{ t: NOW_MS, status: 200, latency: 6, ok: true }] });
  removeMetricsCache();

  scheduler.start();
  const state = scheduler.getState();
  assert.equal(state.running, false);
  assert.equal(state.disabled, true);

  const first = await http('/api/metrics');
  assert.equal(first.status, 200);
  assert.equal(first.data.metrics.appUp.find((i) => i.app === 'manual').value, 1);
  assert.equal(first.data.metrics.probeLatencyMs.find((i) => i.app === 'manual').value, 6);
  assert.ok(fs.existsSync(metricsApi.METRICS_CACHE_FILE), '调度器关闭时首次 scrape 仍应写入缓存');

  // 第二次仍在 TTL 内：复用缓存
  writeHistory({ 'manual:cdn': [{ t: NOW_MS + 1000, status: 200, latency: 88, ok: true }] });
  const second = await http('/api/metrics');
  assert.equal(second.data.metrics.probeLatencyMs.find((i) => i.app === 'manual').value, 6);
  assert.equal(second.data.generatedAt, first.data.generatedAt);
  scheduler.stop();
});

test('scheduler cert 成功后刷新 cert_days_left；audit 结果按 level 持久化并进入指标', async () => {
  // cert 任务
  const cfg = baseConfig();
  cfg.apps = [];
  writeCfg(cfg);
  const notAfter = new Date(Date.now() + 9 * DAY - 3600 * 1000).toISOString();
  state.esaCerts = [
    { id: 'cert-sched', commonName: '*.cdn.alanmaster.top', sans: ['*.cdn.alanmaster.top'], notAfter },
  ];
  state.ssl = [];
  certs._resetCertsCache();
  removeMetricsCache();
  const certResult = await scheduler.runOnce('cert');
  assert.equal(scheduler.getState().tasks.cert.lastStatus, 'ok');
  assert.ok(Array.isArray(certResult.certs));
  assert.ok(fs.existsSync(metricsApi.METRICS_CACHE_FILE), 'cert 任务成功后应刷新 metrics-cache.json');
  const cached = JSON.parse(fs.readFileSync(metricsApi.METRICS_CACHE_FILE, 'utf8'));
  const esa = cached.metrics.certDaysLeft.find((c) => c.kind === 'esa-cdn');
  assert.ok(esa, '缓存应含 certDaysLeft');
  assert.equal(esa.value, 9);
  const scrapeCert = await http('/api/metrics');
  assert.equal(scrapeCert.status, 200);
  assert.ok(scrapeCert.data.metrics.certDaysLeft.some((c) => c.kind === 'esa-cdn' && c.value === 9));

  // audit 任务：缺 Lucky 托管子规则 -> error 1
  scheduler._resetForTests();
  removeMetricsCache();
  const auditCfg = baseConfig();
  auditCfg.esa.siteId = '';
  auditCfg.gateway.ruleKey = 'gw-audit';
  auditCfg.apps = [
    makeApp({ id: 'aud-app', prefix: 'aud', luckyEnabled: true, esaEnabled: false, status: 'live' }),
  ];
  writeCfg(auditCfg);
  state.rules = [{ RuleKey: 'gw-audit', RuleName: GATEWAY_RULE_NAME, ListenPort: 8443, ProxyList: [] }];
  const auditResult = await scheduler.runOnce('audit');
  assert.equal(auditResult.issues, 1);
  const persisted = JSON.parse(fs.readFileSync(scheduler.STATE_FILE, 'utf8'));
  assert.deepEqual(
    persisted.tasks.audit.issuesByLevel,
    { error: 1 },
    'audit 结果应按 level 写入 scheduler-state.json',
  );
  const scrapeAudit = await http('/api/metrics');
  assert.equal(scrapeAudit.status, 200);
  const issue = scrapeAudit.data.metrics.auditIssues.find((i) => i.level === 'error');
  assert.ok(issue, '指标应包含 audit error 数');
  assert.equal(issue.value, 1);
});
