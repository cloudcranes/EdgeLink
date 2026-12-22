// R2 并发与恢复一致性回归（C1-C3、C5-C8，离线）：
// C1 /api/deploy await 后仅合并部署差值，不覆盖并发 Token/主题/其它应用与设置；
// C2 deploy/deployBatch/applyLucky 与远端读改写路径进程内互斥，异常后队列不卡死；
// C3 批量部署只回写本次处理的 appId 状态，不重放其它应用的 building；
// C5 resetLiveCheck 取消旧探测与代际守卫，晚到结果不覆盖新状态；
// C6 删除应用/关闭探测时收敛 app_failure 告警、failCounts、健康历史与指标缓存；
// C7 告警通知成功才写 lastNotifiedAt，失败/跳过后续可重试，升级重置失败标记；
// C8 备份恢复两阶段写入可回滚，恢复后对账告警、清通知冷却/指标缓存并按配置启停调度器。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；
// global.fetch mock（测试服务器自身请求走 realFetch）；收尾关闭 server、恢复 Module._load 与 fetch、
// 清定时器、删临时目录。
const { test, before, after, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const ROOT = path.join(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-r2-concurrency-'));
const CFG = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

const LUCKY_ORIGIN = 'http://192.168.1.107:16601';
const HOOK_HOST = '203.0.113.10';
const PANEL_TOKEN = 'concurrency-panel-token-0123456789';
const AUTH = { Authorization: `Bearer ${PANEL_TOKEN}` };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate, timeoutMs = 600, stepMs = 5) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(stepMs);
  }
  return predicate();
}

function jsonResponse(status, payload) {
  const text = JSON.stringify(payload === undefined ? {} : payload);
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

// ---- 共享 mock 状态（每个测试 beforeEach 重置） ----
const state = {
  rules: [],
  ruleGets: [],
  rulePuts: [],
  rulePosts: [],
  rulesFail: false,
  applyRulePut: false,
  ruleGetDelayMs: 0,
  rulePutDelayMs: 0,
  esaRecords: [],
  esaCerts: [],
  esaCertReached: 0,
  esaCertGate: null,
  esaCreateGate: null,
  esaCreateGateMatch: '',
  esaCreateGateReached: 0,
  esaCreates: [],
  hookCalls: [],
  hookStatus: 200,
  probeCalls: [],
  probeHandler: null,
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
    return { body: { records: clone(state.esaRecords) } };
  }
  async listCertificates() {
    state.esaCertReached += 1;
    if (state.esaCertGate) await state.esaCertGate.promise;
    return { body: { result: state.esaCerts } };
  }
  async createRecord(req) {
    const name = req && req.recordName;
    if (state.esaCreateGate && String(name || '').includes(state.esaCreateGateMatch)) {
      state.esaCreateGateReached += 1;
      await state.esaCreateGate.promise;
    }
    state.esaCreates.push(req);
    if (!state.esaRecords.some((r) => r.recordName === name)) {
      state.esaRecords.push({
        recordId: `esa-${name}`,
        recordName: name,
        recordType: (req && req.type) || 'CNAME',
        data: { value: (req && req.data && req.data.value) || '' },
        recordCname: `${name}.a1.inittt.com`,
        proxied: !!(req && req.proxied),
        hostPolicy: (req && req.hostPolicy) || 'follow_origin_domain',
        ttl: (req && req.ttl) ?? 1,
        recordSourceType: (req && req.sourceType) || 'Domain',
        bizName: (req && req.bizName) || 'web',
      });
    }
    return { body: {} };
  }
  async updateRecord(req) {
    const rec = state.esaRecords.find((r) => r.recordId === req.recordId || r.recordName === req.recordName);
    if (rec && req.data && req.data.value !== undefined) rec.data = { ...rec.data, value: req.data.value };
    return { body: {} };
  }
  async deleteRecord(req) {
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
const configMod = require('../lib/config');
const { defaultConfig, readConfig, writeConfig } = configMod;
const deployLib = require('../lib/deploy');
const health = require('../lib/health');
const alertsLib = require('../lib/alerts');
const notify = require('../lib/notify');
const metrics = require('../lib/metrics');
const backupLib = require('../lib/backup');
const scheduler = require('../lib/scheduler');
const certs = require('../lib/certs');
const oplog = require('../lib/oplog');
const logStore = require('../lib/logs');
const constants = require('../lib/constants');
const { GATEWAY_RULE_NAME, PROXY_KEY_PREFIX } = require('../lib/constants');
const { clearLuckyTokenCache } = require('../lib/lucky');
const { _resetAuthRateLimit } = require('../middleware/auth');

const realFetch = global.fetch;
const origInterval = constants.LIVE_CHECK_INTERVAL_MS;
const origMaxAttempts = constants.LIVE_CHECK_MAX_ATTEMPTS;
let serverOrigin = null;
let httpServer = null;
let baseUrl = '';

function managedKey(id) {
  return `${PROXY_KEY_PREFIX}${id}`;
}

function gatewayRule(proxies = []) {
  return {
    RuleKey: 'gw-key',
    RuleName: GATEWAY_RULE_NAME,
    ListenIP: '',
    ListenPort: 8443,
    Enable: true,
    ProxyList: proxies,
  };
}

function mkApp(id, prefix, overrides = {}) {
  return {
    id,
    prefix,
    name: prefix || id,
    target: 'http://192.168.1.50:8080',
    luckyEnabled: true,
    esaEnabled: true,
    webAuth: false,
    status: 'live',
    ...overrides,
  };
}

function baseConfig() {
  const cfg = defaultConfig();
  cfg.lucky.baseUrl = LUCKY_ORIGIN;
  cfg.lucky.openToken = '';
  cfg.lucky.account = '';
  cfg.esa.accessKeyId = 'mock-ak';
  cfg.esa.accessKeySecret = 'mock-sk';
  cfg.esa.siteId = 123;
  cfg.esa.rootDomain = 'alanmaster.top';
  cfg.gateway.ruleKey = 'gw-key';
  cfg.panel.token = PANEL_TOKEN;
  cfg.panel.theme = 'neon';
  cfg.panel.tokens = [];
  return cfg;
}

function writeCfg(cfg) {
  fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2), 'utf8');
}

function readCfgFile() {
  return JSON.parse(fs.readFileSync(CFG, 'utf8'));
}

function resetMockState() {
  state.rules = [];
  state.ruleGets = [];
  state.rulePuts = [];
  state.rulePosts = [];
  state.rulesFail = false;
  state.applyRulePut = false;
  state.ruleGetDelayMs = 0;
  state.rulePutDelayMs = 0;
  state.esaRecords = [];
  state.esaCerts = [];
  state.esaCertReached = 0;
  state.esaCertGate = null;
  state.esaCreateGate = null;
  state.esaCreateGateMatch = '';
  state.esaCreateGateReached = 0;
  state.esaCreates = [];
  state.hookCalls = [];
  state.hookStatus = 200;
  state.probeCalls = [];
  state.probeHandler = null;
  state.fetchCalls = [];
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
  state.fetchCalls.push({ url: String(url), method, host: u.hostname, pathname: u.pathname });
  if (u.hostname === HOOK_HOST) {
    state.hookCalls.push({ url: String(url), method, body });
    return jsonResponse(state.hookStatus, state.hookStatus === 200 ? {} : { error: 'mock fail' });
  }
  if (u.origin === LUCKY_ORIGIN) {
    if (u.pathname === '/api/login' && method === 'POST') {
      // 未配置 OpenToken 时登录失败，避免自检把 mock token 写回共享 config 触发追加 DDNS 流程
      return jsonResponse(200, { ret: 1, msg: '登录失败（mock）' });
    }
    if (u.pathname === '/api/info') return jsonResponse(200, { ret: 0 });
    if (u.pathname === '/api/webservice/rules' && method === 'GET') {
      state.ruleGets.push(Date.now());
      if (state.ruleGetDelayMs > 0) await sleep(state.ruleGetDelayMs);
      if (state.rulesFail) return jsonResponse(200, { ret: 1, msg: 'Lucky 不可用（mock）' });
      return jsonResponse(200, { ret: 0, ruleList: clone(state.rules) });
    }
    if (u.pathname === '/api/webservice/rules' && method === 'POST') {
      state.rulePosts.push({ body: clone(body) });
      if (body && typeof body === 'object') {
        const copy = clone(body);
        if (!copy.RuleKey) copy.RuleKey = 'created-rule-key';
        state.rules.push(copy);
        return jsonResponse(200, { ret: 0, ruleKey: copy.RuleKey });
      }
      return jsonResponse(200, { ret: 0, ruleKey: 'created-rule-key' });
    }
    if (/^\/api\/webservice\/rule\//.test(u.pathname) && method === 'PUT') {
      state.rulePuts.push({ url: String(url), body: clone(body) });
      if (state.rulePutDelayMs > 0) await sleep(state.rulePutDelayMs);
      if (state.applyRulePut && body && typeof body === 'object') {
        const key = body.RuleKey || decodeURIComponent(u.pathname.slice('/api/webservice/rule/'.length));
        const idx = state.rules.findIndex((r) => r && r.RuleKey === key);
        if (idx >= 0) state.rules[idx] = clone(body);
        else state.rules.push(clone(body));
      }
      return jsonResponse(200, { ret: 0 });
    }
    if (u.pathname === '/api/ddnstasklist' && method === 'GET') {
      return jsonResponse(200, { ret: 0, data: [] });
    }
    if (/^\/api\/ddns\/task\//.test(u.pathname) && method === 'GET') {
      const key = decodeURIComponent(u.pathname.split('/').pop());
      return jsonResponse(200, { ret: 0, task: { TaskKey: key, Records: [] } });
    }
    if (u.pathname === '/api/ssl' && method === 'GET') {
      return jsonResponse(200, { ret: 0, list: [] });
    }
    if (u.pathname === '/api/ddns' && method === 'PUT') {
      return jsonResponse(200, { ret: 0 });
    }
    return jsonResponse(200, { ret: 0 });
  }
  state.probeCalls.push({ url: String(url), method });
  if (typeof state.probeHandler === 'function') {
    const result = await state.probeHandler(String(url), method, opts);
    if (result !== undefined) return result;
  }
  return jsonResponse(200, {});
}

const http = (url, opts = {}) =>
  realFetch(`${baseUrl}${url}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    body:
      opts.body !== undefined && typeof opts.body !== 'string'
        ? JSON.stringify(opts.body)
        : opts.body,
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

function authHeaders(extra = {}) {
  return { ...AUTH, ...extra };
}

function postJson(url, body, headers = authHeaders()) {
  return http(url, { method: 'POST', headers, body });
}

function clearLiveChecks() {
  for (const st of health.liveCheckState.values()) {
    if (st && st.timer) clearTimeout(st.timer);
  }
  health.liveCheckState.clear();
}

function resetTmpDir() {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });
}

function certCover() {
  return [
    {
      id: 'cert-cover',
      commonName: '*.cdn.alanmaster.top',
      sans: ['*.cdn.alanmaster.top'],
      notAfter: new Date(Date.now() + 90 * 86400000).toISOString(),
    },
  ];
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
  constants.LIVE_CHECK_INTERVAL_MS = origInterval;
  constants.LIVE_CHECK_MAX_ATTEMPTS = origMaxAttempts;
  clearLiveChecks();
  clearLuckyTokenCache();
  scheduler._resetForTests();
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
  delete process.env.EDGELINK_SCHEDULER;
  constants.LIVE_CHECK_INTERVAL_MS = 10000;
  constants.LIVE_CHECK_MAX_ATTEMPTS = 5;
  clearLiveChecks();
  clearLuckyTokenCache();
  scheduler._resetForTests();
  _resetAuthRateLimit();
  notify.clearNotificationState();
  certs._resetCertsCache();
  oplog.clearOperations();
  logStore.getServerLogs().length = 0;
  resetMockState();
  resetTmpDir();
  writeCfg(baseConfig());
});

afterEach(() => {
  clearLiveChecks();
  clearLuckyTokenCache();
  _resetAuthRateLimit();
});

// ======================== C1：部署 await 后合并不覆盖并发编辑 ========================

test('C1 /api/deploy 在证书预检 await 后不覆盖并发的 Token 创建、主题切换与其它应用设置', async () => {
  const cfg = baseConfig();
  cfg.apps = [mkApp('c1-app', 'c1app')];
  writeCfg(cfg);
  state.esaCerts = certCover();
  state.esaCertGate = deferred();

  const requestConfig = clone(cfg);
  const deployPromise = postJson('/api/deploy', {
    appId: 'c1-app',
    parts: ['esa'],
    config: requestConfig,
  });
  assert.equal(await waitFor(() => state.esaCertReached >= 1, 1000), true, '应进入证书预检 await');

  const created = await postJson(
    '/api/panel/tokens',
    { label: '部署期间创建的 Token', scopes: ['read'] },
    authHeaders(),
  );
  assert.equal(created.status, 200, created.text);
  const themed = await http('/api/panel/theme', {
    method: 'PATCH',
    headers: authHeaders(),
    body: { theme: 'aurora' },
  });
  assert.equal(themed.status, 200, themed.text);
  const during = readCfgFile();
  assert.equal(during.panel.tokens.length, 1);
  assert.equal(during.panel.theme, 'aurora');

  state.esaCertGate.resolve();
  const res = await deployPromise;
  assert.equal(res.status, 200, res.text);

  const disk = readCfgFile();
  assert.equal(disk.panel.tokens.length, 1, '并发的 Token 创建不应被部署旧快照覆盖');
  assert.equal(disk.panel.tokens[0].label, '部署期间创建的 Token');
  assert.equal(disk.panel.theme, 'aurora', '并发主题切换不应被部署旧快照覆盖');
  assert.equal(disk.apps.find((a) => a.id === 'c1-app').status, 'building');
  assert.equal(res.data.config.panel.theme, 'aurora');
  assert.equal(res.data.config.panel.tokens.length, 1);
});

// ======================== C2：远端读改写互斥 ========================

test('C2 并发 deploy 不同应用时共享 Lucky 规则不互相覆盖，异常后锁队列不卡死', async () => {
  const cfg = baseConfig();
  cfg.lucky.openToken = 'lucky-open-token';
  cfg.apps = [mkApp('ca', 'ca', { esaEnabled: false }), mkApp('cb', 'cb', { esaEnabled: false })];
  state.rules = [gatewayRule([])];
  state.applyRulePut = true;
  state.ruleGetDelayMs = 10;
  state.rulePutDelayMs = 25;

  const logsA = [];
  const logsB = [];
  const [resA, resB] = await Promise.all([
    deployLib.deploy(clone(cfg), 'ca', ['lucky'], logsA, {
      record: false,
      notify: false,
      skipSnapshot: true,
    }),
    deployLib.deploy(clone(cfg), 'cb', ['lucky'], logsB, {
      record: false,
      notify: false,
      skipSnapshot: true,
    }),
  ]);
  assert.equal(resA.hasError, false, JSON.stringify(logsA));
  assert.equal(resB.hasError, false, JSON.stringify(logsB));

  const gateway = state.rules.find((r) => r.RuleKey === 'gw-key');
  assert.ok(gateway, '应存在网关规则');
  const keys = (gateway.ProxyList || []).map((p) => p.Key);
  assert.ok(keys.includes(managedKey('ca')), '网关应包含 ca 子规则');
  assert.ok(keys.includes(managedKey('cb')), '网关应同时包含 cb 子规则');

  // 锁队列异常后不永久卡死
  assert.equal(typeof deployLib.withDeployLock, 'function', 'deploy 应导出 withDeployLock');
  await assert.rejects(
    deployLib.withDeployLock(async () => {
      await sleep(5);
      throw new Error('lock boom');
    }),
    /lock boom/,
  );
  assert.equal(
    await deployLib.withDeployLock(async () => 'after-error'),
    'after-error',
    '异常后后续任务仍可进入锁',
  );
});

// ======================== C3：批量部署状态回写只针对本次处理的应用 ========================

test('C3 deployBatch 中 A 先收敛 live 后，B 完成不得把 A 重放回 building', async () => {
  constants.LIVE_CHECK_INTERVAL_MS = 5;
  constants.LIVE_CHECK_MAX_ATTEMPTS = 3;
  const cfg = baseConfig();
  cfg.apps = [
    mkApp('ba', 'ba', { status: 'live' }),
    mkApp('bb', 'bb', { status: 'live' }),
  ];
  writeCfg(cfg);
  state.probeHandler = () => jsonResponse(200, {});
  state.esaCreateGate = deferred();
  state.esaCreateGateMatch = 'bb.cdn';

  const logs = [];
  const batchPromise = deployLib.deployBatch(clone(cfg), ['ba', 'bb'], ['esa'], logs, {
    snapshot: false,
    record: false,
    notify: false,
  });
  assert.equal(await waitFor(() => state.esaCreateGateReached >= 1, 1000), true, 'B 应进入 ESA 创建等待');
  assert.equal(
    await waitFor(() => {
      const apps = readCfgFile().apps || [];
      const a = apps.find((item) => item.id === 'ba');
      return a && a.status === 'live' && !health.liveCheckState.has('ba');
    }, 1000),
    true,
    'A 的轮询应在 B 阻塞期间收敛为 live 并清理状态',
  );
  state.esaCreateGate.resolve();
  const batch = await batchPromise;
  assert.equal(batch.status, 'ok', JSON.stringify({ items: batch.items, logs }));
  const finalApps = readCfgFile().apps;
  assert.equal(finalApps.find((item) => item.id === 'ba').status, 'live', 'B 完成后 A 应保持 live');
  assert.equal(health.liveCheckState.has('ba'), false);
});

// ======================== C5：重新部署重置旧探测 ========================

test('C5 重新部署时旧探测晚到失败不得覆盖新轮询的 live 状态', async () => {
  constants.LIVE_CHECK_INTERVAL_MS = 5;
  constants.LIVE_CHECK_MAX_ATTEMPTS = 1;
  const cfgOld = baseConfig();
  cfgOld.apps = [mkApp('c5-app', 'oldc', { status: 'building' })];
  writeCfg(cfgOld);

  const oldGate = deferred();
  state.probeHandler = (url) => {
    if (url.includes('newc.cdn')) return jsonResponse(200, {});
    if (url.includes('oldc.cdn')) return oldGate.promise;
    return jsonResponse(200, {});
  };

  health.scheduleLiveCheck('c5-app');
  assert.equal(await waitFor(() => state.probeCalls.some((c) => c.url.includes('oldc.cdn')), 600), true, '旧探测应发起');

  const cfgNew = clone(cfgOld);
  cfgNew.apps = [mkApp('c5-app', 'newc', { status: 'building' })];
  writeCfg(cfgNew);
  const logs = [];
  const deployPromise = deployLib.deploy(clone(cfgNew), 'c5-app', ['esa'], logs, {
    record: false,
    notify: false,
    skipSnapshot: true,
  });

  let gateResolved = false;
  try {
    assert.equal(
      await waitFor(() => state.probeCalls.some((c) => c.url.includes('newc.cdn')), 400),
      true,
      '重新部署应立即启动新的探测',
    );
    assert.equal(
      await waitFor(() => readCfgFile().apps.find((a) => a.id === 'c5-app').status === 'live', 600),
      true,
      '新轮询应收敛为 live',
    );
    oldGate.resolve({ status: 503, ok: false, text: async () => '', json: async () => ({}) });
    gateResolved = true;
    await deployPromise.catch(() => {});
    await sleep(50);
    const saved = readCfgFile().apps.find((a) => a.id === 'c5-app');
    assert.equal(saved.status, 'live', '旧探测晚到失败不得覆盖新状态');
    assert.equal(saved.lastError || '', '', '旧探测不得写入 lastError');
    assert.equal(health.liveCheckState.has('c5-app'), false, '收敛后不应残留状态');
  } finally {
    if (!gateResolved) {
      oldGate.resolve({ status: 200, ok: true, text: async () => '', json: async () => ({}) });
      await Promise.race([deployPromise.catch(() => {}), sleep(100)]);
    }
  }
  assert.equal(health.liveCheckState.has('c5-app'), false);
});

// ======================== C6：清理已删除/关闭探测应用的残留 ========================

test('C6 删除应用后收敛 app_failure 告警、清理健康历史/指标缓存并重置失败计数', async () => {
  const cfg = baseConfig();
  cfg.apps = [mkApp('ghost', 'ghost', { status: 'failed' }), mkApp('keep', 'keep', { status: 'live' })];
  cfg.alerts = { enabled: true, failThreshold: 1 };
  writeCfg(cfg);
  state.probeHandler = (url) => (url.includes('ghost.cdn') ? jsonResponse(500, { error: 'down' }) : jsonResponse(200, {}));

  const summary = await scheduler.runOnce('health');
  assert.equal(summary.failed, 1);
  assert.equal(summary.ok, 1);
  const activeAlerts = alertsLib.listAlerts('active').filter((a) => a.kind === 'app_failure' && a.target === 'ghost');
  assert.equal(activeAlerts.length, 1, '应生成 active app_failure 告警');
  assert.ok(health.readHealthHistory().series['ghost:cdn'], '应有 ghost 健康历史');

  const metricsBefore = await http('/api/metrics', { headers: authHeaders() });
  assert.equal(metricsBefore.status, 200, metricsBefore.text);
  assert.ok(JSON.stringify(metricsBefore.data.metrics).includes('"ghost"'), '删除前指标应包含 ghost');

  const del = await http('/api/apps/ghost?confirm=ghost', { method: 'DELETE', headers: authHeaders() });
  assert.equal(del.status, 200, del.text);

  const ghostAlert = alertsLib.readAlerts().find((a) => a.kind === 'app_failure' && a.target === 'ghost');
  assert.equal(ghostAlert.status, 'resolved', '删除应用后 app_failure 告警应恢复');
  const history = health.readHealthHistory();
  assert.equal(
    Object.keys(history.series || {}).some((key) => key.startsWith('ghost:')),
    false,
    '删除应用后健康历史不应残留 ghost 序列',
  );
  assert.ok(history.series['keep:cdn'], '其它应用健康历史应保留');
  const metricsAfter = await http('/api/metrics', { headers: authHeaders() });
  assert.equal(metricsAfter.status, 200, metricsAfter.text);
  assert.equal(JSON.stringify(metricsAfter.data.metrics).includes('"ghost"'), false, '删除后指标不应输出 ghost');

  // failCounts 已清：重新加入 ghost + 阈值 2，连续失败 1 次不应立刻触发 active 告警
  const cfg2 = readCfgFile();
  cfg2.apps.push(mkApp('ghost', 'ghost', { status: 'failed' }));
  cfg2.alerts = { enabled: true, failThreshold: 2 };
  writeCfg(cfg2);
  await scheduler.runOnce('health');
  const afterOne = alertsLib.listAlerts('active').filter((a) => a.kind === 'app_failure' && a.target === 'ghost');
  assert.equal(afterOne.length, 0, '删除时旧 failCounts 应已清除，首次失败未达阈值');
});

test('C6 关闭应用 ESA 探测后收敛 app_failure 告警并清理历史与指标', async () => {
  const cfg = baseConfig();
  cfg.apps = [mkApp('ghost2', 'ghost2', { status: 'building', luckyEnabled: false })];
  cfg.alerts = { enabled: true, failThreshold: 1 };
  writeCfg(cfg);
  state.probeHandler = (url) => (url.includes('ghost2.cdn') ? jsonResponse(500, { error: 'down' }) : jsonResponse(200, {}));

  await scheduler.runOnce('health');
  const before = alertsLib.listAlerts('active').filter((a) => a.kind === 'app_failure' && a.target === 'ghost2');
  assert.equal(before.length, 1);
  assert.ok(health.readHealthHistory().series['ghost2:cdn']);

  const patch = await http('/api/apps/ghost2', {
    method: 'PATCH',
    headers: authHeaders(),
    body: { esaEnabled: false },
  });
  assert.equal(patch.status, 200, patch.text);
  const alert = alertsLib.readAlerts().find((a) => a.kind === 'app_failure' && a.target === 'ghost2');
  assert.equal(alert.status, 'resolved', '关闭探测后 app_failure 告警应收敛');
  const history = health.readHealthHistory();
  assert.equal(
    Object.keys(history.series || {}).some((key) => key.startsWith('ghost2:')),
    false,
    '关闭探测后不应残留健康历史',
  );
  const metricsNow = await http('/api/metrics', { headers: authHeaders() });
  assert.equal(JSON.stringify(metricsNow.data.metrics).includes('"ghost2"'), false, '关闭探测后指标不应输出 ghost2');
});

// ======================== C7：告警通知失败重试 ========================

function notifyConfig({ channelsEnabled = true, events = ['app_down', 'cert_expiring'] } = {}) {
  return {
    enabled: true,
    cooldownSec: 1,
    allowPrivateTargets: false,
    channels: [
      {
        id: 'ch-hook',
        type: 'webhook',
        name: '测试钩子',
        url: `http://${HOOK_HOST}/hook`,
        token: '',
        chatId: '',
        events,
        enabled: channelsEnabled,
      },
    ],
  };
}

test('C7 告警通知全失败不写 lastNotifiedAt，冷却窗口后重试成功并写入', async () => {
  const cfg = baseConfig();
  cfg.panel.token = '';
  cfg.notifications = notifyConfig();
  writeCfg(cfg);
  state.hookStatus = 500;

  const t0 = Date.now();
  const spec = { kind: 'app_failure', target: 'c7-a', level: 'critical', message: 'down', title: 'A down' };
  const created = alertsLib.syncAlert(spec, { now: t0, notifyEvent: 'app_down' });
  if (created.__notifyPromise) await created.__notifyPromise;
  let alert = alertsLib.readAlerts().find((a) => a.kind === 'app_failure' && a.target === 'c7-a');
  assert.equal(alert.status, 'active');
  assert.equal(alert.lastNotifiedAt ?? null, null, '全部渠道失败不得写 lastNotifiedAt');
  assert.equal(alert.notifyFailed, true, '应记录通知失败标记');
  assert.equal(state.hookCalls.length, 3, 'F7 失败默认重试 2 次（共 3 次尝试）');

  // 冷却窗口内不重试
  state.hookStatus = 200;
  alertsLib.syncAlert(spec, { now: t0 + 100, notifyEvent: 'app_down' });
  await sleep(20);
  assert.equal(state.hookCalls.length, 3, '冷却窗口内不应重试发送');

  // 冷却窗口后同一等级 active 告警重试并成功
  const retry = alertsLib.syncAlert(spec, { now: t0 + 1100, notifyEvent: 'app_down' });
  if (retry.__notifyPromise) await retry.__notifyPromise;
  alert = alertsLib.readAlerts().find((a) => a.kind === 'app_failure' && a.target === 'c7-a');
  assert.equal(state.hookCalls.length, 4, '冷却窗口后应重试发送并成功（3 次失败 + 1 次成功）');
  assert.equal(alert.lastNotifiedAt, new Date(t0 + 1100).toISOString(), '重试成功后应写入 lastNotifiedAt');
  assert.equal(alert.notifyFailed, false, '成功后应清除失败标记');
});

test('C7 无启用渠道 skipped 不写 lastNotifiedAt，启用渠道后可以发送；升级重置失败标记', async () => {
  const cfg = baseConfig();
  cfg.panel.token = '';
  cfg.notifications = notifyConfig({ channelsEnabled: false });
  writeCfg(cfg);
  state.hookStatus = 200;

  const t1 = Date.now();
  const specB = { kind: 'app_failure', target: 'c7-b', level: 'warn', message: 'b', title: 'B' };
  const first = alertsLib.syncAlert(specB, { now: t1, notifyEvent: 'app_down' });
  if (first.__notifyPromise) await first.__notifyPromise;
  let alertB = alertsLib.readAlerts().find((a) => a.target === 'c7-b');
  assert.equal(alertB.lastNotifiedAt ?? null, null, '无启用渠道 skipped 不得写 lastNotifiedAt');
  assert.equal(state.hookCalls.length, 0);

  // 启用渠道后同一告警后续 syncAlert 可立即发送（skipped 未消耗失败冷却）
  cfg.notifications = notifyConfig({ channelsEnabled: true });
  writeCfg(cfg);
  const second = alertsLib.syncAlert(specB, { now: t1 + 10, notifyEvent: 'app_down' });
  if (second.__notifyPromise) await second.__notifyPromise;
  alertB = alertsLib.readAlerts().find((a) => a.target === 'c7-b');
  assert.equal(state.hookCalls.length, 1, '启用渠道后应发送通知');
  assert.equal(alertB.lastNotifiedAt, new Date(t1 + 10).toISOString());

  // 升级：即使上一次通知失败仍在冷却窗口内，升级 critical 应重置失败标记并立即发送
  state.hookStatus = 500;
  state.hookCalls = [];
  const t2 = Date.now();
  const warn = alertsLib.syncAlert(
    { kind: 'app_failure', target: 'c7-c', level: 'warn', message: 'w', title: 'C' },
    { now: t2, notifyEvent: 'app_down' },
  );
  if (warn.__notifyPromise) await warn.__notifyPromise;
  assert.equal(state.hookCalls.length, 3, 'F7 失败默认重试 2 次（共 3 次尝试）');
  assert.equal(alertsLib.readAlerts().find((a) => a.target === 'c7-c').lastNotifiedAt ?? null, null);

  state.hookStatus = 200;
  const esc = alertsLib.syncAlert(
    { kind: 'app_failure', target: 'c7-c', level: 'critical', message: 'c', title: 'C critical' },
    { now: t2 + 100, notifyEvent: 'app_down' },
  );
  if (esc.__notifyPromise) await esc.__notifyPromise;
  const alertC = alertsLib.readAlerts().find((a) => a.target === 'c7-c');
  assert.equal(alertC.level, 'critical');
  assert.equal(state.hookCalls.length, 4, '升级后应立即发送，不受旧失败冷却阻断（3 次失败 + 1 次成功）');
  assert.equal(alertC.lastNotifiedAt, new Date(t2 + 100).toISOString());
  assert.equal(alertC.notifyFailed, false);
});

// ======================== C8：备份恢复原子性与恢复后对账 ========================

function restoreBundleFixture(overrides = {}) {
  const cfg = defaultConfig();
  cfg.esa.accessKeyId = 'restored-ak';
  cfg.esa.accessKeySecret = 'restored-sk';
  cfg.esa.siteId = 456;
  cfg.esa.rootDomain = 'restored.top';
  cfg.lucky.baseUrl = '';
  cfg.lucky.openToken = '';
  cfg.apps = [mkApp('restored-a', 'resta', { esaEnabled: false })];
  cfg.scheduler = { ...cfg.scheduler, enabled: true };
  const config = Object.assign(cfg, overrides.config || {});
  return {
    manifest: {
      schemaVersion: 1,
      createdAt: '2026-01-02T03:04:05.000Z',
      appVersion: require('../package.json').version,
      encrypted: false,
    },
    config,
    snapshots: overrides.snapshots || [
      { name: 'snapshot-20260101T010101-aaaaaa.json', content: '{"label":"restored"}\n' },
    ],
    healthHistory: overrides.healthHistory === undefined
      ? JSON.stringify({ series: { 'restored-a:nas': [{ t: '2026-01-01T00:00:00.000Z', status: 200, latency: 5, ok: true }] } })
      : overrides.healthHistory,
    operations: overrides.operations || [
      { name: 'operations.jsonl', content: '{"time":"2026-01-02T00:00:00.000Z","action":"deploy","status":"ok","summary":"restored"}\n' },
    ],
  };
}

test('C8 恢复写入失败时旧配置与旧操作历史保持可用（不出现配置已替换而恢复未完成）', () => {
  const cfg = baseConfig();
  cfg.esa.rootDomain = 'current.top';
  cfg.apps = [mkApp('current-app', 'cur', { esaEnabled: false })];
  writeCfg(cfg);
  const oldOps = '{"time":"2026-03-01T00:00:00.000Z","action":"deploy","status":"ok","summary":"old-current"}\n';
  const oldRot = '{"time":"2026-02-01T00:00:00.000Z","action":"config_save","status":"ok","summary":"old-rot"}\n';
  const oldHealth = JSON.stringify({ series: { 'current-app:cdn': [{ t: '2026-03-01T00:00:00.000Z', status: 200, latency: 9, ok: true }] } });
  fs.writeFileSync(path.join(tmpDir, 'operations.jsonl'), oldOps, 'utf8');
  fs.writeFileSync(path.join(tmpDir, 'operations.jsonl.1'), oldRot, 'utf8');
  fs.writeFileSync(path.join(tmpDir, 'health-history.json'), oldHealth, 'utf8');

  const bundle = restoreBundleFixture();
  const origWrite = fs.writeFileSync;
  let failed = null;
  try {
    mock.method(fs, 'writeFileSync', function (file, ...args) {
      if (String(file).replace(/\\/g, '/').includes('operations.jsonl')) {
        throw new Error('模拟操作历史写入失败');
      }
      return origWrite.call(fs, file, ...args);
    });
    try {
      backupLib.restoreBundle(bundle);
    } catch (error) {
      failed = error;
    }
  } finally {
    mock.restoreAll();
  }
  assert.ok(failed, '恢复流程应抛出写入错误');
  assert.match(String(failed.message), /模拟操作历史写入失败/);

  const disk = readCfgFile();
  assert.equal(disk.esa.rootDomain, 'current.top', '写入失败时旧配置不应被替换');
  assert.equal(disk.apps[0].id, 'current-app');
  assert.equal(fs.readFileSync(path.join(tmpDir, 'operations.jsonl'), 'utf8'), oldOps, '旧操作历史应保持可用');
  assert.equal(fs.readFileSync(path.join(tmpDir, 'operations.jsonl.1'), 'utf8'), oldRot, '旧轮转操作历史应保持可用');
  assert.equal(fs.readFileSync(path.join(tmpDir, 'health-history.json'), 'utf8'), oldHealth, '旧健康历史不应被部分替换');
});

test('C8 恢复成功后收敛旧 app_failure/cert_expiry 告警、清通知冷却与指标缓存，并按配置启停调度器', () => {
  const cfg = baseConfig();
  cfg.esa.rootDomain = 'old.top';
  cfg.apps = [mkApp('old-app', 'oldapp', { esaEnabled: false })];
  writeCfg(cfg);
  alertsLib.syncAlert(
    { kind: 'app_failure', target: 'old-ghost', level: 'critical', message: 'old down', title: 'Old Ghost' },
    { now: Date.now() },
  );
  alertsLib.syncAlert(
    { kind: 'cert_expiry', target: 'esa-cdn:*.cdn.old.top', level: 'warn', message: 'old cert', title: 'Old Cert' },
    { now: Date.now() },
  );
  fs.writeFileSync(notify.STATE_FILE, JSON.stringify({ 'alert:app_failure:old-ghost:critical': Date.now() }), 'utf8');
  fs.writeFileSync(metrics.METRICS_CACHE_FILE, JSON.stringify({ version: 1, metrics: {} }), 'utf8');

  const origStop = scheduler.stop;
  const origStart = scheduler.start;
  let stops = 0;
  let starts = 0;
  scheduler.stop = () => {
    stops += 1;
    return {};
  };
  scheduler.start = () => {
    starts += 1;
    return {};
  };
  try {
    const result = backupLib.restoreBundle(restoreBundleFixture());
    assert.equal(result.config.esa.rootDomain, 'restored.top');
    const list = alertsLib.readAlerts();
    const ghost = list.find((a) => a.kind === 'app_failure' && a.target === 'old-ghost');
    assert.equal(ghost.status, 'resolved', '恢复后旧 app_failure 告警应收敛');
    const cert = list.find((a) => a.kind === 'cert_expiry' && a.target === 'esa-cdn:*.cdn.old.top');
    assert.equal(cert.status, 'resolved', '恢复后旧 cert_expiry 告警应按新配置收敛');
    assert.equal(fs.existsSync(notify.STATE_FILE), false, '恢复后应清理通知冷却状态');
    assert.equal(fs.existsSync(metrics.METRICS_CACHE_FILE), false, '恢复后应清理指标缓存');
    assert.equal(stops, 1, '恢复后应停止旧调度器');
    assert.equal(starts, 1, '恢复配置 scheduler.enabled=true 时应启动调度器');

    const disabledBundle = restoreBundleFixture({
      config: { scheduler: { ...defaultConfig().scheduler, enabled: false } },
    });
    backupLib.restoreBundle(disabledBundle);
    assert.equal(stops, 2, '再次恢复应停止当前调度器');
    assert.equal(starts, 1, '恢复配置 scheduler.enabled=false 时不应启动调度器');
    assert.equal(readCfgFile().scheduler.enabled, false);
  } finally {
    scheduler.stop = origStop;
    scheduler.start = origStart;
  }
});
