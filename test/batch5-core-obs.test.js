// 批次 5 可观测性后端修复回归（B2）：
// [24] 通知全失败不写冷却状态；[25][54] 证书旧告警对账；[26][31] 告警升级/降级状态机；
// [27] oplog 尾部换行修复；[28] liveCheck 取消在途探测；[29] health-history 结构校验；
// [30] 证书 notAfter 数字时间戳字符串；[53] alerts.json 损坏只备份一次。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；
// global.fetch mock（测试服务器自身请求走捕获的 realFetch）；after 清理 server/定时器/临时目录。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-batch5-core-obs-'));
const CFG = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

const DAY = 86400000;
const state = {
  esaCerts: [],
  esaCertsError: '',
  notifyCalls: [],
  liveFetches: [],
};

// ---- 最小阿里云 SDK mock（server.js 加载时使用） ----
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
const { defaultConfig } = require('../lib/config');
const alerts = require('../lib/alerts');
const certs = require('../lib/certs');
const notify = require('../lib/notify');
const oplog = require('../lib/oplog');
const health = require('../lib/health');
const constants = require('../lib/constants');
const scheduler = require('../lib/scheduler');
const logStore = require('../lib/logs');
const { _resetAuthRateLimit } = require('../middleware/auth');

const realFetch = global.fetch;
const origInterval = constants.LIVE_CHECK_INTERVAL_MS;
const origMaxAttempts = constants.LIVE_CHECK_MAX_ATTEMPTS;
let httpServer = null;
let baseUrl = '';
let serverOrigin = null;
let notifyResponder = null;
let liveResponder = null;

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
  if (u.hostname === '203.0.113.10') {
    const method = (opts.method || 'GET').toUpperCase();
    let body;
    if (opts.body !== undefined) {
      try {
        body = JSON.parse(opts.body);
      } catch {
        body = opts.body;
      }
    }
    const call = { url: String(url), method, body };
    state.notifyCalls.push(call);
    if (notifyResponder) return notifyResponder(call);
    return jsonResponse(200, {});
  }
  if (liveResponder && /\.cdn\.example\.top$/i.test(u.hostname)) {
    state.liveFetches.push({ url: String(url), method: (opts.method || 'GET').toUpperCase() });
    return liveResponder(u, opts);
  }
  if (u.hostname === 'cloudflare-dns.com') {
    return jsonResponse(200, { Status: 0, Answer: [] });
  }
  return jsonResponse(200, {});
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 1500, stepMs = 5) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(stepMs);
  }
  return predicate();
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function writeCfg(cfg) {
  fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2), 'utf8');
}

function readCfgFile() {
  return JSON.parse(fs.readFileSync(CFG, 'utf8'));
}

const http = (url, opts = {}) =>
  realFetch(`${baseUrl}${url}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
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

function esaCertConfig(rootDomain) {
  const cfg = defaultConfig();
  cfg.esa.accessKeyId = 'ak';
  cfg.esa.accessKeySecret = 'sk';
  cfg.esa.siteId = 123;
  cfg.esa.rootDomain = rootDomain;
  cfg.lucky.baseUrl = '';
  cfg.lucky.openToken = '';
  cfg.notifications = { enabled: false, cooldownSec: 300, allowPrivateTargets: false, channels: [] };
  return cfg;
}

function mkEsaCert(notAfter, sans) {
  return { id: 'cert-1', name: 'esa cert', commonName: sans[0], sans, notAfter };
}

function makeApp(overrides = {}) {
  return {
    id: 'app-live',
    prefix: 'applive',
    name: 'Live App',
    target: 'http://127.0.0.1:8080',
    luckyEnabled: false,
    esaEnabled: true,
    webAuth: false,
    status: 'building',
    ...overrides,
  };
}

function liveCfg(app) {
  const cfg = defaultConfig();
  cfg.esa.rootDomain = 'example.top';
  cfg.apps = [app];
  return cfg;
}

function cleanupDataFiles() {
  for (const name of fs.readdirSync(tmpDir)) {
    if (
      /^(alerts\.json|health-history\.json|notifications-state\.json|config\.json\.backup-)/.test(name)
    ) {
      try {
        fs.rmSync(path.join(tmpDir, name), { force: true });
      } catch {
        // 清理失败忽略
      }
    }
  }
}

before(async () => {
  constants.LIVE_CHECK_INTERVAL_MS = 5;
  constants.LIVE_CHECK_MAX_ATTEMPTS = 3;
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
  _resetAuthRateLimit();
  scheduler._resetForTests();
  health.clearLiveCheckState();
  notify.clearNotificationState();
  certs._resetCertsCache();
  oplog.clearOperations();
  logStore.getServerLogs().length = 0;
  cleanupDataFiles();
  state.esaCerts = [];
  state.esaCertsError = '';
  state.notifyCalls = [];
  state.liveFetches = [];
  notifyResponder = null;
  liveResponder = null;
  writeCfg(defaultConfig());
});

afterEach(() => {
  _resetAuthRateLimit();
  health.clearLiveCheckState();
});

// ======================== [24] 通知冷却状态 ========================

test('[24] notify：全部渠道发送失败不写冷却状态，修复后可立即重试；部分成功才进入冷却', async () => {
  const cfg = defaultConfig();
  cfg.notifications = {
    enabled: true,
    cooldownSec: 300,
    allowPrivateTargets: false,
    channels: [
      {
        id: 'ch-1',
        type: 'webhook',
        name: '钩子',
        url: 'http://203.0.113.10/hook',
        token: '',
        chatId: '',
        events: ['app_down'],
        enabled: true,
      },
    ],
  };
  writeCfg(cfg);

  notifyResponder = async () => jsonResponse(500, {});
  const first = await notify.emit('app_down', { title: '应用不可用', target: 'app-1' });
  assert.equal(first.skipped, undefined);
  assert.equal(first.results.length, 1);
  assert.equal(first.results[0].ok, false);
  assert.equal(fs.existsSync(notify.STATE_FILE), false, '全失败不应写入冷却状态文件');

  notifyResponder = null;
  const retry = await notify.emit('app_down', { title: '应用不可用', target: 'app-1' });
  assert.equal(retry.skipped, undefined, '全失败后重试不应被冷却拦截');
  assert.equal(retry.results[0].ok, true);
  assert.equal(state.notifyCalls.length, 4, '首次失败含 2 次重试共 3 次，修复后重试成功 1 次');
  const saved = JSON.parse(fs.readFileSync(notify.STATE_FILE, 'utf8'));
  assert.equal(typeof saved['app_down:app-1'], 'number');

  const cooled = await notify.emit('app_down', { title: '应用不可用', target: 'app-1' });
  assert.equal(cooled.skipped, 'cooldown', '成功后应进入冷却');

  // 多渠道路径：一个成功一个失败仍视为已通知，应写入冷却状态
  writeCfg({
    ...cfg,
    notifications: {
      ...cfg.notifications,
      channels: [
        { ...cfg.notifications.channels[0], id: 'ch-ok', url: 'http://203.0.113.10/ok' },
        { ...cfg.notifications.channels[0], id: 'ch-fail', url: 'http://203.0.113.10/fail' },
      ],
    },
  });
  notifyResponder = async (call) =>
    call.url.endsWith('/fail') ? jsonResponse(500, {}) : jsonResponse(200, {});
  const partial = await notify.emit('app_down', { title: '应用不可用', target: 'app-2' });
  assert.equal(partial.results.length, 2);
  assert.equal(partial.results.filter((item) => item.ok).length, 1);
  const saved2 = JSON.parse(fs.readFileSync(notify.STATE_FILE, 'utf8'));
  assert.equal(typeof saved2['app_down:app-2'], 'number');
});

// ======================== [25][54] 证书告警对账 ========================

test('[25][54] runCertCheck：根域变更/未匹配/未配置时收敛旧 cert_expiry 告警，采集失败不误恢复', async () => {
  const now = Date.UTC(2026, 5, 1);
  const cfgOld = esaCertConfig('old.top');
  state.esaCerts = [mkEsaCert(new Date(now + 5 * DAY).toISOString(), ['*.cdn.old.top'])];
  const r1 = await certs.runCertCheck(cfgOld, { now });
  assert.equal(
    r1.alerts.some((a) => a.target === 'esa-cdn:*.cdn.old.top' && a.action === 'created'),
    true,
  );
  assert.equal(alerts.activeAlertCount(), 1);

  // 采集失败（网络错误 ok=false）：保留 active 告警，避免误恢复
  state.esaCertsError = 'ESA 网络错误';
  const rFail = await certs.runCertCheck(cfgOld, { now: now + 1000 });
  assert.equal(
    rFail.alerts.some((a) => a.target === 'esa-cdn:*.cdn.old.top' && a.action === 'recovered'),
    false,
  );
  assert.equal(alerts.readAlerts().find((a) => a.target === 'esa-cdn:*.cdn.old.top').status, 'active');

  // 根域变更：旧 target 已不在当前有效集合，采集成功应恢复
  state.esaCertsError = '';
  const cfgNew = esaCertConfig('new.top');
  state.esaCerts = [mkEsaCert(new Date(now + 80 * DAY).toISOString(), ['*.cdn.new.top'])];
  const r2 = await certs.runCertCheck(cfgNew, { now: now + 2000 });
  assert.equal(
    r2.alerts.some((a) => a.target === 'esa-cdn:*.cdn.old.top' && a.action === 'recovered'),
    true,
  );
  const oldAfter = alerts.readAlerts().find((a) => a.target === 'esa-cdn:*.cdn.old.top');
  assert.equal(oldAfter.status, 'resolved');
  assert.equal(alerts.activeAlertCount(), 0);

  // 未匹配：证书列表为空，旧 active 告警应恢复
  alerts.syncAlert(
    { kind: 'cert_expiry', target: 'esa-cdn:*.cdn.new.top', level: 'warn', message: 'm', title: 't' },
    { now: now + 3000 },
  );
  state.esaCerts = [];
  const r3 = await certs.runCertCheck(cfgNew, { now: now + 4000 });
  assert.equal(
    r3.alerts.some((a) => a.target === 'esa-cdn:*.cdn.new.top' && a.action === 'recovered'),
    true,
  );
  assert.equal(alerts.activeAlertCount(), 0);

  // 未配置 ESA：旧告警同样应恢复
  alerts.syncAlert(
    { kind: 'cert_expiry', target: 'esa-cdn:*.cdn.new.top', level: 'warn', message: 'm', title: 't' },
    { now: now + 5000 },
  );
  const cfgOff = esaCertConfig('new.top');
  cfgOff.esa.accessKeyId = '';
  cfgOff.esa.siteId = '';
  const r4 = await certs.runCertCheck(cfgOff, { now: now + 6000 });
  assert.equal(
    r4.alerts.some((a) => a.target === 'esa-cdn:*.cdn.new.top' && a.action === 'recovered'),
    true,
  );
  assert.equal(alerts.activeAlertCount(), 0);
});

test('[25] POST /api/certs/refresh：刷新状态时同步收敛旧 cert_expiry 告警', async () => {
  const now = Date.now();
  const cfgOld = esaCertConfig('old.top');
  writeCfg(cfgOld);
  state.esaCerts = [mkEsaCert(new Date(now + 5 * DAY).toISOString(), ['*.cdn.old.top'])];
  await certs.runCertCheck(cfgOld, { now });
  assert.equal(alerts.activeAlertCount(), 1);

  const cfgNew = esaCertConfig('new.top');
  writeCfg(cfgNew);
  state.esaCerts = [mkEsaCert(new Date(now + 80 * DAY).toISOString(), ['*.cdn.new.top'])];
  const res = await http('/api/certs/refresh', { method: 'POST', body: '{}' });
  assert.equal(res.status, 200);
  assert.equal(res.data.ok, true);
  const oldAlert = alerts.readAlerts().find((a) => a.target === 'esa-cdn:*.cdn.old.top');
  assert.equal(oldAlert.status, 'resolved');
  assert.equal(alerts.activeAlertCount(), 0);
});

// ======================== [26][31] 告警状态机 ========================

test('[26][31] alerts：warn→ack→critical 升级重置 ackedAt；critical 降级 warn 保留等级与文案', async () => {
  const t1 = Date.UTC(2026, 0, 1);
  const t2 = t1 + 1000;
  const t3 = t2 + 1000;
  const t4 = t3 + 1000;
  const target = 'esa-cdn:*.cdn.example.top';
  // C7：lastNotifiedAt 仅在通知成功后写入，先配置可用渠道验证升级通知
  const notifyCfg = defaultConfig();
  notifyCfg.notifications = {
    enabled: true,
    cooldownSec: 300,
    allowPrivateTargets: false,
    channels: [
      {
        id: 'ch-escalate',
        type: 'webhook',
        name: '升级通知',
        url: 'http://203.0.113.10/escalate',
        token: '',
        chatId: '',
        events: ['cert_expiring'],
        enabled: true,
      },
    ],
  };
  writeCfg(notifyCfg);

  const created = alerts.syncAlert(
    { kind: 'cert_expiry', target, level: 'warn', message: '剩余 20 天', title: '证书临期：x' },
    { now: t1 },
  );
  assert.equal(created.action, 'created');
  const acked = alerts.ackAlert(created.alert.id);
  assert.ok(acked.ackedAt);

  const escalated = alerts.syncAlert(
    { kind: 'cert_expiry', target, level: 'critical', message: '剩余 5 天', title: '证书即将过期：x' },
    { now: t2, notifyEvent: 'cert_expiring' },
  );
  assert.equal(escalated.action, 'escalated');
  assert.equal(escalated.alert.level, 'critical');
  assert.equal(escalated.alert.ackedAt, null, '升级 critical 应清空确认状态');
  assert.equal(escalated.alert.message, '剩余 5 天');
  assert.equal(escalated.alert.title, '证书即将过期：x');
  if (escalated.__notifyPromise) await escalated.__notifyPromise;
  const persisted = alerts.readAlerts().find((a) => a.id === created.alert.id);
  assert.equal(persisted.ackedAt, null);
  assert.equal(persisted.lastNotifiedAt, new Date(t2).toISOString());

  // critical → warn 降级：保持最高等级 critical，且不被 warn 文案覆盖
  const downgraded = alerts.syncAlert(
    { kind: 'cert_expiry', target, level: 'warn', message: '剩余 15 天', title: '证书临期：x' },
    { now: t3 },
  );
  assert.equal(downgraded.action, 'unchanged');
  assert.equal(downgraded.alert.level, 'critical');
  assert.equal(downgraded.alert.message, '剩余 5 天');
  assert.equal(downgraded.alert.title, '证书即将过期：x');
  assert.equal(downgraded.alert.lastSeen, new Date(t3).toISOString());

  // 同级 warn 仍正常更新文案
  alerts.syncAlert(
    { kind: 'cert_expiry', target: 'warn-target', level: 'warn', message: 'm1', title: 't1' },
    { now: t1 },
  );
  const sameLevel = alerts.syncAlert(
    { kind: 'cert_expiry', target: 'warn-target', level: 'warn', message: 'm2', title: 't2' },
    { now: t4 },
  );
  assert.equal(sameLevel.alert.message, 'm2');
  assert.equal(sameLevel.alert.title, 't2');
});

// ======================== [27] oplog 尾部换行 ========================

test('[27] oplog：文件尾半行或完整 JSON 缺换行时追加前先补换行，新记录可读且导出合法', () => {
  oplog.clearOperations();
  const half = '{"time":"2026-01-01T00:00:00.000Z","action":"half"';
  fs.writeFileSync(oplog.OPS_FILE, half, 'utf8');
  oplog.appendOperation({
    time: '2026-01-01T00:00:01.000Z',
    action: 'deploy',
    target: 'a',
    status: 'ok',
    summary: 'after-half',
  });
  const raw = fs.readFileSync(oplog.OPS_FILE, 'utf8');
  const lines = raw.split('\n');
  assert.equal(lines[0], half, '旧半行保持原样并被换行隔离');
  assert.equal(JSON.parse(lines[1]).summary, 'after-half', '新记录应独占一行且可解析');
  assert.equal(lines[2], '', '文件应以换行结尾');
  const ops = oplog.readOperations({ limit: 10 });
  assert.equal(ops.length, 1);
  assert.equal(ops[0].summary, 'after-half');
  const exported = oplog.exportOperations();
  const parsed = exported.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].summary, 'after-half');

  // 最后一条完整 JSON 缺换行：修复后两条均可读
  oplog.clearOperations();
  const firstLine = JSON.stringify({
    time: '2026-01-01T00:00:02.000Z',
    action: 'config_save',
    target: '',
    status: 'ok',
    summary: 'no-newline',
    steps: [],
  });
  fs.writeFileSync(oplog.OPS_FILE, firstLine, 'utf8');
  oplog.appendOperation({
    time: '2026-01-01T00:00:03.000Z',
    action: 'deploy',
    target: '',
    status: 'ok',
    summary: 'second',
  });
  const ops2 = oplog.readOperations({ limit: 10 });
  assert.deepEqual(ops2.map((o) => o.summary), ['second', 'no-newline']);
});

// ======================== [28] liveCheck 取消 ========================

test('[28] clearLiveCheckState：取消在途探测，不覆盖恢复后的配置且不残留定时器', async () => {
  const app = makeApp({ id: 'stale1', prefix: 'stale1', status: 'building' });
  writeCfg(liveCfg(app));
  const gate = deferred();
  liveResponder = () => gate.promise;
  health.scheduleLiveCheck('stale1');
  const oldState = health.liveCheckState.get('stale1');
  assert.ok(oldState);
  assert.equal(await waitFor(() => state.liveFetches.length >= 1), true, '应发起在途探测');

  // 模拟快照恢复：配置恢复为 live，然后清理旧轮询状态
  writeCfg(liveCfg(makeApp({ id: 'stale1', prefix: 'stale1', status: 'live', lastError: '' })));
  health.clearLiveCheckState();
  assert.equal(oldState.cancelled, true, 'clearLiveCheckState 应标记取消');

  // 旧探测失败返回（503 会触发 HEAD→GET 回落）
  gate.resolve({ status: 503, ok: false });
  await sleep(60);
  assert.equal(health.liveCheckState.size, 0, '取消后不应重新登记旧轮询');
  assert.equal(oldState.timer, null, '取消后不应留下 Map 外定时器');
  const saved = readCfgFile().apps.find((a) => a.id === 'stale1');
  assert.equal(saved.status, 'live', '旧轮询不得覆盖恢复后的状态');
  assert.equal(saved.lastError || '', '', '旧轮询不得写入恢复后的 lastError');
  const callsAfter = state.liveFetches.length;
  await sleep(40);
  assert.equal(state.liveFetches.length, callsAfter, '取消后不应继续探测');
});

test('[28] clearLiveCheckState：旧轮询清理不误删重新调度后的新状态', async () => {
  const app = makeApp({ id: 'relive', prefix: 'relive', status: 'building' });
  writeCfg(liveCfg(app));
  const first = deferred();
  const second = deferred();
  let call = 0;
  liveResponder = () => {
    call += 1;
    return call === 1 ? first.promise : second.promise;
  };
  health.scheduleLiveCheck('relive');
  assert.equal(await waitFor(() => state.liveFetches.length >= 1), true);

  // 清理后配置恢复为 failed，并重新调度新的轮询
  writeCfg(liveCfg(makeApp({ id: 'relive', prefix: 'relive', status: 'failed', lastError: '恢复的旧错误' })));
  health.clearLiveCheckState();
  health.scheduleLiveCheck('relive');
  const newState = health.liveCheckState.get('relive');
  assert.ok(newState);
  assert.equal(await waitFor(() => state.liveFetches.length >= 2), true, '新轮询应开始探测');

  // 旧探测返回成功：旧 tick 不得写 live，也不得 cleanup 删除新状态
  first.resolve({ status: 200, ok: true });
  await sleep(40);
  assert.equal(health.liveCheckState.get('relive'), newState, '旧 tick 的 cleanup 不得删除新状态');
  const mid = readCfgFile().apps.find((a) => a.id === 'relive');
  assert.equal(mid.status, 'failed', '旧 tick 不得把恢复后的状态改写为 live');

  // 新探测成功：新轮询正常收敛并清理自身
  second.resolve({ status: 200, ok: true });
  assert.equal(await waitFor(() => !health.liveCheckState.has('relive')), true, '新轮询应正常收敛');
  const done = readCfgFile().apps.find((a) => a.id === 'relive');
  assert.equal(done.status, 'live');
});

// ======================== [29] health-history 结构校验 ========================

test('[29] health-history：合法但结构错误的 JSON 按损坏备份兜底，追加时校验并丢弃非法 series', () => {
  const file = health.HEALTH_HISTORY_FILE;
  const origWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    // 1) JSON null
    fs.writeFileSync(file, 'null', 'utf8');
    assert.deepEqual(health.readHealthHistory(), { series: {} });
    const backups = fs
      .readdirSync(tmpDir)
      .filter((n) => n.startsWith('health-history.json.corrupt-'));
    assert.ok(backups.length >= 1, '结构错误应备份损坏文件');
    assert.equal(fs.readFileSync(path.join(tmpDir, backups[0]), 'utf8'), 'null');

    // 2) series 为数组：非法结构 -> 兜底并允许后续追加积累样本
    fs.writeFileSync(file, JSON.stringify({ series: [] }), 'utf8');
    assert.deepEqual(health.readHealthHistory(), { series: {} });
  } finally {
    console.warn = origWarn;
  }
  assert.ok(warnings.length > 0, '损坏文件应 console.warn');
  health.appendHealthHistory(
    [{ id: 'app-a', checks: [{ label: 'cdn', latency: 12, status: 200, ok: true }] }],
    new Date().toISOString(),
  );
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.series['app-a:cdn'].length, 1);

  // 3) series 某键为非数组值：追加时丢弃并重建数组
  fs.writeFileSync(file, JSON.stringify({ series: { 'app-b:cdn': 'bad' } }), 'utf8');
  health.appendHealthHistory(
    [{ id: 'app-b', checks: [{ label: 'cdn', latency: 20, status: 200, ok: true }] }],
    new Date().toISOString(),
  );
  const saved2 = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved2.series['app-b:cdn'].length, 1);
  assert.equal(saved2.series['app-b:cdn'][0].latency, 20);
});

test('[29] GET /api/health/history：health-history 为 null 时返回 200 空历史而非 500', async () => {
  fs.writeFileSync(health.HEALTH_HISTORY_FILE, 'null', 'utf8');
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    const res = await http('/api/health/history');
    assert.equal(res.status, 200);
    assert.equal(res.data.ok, true);
    assert.deepEqual(res.data.series, {});
  } finally {
    console.warn = origWarn;
  }
});

// ======================== [30] 证书时间戳字符串 ========================

test('[30] certs：notAfter 为纯数字时间戳字符串时按秒/毫秒正确解析', () => {
  const notAfterMs = Date.UTC(2026, 6, 1);
  const now = notAfterMs - 10 * DAY;
  assert.equal(certs.daysLeftOf(String(notAfterMs / 1000), now), 10, 'Unix 秒字符串');
  assert.equal(certs.daysLeftOf(String(notAfterMs), now), 10, 'Unix 毫秒字符串');
  const match = certs.matchLuckyCert(
    [
      {
        Key: 'k',
        Remark: '*.nas.alanmaster.top',
        ExtParams: '',
        CertsInfo: `@{NotAfterTime=${notAfterMs / 1000}}`,
      },
    ],
    '*.nas.alanmaster.top',
    now,
  );
  assert.equal(match.matched, true);
  assert.equal(match.daysLeft, 10, 'Lucky CertsInfo 数字字符串时间戳应解析出剩余天数');
});

// ======================== [53] alerts 损坏只备份一次 ========================

test('[53] alerts：alerts.json 损坏时只备份一次，后续读取不再重复备份且可重建有效文件', () => {
  const origWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    fs.writeFileSync(alerts.ALERTS_FILE, '{ broken json', 'utf8');
    assert.deepEqual(alerts.readAlerts(), []);
    assert.deepEqual(alerts.readAlerts(), []);
    assert.deepEqual(alerts.readAlerts(), []);
  } finally {
    console.warn = origWarn;
  }
  const backups = fs.readdirSync(tmpDir).filter((n) => n.startsWith('alerts.json.corrupt-'));
  assert.equal(backups.length, 1, '损坏文件应只备份一次');
  assert.equal(fs.readFileSync(path.join(tmpDir, backups[0]), 'utf8'), '{ broken json');
  assert.equal(fs.existsSync(alerts.ALERTS_FILE), false, '损坏文件应被移走，避免重复备份');
  assert.ok(warnings.length >= 1, '损坏文件应 console.warn');

  alerts.writeAlerts([
    {
      id: 'new-1',
      kind: 'k',
      target: 't',
      level: 'warn',
      status: 'active',
      message: '',
      title: '',
      firstSeen: '',
      lastSeen: '',
      lastNotifiedAt: null,
      ackedAt: null,
      resolvedAt: null,
    },
  ]);
  assert.equal(alerts.readAlerts()[0].id, 'new-1');

  // 结构无效的 JSON 同样只备份一次
  fs.writeFileSync(alerts.ALERTS_FILE, JSON.stringify({ foo: 1 }), 'utf8');
  const origWarn2 = console.warn;
  console.warn = () => {};
  try {
    assert.deepEqual(alerts.readAlerts(), []);
    assert.deepEqual(alerts.readAlerts(), []);
  } finally {
    console.warn = origWarn2;
  }
  const backups2 = fs.readdirSync(tmpDir).filter((n) => n.startsWith('alerts.json.corrupt-'));
  assert.equal(backups2.length, 2, '结构无效文件也应只新增一份备份');
});
