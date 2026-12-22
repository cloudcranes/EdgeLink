// feature-ops-3 服务端后台定时巡检与可选安全自愈（离线回归）。
// 覆盖：
// 1) config：scheduler 默认值、mergeConfig 数值兜底/范围收敛/严格布尔化；
// 2) scheduler：健康巡检成功/失败通知、一致性巡检只读与自动自愈（PUT/oplog/快照/冷却）、
//    cert 懒加载 skipped、start/stop 禁用语义与 building 启动恢复；
// 3) HTTP：GET /api/scheduler/state、PATCH /api/scheduler/config 校验与写盘；
// 4) 前端静态：index.html 巡检卡片、api.js 调度接口、main.js/scheduler-ui.js 接线。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；
// global.fetch 按 URL 区分测试服务器自身、通知目标、探测域名、DoH 与 Lucky API。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-batch1-scheduler-'));
const CFG = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

// ---- 共享 mock 状态（每个测试 beforeEach 重置） ----
const state = {
  rules: [],
  rulesFail: false,
  applyRulePut: false,
  rulePuts: [],
  rulePosts: [],
  esaRecords: [],
  esaCreates: [],
  hookCalls: [],
  probeStatus: {},
  fetchCalls: [],
  luckyUrl: 'http://192.168.1.107:16601',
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
    return { body: { result: [] } };
  }
  async createRecord(req) {
    state.esaCreates.push(req);
    const data = req && req.data ? req.data : {};
    state.esaRecords.push({
      recordId: state.esaRecords.length + 1,
      recordName: req && req.recordName,
      recordType: req && req.type,
      data: { value: data.value || '' },
      proxied: !!(req && req.proxied),
      recordCname: `${req && req.recordName}.node.test`,
    });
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
const scheduler = require('../lib/scheduler');
const configMod = require('../lib/config');
const { defaultConfig, mergeConfig } = configMod;
const health = require('../lib/health');
const notify = require('../lib/notify');
const alerts = require('../lib/alerts');
const oplog = require('../lib/oplog');
const logStore = require('../lib/logs');
const { SNAPSHOT_DIR } = require('../lib/snapshots');
const { PROXY_KEY_PREFIX, GATEWAY_RULE_NAME } = require('../lib/constants');
const { _resetAuthRateLimit } = require('../middleware/auth');

// ---- fetch mock：测试服务器自身请求走真实 fetch，其余按 URL 分类 mock ----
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
  let body;
  if (opts.body !== undefined) {
    try {
      body = JSON.parse(opts.body);
    } catch {
      body = opts.body;
    }
  }
  state.fetchCalls.push({ url: String(url), method, body, host: u.hostname, pathname: u.pathname });

  // 通知 Webhook 目标
  if (u.hostname === '203.0.113.10') {
    state.hookCalls.push({ url: String(url), method, body });
    return jsonResponse(200, {});
  }

  // DoH（若探测链路查询公网解析，返回可用结果）
  if (u.hostname === 'cloudflare-dns.com') {
    const payload = { Status: 0, Answer: [{ name: u.searchParams.get('name') || '', type: 1, data: '203.0.113.20' }] };
    return jsonResponse(200, payload);
  }

  // 连通性探测 URL：按 hostname 返回指定状态码或抛网络错误
  if (Object.prototype.hasOwnProperty.call(state.probeStatus, u.hostname)) {
    const value = state.probeStatus[u.hostname];
    if (value === 'error') {
      const err = new Error('fetch failed');
      err.cause = { code: 'ECONNREFUSED' };
      throw err;
    }
    return { status: value, ok: value >= 200 && value < 300, text: async () => '', json: async () => ({}) };
  }

  // Lucky API（含 pathPrefix：剥离到 /api/... 再匹配）
  const api = u.pathname.includes('/api') ? u.pathname.slice(u.pathname.indexOf('/api')) : u.pathname;
  if (api === '/api/login') {
    return jsonResponse(200, { ret: 0, token: 'tok-test' });
  }
  if (api === '/api/info') {
    return jsonResponse(200, { ret: 0 });
  }
  if (api === '/api/webservice/rules' && method === 'GET') {
    return jsonResponse(200, state.rulesFail ? { ret: 1, msg: 'Lucky 不可用' } : { ret: 0, ruleList: state.rules });
  }
  if (api === '/api/webservice/rules' && method === 'POST') {
    state.rulePosts.push({ url: String(url), method, body });
    if (body && typeof body === 'object') state.rules.push(body);
    return jsonResponse(200, { ret: 0, ruleKey: (body && body.RuleKey) || 'created-rule-key' });
  }
  if (/^\/api\/webservice\/rule\//.test(api) && method === 'PUT') {
    state.rulePuts.push({ url: String(url), method, body });
    if (state.applyRulePut && body && typeof body === 'object') {
      const idx = state.rules.findIndex((r) => r && r.RuleKey === body.RuleKey);
      if (idx >= 0) state.rules[idx] = body;
      else state.rules.push(body);
    }
    return jsonResponse(200, { ret: 0 });
  }
  if (api === '/api/ddnstasklist') {
    return jsonResponse(200, { ret: 0, data: [] });
  }
  return jsonResponse(200, { ret: 0 });
}

function baseConfig() {
  const cfg = defaultConfig();
  cfg.lucky.baseUrl = state.luckyUrl;
  cfg.lucky.openToken = 'tok-test';
  cfg.lucky.pathPrefix = '';
  cfg.esa.accessKeyId = 'ak';
  cfg.esa.accessKeySecret = 'sk';
  cfg.esa.siteId = 123;
  cfg.esa.rootDomain = 'alanmaster.top';
  cfg.gateway.ruleKey = 'gw-key';
  cfg.scheduler = { ...cfg.scheduler };
  return cfg;
}

function makeApp(overrides = {}) {
  return {
    id: 'app1',
    prefix: 'app1',
    name: 'App1',
    target: 'http://127.0.0.1:8080',
    luckyEnabled: true,
    esaEnabled: true,
    status: 'pending',
    ...overrides,
  };
}

function gatewayRule(proxies = []) {
  return {
    RuleKey: 'gw-key',
    RuleName: GATEWAY_RULE_NAME,
    ListenPort: 8443,
    ProxyList: proxies,
  };
}

function writeCfg(cfg) {
  fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2), 'utf8');
}

function readCfgFile() {
  return JSON.parse(fs.readFileSync(CFG, 'utf8'));
}

function resetMockState() {
  state.rules = [];
  state.rulesFail = false;
  state.applyRulePut = false;
  state.rulePuts = [];
  state.rulePosts = [];
  state.esaRecords = [];
  state.esaCreates = [];
  state.hookCalls = [];
  state.probeStatus = {};
  state.fetchCalls = [];
}

function snapshotFiles() {
  try {
    return fs.readdirSync(SNAPSHOT_DIR).filter((name) => name.startsWith('snapshot-'));
  } catch {
    return [];
  }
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
  health.clearLiveCheckState();
  _resetAuthRateLimit();
  global.fetch = realFetch;
  Module._load = origLoad;
  if (httpServer) {
    await new Promise((resolve) => {
      httpServer.close(resolve);
      if (typeof httpServer.closeAllConnections === 'function') {
        httpServer.closeAllConnections();
      }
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
  _resetAuthRateLimit();
  scheduler._resetForTests();
  health.clearLiveCheckState();
  notify.clearNotificationState();
  oplog.clearOperations();
  logStore.getServerLogs().length = 0;
  resetMockState();
  fs.rmSync(SNAPSHOT_DIR, { recursive: true, force: true });
  try {
    fs.unlinkSync(health.HEALTH_HISTORY_FILE);
  } catch {
    // 不存在忽略
  }
  try {
    fs.unlinkSync(alerts.ALERTS_FILE);
  } catch {
    // 不存在忽略
  }
  writeCfg(baseConfig());
});

afterEach(() => {
  delete process.env.EDGELINK_SCHEDULER;
  scheduler._resetForTests();
  health.clearLiveCheckState();
  _resetAuthRateLimit();
  logStore.getServerLogs().length = 0;
});

const http = (url, opts = {}) =>
  realFetch(`${baseUrl}${url}`, opts).then(async (r) => {
    const text = await r.text();
    let data = {};
    try {
      data = JSON.parse(text);
    } catch {
      data = {};
    }
    return { status: r.status, headers: r.headers, data, text };
  });

// ======================== 1. 配置层 ========================

test('config：scheduler 默认值与提示一致', () => {
  assert.deepEqual(defaultConfig().scheduler, {
    enabled: true,
    healthIntervalSec: 120,
    auditIntervalSec: 900,
    certIntervalSec: 86400,
    backupIntervalSec: 86400,
    autoHeal: false,
    autoHealCooldownSec: 600,
    maxHealPerRun: 3,
  });
});

test('config：mergeConfig 对 scheduler 数值兜底、范围收敛与严格布尔化', () => {
  const merged = mergeConfig(defaultConfig(), {
    scheduler: {
      enabled: 'true',
      healthIntervalSec: 1,
      auditIntervalSec: 999999,
      certIntervalSec: 10,
      autoHeal: 1,
      autoHealCooldownSec: -5,
      maxHealPerRun: 999,
    },
  });
  assert.equal(merged.scheduler.enabled, false, 'enabled 严格布尔化：非 true 一律 false');
  assert.equal(merged.scheduler.autoHeal, false, 'autoHeal 严格布尔化：非 true 一律 false');
  assert.equal(merged.scheduler.healthIntervalSec, 30);
  assert.equal(merged.scheduler.auditIntervalSec, 86400);
  assert.equal(merged.scheduler.certIntervalSec, 300);
  assert.equal(merged.scheduler.autoHealCooldownSec, 0);
  assert.equal(merged.scheduler.maxHealPerRun, 50);

  const fallback = mergeConfig(defaultConfig(), {
    scheduler: {
      healthIntervalSec: 'abc',
      auditIntervalSec: null,
      certIntervalSec: {},
      autoHealCooldownSec: ' ',
      maxHealPerRun: NaN,
    },
  });
  assert.equal(fallback.scheduler.healthIntervalSec, 120);
  assert.equal(fallback.scheduler.auditIntervalSec, 900);
  assert.equal(fallback.scheduler.certIntervalSec, 86400);
  assert.equal(fallback.scheduler.autoHealCooldownSec, 600);
  assert.equal(fallback.scheduler.maxHealPerRun, 3);
  assert.equal(fallback.scheduler.enabled, true, '缺省 enabled 保持默认开启');
  assert.equal(fallback.scheduler.autoHeal, false);

  const existing = defaultConfig();
  existing.scheduler.healthIntervalSec = 300;
  const preserved = mergeConfig(existing, {});
  assert.equal(preserved.scheduler.healthIntervalSec, 300, 'incoming 未带 scheduler 时不得覆盖已有设置');
});

// ======================== 2. scheduler 单元 ========================

test('runOnce("health") 成功：写入健康历史、应用置 live 并持久化 lastRunAt', async () => {
  const cfg = baseConfig();
  cfg.apps = [makeApp({ id: 'ok1', prefix: 'ok1', name: '正常应用', esaEnabled: true, status: 'pending' })];
  writeCfg(cfg);
  state.probeStatus['ok1.cdn.alanmaster.top'] = 200;

  const result = await scheduler.runOnce('health');
  assert.deepEqual(result, { apps: 1, ok: 1, failed: 0 });

  const history = JSON.parse(fs.readFileSync(health.HEALTH_HISTORY_FILE, 'utf8'));
  assert.ok(Array.isArray(history.series['ok1:cdn']), '应写入健康历史序列');
  assert.equal(history.series['ok1:cdn'].length, 1);

  const saved = readCfgFile();
  assert.equal(saved.apps[0].status, 'live');
  assert.equal(saved.apps[0].lastError, '');

  const st = scheduler.getState();
  assert.equal(st.tasks.health.lastStatus, 'ok');
  assert.ok(st.tasks.health.lastRunAt);
  assert.equal(st.tasks.health.lastError, '');
  const persisted = JSON.parse(fs.readFileSync(scheduler.STATE_FILE, 'utf8'));
  assert.equal(persisted.tasks.health.lastRunAt, st.tasks.health.lastRunAt, 'lastRunAt 应原子写回 scheduler-state.json');
  assert.equal(state.hookCalls.length, 0, '无异常不应发通知');
});

test('runOnce("health") 失败：应用转 failed，达 failThreshold 后 app_down 通知仅发送一次', async () => {
  const cfg = baseConfig();
  cfg.notifications = {
    enabled: true,
    cooldownSec: 300,
    allowPrivateTargets: false,
    channels: [
      {
        id: 'ch-hook',
        type: 'webhook',
        name: '测试钩子',
        url: 'http://203.0.113.10/hook',
        token: '',
        chatId: '',
        events: ['app_down'],
        enabled: true,
      },
    ],
  };
  cfg.apps = [makeApp({ id: 'bad1', prefix: 'bad1', name: '故障应用', esaEnabled: true, status: 'live' })];
  writeCfg(cfg);
  state.probeStatus['bad1.cdn.alanmaster.top'] = 503;

  const first = await scheduler.runOnce('health');
  assert.deepEqual(first, { apps: 1, ok: 0, failed: 1 });
  let saved = readCfgFile();
  assert.equal(saved.apps[0].status, 'failed');
  assert.match(saved.apps[0].lastError, /503/);
  assert.equal(state.hookCalls.length, 0, '首次失败未达阈值（默认 2）不应发 app_down');

  // 第二次仍失败：达到阈值，创建告警并发送一次 app_down
  const second = await scheduler.runOnce('health');
  assert.deepEqual(second, { apps: 1, ok: 0, failed: 1 });
  saved = readCfgFile();
  assert.equal(saved.apps[0].status, 'failed');
  assert.equal(state.hookCalls.length, 1, '达阈值应发送一次 app_down');
  assert.equal(state.hookCalls[0].method, 'POST');
  assert.equal(state.hookCalls[0].body.event, 'app_down');
  assert.equal(state.hookCalls[0].body.target, 'app_failure:bad1');
  assert.equal(state.hookCalls[0].body.title, '故障应用 不可用');
  assert.equal(state.hookCalls[0].body.level, 'critical');
  assert.ok(String(state.hookCalls[0].body.message).includes('503'));
  assert.ok(String(state.hookCalls[0].body.message).includes('连续 2 次'));
  const active = alerts.listAlerts('active').filter((a) => a.kind === 'app_failure' && a.target === 'bad1');
  assert.equal(active.length, 1, '应存在一条 active 的 app_failure 告警');

  // 第三次仍失败：告警已 active 且同级，不得重复发送
  const third = await scheduler.runOnce('health');
  assert.deepEqual(third, { apps: 1, ok: 0, failed: 1 });
  assert.equal(state.hookCalls.length, 1, '持续失败不应重复发送 app_down');
  const history = JSON.parse(fs.readFileSync(health.HEALTH_HISTORY_FILE, 'utf8'));
  assert.equal(history.series['bad1:cdn'].length, 3);
});

test('runOnce("audit")：发现缺失托管子规则，autoHeal=false 只读且无快照', async () => {
  const cfg = baseConfig();
  cfg.scheduler.autoHeal = false;
  cfg.apps = [makeApp({ id: 'aud1', prefix: 'aud1', name: '巡检应用', esaEnabled: false, status: 'live' })];
  writeCfg(cfg);
  state.rules = [gatewayRule([])];

  const result = await scheduler.runOnce('audit');
  assert.equal(result.issues, 1);
  assert.equal(result.healed, 0);
  assert.ok(Array.isArray(result.details), '返回应附带 issues 详情便于观测');
  const issue = result.details.find((item) => item.kind === 'lucky-missing');
  assert.ok(issue, 'issues 应包含 lucky-missing');
  assert.equal(issue.appId, 'aud1');
  assert.equal(issue.prefix, 'aud1');
  assert.equal(issue.fixable, true);
  assert.equal(issue.level, 'error');
  assert.equal(state.rulePuts.length, 0, 'autoHeal=false 不得写 Lucky');
  assert.equal(state.rulePosts.length, 0);
  assert.equal(state.esaCreates.length, 0);
  assert.equal(snapshotFiles().length, 0, 'autoHeal=false 不得保存快照');
  assert.equal(oplog.readOperations({ action: 'auto_heal' }).length, 0);
});

test('runOnce("audit")：Lucky 不可达不抛出，记为 error 文本', async () => {
  const cfg = baseConfig();
  cfg.apps = [makeApp({ id: 'err1', prefix: 'err1', esaEnabled: false, status: 'live' })];
  writeCfg(cfg);
  state.rulesFail = true;

  const result = await scheduler.runOnce('audit');
  assert.equal(result.issues, 0);
  assert.equal(result.healed, 0);
  assert.ok(result.errors.some((item) => String(item).includes('Lucky')), 'errors 应包含 Lucky 不可达文本');
  assert.equal(scheduler.getState().tasks.audit.lastStatus, 'ok', '被捕获的检查错误不应让任务本身抛错');
});

test('runOnce("audit") autoHeal=true：PUT Lucky、写 auto_heal oplog 与自愈前快照，冷却内不重复', async () => {
  const cfg = baseConfig();
  cfg.scheduler.autoHeal = true;
  cfg.scheduler.autoHealCooldownSec = 600;
  cfg.scheduler.maxHealPerRun = 3;
  cfg.apps = [makeApp({ id: 'heal1', prefix: 'heal1', name: '待修应用', esaEnabled: false, status: 'live' })];
  writeCfg(cfg);
  state.rules = [gatewayRule([])];

  const first = await scheduler.runOnce('audit');
  assert.equal(first.issues, 1);
  assert.equal(first.healed, 1);
  assert.ok(state.rulePuts.length >= 1, '自愈应 PUT Lucky 网关规则');
  const putProxy = (state.rulePuts[0].body.ProxyList || []).find(
    (proxy) => proxy && proxy.Key === `${PROXY_KEY_PREFIX}heal1`,
  );
  assert.ok(putProxy, 'PUT 规则应包含应用的托管子规则');
  assert.notEqual(putProxy.Enable, false);

  const ops = oplog.readOperations({ action: 'auto_heal' });
  assert.equal(ops.length, 1, '应写入一条 auto_heal 操作历史');
  assert.equal(ops[0].action, 'auto_heal');
  assert.equal(ops[0].status, 'ok');
  assert.deepEqual(ops[0].target, { appId: 'heal1', prefix: 'heal1' });
  assert.match(ops[0].summary, /^lucky-missing：/);
  assert.ok(Array.isArray(ops[0].steps) && ops[0].steps.length > 0);

  const snaps = snapshotFiles();
  assert.ok(snaps.length >= 1, '首条修复前应保存配置快照');
  const snapData = JSON.parse(fs.readFileSync(path.join(SNAPSHOT_DIR, snaps[0]), 'utf8'));
  assert.equal(snapData.label, '自动自愈前');

  // 二次运行：Lucky mock 未因 PUT 改变（仍缺规则），但冷却期内不得重复修复
  const putsBefore = state.rulePuts.length;
  const opsBefore = oplog.readOperations({ action: 'auto_heal' }).length;
  const snapsBefore = snapshotFiles().length;
  const second = await scheduler.runOnce('audit');
  assert.equal(second.issues, 1, '缺失规则仍在，应继续报告 issue');
  assert.equal(second.healed, 0, '冷却期内不得重复修复');
  assert.equal(state.rulePuts.length, putsBefore, '冷却期内不得再次 PUT');
  assert.equal(oplog.readOperations({ action: 'auto_heal' }).length, opsBefore, '冷却期内不得新增 auto_heal 记录');
  assert.equal(snapshotFiles().length, snapsBefore, '冷却期内不得重复保存快照');
});

test('runOnce("audit")：ESA 缺域名与 CNAME 指向错误均生成 fixable issue', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    makeApp({ id: 'esa1', prefix: 'esa1', name: '缺域名应用', luckyEnabled: false, esaEnabled: true, status: 'live' }),
    makeApp({ id: 'esa2', prefix: 'esa2', name: '指向错误应用', luckyEnabled: false, esaEnabled: true, status: 'live' }),
  ];
  writeCfg(cfg);
  state.rules = [gatewayRule([])];
  state.esaRecords = [
    {
      recordId: 1,
      recordName: 'esa2.cdn.alanmaster.top',
      recordType: 'CNAME',
      data: { value: 'wrong.nas.alanmaster.top' },
      proxied: true,
      recordCname: 'esa2.cdn.alanmaster.top.a1.inittt.com',
    },
  ];

  const result = await scheduler.runOnce('audit');
  assert.equal(result.issues, 2);
  const kinds = result.details.map((item) => `${item.appId}:${item.kind}`).sort();
  assert.deepEqual(kinds, ['esa1:esa-missing', 'esa2:cname-mismatch']);
  assert.equal(result.healed, 0);
  assert.equal(state.esaCreates.length, 0);
});

test('runOnce("cert")：lib/certs.js 尚不存在时返回 skipped', async (t) => {
  if (fs.existsSync(path.join(ROOT, 'lib', 'certs.js'))) {
    t.skip('lib/certs.js 已存在，跳过未启用断言');
    return;
  }
  const result = await scheduler.runOnce('cert');
  assert.equal(result.skipped, true);
  assert.match(result.summary, /证书模块未启用/);
  assert.equal(scheduler.getState().tasks.cert.lastStatus, 'skipped');
});

test('runOnce 未知任务名抛错', async () => {
  await assert.rejects(() => scheduler.runOnce('unknown-task'), /未知任务: unknown-task/);
});

test('start/stop：环境变量与配置禁用不启动；启用后恢复 building 应用并可停止', async () => {
  // 1) 环境变量关闭：running 保持 false，getState 可观察 disabled
  process.env.EDGELINK_SCHEDULER = '0';
  const cfg1 = baseConfig();
  cfg1.scheduler.enabled = true;
  cfg1.scheduler.healthIntervalSec = 3600;
  cfg1.apps = [makeApp({ id: 'rec1', prefix: 'rec1', status: 'building', esaEnabled: true })];
  writeCfg(cfg1);
  scheduler.start();
  let st = scheduler.getState();
  assert.equal(scheduler.isRunning(), false);
  assert.equal(st.running, false);
  assert.equal(st.disabled, true);
  assert.ok(st.disabledReason, '禁用原因应在 getState 中可观察');
  assert.equal(health.liveCheckState.has('rec1'), false);
  scheduler.stop();
  delete process.env.EDGELINK_SCHEDULER;

  // 2) 配置关闭：running 保持 false
  scheduler._resetForTests();
  health.clearLiveCheckState();
  const cfg2 = baseConfig();
  cfg2.scheduler.enabled = false;
  cfg2.apps = [];
  writeCfg(cfg2);
  scheduler.start();
  st = scheduler.getState();
  assert.equal(scheduler.isRunning(), false);
  assert.equal(st.disabled, true);
  scheduler.stop();

  // 3) 启用：running=true、interval 取自配置、building 应用进入轮询
  scheduler._resetForTests();
  health.clearLiveCheckState();
  const cfg3 = baseConfig();
  cfg3.scheduler.enabled = true;
  cfg3.scheduler.healthIntervalSec = 3600;
  cfg3.apps = [makeApp({ id: 'rec2', prefix: 'rec2', status: 'building', esaEnabled: true })];
  writeCfg(cfg3);
  try {
    scheduler.start();
    st = scheduler.getState();
    assert.equal(scheduler.isRunning(), true);
    assert.equal(st.running, true);
    assert.equal(st.disabled, false);
    assert.equal(st.tasks.health.intervalSec, 3600);
    assert.equal(health.liveCheckState.has('rec2'), true, 'start 应对 building 应用做启动恢复轮询');
    assert.equal(scheduler.start().running, true, '重复 start 应幂等');
    scheduler.stop();
    assert.equal(scheduler.isRunning(), false);
    assert.equal(scheduler.getState().running, false);
  } finally {
    scheduler.stop();
    health.clearLiveCheckState();
  }
});

// ======================== 3. HTTP ========================

test('HTTP：GET /api/scheduler/state 与 PATCH /api/scheduler/config 校验并写盘', async () => {
  const cfg = baseConfig();
  cfg.apps = [];
  writeCfg(cfg);

  const getRes = await http('/api/scheduler/state');
  assert.equal(getRes.status, 200);
  assert.equal(getRes.data.ok, true);
  assert.ok(getRes.data.state && typeof getRes.data.state === 'object');
  for (const name of ['health', 'audit', 'cert']) {
    assert.ok(getRes.data.state.tasks[name], `state.tasks 应包含 ${name}`);
  }

  const patchRes = await http('/api/scheduler/config', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      enabled: false,
      healthIntervalSec: 180,
      auditIntervalSec: 1200,
      certIntervalSec: 7200,
      autoHeal: true,
      autoHealCooldownSec: 300,
      maxHealPerRun: 5,
    }),
  });
  assert.equal(patchRes.status, 200);
  assert.equal(patchRes.data.ok, true);
  assert.equal(patchRes.data.scheduler.enabled, false);
  assert.equal(patchRes.data.scheduler.healthIntervalSec, 180);
  assert.equal(patchRes.data.scheduler.auditIntervalSec, 1200);
  assert.equal(patchRes.data.scheduler.certIntervalSec, 7200);
  assert.equal(patchRes.data.scheduler.autoHeal, true);
  assert.equal(patchRes.data.scheduler.autoHealCooldownSec, 300);
  assert.equal(patchRes.data.scheduler.maxHealPerRun, 5);
  assert.equal(patchRes.data.state.running, false);

  const disk = readCfgFile();
  assert.equal(disk.scheduler.enabled, false);
  assert.equal(disk.scheduler.healthIntervalSec, 180);
  assert.equal(disk.scheduler.auditIntervalSec, 1200);
  assert.equal(disk.scheduler.certIntervalSec, 7200);
  assert.equal(disk.scheduler.autoHeal, true);
  assert.equal(disk.scheduler.autoHealCooldownSec, 300);
  assert.equal(disk.scheduler.maxHealPerRun, 5);

  const badRange = await http('/api/scheduler/config', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ healthIntervalSec: 1 }),
  });
  assert.equal(badRange.status, 400);
  assert.equal(badRange.data.ok, false);

  const badType = await http('/api/scheduler/config', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: 'yes' }),
  });
  assert.equal(badType.status, 400);
  assert.equal(badType.data.ok, false);

  // 运行中 PATCH：重启调度器使新间隔立即生效
  const cfgRunning = baseConfig();
  cfgRunning.scheduler.enabled = true;
  cfgRunning.scheduler.healthIntervalSec = 3600;
  cfgRunning.apps = [];
  writeCfg(cfgRunning);
  scheduler.start();
  try {
    assert.equal(scheduler.isRunning(), true);
    const restartRes = await http('/api/scheduler/config', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ healthIntervalSec: 600, enabled: true }),
    });
    assert.equal(restartRes.status, 200);
    assert.equal(restartRes.data.state.running, true, 'PATCH 后调度器应保持运行');
    assert.equal(restartRes.data.state.tasks.health.intervalSec, 600, '新间隔应立即生效');
  } finally {
    scheduler.stop();
  }
});

// ======================== 4. 前端静态 ========================

test('前端静态：index.html 后台巡检卡片与控件，api.js/main.js/scheduler-ui.js 接线完整', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(html, /id="scheduler-card"/);
  const schedIdx = html.indexOf('id="scheduler-card"');
  const maintIdx = html.indexOf('维护</h2>');
  assert.ok(schedIdx > 0 && maintIdx > schedIdx, '后台巡检卡片应位于维护卡片之前');
  for (const id of [
    'scheduler-enabled',
    'scheduler-health-interval',
    'scheduler-audit-interval',
    'scheduler-autoheal',
    'scheduler-autoheal-cooldown',
    'scheduler-autoheal-max',
    'scheduler-save',
    'scheduler-state-refresh',
    'scheduler-state',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html 应包含 #${id}`);
  }
  assert.match(html, /后台巡检/);
  assert.match(html, /自动自愈/);
  assert.match(html, /保存巡检设置/);

  const apiJs = fs.readFileSync(path.join(ROOT, 'public', 'js', 'api.js'), 'utf8');
  assert.match(apiJs, /fetchSchedulerState/);
  assert.match(apiJs, /patchSchedulerConfig/);
  assert.match(apiJs, /\/api\/scheduler\/state/);
  assert.match(apiJs, /\/api\/scheduler\/config/);
  assert.match(apiJs, /method:\s*'PATCH'/);

  const mainJs = fs.readFileSync(path.join(ROOT, 'public', 'js', 'main.js'), 'utf8');
  assert.match(mainJs, /import\s*\{[^}]*\binitSchedulerUI\b[^}]*\}\s*from\s*['"]\.\/scheduler-ui\.js['"]/);
  assert.match(mainJs, /initSchedulerUI\(\s*\)/);

  const uiJs = fs.readFileSync(path.join(ROOT, 'public', 'js', 'scheduler-ui.js'), 'utf8');
  assert.match(uiJs, /export function renderScheduler\s*\(/);
  assert.match(uiJs, /export function initSchedulerUI\s*\(/);
  assert.match(uiJs, /patchSchedulerConfig/);
  assert.match(uiJs, /fetchSchedulerState/);
  assert.doesNotMatch(uiJs, /from\s*['"]\.\/state\.js['"]/, 'scheduler-ui 不得依赖 state.js');
});
