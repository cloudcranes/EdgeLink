// R2 第二轮对抗审查修复（后端阶段 4）离线回归：
// CORE2-5/CORE1-4：restoreBundle 的 replaceStagedFile 两次 rename 失败时原文件必须恢复，
//   已提交快照文件与配置等仍回滚，不出现旧健康历史丢失；
// CORE1-5：listSnapshots/findLatestPreDeploySnapshot 按内容 time 降序（解析失败用 mtime），
//   pruneSnapshots 按同一时间序淘汰最旧，同秒多份快照不再按随机后缀误选/误删；
// CORE2-6：live tick 在途探测（timer 已置空）期间 syncAppStatusesFromHealth 仍跳过该应用，
//   resetLiveCheck 后可正常同步；
// META-3：scheduler autoHeal 与 /api/audit/fix 在部署互斥锁内重读最新配置并校验应用未删除/关键字段未变，
//   远程读 await 期间 DELETE 应用不会重建 Lucky 子规则/ESA 域名，PATCH 改 prefix 并发不会被旧值覆盖。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；global.fetch mock
// （测试服务器自身请求走 realFetch）；收尾关闭 server、恢复 Module._load/fetch/env、清定时器、删临时目录。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-b4-'));
const CFG = path.join(tmpDir, 'config.json');
const SNAPSHOT_DIR = path.join(tmpDir, 'snapshots');
const HEALTH_FILE = path.join(tmpDir, 'health-history.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;
const origTrustProxy = process.env.EDGELINK_TRUST_PROXY;
delete process.env.EDGELINK_TRUST_PROXY;

const LUCKY_ORIGIN = 'http://192.168.1.107:16601';
const PANEL_TOKEN = 'concurrency-panel-token-0123456789';
const LUCKY_OPEN_TOKEN = 'lucky-open-token';
const AUTH = { Authorization: `Bearer ${PANEL_TOKEN}` };
const PRE_DEPLOY_LABEL = '部署前自动备份';
const PRE_DEPLOY_KEEP = 20;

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

async function waitFor(predicate, timeoutMs = 1000, stepMs = 5) {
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
  applyRulePut: false,
  ruleGetGate: null,
  ruleGetGateOnce: true,
  ruleGetGateHits: 0,
  ruleGetGateReached: 0,
  rulesFail: false,
  esaRecords: [],
  esaCerts: [],
  esaCreates: [],
  esaDeletes: [],
  nextEsaId: 900,
  tasks: [],
  ddnsPuts: [],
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
    return { body: { result: clone(state.esaCerts) } };
  }
  async createRecord(req) {
    const name = req && req.recordName;
    state.esaCreates.push(clone(req));
    if (!state.esaRecords.some((r) => r.recordName === name)) {
      state.esaRecords.push({
        recordId: `esa-${state.nextEsaId++}`,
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
    const rec = state.esaRecords.find(
      (r) => r.recordId === req.recordId || r.recordName === req.recordName,
    );
    if (rec && req.data && req.data.value !== undefined) rec.data = { ...rec.data, value: req.data.value };
    return { body: {} };
  }
  async deleteRecord(req) {
    state.esaDeletes.push(clone(req));
    const rec = state.esaRecords.find(
      (r) => r.recordId === req.recordId || r.recordName === req.recordName,
    );
    if (rec) {
      state.esaRecords = state.esaRecords.filter((r) => r !== rec);
    }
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
const { defaultConfig, readConfig } = configMod;
const backupLib = require('../lib/backup');
const snapshotsLib = require('../lib/snapshots');
const health = require('../lib/health');
const scheduler = require('../lib/scheduler');
const constants = require('../lib/constants');
const notify = require('../lib/notify');
const certs = require('../lib/certs');
const oplog = require('../lib/oplog');
const logStore = require('../lib/logs');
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
  cfg.lucky.openToken = LUCKY_OPEN_TOKEN;
  cfg.lucky.account = '';
  cfg.esa.accessKeyId = 'mock-ak';
  cfg.esa.accessKeySecret = 'mock-sk';
  cfg.esa.siteId = 123;
  cfg.esa.rootDomain = 'alanmaster.top';
  cfg.gateway.ruleKey = 'gw-key';
  cfg.panel.token = PANEL_TOKEN;
  cfg.notifications.enabled = false;
  cfg.notifications.channels = [];
  return cfg;
}

function writeCfg(cfg) {
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2), 'utf8');
}

function readCfgFile() {
  return JSON.parse(fs.readFileSync(CFG, 'utf8'));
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
  if (u.origin === LUCKY_ORIGIN) {
    if (u.pathname === '/api/login' && method === 'POST') {
      return jsonResponse(200, { ret: 0, token: 'mock-token' });
    }
    if (u.pathname === '/api/info') return jsonResponse(200, { ret: 0 });
    if (u.pathname === '/api/webservice/rules' && method === 'GET') {
      state.ruleGets.push(Date.now());
      const gate = state.ruleGetGate;
      if (gate && (!state.ruleGetGateOnce || state.ruleGetGateHits === 0)) {
        state.ruleGetGateHits += 1;
        state.ruleGetGateReached += 1;
        await gate.promise;
      }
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
      if (state.applyRulePut && body && typeof body === 'object') {
        const key = body.RuleKey || decodeURIComponent(u.pathname.slice('/api/webservice/rule/'.length));
        const idx = state.rules.findIndex((r) => r && r.RuleKey === key);
        if (idx >= 0) state.rules[idx] = clone(body);
        else state.rules.push(clone(body));
      }
      return jsonResponse(200, { ret: 0 });
    }
    if (u.pathname === '/api/ddnstasklist' && method === 'GET') {
      return jsonResponse(200, { ret: 0, data: clone(state.tasks) });
    }
    if (/^\/api\/ddns\/task\//.test(u.pathname) && method === 'GET') {
      const key = decodeURIComponent(u.pathname.split('/').pop());
      const found = state.tasks.find((t) => t && t.TaskKey === key);
      return jsonResponse(200, {
        ret: 0,
        task: found ? clone(found) : { TaskKey: key, Records: [] },
      });
    }
    if (u.pathname === '/api/ddns' && method === 'PUT') {
      state.ddnsPuts.push({ url: String(url), body: clone(body) });
      const key = u.searchParams.get('key') || (body && body.TaskKey);
      if (body && typeof body === 'object') {
        const copy = clone(body);
        if (!copy.TaskKey) copy.TaskKey = key;
        const idx = state.tasks.findIndex((t) => t && t.TaskKey === key);
        if (idx >= 0) state.tasks[idx] = copy;
        else state.tasks.push(copy);
      }
      return jsonResponse(200, { ret: 0 });
    }
    if (/^\/api\/ddns\/manualSync\//.test(u.pathname) && method === 'GET') {
      return jsonResponse(200, { ret: 0 });
    }
    if (u.pathname === '/api/ssl' && method === 'GET') {
      return jsonResponse(200, { ret: 0, list: [] });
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

function resetMockState() {
  state.rules = [];
  state.ruleGets = [];
  state.rulePuts = [];
  state.rulePosts = [];
  state.applyRulePut = false;
  state.ruleGetGate = null;
  state.ruleGetGateOnce = true;
  state.ruleGetGateHits = 0;
  state.ruleGetGateReached = 0;
  state.rulesFail = false;
  state.esaRecords = [];
  state.esaCerts = [];
  state.esaCreates = [];
  state.esaDeletes = [];
  state.nextEsaId = 900;
  state.tasks = [];
  state.ddnsPuts = [];
  state.probeCalls = [];
  state.probeHandler = null;
  state.fetchCalls = [];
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
  if (origTrustProxy === undefined) delete process.env.EDGELINK_TRUST_PROXY;
  else process.env.EDGELINK_TRUST_PROXY = origTrustProxy;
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

// ======================== CORE2-5 / CORE1-4：restoreBundle 回滚 ========================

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
      {
        name: 'snapshot-20260101T010101-aaaaaa.json',
        content: '{"label":"restored"}\n',
      },
    ],
    healthHistory:
      overrides.healthHistory === undefined
        ? JSON.stringify({ series: { 'restored-a:cdn': [{ t: '2026-01-01T00:00:00.000Z', status: 200, latency: 5, ok: true }] } })
        : overrides.healthHistory,
    operations: overrides.operations || [
      {
        name: 'operations.jsonl',
        content:
          '{"time":"2026-01-02T00:00:00.000Z","action":"deploy","status":"ok","summary":"restored"}\n',
      },
    ],
  };
}

test('CORE2-5/CORE1-4 restoreBundle：replaceStagedFile 两次 rename 失败时原健康历史与已提交文件均回滚', () => {
  const cfg = baseConfig();
  cfg.esa.rootDomain = 'current.top';
  cfg.apps = [mkApp('current-app', 'cur', { esaEnabled: false })];
  writeCfg(cfg);
  const configBefore = fs.readFileSync(CFG, 'utf8');
  const oldHealth = JSON.stringify({
    series: { 'current-app:cdn': [{ t: '2026-03-01T00:00:00.000Z', status: 200, latency: 9, ok: true }] },
  });
  const oldOps = '{"time":"2026-03-01T00:00:00.000Z","action":"deploy","status":"ok","summary":"old-current"}\n';
  const oldSnap = '{"label":"old-snapshot","time":"2026-01-01T00:00:00.000Z","config":{"apps":[]}}';
  fs.writeFileSync(HEALTH_FILE, oldHealth, 'utf8');
  fs.writeFileSync(path.join(tmpDir, 'operations.jsonl'), oldOps, 'utf8');
  fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });
  const snapName = 'snapshot-20260101T010101-aaaaaa.json';
  fs.writeFileSync(path.join(SNAPSHOT_DIR, snapName), oldSnap, 'utf8');

  const origRename = fs.renameSync;
  let healthRenameAttempts = 0;
  fs.renameSync = function patchedRename(from, to, ...rest) {
    if (path.resolve(String(to)) === path.resolve(HEALTH_FILE)) {
      healthRenameAttempts += 1;
      if (healthRenameAttempts <= 2) {
        const err = new Error(`injected rename failure #${healthRenameAttempts} for health-history.json`);
        err.code = healthRenameAttempts === 1 ? 'EACCES' : 'EIO';
        throw err;
      }
    }
    return origRename.call(fs, from, to, ...rest);
  };
  let failed = null;
  try {
    backupLib.restoreBundle(restoreBundleFixture());
  } catch (error) {
    failed = error;
  } finally {
    fs.renameSync = origRename;
  }

  assert.ok(failed, '恢复流程应抛出错误');
  assert.match(String(failed.message), /injected rename failure/);
  assert.equal(healthRenameAttempts >= 2, true, '应对 health-history.json 注入两次 rename 失败');
  assert.equal(fs.existsSync(HEALTH_FILE), true, '旧健康历史文件不得因双重 rename 失败丢失');
  assert.equal(fs.readFileSync(HEALTH_FILE, 'utf8'), oldHealth, '旧健康历史字节应完整恢复');
  assert.equal(
    fs.readFileSync(path.join(SNAPSHOT_DIR, snapName), 'utf8'),
    oldSnap,
    '先提交的快照文件应回滚为旧内容',
  );
  assert.equal(
    fs.readFileSync(path.join(tmpDir, 'operations.jsonl'), 'utf8'),
    oldOps,
    '未提交的旧操作历史应保持不变',
  );
  assert.equal(fs.readFileSync(CFG, 'utf8'), configBefore, '配置不得被半恢复');
});

// ======================== CORE1-5：快照时间序 ========================

test('CORE1-5 listSnapshots/findLatestPreDeploySnapshot 按内容 time 降序（同秒随机后缀不再误选，time 解析失败用 mtime）', () => {
  fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });
  const writeSnap = (name, payload) => {
    fs.writeFileSync(path.join(SNAPSHOT_DIR, name), JSON.stringify(payload), 'utf8');
  };
  // 同秒两份部署前快照：文件名字典序更大的 ffffff 反而是较早保存、time 更早的一份
  writeSnap('snapshot-20260101T000000-ffffff.json', {
    label: PRE_DEPLOY_LABEL,
    time: '2026-01-01T00:00:00.100Z',
    config: { apps: [] },
  });
  writeSnap('snapshot-20260101T000000-000000.json', {
    label: PRE_DEPLOY_LABEL,
    time: '2026-01-01T00:00:00.900Z',
    config: { apps: [] },
  });
  // time 非法：按 mtime 兜底（设置为更早）
  const badName = 'snapshot-20260101T000001-abcabc.json';
  writeSnap(badName, { label: PRE_DEPLOY_LABEL, time: 'not-a-date', config: { apps: [] } });
  const oldDate = new Date('2025-01-01T00:00:00.000Z');
  fs.utimesSync(path.join(SNAPSHOT_DIR, badName), oldDate, oldDate);

  const list = snapshotsLib.listSnapshots();
  assert.deepEqual(
    list.map((item) => item.file),
    ['snapshot-20260101T000000-000000.json', 'snapshot-20260101T000000-ffffff.json', badName],
    '应按内容 time 降序排序，time 解析失败用 mtime 排到最后',
  );
  const latest = snapshotsLib.findLatestPreDeploySnapshot();
  assert.ok(latest, '应找到部署前快照');
  assert.equal(
    latest.file,
    'snapshot-20260101T000000-000000.json',
    '应选中 time 较新的同秒快照，而不是文件名更大的旧快照',
  );
});

test('CORE1-5 pruneSnapshots：按同一时间序升序淘汰最旧，同秒保留较新快照', () => {
  fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });
  const baseMs = Date.parse('2026-01-01T00:00:00.000Z');
  // 20 份既有部署前快照：文件名字典序最大的 ffffff 是 time 最早的一份；
  // 旧实现按文件名字典序删会误删 000001 这份较新的快照，而保留最旧的 ffffff。
  const names = ['snapshot-20260101T000000-ffffff.json'];
  for (let i = 1; i < PRE_DEPLOY_KEEP; i += 1) {
    names.push(`snapshot-20260101T000000-${String(i).padStart(6, '0')}.json`);
  }
  for (const [index, name] of names.entries()) {
    const time = new Date(baseMs + index * 1000).toISOString();
    fs.writeFileSync(
      path.join(SNAPSHOT_DIR, name),
      JSON.stringify({ label: PRE_DEPLOY_LABEL, time, config: { apps: [] } }),
      'utf8',
    );
  }
  const saved = snapshotsLib.saveSnapshot(defaultConfig(), PRE_DEPLOY_LABEL);
  assert.ok(saved, '新快照应保存成功');
  const files = fs.readdirSync(SNAPSHOT_DIR).filter((n) => n.startsWith('snapshot-') && n.endsWith('.json'));
  assert.equal(files.length, PRE_DEPLOY_KEEP, '应保留 PRE_DEPLOY_KEEP 份');
  assert.equal(
    files.includes('snapshot-20260101T000000-ffffff.json'),
    false,
    '最旧快照（即使文件名最大）应被淘汰',
  );
  assert.equal(
    files.includes('snapshot-20260101T000000-000001.json'),
    true,
    '较新的同秒快照应被保留',
  );
  assert.equal(files.includes(path.basename(saved)), true, '刚保存的新快照应被保留');
});

// ======================== CORE2-6：在途 live tick 防护 ========================

test('CORE2-6 live tick 探测挂起（timer 已清空）时 syncAppStatusesFromHealth 仍跳过，resetLiveCheck 后可同步', async () => {
  constants.LIVE_CHECK_INTERVAL_MS = 5;
  constants.LIVE_CHECK_MAX_ATTEMPTS = 2;
  const cfg = baseConfig();
  cfg.apps = [mkApp('c6-app', 'c6app', { status: 'building' })];
  writeCfg(cfg);
  const probeGate = deferred();
  state.probeHandler = (url) => {
    if (url.includes('c6app.cdn')) return probeGate.promise;
    return jsonResponse(200, {});
  };

  try {
    health.scheduleLiveCheck('c6-app');
    assert.equal(
      await waitFor(() => state.probeCalls.some((c) => c.url.includes('c6app.cdn')), 800),
      true,
      '应发起连通性探测',
    );
    const active = health.liveCheckState.get('c6-app');
    assert.ok(active, '探测在途时 liveCheckState 应保留活动记录');
    assert.equal(active.timer, null, 'tick 已触发：await 探测期间 timer 应为 null（复现 C5 回归条件）');

    const failedResult = [
      { id: 'c6-app', checks: [{ label: 'cdn', ok: false, status: 503, error: 'HTTP 503' }] },
    ];
    health.syncAppStatusesFromHealth(failedResult, new Date().toISOString());
    const during = readCfgFile().apps.find((a) => a.id === 'c6-app');
    assert.equal(during.status, 'building', '部署轮询在途期间健康巡检不得覆盖 building 状态');
    assert.equal(during.lastError || '', '', '在途期间不得写入健康巡检失败原因');

    health.resetLiveCheck('c6-app');
    assert.equal(health.liveCheckState.has('c6-app'), false, 'resetLiveCheck 应移除活动记录');
    probeGate.resolve(jsonResponse(200, {}));
    await sleep(20);

    health.syncAppStatusesFromHealth(failedResult, new Date().toISOString());
    const afterReset = readCfgFile().apps.find((a) => a.id === 'c6-app');
    assert.equal(afterReset.status, 'failed', 'resetLiveCheck 后应允许健康巡检同步状态');
    assert.equal(afterReset.lastError, 'HTTP 503');
  } finally {
    probeGate.resolve(jsonResponse(200, {}));
  }
});

// ======================== META-3：autoHeal / audit fix 锁内重读与变更校验 ========================

function hasManagedProxy(rules, appId) {
  const key = managedKey(appId);
  return (rules || []).some((rule) =>
    (rule && rule.ProxyList ? rule.ProxyList : []).some((proxy) => proxy && proxy.Key === key),
  );
}

test('META-3 scheduler autoHeal：首次 Lucky 读取挂起时删除应用，自愈不得重建其 Lucky 子规则/ESA 域名', async () => {
  const cfg = baseConfig();
  cfg.scheduler.autoHeal = true;
  cfg.scheduler.autoHealCooldownSec = 600;
  cfg.scheduler.maxHealPerRun = 5;
  cfg.apps = [mkApp('victim', 'victim', { name: 'Victim', luckyEnabled: true, esaEnabled: true })];
  writeCfg(cfg);
  state.rules = [gatewayRule([])];
  state.applyRulePut = true;
  state.ruleGetGate = deferred();

  const auditPromise = scheduler.runOnce('audit');
  assert.equal(await waitFor(() => state.ruleGetGateReached >= 1, 1000), true, 'taskAudit 应进入 Lucky 读取等待');

  const del = await http('/api/apps/victim?confirm=victim&purge=1', {
    method: 'DELETE',
    headers: authHeaders(),
  });
  assert.equal(del.status, 200, del.text);
  assert.equal(readCfgFile().apps.length, 0, '应用应已从配置删除');

  state.ruleGetGate.resolve();
  const result = await auditPromise;
  assert.equal(result.healed, 0, '应用已删除不应自愈');
  assert.equal(
    state.rulePuts.some((put) => hasManagedProxy([put.body], 'victim')),
    false,
    '不得为已删除应用 PUT Lucky 子规则',
  );
  assert.equal(hasManagedProxy(state.rules, 'victim'), false, 'Lucky 网关不得残留/重建已删除应用的子规则');
  assert.equal(
    state.esaCreates.some((req) => String(req.recordName || '').includes('victim')),
    false,
    '不得为已删除应用创建 ESA 加速域名',
  );
  assert.equal(
    state.esaRecords.some((rec) => String(rec.recordName || '').includes('victim')),
    false,
    'ESA 记录不得残留/重建已删除应用',
  );
});

test('META-3 /api/audit/fix：拉取 Lucky 规则挂起时删除应用，修复结束后不得残留/重建其 Lucky 子规则', async () => {
  const cfg = baseConfig();
  cfg.apps = [mkApp('victim2', 'victim2', { name: 'Victim2', luckyEnabled: true, esaEnabled: false })];
  writeCfg(cfg);
  state.rules = [gatewayRule([])];
  state.applyRulePut = true;
  state.ruleGetGate = deferred();

  const fixPromise = postJson('/api/audit/fix', { appId: 'victim2' });
  assert.equal(await waitFor(() => state.ruleGetGateReached >= 1, 1000), true, '修复应进入 Lucky 读取等待');

  const delPromise = http('/api/apps/victim2?confirm=victim2', {
    method: 'DELETE',
    headers: authHeaders(),
  });
  // 给 DELETE 足够时间在旧实现（修复未持锁）下完成删除；新实现下 DELETE 会排队等待部署锁
  await sleep(80);
  state.ruleGetGate.resolve();

  const [fixRes, delRes] = await Promise.all([fixPromise, delPromise]);
  assert.equal(fixRes.status, 200, fixRes.text);
  assert.equal(delRes.status, 200, delRes.text);
  assert.equal(readCfgFile().apps.length, 0, '应用应已从配置删除');
  assert.equal(hasManagedProxy(state.rules, 'victim2'), false, '修复后不得为已删除应用重建 Lucky 子规则');
});

test('META-3 /api/audit/fix 与 PATCH 改 prefix 并发：修复跳过旧配置，远端保持新 prefix 不被改回', async () => {
  const cfg = baseConfig();
  cfg.apps = [mkApp('ren', 'oldprefix', { name: 'Ren', luckyEnabled: true, esaEnabled: true })];
  writeCfg(cfg);
  state.rules = [gatewayRule([])];
  state.applyRulePut = true;
  state.esaCerts = certCover();
  state.tasks = [{ TaskKey: 'T_ESA', DNS: { Name: 'alidns' }, Records: [] }];
  state.ruleGetGate = deferred();

  const fixPromise = postJson('/api/audit/fix', { appId: 'ren' });
  assert.equal(await waitFor(() => state.ruleGetGateReached >= 1, 1000), true, '修复应进入 Lucky 读取等待');

  const patchPromise = http('/api/apps/ren', {
    method: 'PATCH',
    headers: authHeaders(),
    body: { prefix: 'newprefix' },
  });
  assert.equal(
    await waitFor(() => {
      try {
        const disk = readCfgFile();
        return (disk.apps || []).some((a) => a.id === 'ren' && a.prefix === 'newprefix');
      } catch {
        return false;
      }
    }, 1200),
    true,
    'PATCH 应在等待部署锁前把新 prefix 写入配置',
  );

  state.ruleGetGate.resolve();
  const [fixRes, patchRes] = await Promise.all([fixPromise, patchPromise]);
  assert.equal(fixRes.status, 200, fixRes.text);
  assert.equal(patchRes.status, 200, patchRes.text);

  const disk = readCfgFile();
  assert.equal(disk.apps.find((a) => a.id === 'ren').prefix, 'newprefix');
  const gateway = state.rules.find((r) => r.RuleKey === 'gw-key');
  const proxy = ((gateway && gateway.ProxyList) || []).find((p) => p && p.Key === managedKey('ren'));
  assert.ok(proxy, '应存在 ren 的 Lucky 子规则');
  assert.deepEqual(proxy.Domains, ['newprefix.nas.alanmaster.top'], 'Lucky 子规则应保持新 prefix 域名');
  assert.equal(
    JSON.stringify(state.rules).includes('oldprefix'),
    false,
    '修复不得把 Lucky 子规则改回旧 prefix',
  );
  const esaNames = state.esaRecords.map((rec) => rec.recordName);
  assert.ok(esaNames.includes('newprefix.cdn.alanmaster.top'), 'ESA 应存在新 prefix 加速域名');
  assert.equal(
    esaNames.some((name) => String(name).includes('oldprefix')),
    false,
    '修复不得重新创建旧 prefix 的 ESA 加速域名',
  );
  assert.equal(
    Array.isArray(fixRes.data.fixed) && fixRes.data.fixed.includes('oldprefix'),
    false,
    '跳过旧配置修复时不得报告已修复旧 prefix',
  );
});

test('META-3 /api/audit/fix：无并发变更时仍按最新配置正常修复缺少的 Lucky 子规则', async () => {
  const cfg = baseConfig();
  cfg.apps = [mkApp('okapp', 'okapp', { name: 'OkApp', luckyEnabled: true, esaEnabled: false })];
  writeCfg(cfg);
  state.rules = [gatewayRule([])];
  state.applyRulePut = true;

  const res = await postJson('/api/audit/fix', { appId: 'okapp' });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.data.ok, true);
  assert.ok(res.data.fixed.includes('OkApp'), `应报告修复成功：${res.text}`);
  const gateway = state.rules.find((r) => r.RuleKey === 'gw-key');
  const proxy = ((gateway && gateway.ProxyList) || []).find((p) => p && p.Key === managedKey('okapp'));
  assert.ok(proxy, '正常修复应创建 Lucky 子规则');
  assert.deepEqual(proxy.Domains, ['okapp.nas.alanmaster.top']);
});

test('META-3 /api/audit/fix 异常后释放部署锁：后续修复/deploy 不被永久卡死', async () => {
  const cfg = baseConfig();
  cfg.apps = [mkApp('lockapp', 'lockapp', { name: 'LockApp', luckyEnabled: true, esaEnabled: false })];
  writeCfg(cfg);
  state.rules = [gatewayRule([])];
  state.applyRulePut = true;
  state.rulesFail = true;

  const failed = await postJson('/api/audit/fix', { appId: 'lockapp' });
  assert.ok(failed.status >= 400, `Lucky 读取失败应返回错误响应：${failed.status} ${failed.text}`);

  state.rulesFail = false;
  const ok = await postJson('/api/audit/fix', { appId: 'lockapp' });
  assert.equal(ok.status, 200, ok.text);
  assert.ok(ok.data.fixed.includes('LockApp'), `异常后锁应已释放并正常修复：${ok.text}`);
  assert.equal(hasManagedProxy(state.rules, 'lockapp'), true);
});
