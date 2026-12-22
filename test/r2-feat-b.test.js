// R2 新功能后端验收（F3 告警维护窗口/重复提醒/升级/全部确认、F8 指标扩展与 metrics 作用域）离线测试。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；
// global.fetch mock（测试服务器自身请求走 realFetch）；收尾关闭 server、恢复 Module._load 与 fetch、
// 清定时器、删临时目录。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');

const ROOT = path.join(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-r2-feat-b-'));
const CFG = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

const X_HEADER = 'X-Panel-Token';
const CURRENT_TOKEN = '{{SECRET_featbpaneltoken0001}}';
const READ_PLAIN = 'feat-b-read-token-plain-0001';
const OPS_PLAIN = 'feat-b-ops-token-plain-0001';
const ADMIN_PLAIN = 'feat-b-admin-token-plain-0001';
const METRICS_PLAIN = 'feat-b-metrics-token-plain-0001';
const MIN_MS = 60 * 1000;
const HOUR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HOUR_MS;

const state = {
  esaCerts: [],
  esaCertCalls: 0,
  hookCalls: [],
  hookStatus: 200,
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
    state.esaCertCalls += 1;
    return { body: { result: clone(state.esaCerts) } };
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
const alerts = require('../lib/alerts');
const notify = require('../lib/notify');
const scheduler = require('../lib/scheduler');
const health = require('../lib/health');
const certs = require('../lib/certs');
const metricsApi = require('../lib/metrics');
const oplog = require('../lib/oplog');
const logsStore = require('../lib/logs');
const scopesMod = require('../middleware/scopes');
const { _resetAuthRateLimit } = require('../middleware/auth');
const pkg = require('../package.json');

const {
  CONFIG_PATH,
  defaultConfig,
  readConfig,
  mergeConfig,
  sanitizeConfig,
  findPrivilegedConfigChanges,
} = configMod;
const { ALERTS_FILE } = alerts;
const { OPS_FILE, appendOperation, readOperations, clearOperations } = oplog;

const realFetch = global.fetch;
let serverOrigin = null;
let httpServer = null;
let baseUrl = '';

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function jsonResponse(status, payload) {
  const text = JSON.stringify(payload);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers(),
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
  if (u.hostname === '203.0.113.10') {
    state.hookCalls.push({ url: String(url), method, body });
    return jsonResponse(state.hookStatus, {});
  }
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
  return jsonResponse(200, { ret: 0 });
}

async function http(url, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.body !== undefined && !headers['Content-Type'] && typeof opts.body !== 'string') {
    headers['Content-Type'] = 'application/json';
  }
  const res = await realFetch(`${baseUrl}${url}`, {
    ...opts,
    headers,
    body: opts.body !== undefined && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body,
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data, text, headers: res.headers };
}

function authHeaders(token = CURRENT_TOKEN) {
  return token ? { [X_HEADER]: token } : {};
}

function getJson(url, token = CURRENT_TOKEN) {
  return http(url, { headers: authHeaders(token) });
}

function sendJson(method, url, body, token = CURRENT_TOKEN) {
  return http(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...authHeaders(token) },
    body: JSON.stringify(body),
  });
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

function baseConfig() {
  const cfg = defaultConfig();
  cfg.lucky.baseUrl = 'http://192.168.1.107:16601';
  cfg.lucky.openToken = 'OPEN-TOKEN-LEAK-SENTINEL';
  cfg.lucky.account = 'leak-user';
  cfg.lucky.password = 'LUCKY-PASSWORD-LEAK-SENTINEL';
  cfg.esa.accessKeyId = 'AKID-LEAK-SENTINEL';
  cfg.esa.accessKeySecret = 'AKSECRET-LEAK-SENTINEL';
  cfg.esa.siteId = 123;
  cfg.esa.rootDomain = 'alanmaster.top';
  cfg.panel.token = CURRENT_TOKEN;
  cfg.panel.tokens = [
    makeTokenRecord(READ_PLAIN, { id: 'tok-read', label: '只读', scopes: ['read'] }),
    makeTokenRecord(OPS_PLAIN, { id: 'tok-ops', label: '运维写', scopes: ['ops'] }),
    makeTokenRecord(ADMIN_PLAIN, { id: 'tok-admin', label: '管理', scopes: ['admin'] }),
    makeTokenRecord(METRICS_PLAIN, { id: 'tok-metrics', label: '指标抓取', scopes: ['metrics'] }),
  ];
  cfg.metrics.enabled = true;
  cfg.apps = [];
  return cfg;
}

function notifyConfig(events = ['app_down', 'app_up', 'cert_expiring', 'alert_reminder', 'alert_escalated'], overrides = {}) {
  return {
    enabled: true,
    cooldownSec: 0,
    allowPrivateTargets: false,
    channels: [
      {
        id: 'ch-hook',
        type: 'webhook',
        name: '测试钩子',
        url: 'http://203.0.113.10/hook',
        token: '',
        chatId: '',
        events,
        enabled: true,
      },
    ],
    ...overrides,
  };
}

function writeCfg(cfg) {
  fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2), 'utf8');
}

function readCfgFile() {
  return JSON.parse(fs.readFileSync(CFG, 'utf8'));
}

function clearAlertsFile() {
  try {
    fs.unlinkSync(ALERTS_FILE);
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

function clearTmpFiles() {
  for (const name of fs.readdirSync(tmpDir)) {
    try {
      fs.rmSync(path.join(tmpDir, name), { recursive: true, force: true });
    } catch {
      // 清理失败忽略
    }
  }
}

function resetState() {
  state.esaCerts = [];
  state.esaCertCalls = 0;
  state.hookCalls = [];
  state.hookStatus = 200;
  state.probeStatus = {};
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
  clearLiveChecks();
  scheduler._resetForTests();
  health.clearLiveCheckState();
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
    // 清理临时目录失败忽略
  }
});

beforeEach(() => {
  scheduler._resetForTests();
  clearLiveChecks();
  health.clearLiveCheckState();
  notify.clearNotificationState();
  certs._resetCertsCache();
  _resetAuthRateLimit();
  if (typeof metricsApi._resetMetricsInFlightForTests === 'function') {
    metricsApi._resetMetricsInFlightForTests();
  }
  clearOperations();
  logsStore.getServerLogs().length = 0;
  clearTmpFiles();
  resetState();
  assert.equal(CONFIG_PATH, path.resolve(CFG));
  writeCfg(baseConfig());
});

afterEach(() => {
  clearLiveChecks();
  scheduler._resetForTests();
});

// ======================== F3：config.alerts 扩展 ========================

test('F3 config：alerts 新字段默认值、mergeConfig 规范化/校验、sanitizeConfig 同步、ops 可改', () => {
  const def = defaultConfig();
  assert.deepEqual(def.alerts, {
    enabled: true,
    failThreshold: 2,
    maintenanceWindows: [],
    renotifyMin: 0,
    maxReminders: 3,
    escalateAfterMin: 0,
  });

  // 数值范围收敛
  const clamped = mergeConfig(def, {
    alerts: {
      renotifyMin: 9999,
      maxReminders: 99,
      escalateAfterMin: -5,
    },
  });
  assert.equal(clamped.alerts.renotifyMin, 1440);
  assert.equal(clamped.alerts.maxReminders, 20);
  assert.equal(clamped.alerts.escalateAfterMin, 0);
  const low = mergeConfig(def, {
    alerts: { renotifyMin: -10, maxReminders: -1, escalateAfterMin: 5000 },
  });
  assert.equal(low.alerts.renotifyMin, 0);
  assert.equal(low.alerts.maxReminders, 0);
  assert.equal(low.alerts.escalateAfterMin, 1440);
  const fallback = mergeConfig(def, {
    alerts: { renotifyMin: 'abc', maxReminders: '', escalateAfterMin: undefined },
  });
  assert.equal(fallback.alerts.renotifyMin, 0);
  assert.equal(fallback.alerts.maxReminders, 3);
  assert.equal(fallback.alerts.escalateAfterMin, 0);

  // 维护窗口规范化：缺省 id 生成稳定 id、时间转 ISO、kinds/appIds 过滤去重、布尔严格化
  const start = '2026-06-01T10:00:00Z';
  const end = '2026-06-01T12:00:00Z';
  const withWindow = mergeConfig(def, {
    alerts: {
      maintenanceWindows: [
        {
          label: ' 夜间维护 ',
          start,
          end,
          kinds: ['app_failure', 42, 'app_failure', ' cert_expiry '],
          appIds: ['app-1', '', 'app-1'],
          notifyCritical: 1,
          enabled: 0,
        },
      ],
    },
  });
  assert.equal(withWindow.alerts.maintenanceWindows.length, 1);
  const win = withWindow.alerts.maintenanceWindows[0];
  assert.ok(typeof win.id === 'string' && win.id.length > 0, '缺省 id 应生成');
  assert.equal(win.label, '夜间维护');
  assert.equal(win.start, new Date(start).toISOString());
  assert.equal(win.end, new Date(end).toISOString());
  assert.deepEqual(win.kinds, ['app_failure', 'cert_expiry']);
  assert.deepEqual(win.appIds, ['app-1']);
  assert.equal(win.notifyCritical, false, '仅字面 true 才为 true');
  assert.equal(win.enabled, true, 'enabled 仅字面 false 才关闭');
  const again = mergeConfig(def, {
    alerts: { maintenanceWindows: [{ label: ' 夜间维护 ', start, end, kinds: ['app_failure', 'cert_expiry'], appIds: ['app-1'] }] },
  });
  assert.equal(again.alerts.maintenanceWindows[0].id, win.id, '同一窗口重复合并应生成稳定 id');

  const explicit = mergeConfig(def, {
    alerts: {
      maintenanceWindows: [
        {
          id: 'mw-custom',
          label: '',
          start,
          end,
          notifyCritical: true,
          enabled: false,
        },
      ],
    },
  });
  assert.equal(explicit.alerts.maintenanceWindows[0].id, 'mw-custom');
  assert.equal(explicit.alerts.maintenanceWindows[0].notifyCritical, true);
  assert.equal(explicit.alerts.maintenanceWindows[0].enabled, false);
  assert.deepEqual(explicit.alerts.maintenanceWindows[0].kinds, []);
  assert.deepEqual(explicit.alerts.maintenanceWindows[0].appIds, []);

  // 非法输入：非法时间、start>=end、超过 50 条、非数组/非对象
  const invalidCases = [
    {
      input: { maintenanceWindows: [{ start: 'not-a-date', end }] },
      re: /时间/,
    },
    {
      input: { maintenanceWindows: [{ start, end: 'bad-end' }] },
      re: /时间/,
    },
    {
      input: { maintenanceWindows: [{ start: end, end: start }] },
      re: /开始|结束|晚于/,
    },
    {
      input: { maintenanceWindows: [{ start, end: start }] },
      re: /开始|结束|晚于/,
    },
    {
      input: { maintenanceWindows: Array.from({ length: 51 }, (_, i) => ({ start, end: new Date(Date.parse(start) + (i + 1) * 1000).toISOString() })) },
      re: /50/,
    },
    { input: { maintenanceWindows: 'oops' }, re: /数组|格式/ },
    { input: { maintenanceWindows: [null] }, re: /格式|对象/ },
  ];
  for (const item of invalidCases) {
    assert.throws(
      () => mergeConfig(def, { alerts: item.input }),
      (err) => err instanceof Error && err.status === 400 && item.re.test(err.message),
      `应拒绝非法窗口：${JSON.stringify(item.input).slice(0, 120)}`,
    );
  }
  const fifty = mergeConfig(def, {
    alerts: {
      maintenanceWindows: Array.from({ length: 50 }, (_, i) => ({
        start,
        end: new Date(Date.parse(start) + (i + 1) * 1000).toISOString(),
      })),
    },
  });
  assert.equal(fifty.alerts.maintenanceWindows.length, 50);

  // sanitizeConfig 同步保留新字段（无凭据、不共享引用）
  const sanitized = sanitizeConfig({ ...def, alerts: withWindow.alerts });
  assert.deepEqual(sanitized.alerts, withWindow.alerts);
  assert.notEqual(sanitized.alerts, withWindow.alerts);
  assert.notEqual(sanitized.alerts.maintenanceWindows[0], withWindow.alerts.maintenanceWindows[0]);

  // alerts 配置不属于 admin-only 敏感改动（ops 可经配置保存修改）
  const current = defaultConfig();
  const next = mergeConfig(current, {
    alerts: {
      enabled: true,
      failThreshold: 3,
      renotifyMin: 15,
      maxReminders: 5,
      escalateAfterMin: 30,
      maintenanceWindows: [{ start, end }],
    },
  });
  const privileged = findPrivilegedConfigChanges(current, next);
  assert.equal(privileged.some((msg) => msg.includes('告警') || msg.includes('alerts')), false);
});

// ======================== F3：维护窗口静默与通知语义 ========================

test('F3 alerts：维护窗口命中仍创建告警并标记 silenced，跳过外部通知且不写 lastNotifiedAt；notifyCritical 例外', async () => {
  const now = Date.parse('2026-06-01T10:00:00.000Z');
  const cfg = baseConfig();
  cfg.notifications = notifyConfig();
  cfg.alerts = {
    ...cfg.alerts,
    maintenanceWindows: [
      {
        id: 'mw-quiet',
        label: '例行维护',
        start: new Date(now - HOUR_MS).toISOString(),
        end: new Date(now + HOUR_MS).toISOString(),
        kinds: ['app_failure'],
        appIds: ['app-1'],
        notifyCritical: false,
        enabled: true,
      },
    ],
  };
  writeCfg(cfg);

  const created = alerts.syncAlert(
    { kind: 'app_failure', target: 'app-1', level: 'critical', message: 'down', title: 'app-1 不可用' },
    { now, notifyEvent: 'app_down' },
  );
  if (created.__notifyPromise) await created.__notifyPromise;
  assert.equal(created.action, 'created');
  assert.equal(state.hookCalls.length, 0, '维护窗口内应跳过外部通知');
  let saved = alerts.readAlerts().find((a) => a.id === created.alert.id);
  assert.equal(saved.status, 'active');
  assert.equal(saved.silenced, true);
  assert.equal(saved.lastNotifiedAt, null, '静默时不得写 lastNotifiedAt');
  assert.equal(saved.remindCount, 0);
  assert.equal(saved.escalatedAt, null);

  // kind 不匹配 → 不静默
  const otherKind = alerts.syncAlert(
    { kind: 'cert_expiry', target: 'app-1', level: 'warn', message: 'cert', title: 'cert warn' },
    { now, notifyEvent: 'cert_expiring' },
  );
  if (otherKind.__notifyPromise) await otherKind.__notifyPromise;
  assert.equal(otherKind.alert.silenced, false);
  assert.equal(state.hookCalls.length, 1, 'kind 不匹配窗口应正常通知');
  assert.ok(alerts.readAlerts().find((a) => a.id === otherKind.alert.id).lastNotifiedAt);

  // appIds 不匹配 → 不静默（同一 kind）
  const otherTarget = alerts.syncAlert(
    { kind: 'app_failure', target: 'app-2', level: 'warn', message: 'down2', title: 'app-2 不可用' },
    { now, notifyEvent: 'app_down' },
  );
  if (otherTarget.__notifyPromise) await otherTarget.__notifyPromise;
  assert.equal(otherTarget.alert.silenced, false);
  assert.equal(state.hookCalls.length, 2, 'appIds 不匹配窗口应正常通知');

  // notifyCritical:true 时 critical 不被静默，但 warn 仍被静默
  cfg.alerts = {
    ...cfg.alerts,
    maintenanceWindows: [
      {
        id: 'mw-critical',
        label: '仅静默一般告警',
        start: new Date(now - HOUR_MS).toISOString(),
        end: new Date(now + HOUR_MS).toISOString(),
        kinds: [],
        appIds: [],
        notifyCritical: true,
        enabled: true,
      },
    ],
  };
  writeCfg(cfg);
  const beforeCalls = state.hookCalls.length;
  const critical = alerts.syncAlert(
    { kind: 'app_failure', target: 'app-3', level: 'critical', message: 'crit', title: 'app-3 不可用' },
    { now, notifyEvent: 'app_down' },
  );
  if (critical.__notifyPromise) await critical.__notifyPromise;
  assert.equal(critical.alert.silenced, false);
  assert.equal(state.hookCalls.length, beforeCalls + 1, 'notifyCritical:true 时 critical 应正常通知');
  const warn = alerts.syncAlert(
    { kind: 'app_failure', target: 'app-4', level: 'warn', message: 'warn', title: 'app-4 异常' },
    { now, notifyEvent: 'app_down' },
  );
  if (warn.__notifyPromise) await warn.__notifyPromise;
  assert.equal(warn.alert.silenced, true);
  assert.equal(state.hookCalls.length, beforeCalls + 1, 'notifyCritical:true 时 warn 仍应静默');

  // 窗口禁用 / 时间边界：start/end 闭区间；禁用不静默
  cfg.alerts = {
    ...cfg.alerts,
    maintenanceWindows: [
      {
        id: 'mw-disabled',
        label: '已禁用',
        start: new Date(now - HOUR_MS).toISOString(),
        end: new Date(now + HOUR_MS).toISOString(),
        enabled: false,
      },
      {
        id: 'mw-edge',
        label: '边界',
        start: new Date(now).toISOString(),
        end: new Date(now + HOUR_MS).toISOString(),
        enabled: true,
      },
    ],
  };
  writeCfg(cfg);
  const edge = alerts.syncAlert(
    { kind: 'app_failure', target: 'app-5', level: 'warn', message: 'edge', title: 'edge' },
    { now, notifyEvent: 'app_down' },
  );
  if (edge.__notifyPromise) await edge.__notifyPromise;
  assert.equal(edge.alert.silenced, true, 'now 落在 [start, end] 闭区间应静默');

  cfg.alerts = {
    ...cfg.alerts,
    maintenanceWindows: [
      {
        id: 'mw-disabled-only',
        label: '已禁用',
        start: new Date(now - HOUR_MS).toISOString(),
        end: new Date(now + HOUR_MS).toISOString(),
        enabled: false,
      },
    ],
  };
  writeCfg(cfg);
  const callsBeforeDisabled = state.hookCalls.length;
  const notSilenced = alerts.syncAlert(
    { kind: 'app_failure', target: 'app-6', level: 'warn', message: 'ok', title: 'ok' },
    { now, notifyEvent: 'app_down' },
  );
  if (notSilenced.__notifyPromise) await notSilenced.__notifyPromise;
  assert.equal(notSilenced.alert.silenced, false);
  assert.equal(state.hookCalls.length, callsBeforeDisabled + 1, '禁用窗口不应静默');

  // 静默创建的告警，窗口结束后同级 syncAlert 应补发通知并清除 silenced
  cfg.alerts = {
    ...cfg.alerts,
    maintenanceWindows: [
      {
        id: 'mw-ended',
        label: '已结束',
        start: new Date(now - 2 * HOUR_MS).toISOString(),
        end: new Date(now - 30 * MIN_MS).toISOString(),
        enabled: true,
      },
    ],
  };
  writeCfg(cfg);
  cfg.alerts = {
    ...cfg.alerts,
    maintenanceWindows: [
      {
        id: 'mw-active-then-end',
        label: '临时窗口',
        start: new Date(now - HOUR_MS).toISOString(),
        end: new Date(now + 10 * MIN_MS).toISOString(),
        enabled: true,
      },
    ],
  };
  writeCfg(cfg);
  const silenced = alerts.syncAlert(
    { kind: 'app_failure', target: 'app-7', level: 'warn', message: 'silent', title: 'silent' },
    { now, notifyEvent: 'app_down' },
  );
  if (silenced.__notifyPromise) await silenced.__notifyPromise;
  assert.equal(silenced.alert.silenced, true);
  const callsBeforeEnd = state.hookCalls.length;
  cfg.alerts = {
    ...cfg.alerts,
    maintenanceWindows: [],
  };
  writeCfg(cfg);
  const afterEnd = alerts.syncAlert(
    { kind: 'app_failure', target: 'app-7', level: 'warn', message: 'silent', title: 'silent' },
    { now: now + 20 * MIN_MS, notifyEvent: 'app_down' },
  );
  assert.ok(afterEnd.__notifyPromise, '窗口结束后同级告警应重试通知');
  await afterEnd.__notifyPromise;
  assert.equal(state.hookCalls.length, callsBeforeEnd + 1);
  saved = alerts.readAlerts().find((a) => a.id === silenced.alert.id);
  assert.equal(saved.silenced, false);
  assert.ok(saved.lastNotifiedAt, '通知成功后应写 lastNotifiedAt');
});

test('F3 alerts：通知失败不写 lastNotifiedAt，冷却后同级 syncAlert 重试；无渠道跳过不消耗失败冷却', async () => {
  const t0 = Date.parse('2026-06-01T10:00:00.000Z');
  const iso = (ms) => new Date(ms).toISOString();
  const cfg = baseConfig();
  cfg.notifications = notifyConfig(['app_down'], { cooldownSec: 300 });
  cfg.alerts = { ...cfg.alerts, maintenanceWindows: [] };
  writeCfg(cfg);

  state.hookStatus = 500;
  const failed = alerts.syncAlert(
    { kind: 'app_failure', target: 'retry-1', level: 'critical', message: 'down', title: 'down' },
    { now: t0, notifyEvent: 'app_down' },
  );
  assert.ok(failed.__notifyPromise);
  await failed.__notifyPromise;
  assert.equal(state.hookCalls.length, 3, 'F7 失败默认重试 2 次（共 3 次尝试）');
  let saved = alerts.readAlerts().find((a) => a.id === failed.alert.id);
  assert.equal(saved.lastNotifiedAt, null, '渠道全失败不得写 lastNotifiedAt');
  assert.equal(saved.notifyFailed, true);
  assert.equal(saved.lastNotifyAttemptAt, iso(t0));

  state.hookStatus = 200;
  const tooSoon = alerts.syncAlert(
    { kind: 'app_failure', target: 'retry-1', level: 'critical', message: 'down', title: 'down' },
    { now: t0 + 10 * 1000, notifyEvent: 'app_down' },
  );
  assert.equal(tooSoon.__notifyPromise, undefined, '冷却期内不得重试');
  assert.equal(state.hookCalls.length, 3);

  const retry = alerts.syncAlert(
    { kind: 'app_failure', target: 'retry-1', level: 'critical', message: 'down', title: 'down' },
    { now: t0 + 301 * 1000, notifyEvent: 'app_down' },
  );
  assert.ok(retry.__notifyPromise, '冷却结束后同级告警应重试通知');
  await retry.__notifyPromise;
  assert.equal(state.hookCalls.length, 4, '冷却结束后重试成功（3 次失败 + 1 次成功）');
  saved = alerts.readAlerts().find((a) => a.id === failed.alert.id);
  assert.equal(saved.lastNotifiedAt, iso(t0 + 301 * 1000));
  assert.equal(saved.notifyFailed, false);

  // 无渠道（通知关闭）：跳过不写 lastNotifiedAt；启用渠道后同级 syncAlert 立即补发
  cfg.notifications = { enabled: false, cooldownSec: 300, allowPrivateTargets: false, channels: [] };
  writeCfg(cfg);
  const skipped = alerts.syncAlert(
    { kind: 'app_failure', target: 'retry-2', level: 'warn', message: 'skip', title: 'skip' },
    { now: t0, notifyEvent: 'app_down' },
  );
  assert.ok(skipped.__notifyPromise);
  await skipped.__notifyPromise;
  saved = alerts.readAlerts().find((a) => a.id === skipped.alert.id);
  assert.equal(saved.lastNotifiedAt, null);
  assert.equal(saved.lastNotifyAttemptAt, null, '跳过未真实尝试不应写尝试时间');

  cfg.notifications = notifyConfig(['app_down'], { cooldownSec: 300 });
  writeCfg(cfg);
  const callsBefore = state.hookCalls.length;
  const enabled = alerts.syncAlert(
    { kind: 'app_failure', target: 'retry-2', level: 'warn', message: 'skip', title: 'skip' },
    { now: t0 + 1000, notifyEvent: 'app_down' },
  );
  assert.ok(enabled.__notifyPromise);
  await enabled.__notifyPromise;
  assert.equal(state.hookCalls.length, callsBefore + 1);
  saved = alerts.readAlerts().find((a) => a.id === skipped.alert.id);
  assert.equal(saved.lastNotifiedAt, iso(t0 + 1000));
});

// ======================== F3：sweepActiveAlerts 重复提醒与升级 ========================

test('F3 sweepActiveAlerts：重复提醒冷却与 maxReminders 上限、成功才计数/写 lastNotifiedAt、失败不计数', async () => {
  const t0 = Date.parse('2026-06-01T10:00:00.000Z');
  const at = (min) => t0 + min * MIN_MS;
  const iso = (ms) => new Date(ms).toISOString();
  const cfg = baseConfig();
  cfg.notifications = notifyConfig(['alert_reminder']);
  cfg.alerts = { ...cfg.alerts, renotifyMin: 10, maxReminders: 2, escalateAfterMin: 0, maintenanceWindows: [] };
  writeCfg(cfg);

  alerts.syncAlert(
    { kind: 'app_failure', target: 'remind-1', level: 'critical', message: 'down', title: 'remind-1 不可用' },
    { now: t0 },
  );

  let summary = await alerts.sweepActiveAlerts({ now: at(9) });
  assert.equal(summary.reminders, 0);
  assert.equal(state.hookCalls.length, 0);

  summary = await alerts.sweepActiveAlerts({ now: at(10) });
  assert.equal(summary.reminders, 1);
  assert.equal(state.hookCalls.length, 1);
  assert.equal(state.hookCalls[0].body.event, 'alert_reminder');
  assert.match(String(state.hookCalls[0].body.title), /提醒/);
  assert.ok(String(state.hookCalls[0].body.title).includes('remind-1 不可用'));
  let saved = alerts.readAlerts().find((a) => a.target === 'remind-1');
  assert.equal(saved.remindCount, 1);
  assert.equal(saved.lastNotifiedAt, iso(at(10)));

  summary = await alerts.sweepActiveAlerts({ now: at(10) });
  assert.equal(summary.reminders, 0, '同一时刻不应重复提醒');
  assert.equal(state.hookCalls.length, 1);

  summary = await alerts.sweepActiveAlerts({ now: at(20) });
  assert.equal(summary.reminders, 1);
  assert.equal(state.hookCalls.length, 2);
  saved = alerts.readAlerts().find((a) => a.target === 'remind-1');
  assert.equal(saved.remindCount, 2);
  assert.equal(saved.lastNotifiedAt, iso(at(20)));

  summary = await alerts.sweepActiveAlerts({ now: at(30) });
  assert.equal(summary.reminders, 0, '达到 maxReminders 后不得再发提醒');
  assert.equal(state.hookCalls.length, 2);

  // 失败：不计数、不写 lastNotifiedAt；恢复后重试
  alerts.writeAlerts([]);
  cfg.alerts = { ...cfg.alerts, renotifyMin: 10, maxReminders: 2, escalateAfterMin: 0 };
  writeCfg(cfg);
  alerts.syncAlert(
    { kind: 'app_failure', target: 'remind-2', level: 'warn', message: 'bad', title: 'remind-2 异常' },
    { now: t0 },
  );
  state.hookStatus = 500;
  summary = await alerts.sweepActiveAlerts({ now: at(10) });
  assert.equal(summary.reminders, 0);
  assert.equal(state.hookCalls.length, 5, '失败也会真实尝试渠道（含 F7 重试 2 次共 3 次）');
  saved = alerts.readAlerts().find((a) => a.target === 'remind-2');
  assert.equal(saved.remindCount, 0, '失败不得增加 remindCount');
  assert.equal(saved.lastNotifiedAt, null, '失败不得写 lastNotifiedAt');
  assert.equal(saved.notifyFailed, true);

  state.hookStatus = 200;
  summary = await alerts.sweepActiveAlerts({ now: at(11) });
  assert.equal(summary.reminders, 1);
  assert.equal(state.hookCalls.length, 6);
  saved = alerts.readAlerts().find((a) => a.target === 'remind-2');
  assert.equal(saved.remindCount, 1);
  assert.equal(saved.lastNotifiedAt, iso(at(11)));
});

test('F3 sweepActiveAlerts：升级仅成功后写 escalatedAt 且只发一次、标题带升级；ack/resolved 跳过；维护窗口静默与 notifyCritical 例外', async () => {
  const t0 = Date.parse('2026-06-01T10:00:00.000Z');
  const at = (min) => t0 + min * MIN_MS;
  const iso = (ms) => new Date(ms).toISOString();
  const cfg = baseConfig();
  cfg.notifications = notifyConfig(['alert_escalated', 'alert_reminder']);
  cfg.alerts = { ...cfg.alerts, renotifyMin: 0, maxReminders: 3, escalateAfterMin: 30, maintenanceWindows: [] };
  writeCfg(cfg);

  alerts.syncAlert(
    { kind: 'app_failure', target: 'esc-1', level: 'warn', message: 'down', title: 'esc-1 不可用' },
    { now: t0 },
  );
  assert.equal((await alerts.sweepActiveAlerts({ now: at(29) })).escalations, 0);
  assert.equal(state.hookCalls.length, 0);

  state.hookStatus = 500;
  let summary = await alerts.sweepActiveAlerts({ now: at(30) });
  assert.equal(summary.escalations, 0);
  assert.equal(state.hookCalls.length, 3, 'F7 失败默认重试 2 次（共 3 次尝试）');
  assert.equal(state.hookCalls[0].body.event, 'alert_escalated');
  assert.match(String(state.hookCalls[0].body.title), /升级/);
  let saved = alerts.readAlerts().find((a) => a.target === 'esc-1');
  assert.equal(saved.escalatedAt, null, '升级通知失败不得写 escalatedAt');
  assert.equal(saved.lastNotifiedAt, null);

  state.hookStatus = 200;
  summary = await alerts.sweepActiveAlerts({ now: at(31) });
  assert.equal(summary.escalations, 1);
  assert.equal(state.hookCalls.length, 4);
  assert.equal(state.hookCalls[3].body.event, 'alert_escalated');
  assert.match(String(state.hookCalls[3].body.title), /升级/);
  saved = alerts.readAlerts().find((a) => a.target === 'esc-1');
  assert.equal(saved.escalatedAt, iso(at(31)));
  assert.equal(saved.lastNotifiedAt, iso(at(31)));

  summary = await alerts.sweepActiveAlerts({ now: at(90) });
  assert.equal(summary.escalations, 0, '已升级过的告警不得再次升级');
  assert.equal(state.hookCalls.length, 4);

  // 已确认与已恢复告警不提醒/不升级
  const acked = alerts.syncAlert(
    { kind: 'app_failure', target: 'esc-acked', level: 'warn', message: 'a', title: 'a' },
    { now: t0 },
  );
  alerts.ackAlert(acked.alert.id);
  alerts.syncAlert(
    { kind: 'app_failure', target: 'esc-resolved', level: 'warn', message: 'r', title: 'r' },
    { now: t0 },
  );
  alerts.syncAlert(
    { kind: 'app_failure', target: 'esc-resolved', level: null, message: '', title: '' },
    { now: t0 + 1000 },
  );
  summary = await alerts.sweepActiveAlerts({ now: at(90) });
  assert.equal(summary.escalations, 0);
  assert.equal(state.hookCalls.length, 4, '已确认/已恢复告警不得触发升级');

  // 维护窗口内静默：warn 不升级；notifyCritical:true 时 critical 可升级
  alerts.writeAlerts([]);
  cfg.alerts = {
    ...cfg.alerts,
    escalateAfterMin: 30,
    maintenanceWindows: [
      {
        id: 'mw-esc',
        label: '窗口内升级静默',
        start: new Date(at(20)).toISOString(),
        end: new Date(at(60)).toISOString(),
        kinds: [],
        appIds: [],
        notifyCritical: false,
        enabled: true,
      },
    ],
  };
  writeCfg(cfg);
  alerts.syncAlert(
    { kind: 'app_failure', target: 'esc-silent', level: 'warn', message: 'w', title: 'esc-silent 异常' },
    { now: t0 },
  );
  const callsBeforeWindow = state.hookCalls.length;
  summary = await alerts.sweepActiveAlerts({ now: at(30) });
  assert.equal(summary.escalations, 0);
  assert.equal(state.hookCalls.length, callsBeforeWindow, '维护窗口内非 notifyCritical 告警应静默');
  saved = alerts.readAlerts().find((a) => a.target === 'esc-silent');
  assert.equal(saved.escalatedAt, null);

  cfg.alerts = {
    ...cfg.alerts,
    maintenanceWindows: [
      {
        id: 'mw-esc-critical',
        label: 'critical 豁免',
        start: new Date(at(20)).toISOString(),
        end: new Date(at(60)).toISOString(),
        kinds: [],
        appIds: [],
        notifyCritical: true,
        enabled: true,
      },
    ],
  };
  writeCfg(cfg);
  alerts.syncAlert(
    { kind: 'app_failure', target: 'esc-critical', level: 'critical', message: 'c', title: 'esc-critical 不可用' },
    { now: t0 },
  );
  summary = await alerts.sweepActiveAlerts({ now: at(31) });
  assert.equal(summary.escalations, 1, 'notifyCritical 窗口内 critical 仍应升级通知');
  assert.equal(state.hookCalls.length, callsBeforeWindow + 1);
  const lastCall = state.hookCalls[state.hookCalls.length - 1];
  assert.equal(lastCall.body.event, 'alert_escalated');
  assert.match(String(lastCall.body.title), /升级/);
});

test('F3 scheduler health：每轮调用 sweepActiveAlerts 发送重复提醒；扫描异常只记录不影响任务', async () => {
  const realNow = Date.now();
  const cfg = baseConfig();
  cfg.notifications = notifyConfig(['alert_reminder']);
  cfg.alerts = { ...cfg.alerts, renotifyMin: 60, maxReminders: 3, escalateAfterMin: 0, maintenanceWindows: [] };
  cfg.apps = [
    {
      id: 'sched-app',
      prefix: 'sched',
      name: '调度应用',
      target: 'http://127.0.0.1:8000',
      group: '',
      luckyEnabled: false,
      esaEnabled: true,
      webAuth: false,
      status: 'live',
    },
  ];
  writeCfg(cfg);
  state.probeStatus['sched.cdn.alanmaster.top'] = 200;
  alerts.writeAlerts([
    {
      id: 'old-cert-alert',
      kind: 'cert_expiry',
      target: 'esa-cdn:*.cdn.alanmaster.top',
      level: 'warn',
      status: 'active',
      message: 'old cert',
      title: '证书临期：old',
      firstSeen: new Date(realNow - 2 * HOUR_MS).toISOString(),
      lastSeen: new Date(realNow - HOUR_MS).toISOString(),
      lastNotifiedAt: null,
      ackedAt: null,
      resolvedAt: null,
      silenced: false,
      remindCount: 0,
      escalatedAt: null,
    },
  ]);

  const result = await scheduler.runOnce('health');
  assert.deepEqual(result, { apps: 1, ok: 1, failed: 0 });
  const reminder = state.hookCalls.find((c) => c.body && c.body.event === 'alert_reminder');
  assert.ok(reminder, 'health 任务应触发 sweepActiveAlerts 并发送重复提醒');
  assert.ok(String(reminder.body.title).includes('证书临期：old'));
  const saved = alerts.readAlerts().find((a) => a.id === 'old-cert-alert');
  assert.equal(saved.remindCount, 1);

  // 扫描异常只记录，不让 health 任务崩溃失败
  cfg.alerts = { ...cfg.alerts, renotifyMin: 60 };
  writeCfg(cfg);
  const origSweep = alerts.sweepActiveAlerts;
  const origWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  alerts.sweepActiveAlerts = async () => {
    throw new Error('模拟扫描失败');
  };
  try {
    const ok = await scheduler.runOnce('health');
    assert.deepEqual(ok, { apps: 1, ok: 1, failed: 0 });
    assert.equal(scheduler.getState().tasks.health.lastStatus, 'ok');
    assert.ok(warnings.some((w) => w.includes('模拟扫描失败')), '扫描失败应记录警告');
  } finally {
    alerts.sweepActiveAlerts = origSweep;
    console.warn = origWarn;
  }
});

// ======================== F3：路由 /api/alerts/settings 与 ack-all ========================

test('F3 routes：GET/PUT /api/alerts/settings 校验边界、部分更新、作用域与持久化', async () => {
  const cfg = baseConfig();
  cfg.alerts = { ...cfg.alerts, enabled: true, failThreshold: 5 };
  writeCfg(cfg);

  const initial = await getJson('/api/alerts/settings', READ_PLAIN);
  assert.equal(initial.status, 200, initial.text);
  assert.deepEqual(initial.data, {
    ok: true,
    settings: { maintenanceWindows: [], renotifyMin: 0, maxReminders: 3, escalateAfterMin: 0 },
  });

  // read 令牌不可写
  const forbidden = await sendJson('PUT', '/api/alerts/settings', { renotifyMin: 10 }, READ_PLAIN);
  assert.equal(forbidden.status, 403, forbidden.text);

  const start = '2026-06-01T10:00:00.000Z';
  const end = '2026-06-01T12:00:00.000Z';
  const updated = await sendJson(
    'PUT',
    '/api/alerts/settings',
    {
      renotifyMin: 15,
      maxReminders: 4,
      escalateAfterMin: 45,
      maintenanceWindows: [
        {
          label: '夜间维护',
          start,
          end,
          kinds: ['app_failure'],
          appIds: ['app-1'],
          notifyCritical: true,
          enabled: true,
        },
      ],
    },
    OPS_PLAIN,
  );
  assert.equal(updated.status, 200, updated.text);
  assert.equal(updated.data.ok, true);
  const settings = updated.data.settings;
  assert.equal(settings.renotifyMin, 15);
  assert.equal(settings.maxReminders, 4);
  assert.equal(settings.escalateAfterMin, 45);
  assert.equal(settings.maintenanceWindows.length, 1);
  assert.ok(settings.maintenanceWindows[0].id, '缺少 id 时服务端应生成');
  assert.equal(settings.maintenanceWindows[0].start, start);
  assert.equal(settings.maintenanceWindows[0].end, end);
  const disk = readCfgFile();
  assert.equal(disk.alerts.enabled, true, '只更新指定字段，不改 enabled');
  assert.equal(disk.alerts.failThreshold, 5, '只更新指定字段，不改 failThreshold');
  assert.deepEqual(disk.alerts.maintenanceWindows, settings.maintenanceWindows);

  // 部分更新：仅改 maxReminders，保留其它设置与窗口
  const partial = await sendJson('PUT', '/api/alerts/settings', { maxReminders: 2 }, OPS_PLAIN);
  assert.equal(partial.status, 200, partial.text);
  assert.equal(partial.data.settings.maxReminders, 2);
  assert.equal(partial.data.settings.renotifyMin, 15);
  assert.equal(partial.data.settings.escalateAfterMin, 45);
  assert.equal(partial.data.settings.maintenanceWindows.length, 1);
  assert.equal(partial.data.settings.maintenanceWindows[0].label, '夜间维护');

  // 非法设置：全部 400 中文错误，磁盘不变
  const beforeRaw = fs.readFileSync(CFG, 'utf8');
  const invalidBodies = [
    { body: { renotifyMin: -1 }, re: /renotifyMin/ },
    { body: { renotifyMin: 1441 }, re: /renotifyMin/ },
    { body: { renotifyMin: '10' }, re: /renotifyMin/ },
    { body: { maxReminders: -1 }, re: /maxReminders/ },
    { body: { maxReminders: 21 }, re: /maxReminders/ },
    { body: { maxReminders: 1.5 }, re: /maxReminders/ },
    { body: { escalateAfterMin: -1 }, re: /escalateAfterMin/ },
    { body: { escalateAfterMin: 1441 }, re: /escalateAfterMin/ },
    { body: { maintenanceWindows: 'oops' }, re: /数组|格式/ },
    {
      body: { maintenanceWindows: [{ label: 'bad', start: 'not-a-time', end }] },
      re: /时间/,
    },
    {
      body: { maintenanceWindows: [{ label: 'bad', start: end, end: start }] },
      re: /开始|结束|晚于/,
    },
    {
      body: {
        maintenanceWindows: Array.from({ length: 51 }, (_, i) => ({
          start,
          end: new Date(Date.parse(start) + (i + 1) * 1000).toISOString(),
        })),
      },
      re: /50/,
    },
  ];
  for (const item of invalidBodies) {
    const bad = await sendJson('PUT', '/api/alerts/settings', item.body, OPS_PLAIN);
    assert.equal(bad.status, 400, `${JSON.stringify(item.body).slice(0, 100)} 应 400，实际 ${bad.status} ${bad.text}`);
    assert.match(String(bad.data.error || ''), item.re);
    assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, '校验失败不得写盘');
  }

  // 边界合法值
  const edge = await sendJson(
    'PUT',
    '/api/alerts/settings',
    { renotifyMin: 1440, maxReminders: 20, escalateAfterMin: 0 },
    ADMIN_PLAIN,
  );
  assert.equal(edge.status, 200, edge.text);
  assert.equal(edge.data.settings.renotifyMin, 1440);
  assert.equal(edge.data.settings.maxReminders, 20);
  assert.equal(edge.data.settings.escalateAfterMin, 0);

  const readBack = await getJson('/api/alerts/settings', READ_PLAIN);
  assert.equal(readBack.status, 200);
  assert.deepEqual(readBack.data.settings, edge.data.settings);
});

test('F3 routes：POST /api/alerts/ack-all 确认全部/指定 ids、不重复计数、记录 actor、作用域与列表新字段', async () => {
  const t0 = Date.parse('2026-06-01T10:00:00.000Z');
  const cfg = baseConfig();
  cfg.notifications = { enabled: false, cooldownSec: 300, allowPrivateTargets: false, channels: [] };
  writeCfg(cfg);

  const mk = (target, level = 'warn') =>
    alerts.syncAlert(
      { kind: 'app_failure', target, level, message: `${target} down`, title: `${target} 不可用` },
      { now: t0 },
    ).alert;
  const a1 = mk('ack-1');
  const a2 = mk('ack-2');
  const a3 = mk('ack-3');
  const a4 = mk('ack-4');
  alerts.ackAlert(a4.id);
  const a5 = mk('ack-5');
  alerts.syncAlert({ kind: 'app_failure', target: 'ack-5', level: null, message: '', title: '' }, { now: t0 + 1000 });

  // read 令牌不可操作
  const forbidden = await sendJson('POST', '/api/alerts/ack-all', {}, READ_PLAIN);
  assert.equal(forbidden.status, 403, forbidden.text);

  const all = await sendJson('POST', '/api/alerts/ack-all', {}, OPS_PLAIN);
  assert.equal(all.status, 200, all.text);
  assert.deepEqual(all.data, { ok: true, acked: 3 }, '仅统计新确认的 active 未确认告警');
  let list = alerts.readAlerts();
  for (const id of [a1.id, a2.id, a3.id, a4.id]) {
    assert.ok(list.find((a) => a.id === id).ackedAt, 'active 告警应被确认');
  }
  assert.ok(list.find((a) => a.id === a5.id).ackedAt === undefined || list.find((a) => a.id === a5.id).ackedAt === null, 'resolved 告警不确认');

  // 已确认不重复计数
  const again = await sendJson('POST', '/api/alerts/ack-all', {}, OPS_PLAIN);
  assert.equal(again.status, 200, again.text);
  assert.equal(again.data.acked, 0);

  // 记录 actor（oplog）
  const ops = readOperations({ limit: 20 });
  const ackOp = ops.find((o) => o.actor && /确认/.test(String(o.summary || '')));
  assert.ok(ackOp, `ack-all 应记录操作历史与 actor：${JSON.stringify(ops)}`);
  assert.equal(ackOp.actor.via, 'token:运维写');
  assert.equal(ackOp.status, 'ok');

  // ids 限定：只确认指定且 active 未确认的 ids；重复/不存在忽略
  const b1 = mk('ack-6');
  const b2 = mk('ack-7');
  const b3 = mk('ack-8');
  const beforeRaw = fs.readFileSync(ALERTS_FILE, 'utf8');
  const badIdsType = await sendJson('POST', '/api/alerts/ack-all', { ids: 'oops' }, OPS_PLAIN);
  assert.equal(badIdsType.status, 400, badIdsType.text);
  const badIdsItem = await sendJson('POST', '/api/alerts/ack-all', { ids: [123] }, OPS_PLAIN);
  assert.equal(badIdsItem.status, 400, badIdsItem.text);
  assert.equal(fs.readFileSync(ALERTS_FILE, 'utf8'), beforeRaw, '非法 ids 不得修改告警文件');

  const selective = await sendJson(
    'POST',
    '/api/alerts/ack-all',
    { ids: [b1.id, b3.id, b1.id, 'missing-id'] },
    OPS_PLAIN,
  );
  assert.equal(selective.status, 200, selective.text);
  assert.equal(selective.data.acked, 2);
  list = alerts.readAlerts();
  assert.ok(list.find((a) => a.id === b1.id).ackedAt);
  assert.ok(list.find((a) => a.id === b3.id).ackedAt);
  assert.ok(!list.find((a) => a.id === b2.id).ackedAt, '未列出的告警不得被确认');

  // 告警列表返回新字段
  const res = await getJson('/api/alerts?status=active', READ_PLAIN);
  assert.equal(res.status, 200, res.text);
  const listed = res.data.alerts.find((a) => a.id === b2.id);
  assert.ok(listed);
  assert.ok(Object.prototype.hasOwnProperty.call(listed, 'silenced'));
  assert.equal(listed.silenced, false);
  assert.equal(listed.remindCount, 0);
  assert.equal(listed.escalatedAt, null);
});

// ======================== F8：作用域 metrics ========================

test('F8 scopes：metrics 作用域仅可访问两条指标路由；read/ops/admin 与面板口令仍兼容；作用域表登记', async () => {
  assert.ok(scopesMod.SCOPES.includes('metrics'));
  assert.equal(scopesMod.resolveRequiredScope('GET', '/api/metrics'), 'metrics');
  assert.equal(scopesMod.resolveRequiredScope('GET', '/api/metrics/prometheus'), 'metrics');
  assert.equal(scopesMod.ROUTE_SCOPES['GET /api/metrics'], 'metrics');
  assert.equal(scopesMod.ROUTE_SCOPES['GET /api/metrics/prometheus'], 'metrics');

  // 层级特判
  assert.equal(scopesMod.hasScope(['metrics'], 'metrics'), true);
  assert.equal(scopesMod.hasScope(['metrics'], 'read'), false);
  assert.equal(scopesMod.hasScope(['metrics'], 'ops'), false);
  assert.equal(scopesMod.hasScope(['metrics'], 'admin'), false);
  assert.equal(scopesMod.hasScope(['read'], 'metrics'), true);
  assert.equal(scopesMod.hasScope(['ops'], 'metrics'), true);
  assert.equal(scopesMod.hasScope(['admin'], 'metrics'), true);
  assert.equal(scopesMod.hasScope(['read', 'metrics'], 'read'), true);
  assert.equal(scopesMod.hasScope(['metrics', 'read'], 'ops'), false);
  assert.equal(scopesMod.hasScope([], 'metrics'), false);
  assert.equal(scopesMod.hasScope(['bogus'], 'metrics'), false);

  // lib/config.js TOKEN_SCOPES 同步接受 metrics
  const merged = mergeConfig(defaultConfig(), {
    panel: {
      tokens: [makeTokenRecord('scope-metrics-token-0001', { id: 'mt1', scopes: ['metrics', 'bogus'] })],
    },
  });
  assert.deepEqual(merged.panel.tokens[0].scopes, ['metrics']);

  // 路由验证
  const cfg = baseConfig();
  writeCfg(cfg);
  const noToken = await http('/api/metrics');
  assert.equal(noToken.status, 401);
  const metricsJson = await http('/api/metrics', { headers: authHeaders(METRICS_PLAIN) });
  assert.equal(metricsJson.status, 200, metricsJson.text);
  assert.equal(metricsJson.data.ok, true);
  const metricsProm = await http('/api/metrics/prometheus', { headers: authHeaders(METRICS_PLAIN) });
  assert.equal(metricsProm.status, 200, metricsProm.text);
  assert.match(metricsProm.headers.get('content-type') || '', /text\/plain/);

  // metrics 令牌访问其它路由一律 403
  const deniedRoutes = [
    ['GET', '/api/summary', null],
    ['GET', '/api/alerts', null],
    ['GET', '/api/alerts/settings', null],
    ['PUT', '/api/alerts/settings', { renotifyMin: 1 }],
    ['POST', '/api/alerts/ack-all', {}],
    ['GET', '/api/config', null],
    ['POST', '/api/deploy', { appId: 'x' }],
  ];
  for (const [method, url, body] of deniedRoutes) {
    const r = body === null
      ? await http(url, { method, headers: authHeaders(METRICS_PLAIN) })
      : await sendJson(method, url, body, METRICS_PLAIN);
    assert.equal(r.status, 403, `${method} ${url} 应对 metrics 令牌返回 403，实际 ${r.status} ${r.text}`);
  }

  // Bearer 方式同样可用
  const bearer = await http('/api/metrics', {
    headers: { Authorization: `Bearer ${METRICS_PLAIN}` },
  });
  assert.equal(bearer.status, 200, bearer.text);

  // read / ops / admin / 面板口令仍可访问指标
  for (const token of [READ_PLAIN, OPS_PLAIN, ADMIN_PLAIN, CURRENT_TOKEN]) {
    const r = await http('/api/metrics', { headers: authHeaders(token) });
    assert.equal(r.status, 200, `令牌 ${token.slice(0, 12)} 应仍可访问指标，实际 ${r.status}`);
  }

  // 通过管理端点创建 metrics 作用域令牌（未配置口令时可直接创建）
  const openCfg = baseConfig();
  openCfg.panel.token = '';
  openCfg.panel.tokens = [];
  writeCfg(openCfg);
  const created = await sendJson(
    'POST',
    '/api/panel/tokens',
    { label: '抓取专用', scopes: ['metrics'] },
    '',
  );
  assert.equal(created.status, 200, created.text);
  assert.deepEqual(created.data.record.scopes, ['metrics']);
  const createdScrape = await http('/api/metrics', {
    headers: { Authorization: `Bearer ${created.data.token}` },
  });
  assert.equal(createdScrape.status, 200, createdScrape.text);
});

// ======================== F8：指标采集与 Prometheus 渲染 ========================

test('F8 metrics：alerts/scheduler/cert_expiry/deploy_total/uptime_24h/build_info 指标、转义与无凭据泄露、证书只读缓存不触网', async () => {
  const now = Date.now();
  const cfg = baseConfig();
  const weirdApp = 'weird"app\\x\nline';
  cfg.apps = [
    {
      id: 'app-ok',
      prefix: 'ok',
      name: 'OK',
      target: 'http://127.0.0.1:8000',
      group: '',
      luckyEnabled: false,
      esaEnabled: true,
      webAuth: false,
    },
    {
      id: 'app-bad',
      prefix: 'bad',
      name: 'BAD',
      target: 'http://127.0.0.1:8001',
      group: '',
      luckyEnabled: false,
      esaEnabled: false,
      webAuth: false,
    },
    {
      id: 'app-none',
      prefix: 'none',
      name: 'NONE',
      target: 'http://127.0.0.1:8002',
      group: '',
      luckyEnabled: false,
      esaEnabled: false,
      webAuth: false,
    },
    {
      id: weirdApp,
      prefix: 'w',
      name: 'Weird',
      target: 'http://127.0.0.1:8003',
      group: '',
      luckyEnabled: false,
      esaEnabled: false,
      webAuth: false,
    },
  ];
  writeCfg(cfg);
  const currentCfg = readConfig();

  // alerts.json：active 按 level+kind 计数，resolved 不计入；含特殊字符 kind 验证转义
  const weirdKind = 'k"1\\\n2';
  alerts.writeAlerts([
    {
      id: 'al-1',
      kind: 'app_failure',
      target: 'app-ok',
      level: 'critical',
      status: 'active',
      message: 'ALERT-MESSAGE-SECRET',
      title: 'ALERT-TITLE-SECRET',
      firstSeen: new Date(now - HOUR_MS).toISOString(),
      lastSeen: new Date(now - MIN_MS).toISOString(),
      lastNotifiedAt: null,
      ackedAt: null,
      resolvedAt: null,
    },
    {
      id: 'al-2',
      kind: 'app_failure',
      target: 'app-bad',
      level: 'warn',
      status: 'active',
      message: 'warn',
      title: 'warn',
      firstSeen: new Date(now - HOUR_MS).toISOString(),
      lastSeen: new Date(now - MIN_MS).toISOString(),
      lastNotifiedAt: null,
      ackedAt: null,
      resolvedAt: null,
    },
    {
      id: 'al-3',
      kind: 'app_failure',
      target: 'app-ok',
      level: 'critical',
      status: 'resolved',
      message: 'resolved',
      title: 'resolved',
      firstSeen: new Date(now - 2 * HOUR_MS).toISOString(),
      lastSeen: new Date(now - HOUR_MS).toISOString(),
      lastNotifiedAt: null,
      ackedAt: null,
      resolvedAt: new Date(now - HOUR_MS).toISOString(),
    },
    {
      id: 'al-4',
      kind: weirdKind,
      target: 'weird',
      level: 'warn',
      status: 'active',
      message: 'weird',
      title: 'weird',
      firstSeen: new Date(now - HOUR_MS).toISOString(),
      lastSeen: new Date(now - MIN_MS).toISOString(),
      lastNotifiedAt: null,
      ackedAt: null,
      resolvedAt: null,
    },
  ]);

  // scheduler-state.json
  const healthRunAt = new Date(now - 60 * 1000).toISOString();
  const auditRunAt = new Date(now - 120 * 1000).toISOString();
  const certRunAt = new Date(now - 180 * 1000).toISOString();
  const backupRunAt = new Date(now - 240 * 1000).toISOString();
  fs.writeFileSync(
    scheduler.STATE_FILE,
    JSON.stringify(
      {
        tasks: {
          health: { lastRunAt: healthRunAt, lastStatus: 'ok' },
          audit: { lastRunAt: auditRunAt, lastStatus: 'error' },
          cert: { lastRunAt: certRunAt, lastStatus: 'skipped' },
          backup: { lastRunAt: backupRunAt, lastStatus: 'partial' },
          unknownTask: { lastRunAt: healthRunAt, lastStatus: 'ok' },
        },
      },
      null,
      2,
    ),
    'utf8',
  );

  // 健康历史：24h 窗口内可用率；超 24h 旧样本排除；无样本应用不输出
  fs.writeFileSync(
    health.HEALTH_HISTORY_FILE,
    JSON.stringify({
      series: {
        'app-ok:cdn': [
          { t: now - DAY_MS - HOUR_MS, status: 200, latency: 5, ok: true },
          { t: now - 3 * HOUR_MS, status: 200, latency: 10, ok: true },
          { t: now - 2 * HOUR_MS, status: 200, latency: 12, ok: true },
          { t: now - HOUR_MS, status: 503, latency: 30, ok: false },
        ],
        'app-bad:cdn': [{ t: now - HOUR_MS, status: 503, latency: 20, ok: false }],
        [`${weirdApp}:cdn`]: [{ t: now - HOUR_MS, status: 200, latency: 1, ok: true }],
      },
    }),
    'utf8',
  );

  // 证书缓存：通过 getCachedCertStatus 预热（只读缓存不触网）
  const notAfterIso = new Date(now + 20 * DAY_MS).toISOString();
  state.esaCerts = [
    {
      id: 'cert-1',
      commonName: '*.cdn.alanmaster.top',
      sans: ['*.cdn.alanmaster.top'],
      notAfter: notAfterIso,
    },
  ];
  await certs.getCachedCertStatus(currentCfg);
  assert.ok(state.esaCertCalls >= 1);
  state.esaCertCalls = 0;

  // oplog：action=deploy 按 status 计数
  appendOperation({ action: 'deploy', status: 'ok', summary: 'D1', time: healthRunAt });
  appendOperation({ action: 'deploy', status: 'ok', summary: 'D2', time: healthRunAt });
  appendOperation({ action: 'deploy', status: 'failed', summary: 'D3', time: healthRunAt });
  appendOperation({ action: 'deploy', status: 'partial', summary: 'D4', time: healthRunAt });
  appendOperation({ action: 'config_save', status: 'ok', summary: 'C1', time: healthRunAt });

  const jsonRes = await http('/api/metrics', { headers: authHeaders(METRICS_PLAIN) });
  assert.equal(jsonRes.status, 200, jsonRes.text);
  const m = jsonRes.data.metrics;
  assert.equal(state.esaCertCalls, 0, '读取指标不得触发证书网络请求');

  assert.equal(
    m.alertsActive.find((i) => i.level === 'critical' && i.kind === 'app_failure').value,
    1,
  );
  assert.equal(
    m.alertsActive.find((i) => i.level === 'warn' && i.kind === 'app_failure').value,
    1,
  );
  assert.equal(m.alertsActive.find((i) => i.kind === weirdKind).value, 1);
  assert.equal(m.alertsActive.some((i) => i.kind === 'app_failure' && i.level === 'critical' && i.value === 2), false);

  const healthTs = m.schedulerLastRunTimestamp.find((i) => i.task === 'health');
  assert.ok(healthTs);
  assert.equal(healthTs.value, Math.floor(Date.parse(healthRunAt) / 1000));
  const backupTs = m.schedulerLastRunTimestamp.find((i) => i.task === 'backup');
  assert.ok(backupTs, `应输出 backup last_run_timestamp：${JSON.stringify(m.schedulerLastRunTimestamp)}`);
  assert.equal(backupTs.value, Math.floor(Date.parse(backupRunAt) / 1000));
  assert.equal(m.schedulerLastRunTimestamp.some((i) => i.task === 'unknownTask'), false);
  assert.equal(m.schedulerLastStatus.find((i) => i.task === 'health' && i.status === 'ok').value, 1);
  assert.equal(m.schedulerLastStatus.find((i) => i.task === 'audit' && i.status === 'error').value, 1);
  assert.equal(m.schedulerLastStatus.find((i) => i.task === 'cert' && i.status === 'skipped').value, 1);
  assert.equal(m.schedulerLastStatus.find((i) => i.task === 'backup' && i.status === 'partial').value, 1);
  assert.equal(m.schedulerLastStatus.some((i) => i.task === 'unknownTask'), false);

  const expiry = m.certExpiryTimestamp.find((i) => i.kind === 'esa-cdn');
  assert.ok(expiry, `应包含证书到期时间指标：${JSON.stringify(m.certExpiryTimestamp)}`);
  assert.equal(expiry.value, Math.floor(Date.parse(notAfterIso) / 1000));
  assert.equal(expiry.domain, 'ok.cdn.alanmaster.top');

  assert.equal(m.deployTotal.find((i) => i.status === 'ok').value, 2);
  assert.equal(m.deployTotal.find((i) => i.status === 'failed').value, 1);
  assert.equal(m.deployTotal.find((i) => i.status === 'partial').value, 1);
  assert.equal(m.deployTotal.length, 3);

  assert.equal(m.appUptimeRatio24h.find((i) => i.app === 'app-ok').value, 0.6667);
  assert.equal(m.appUptimeRatio24h.find((i) => i.app === 'app-bad').value, 0);
  assert.equal(m.appUptimeRatio24h.find((i) => i.app === 'app-none'), undefined);
  assert.equal(m.appUptimeRatio24h.find((i) => i.app === weirdApp).value, 1);
  assert.equal(m.buildInfo.version, pkg.version);

  const promRes = await http('/api/metrics/prometheus', { headers: authHeaders(METRICS_PLAIN) });
  assert.equal(promRes.status, 200, promRes.text);
  const prom = promRes.text;
  const esc = metricsApi.escapeLabelValue;

  for (const [name, type] of [
    ['edgelink_alerts_active', 'gauge'],
    ['edgelink_scheduler_last_run_timestamp', 'gauge'],
    ['edgelink_scheduler_last_status', 'gauge'],
    ['edgelink_cert_expiry_timestamp', 'gauge'],
    ['edgelink_deploy_total', 'counter'],
    ['edgelink_app_uptime_ratio_24h', 'gauge'],
    ['edgelink_build_info', 'gauge'],
  ]) {
    assert.ok(prom.includes(`# HELP ${name} `), `应包含 ${name} 的 HELP`);
    assert.ok(prom.includes(`# TYPE ${name} ${type}`), `应包含 ${name} 的 TYPE ${type}`);
  }
  assert.ok(prom.includes('edgelink_alerts_active{level="critical",kind="app_failure"} 1'));
  assert.ok(prom.includes('edgelink_alerts_active{level="warn",kind="app_failure"} 1'));
  const weirdLine = `edgelink_alerts_active{level="warn",kind="${esc(weirdKind)}"} 1`;
  assert.ok(prom.includes(weirdLine), '告警标签应正确转义');
  assert.equal(
    prom.split('\n').find((line) => line.startsWith('edgelink_alerts_active{level="warn",kind="k\\"')),
    weirdLine,
    '含换行的标签值必须保持在同一行',
  );
  assert.ok(
    prom.includes(
      `edgelink_scheduler_last_run_timestamp{task="health"} ${Math.floor(Date.parse(healthRunAt) / 1000)}`,
    ),
  );
  assert.ok(
    prom.includes(
      `edgelink_scheduler_last_run_timestamp{task="backup"} ${Math.floor(Date.parse(backupRunAt) / 1000)}`,
    ),
  );
  assert.ok(prom.includes('edgelink_scheduler_last_status{task="health",status="ok"} 1'));
  assert.ok(prom.includes('edgelink_scheduler_last_status{task="audit",status="error"} 1'));
  assert.ok(prom.includes('edgelink_scheduler_last_status{task="cert",status="skipped"} 1'));
  assert.ok(prom.includes('edgelink_scheduler_last_status{task="backup",status="partial"} 1'));
  assert.ok(
    prom.includes(
      `edgelink_cert_expiry_timestamp{kind="esa-cdn",domain="ok.cdn.alanmaster.top"} ${Math.floor(Date.parse(notAfterIso) / 1000)}`,
    ),
  );
  assert.ok(prom.includes('edgelink_deploy_total{status="ok"} 2'));
  assert.ok(prom.includes('edgelink_deploy_total{status="failed"} 1'));
  assert.ok(prom.includes('edgelink_deploy_total{status="partial"} 1'));
  assert.ok(prom.includes('edgelink_app_uptime_ratio_24h{app="app-ok"} 0.6667'));
  assert.ok(prom.includes('edgelink_app_uptime_ratio_24h{app="app-bad"} 0'));
  assert.ok(!prom.includes('app="app-none"'));
  assert.ok(prom.includes(`edgelink_app_uptime_ratio_24h{app="${esc(weirdApp)}"} 1`));
  assert.ok(prom.includes(`edgelink_build_info{version="${esc(pkg.version)}"} 1`));

  // 不泄露凭据、URL、告警正文；缓存文件同样不含
  const allOutput = `${jsonRes.text}\n${prom}`;
  for (const secret of [
    'AKID-LEAK-SENTINEL',
    'AKSECRET-LEAK-SENTINEL',
    'OPEN-TOKEN-LEAK-SENTINEL',
    'LUCKY-PASSWORD-LEAK-SENTINEL',
    'ALERT-MESSAGE-SECRET',
    'ALERT-TITLE-SECRET',
    'http://127.0.0.1:8000',
  ]) {
    assert.ok(!allOutput.includes(secret), `指标输出不得包含 ${secret}`);
  }
  assert.ok(!/target=|url=/.test(prom), '不得输出 target/URL 标签');
  const cacheRaw = fs.readFileSync(metricsApi.METRICS_CACHE_FILE, 'utf8');
  assert.equal(JSON.parse(cacheRaw).version, metricsApi.CACHE_VERSION);
  assert.ok(!cacheRaw.includes('AKSECRET-LEAK-SENTINEL'));
  assert.ok(!cacheRaw.includes('ALERT-MESSAGE-SECRET'));

  // 清空证书缓存并删除 metrics 缓存后再次抓取：不得触发证书网络请求，到期指标为空
  certs._resetCertsCache();
  fs.rmSync(metricsApi.METRICS_CACHE_FILE, { force: true });
  if (typeof metricsApi._resetMetricsInFlightForTests === 'function') {
    metricsApi._resetMetricsInFlightForTests();
  }
  const second = await http('/api/metrics', { headers: authHeaders(METRICS_PLAIN) });
  assert.equal(second.status, 200, second.text);
  assert.equal(state.esaCertCalls, 0, '缓存未命中时也不得触发证书网络请求');
  assert.deepEqual(second.data.metrics.certExpiryTimestamp, []);
});

test('F8 metrics：旧缓存版本失效重建、normalizeMetrics 兼容旧结构、数据文件缺失/损坏降级、空数据仅 build_info', async () => {
  const cfg = defaultConfig();
  cfg.apps = [];
  writeCfg(cfg);

  // 直接调用 normalizeMetrics：旧结构缺新字段应补默认值
  const normalized = metricsApi.normalizeMetrics({
    appUp: [{ app: 'old', prefix: 'o', value: 1 }],
    probeLatencyMs: [],
    certDaysLeft: [],
    auditIssues: [],
    lastDeploySuccessTimestamp: null,
    healthLastCheckTimestamp: null,
  });
  assert.deepEqual(normalized.appUp, [{ app: 'old', prefix: 'o', value: 1 }]);
  assert.deepEqual(normalized.alertsActive, []);
  assert.deepEqual(normalized.schedulerLastRunTimestamp, []);
  assert.deepEqual(normalized.schedulerLastStatus, []);
  assert.deepEqual(normalized.certExpiryTimestamp, []);
  assert.deepEqual(normalized.deployTotal, []);
  assert.deepEqual(normalized.appUptimeRatio24h, []);
  assert.equal(normalized.buildInfo, null);

  // 旧版本（version 1）新鲜缓存应视为失效并重建
  fs.writeFileSync(
    metricsApi.METRICS_CACHE_FILE,
    JSON.stringify({
      version: 1,
      generatedAt: '2020-01-01T00:00:00.000Z',
      collectedAt: Date.now(),
      metrics: { appUp: [{ app: 'stale-app', prefix: 'stale', value: 1 }] },
    }),
    'utf8',
  );
  const rebuilt = await http('/api/metrics', { headers: authHeaders(METRICS_PLAIN) });
  assert.equal(rebuilt.status, 200, rebuilt.text);
  assert.notEqual(rebuilt.data.generatedAt, '2020-01-01T00:00:00.000Z');
  assert.equal(rebuilt.data.metrics.appUp.some((i) => i.app === 'stale-app'), false, '旧版本缓存应失效重建');
  assert.equal(rebuilt.data.metrics.buildInfo.version, pkg.version);
  assert.equal(JSON.parse(fs.readFileSync(metricsApi.METRICS_CACHE_FILE, 'utf8')).version, metricsApi.CACHE_VERSION);

  // 空数据（仅 build_info）
  const emptyProm = await http('/api/metrics/prometheus', { headers: authHeaders(METRICS_PLAIN) });
  assert.equal(emptyProm.status, 200);
  const emptySamples = emptyProm.text.split('\n').filter((line) => line && !line.startsWith('#'));
  assert.deepEqual(emptySamples, [`edgelink_build_info{version="${pkg.version}"} 1`]);

  // 数据文件缺失/损坏不 500：alerts/scheduler/health/operations 全部坏文件
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    fs.writeFileSync(ALERTS_FILE, '{broken', 'utf8');
    fs.writeFileSync(scheduler.STATE_FILE, '{broken', 'utf8');
    fs.writeFileSync(health.HEALTH_HISTORY_FILE, '{broken', 'utf8');
    fs.writeFileSync(OPS_FILE, 'not-json\n{"action":"deploy","status":"ok"}\n', 'utf8');
    fs.rmSync(metricsApi.METRICS_CACHE_FILE, { force: true });
    if (typeof metricsApi._resetMetricsInFlightForTests === 'function') {
      metricsApi._resetMetricsInFlightForTests();
    }
    const res = await http('/api/metrics', { headers: authHeaders(METRICS_PLAIN) });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.data.ok, true);
    assert.deepEqual(res.data.metrics.alertsActive, []);
    assert.deepEqual(res.data.metrics.schedulerLastRunTimestamp, []);
    assert.deepEqual(res.data.metrics.schedulerLastStatus, []);
    assert.deepEqual(res.data.metrics.deployTotal, [{ status: 'ok', value: 1 }]);
    assert.equal(res.data.metrics.buildInfo.version, pkg.version);
  } finally {
    console.warn = origWarn;
  }

  // 文件全部缺失：仍返回 200 与 build_info，不抛错
  clearAlertsFile();
  for (const file of [scheduler.STATE_FILE, health.HEALTH_HISTORY_FILE, OPS_FILE, metricsApi.METRICS_CACHE_FILE]) {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // 忽略
    }
  }
  if (typeof metricsApi._resetMetricsInFlightForTests === 'function') {
    metricsApi._resetMetricsInFlightForTests();
  }
  const missing = await http('/api/metrics', { headers: authHeaders(METRICS_PLAIN) });
  assert.equal(missing.status, 200, missing.text);
  assert.deepEqual(missing.data.metrics.alertsActive, []);
  assert.deepEqual(missing.data.metrics.deployTotal, []);
  assert.deepEqual(missing.data.metrics.appUptimeRatio24h, []);
  assert.equal(missing.data.metrics.buildInfo.version, pkg.version);
});

// ======================== F8：README 文档同步 ========================

test('F8 README：指标族与标签说明同步，包含 metrics 只读令牌抓取示例', () => {
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8').replace(/\r\n/g, '\n');
  for (const name of [
    'edgelink_alerts_active',
    'edgelink_scheduler_last_run_timestamp',
    'edgelink_scheduler_last_status',
    'edgelink_cert_expiry_timestamp',
    'edgelink_deploy_total',
    'edgelink_app_uptime_ratio_24h',
    'edgelink_build_info',
  ]) {
    assert.ok(readme.includes(name), `README 指标段应列出 ${name}`);
  }
  assert.match(readme, /\{level,kind\}|\{level, kind\}|level.*kind/i);
  assert.match(readme, /\{task\}|\{task,status\}|\{task, status\}/i);
  assert.match(readme, /metrics/i);
  assert.match(readme, /POST\s+\/api\/panel\/tokens/);
  assert.match(readme, /"scopes"\s*:\s*\["metrics"\]/);
  assert.match(readme, /Authorization:\s*Bearer/i);
  assert.match(readme, /\/api\/metrics\/prometheus/);
});
