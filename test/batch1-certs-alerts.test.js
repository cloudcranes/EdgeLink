// feature-ops-1 + feature-ux-2 证书到期监控与健康阈值告警（后端离线回归）。
// 覆盖：config 默认值与合并、alerts 存储/同步/确认、certs 纯函数/采集/缓存/巡检告警、
//       /api/alerts 与 /api/certs/* 路由、/api/summary 新字段、过期证书预检、scheduler 连续失败阈值。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；
// global.fetch 区分测试服务器自身、通知 webhook、探测域名与 Lucky API。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-batch1-certs-'));
const CFG = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

// 配置 API 路由（照抄 test/p2-core-routes.test.js 顶部常量写法）
const CONFIG_API = '/api/config';

const state = {
  esaCerts: [],
  esaCertsError: '',
  esaListCertCalls: 0,
  rules: [],
  tasks: [],
  ssl: [],
  rulePosts: [],
  rulePuts: [],
  hookCalls: [],
  fetchCalls: [],
  probeStatus: {},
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
    return { body: { records: state.esaRecords || [] } };
  }
  async listCertificates() {
    state.esaListCertCalls += 1;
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
const alerts = require('../lib/alerts');
const certs = require('../lib/certs');
const notify = require('../lib/notify');
const scheduler = require('../lib/scheduler');
const health = require('../lib/health');
const { _resetAuthRateLimit } = require('../middleware/auth');

const { ALERTS_FILE, syncAlert, ackAlert, readAlerts, writeAlerts, listAlerts, activeAlertCount } = alerts;
const { _resetCertsCache } = certs;

const DAY = 86400000;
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

  if (u.hostname === '203.0.113.10') {
    state.hookCalls.push({ url: String(url), method, body });
    return jsonResponse(200, {});
  }
  if (u.hostname === 'cloudflare-dns.com') {
    return jsonResponse(200, {
      Status: 0,
      Answer: [{ name: u.searchParams.get('name') || '', type: 1, data: '203.0.113.20' }],
    });
  }
  if (Object.prototype.hasOwnProperty.call(state.probeStatus, u.hostname)) {
    const value = state.probeStatus[u.hostname];
    if (value === 'error') {
      const err = new Error('fetch failed');
      err.cause = { code: 'ECONNREFUSED' };
      throw err;
    }
    return { status: value, ok: value >= 200 && value < 300, text: async () => '', json: async () => ({}) };
  }

  const api = u.pathname.includes('/api') ? u.pathname.slice(u.pathname.indexOf('/api')) : u.pathname;
  let payload = { ret: 0 };
  if (api === '/api/login') {
    payload = { ret: 0, token: 'lucky-fresh-token' };
  } else if (api === '/api/info') {
    payload = { ret: 0 };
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
  }
  return jsonResponse(200, payload);
}

function baseConfig() {
  const cfg = configMod.defaultConfig();
  cfg.lucky.baseUrl = 'http://192.168.1.107:16601';
  cfg.lucky.pathPrefix = '/master';
  cfg.lucky.openToken = 'op-token';
  cfg.esa.accessKeyId = 'ak';
  cfg.esa.accessKeySecret = 'sk';
  cfg.esa.siteId = 123;
  cfg.esa.rootDomain = 'alanmaster.top';
  return cfg;
}

function writeCfg(cfg) {
  fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2), 'utf8');
}

function readCfgFile() {
  return JSON.parse(fs.readFileSync(CFG, 'utf8'));
}

function hookConfig(events = ['app_down', 'app_up', 'cert_expiring']) {
  return {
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
        events,
        enabled: true,
      },
    ],
  };
}

function mkEsaCert(notAfter, sans = ['*.cdn.alanmaster.top'], commonName = '*.cdn.alanmaster.top') {
  return { id: 'cert-1', name: 'esa cert', commonName, sans, notAfter };
}

function mkLuckySslCert(notAfter, opts = {}) {
  return {
    Key: 'ssl-1',
    Remark: opts.remark || '',
    ExtParams: opts.ext || '',
    CertsInfo: opts.info || `@{NotAfterTime=${notAfter}}`,
    NotAfterTime: notAfter,
  };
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
  scheduler._resetForTests();
  clearLiveChecks();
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
    // 清理失败忽略
  }
});

beforeEach(() => {
  scheduler._resetForTests();
  health.clearLiveCheckState();
  notify.clearNotificationState();
  _resetCertsCache();
  clearAlertsFile();
  state.esaCerts = [];
  state.esaCertsError = '';
  state.esaListCertCalls = 0;
  state.esaRecords = [];
  state.rules = [];
  state.tasks = [];
  state.ssl = [];
  state.rulePosts = [];
  state.rulePuts = [];
  state.hookCalls = [];
  state.fetchCalls = [];
  state.probeStatus = {};
  writeCfg(baseConfig());
});

afterEach(() => {
  clearLiveChecks();
});

// ======================== 1. config ========================

test('config：默认 certs/alerts 与合并数值兜底、范围收敛、布尔化和 criticalDays<=warnDays', () => {
  const def = configMod.defaultConfig();
  assert.deepEqual(def.certs, { warnDays: 30, criticalDays: 7 });
  assert.deepEqual(def.alerts, {
    enabled: true,
    failThreshold: 2,
    maintenanceWindows: [],
    renotifyMin: 0,
    maxReminders: 3,
    escalateAfterMin: 0,
  });

  const merged = configMod.mergeConfig(def, {
    certs: { warnDays: '15', criticalDays: 20 },
    alerts: { enabled: 'true', failThreshold: 99 },
  });
  assert.equal(merged.certs.warnDays, 15);
  assert.equal(merged.certs.criticalDays, 15, 'criticalDays > warnDays 时应收敛为 warnDays');
  assert.equal(merged.alerts.enabled, false, 'enabled 严格布尔化：非 true 一律 false');
  assert.equal(merged.alerts.failThreshold, 20);

  const bounds = configMod.mergeConfig(def, {
    certs: { warnDays: 999, criticalDays: -3 },
    alerts: { failThreshold: 0 },
  });
  assert.equal(bounds.certs.warnDays, 365);
  assert.equal(bounds.certs.criticalDays, 1);
  assert.equal(bounds.alerts.failThreshold, 1);

  const fallback = configMod.mergeConfig(def, {
    certs: { warnDays: ' ', criticalDays: 'abc' },
    alerts: { failThreshold: '' },
  });
  assert.deepEqual(fallback.certs, { warnDays: 30, criticalDays: 7 });
  assert.equal(fallback.alerts.failThreshold, 2);

  const kept = configMod.mergeConfig(merged, { certs: { warnDays: 40 } });
  assert.equal(kept.alerts.failThreshold, 20);
  assert.equal(kept.certs.criticalDays, 15);
});

// ======================== 2. certs 纯函数 ========================

test('daysLeftOf：秒/毫秒/ISO 字符串/非法值/过期负数', () => {
  const now = Date.UTC(2026, 5, 1, 0, 0, 0);
  assert.equal(certs.daysLeftOf((now + 10 * DAY) / 1000, now), 10, '秒级时间戳');
  assert.equal(certs.daysLeftOf(now + 5 * DAY, now), 5, '毫秒级时间戳');
  assert.equal(certs.daysLeftOf(new Date(now + 3 * DAY).toISOString(), now), 3, 'ISO 字符串');
  assert.equal(certs.daysLeftOf(now - 2 * DAY, now), -2, '已过期返回负数');
  assert.equal(certs.daysLeftOf(now + 0.5 * DAY, now), 1, '不足一天向上取整');
  assert.equal(certs.daysLeftOf('not-a-date', now), null);
  assert.equal(certs.daysLeftOf(null, now), null);
  assert.equal(certs.daysLeftOf(NaN, now), null);
  assert.equal(certs.daysLeftOf(undefined, now), null);
});

test('matchEsaCert：SAN 精确通配匹配、commonName 匹配、多证书取最晚到期', () => {
  const now = Date.UTC(2026, 5, 1, 0, 0, 0);
  const target = '*.cdn.alanmaster.top';
  const certsList = [
    mkEsaCert(new Date(now + 20 * DAY).toISOString(), ['*.cdn.alanmaster.top'], ''),
    mkEsaCert(new Date(now + 45 * DAY).toISOString(), ['other.example.com'], '*.cdn.alanmaster.top'),
    mkEsaCert(new Date(now + 90 * DAY).toISOString(), ['unrelated.example.com'], 'unrelated.example.com'),
  ];
  const r = certs.matchEsaCert(certsList, target, now);
  assert.equal(r.matched, true);
  assert.equal(r.daysLeft, 45);
  assert.equal(r.notAfter, certsList[1].notAfter);

  const none = certs.matchEsaCert(certsList, '*.nas.alanmaster.top', now);
  assert.deepEqual(none, { matched: false, notAfter: null, daysLeft: null });

  const invalid = certs.matchEsaCert([mkEsaCert('bad-date', ['*.cdn.alanmaster.top'])], target, now);
  assert.equal(invalid.matched, true);
  assert.equal(invalid.daysLeft, null);
});

test('matchLuckyCert：SAN 与 Remark 双匹配、多证书取最晚到期、无效 notAfter 仍算 matched', () => {
  const now = Date.UTC(2026, 5, 1, 0, 0, 0);
  const target = '*.nas.alanmaster.top';
  const list = [
    // SAN 来自 ExtParams.SubDomainList，较近到期
    {
      Key: 'k1',
      Remark: '',
      ExtParams: { SubDomainList: ['*.nas.alanmaster.top'] },
      CertsInfo: { SAN: '', NotAfterTime: new Date(now + 10 * DAY).toISOString() },
    },
    // SAN 来自 CertsInfo.SAN，较远到期
    {
      Key: 'k2',
      Remark: '',
      ExtParams: '',
      CertsInfo: { SAN: '*.nas.alanmaster.top', NotAfterTime: new Date(now + 35 * DAY).toISOString() },
    },
    // Remark 兜底匹配
    {
      Key: 'k3',
      Remark: '*.nas.alanmaster.top',
      ExtParams: { acmeDomains: [] },
      CertsInfo: { NotAfterTime: new Date(now + 60 * DAY).toISOString() },
    },
  ];
  const r = certs.matchLuckyCert(list, target, now);
  assert.equal(r.matched, true);
  assert.equal(r.daysLeft, 60);
  assert.equal(r.notAfter, list[2].CertsInfo.NotAfterTime);

  const invalid = certs.matchLuckyCert(
    [{ Key: 'bad', Remark: '*.nas.alanmaster.top', ExtParams: '', CertsInfo: 'NotAfterTime=bad' }],
    target,
    now,
  );
  assert.equal(invalid.matched, true);
  assert.equal(invalid.daysLeft, null);

  assert.equal(certs.matchLuckyCert([], target, now).matched, false);
});

test('computeSummaryFromLists：unknown/ok/warn/critical 边界与 worstDaysLeft 取最小值', () => {
  const now = Date.UTC(2026, 5, 1, 0, 0, 0);
  const cfg = { esa: { rootDomain: 'alanmaster.top' }, certs: { warnDays: 30, criticalDays: 7 } };
  const esaAt = (days) => [mkEsaCert(new Date(now + days * DAY).toISOString())];
  const luckyAt = (days) => [
    { Key: 's', Remark: '*.nas.alanmaster.top', ExtParams: '', CertsInfo: { NotAfterTime: new Date(now + days * DAY).toISOString() } },
  ];

  assert.deepEqual(certs.computeSummaryFromLists(null, null, cfg, now), {
    worstDaysLeft: null,
    level: 'unknown',
    esaCdnDaysLeft: null,
    luckyNasDaysLeft: null,
  });
  assert.equal(certs.computeSummaryFromLists([], [], cfg, now).level, 'unknown');

  const ok = certs.computeSummaryFromLists(esaAt(31), luckyAt(60), cfg, now);
  assert.equal(ok.worstDaysLeft, 31);
  assert.equal(ok.level, 'ok');

  const warnEdge = certs.computeSummaryFromLists(esaAt(30), null, cfg, now);
  assert.equal(warnEdge.esaCdnDaysLeft, 30);
  assert.equal(warnEdge.luckyNasDaysLeft, null);
  assert.equal(warnEdge.level, 'warn', '恰好等于 warnDays 归为 warn');

  const criticalEdge = certs.computeSummaryFromLists(esaAt(40), luckyAt(7), cfg, now);
  assert.equal(criticalEdge.worstDaysLeft, 7);
  assert.equal(criticalEdge.level, 'critical', '恰好等于 criticalDays 归为 critical');

  const expired = certs.computeSummaryFromLists(esaAt(-1), luckyAt(100), cfg, now);
  assert.equal(expired.worstDaysLeft, -1);
  assert.equal(expired.level, 'critical');
});

// ======================== 3. alerts 存储 ========================

test('alerts：syncAlert 新建/同级 unchanged/升级 escalated/恢复 recovered/再激活 created', () => {
  const t1 = Date.UTC(2026, 0, 1);
  const t2 = t1 + 3600000;
  const t3 = t2 + 3600000;
  const t4 = t3 + 3600000;
  const t5 = t4 + 3600000;
  const iso = (t) => new Date(t).toISOString();

  const created = syncAlert(
    { kind: 'cert_expiry', target: 'esa-cdn:*.cdn.alanmaster.top', level: 'warn', message: 'm1', title: 't1' },
    { now: t1 },
  );
  assert.equal(created.action, 'created');
  assert.equal(created.alert.status, 'active');
  assert.equal(created.alert.level, 'warn');
  assert.equal(created.alert.firstSeen, iso(t1));
  assert.equal(created.alert.lastSeen, iso(t1));
  assert.equal(created.alert.lastNotifiedAt, null);
  assert.equal(created.alert.ackedAt, null);
  assert.equal(created.alert.resolvedAt, null);
  assert.ok(created.alert.id);
  const firstId = created.alert.id;
  assert.equal(fs.existsSync(ALERTS_FILE), true);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(ALERTS_FILE, 'utf8'))), ['alerts']);

  const same = syncAlert(
    { kind: 'cert_expiry', target: 'esa-cdn:*.cdn.alanmaster.top', level: 'warn', message: 'm1', title: 't1' },
    { now: t1 },
  );
  assert.equal(same.action, 'unchanged');
  assert.equal(same.alert.id, firstId);

  const changed = syncAlert(
    { kind: 'cert_expiry', target: 'esa-cdn:*.cdn.alanmaster.top', level: 'warn', message: 'm2', title: 't2' },
    { now: t2 },
  );
  assert.equal(changed.action, 'unchanged');
  assert.equal(changed.alert.message, 'm2');
  assert.equal(changed.alert.lastSeen, iso(t2));

  const escalated = syncAlert(
    { kind: 'cert_expiry', target: 'esa-cdn:*.cdn.alanmaster.top', level: 'critical', message: 'm3', title: 't3' },
    { now: t3 },
  );
  assert.equal(escalated.action, 'escalated');
  assert.equal(escalated.alert.level, 'critical');
  assert.equal(escalated.alert.message, 'm3');
  assert.equal(escalated.alert.lastSeen, iso(t3));
  assert.equal(escalated.alert.id, firstId);

  const recovered = syncAlert(
    { kind: 'cert_expiry', target: 'esa-cdn:*.cdn.alanmaster.top', level: null, message: '', title: 't' },
    { now: t4 },
  );
  assert.equal(recovered.action, 'recovered');
  assert.equal(recovered.alert.status, 'resolved');
  assert.equal(recovered.alert.resolvedAt, iso(t4));
  assert.equal(activeAlertCount(), 0);

  const none = syncAlert(
    { kind: 'cert_expiry', target: 'esa-cdn:*.cdn.alanmaster.top', level: null, message: '', title: 't' },
    { now: t4 },
  );
  assert.equal(none.action, 'none');

  const reactivated = syncAlert(
    { kind: 'cert_expiry', target: 'esa-cdn:*.cdn.alanmaster.top', level: 'warn', message: 'm5', title: 't5' },
    { now: t5 },
  );
  assert.equal(reactivated.action, 'created');
  assert.equal(reactivated.alert.id, firstId, '再激活复用同一条记录');
  assert.equal(reactivated.alert.status, 'active');
  assert.equal(reactivated.alert.firstSeen, iso(t5));
  assert.equal(reactivated.alert.lastSeen, iso(t5));
  assert.equal(reactivated.alert.resolvedAt, null);
  assert.equal(reactivated.alert.level, 'warn');
  assert.equal(reactivated.alert.message, 'm5');
  assert.equal(readAlerts().length, 1);
});

test('alerts：ackAlert、listAlerts 排序/过滤、activeAlertCount、坏文件备份', () => {
  const t1 = Date.UTC(2026, 0, 1);
  const t2 = t1 + 1000;
  const t3 = t2 + 1000;
  syncAlert({ kind: 'k', target: 'resolved-old', level: 'warn', message: 'old', title: 'old' }, { now: t1 });
  syncAlert({ kind: 'k', target: 'resolved-old', level: null, message: '', title: '' }, { now: t1 + 500 });
  syncAlert({ kind: 'k', target: 'resolved-new', level: 'warn', message: 'new', title: 'new' }, { now: t2 });
  syncAlert({ kind: 'k', target: 'resolved-new', level: null, message: '', title: '' }, { now: t2 + 500 });
  const activeOld = syncAlert({ kind: 'k', target: 'active-old', level: 'warn', message: 'a', title: 'a' }, { now: t1 });
  const activeNew = syncAlert({ kind: 'k', target: 'active-new', level: 'warn', message: 'b', title: 'b' }, { now: t3 });

  assert.equal(activeAlertCount(), 2);
  const all = listAlerts();
  assert.equal(all.length, 4);
  assert.equal(all[0].status, 'active');
  assert.equal(all[1].status, 'active');
  assert.equal(all[0].target, 'active-new', 'active 内按 lastSeen 倒序');
  assert.equal(all[1].target, 'active-old');
  assert.equal(all[2].target, 'resolved-new', 'resolved 内按 lastSeen 倒序');
  assert.equal(all[3].target, 'resolved-old');

  const onlyActive = listAlerts({ status: 'active' });
  assert.equal(onlyActive.length, 2);
  assert.ok(onlyActive.every((a) => a.status === 'active'));
  const onlyResolved = listAlerts({ status: 'resolved' });
  assert.equal(onlyResolved.length, 2);
  assert.ok(onlyResolved.every((a) => a.status === 'resolved'));

  const acked = ackAlert(activeOld.alert.id);
  assert.ok(acked.ackedAt);
  assert.equal(JSON.parse(fs.readFileSync(ALERTS_FILE, 'utf8')).alerts.find((a) => a.id === activeOld.alert.id).ackedAt, acked.ackedAt);
  assert.throws(() => ackAlert('no-such-id'), /找不到告警/);

  // 坏 JSON：备份 .corrupt-*、不抛错、返回 []
  fs.writeFileSync(ALERTS_FILE, '{ broken json', 'utf8');
  const origWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    assert.deepEqual(readAlerts(), []);
  } finally {
    console.warn = origWarn;
  }
  const backups = fs.readdirSync(tmpDir).filter((n) => n.startsWith('alerts.json.corrupt-'));
  assert.ok(backups.length >= 1, '应生成 alerts.json.corrupt-* 备份');
  assert.equal(fs.readFileSync(path.join(tmpDir, backups[0]), 'utf8'), '{ broken json');
  assert.ok(warnings.length > 0, '坏文件应 console.warn');

  writeAlerts([{ id: 'x', kind: 'k', target: 't', level: 'warn', status: 'active', message: '', title: '', firstSeen: '', lastSeen: '', lastNotifiedAt: null, ackedAt: null, resolvedAt: null }]);
  assert.equal(readAlerts()[0].id, 'x');
  void activeNew;
});

// ======================== 4. certs 采集/缓存/巡检 ========================

test('collectCertStatus：ESA/Lucky 采集、未配置不报错、ESA 抛错 ok:false 且不抛出', async () => {
  const now = Date.UTC(2026, 5, 1, 0, 0, 0);
  const cfg = baseConfig();
  state.esaCerts = [mkEsaCert(new Date(now + 12 * DAY).toISOString())];
  state.ssl = [mkLuckySslCert(new Date(now + 40 * DAY).toISOString(), { remark: '*.nas.alanmaster.top' })];

  const r = await certs.collectCertStatus(cfg, { now });
  assert.equal(r.checkedAt, new Date(now).toISOString());
  assert.equal(r.certs.length, 2);
  const esa = r.certs.find((c) => c.kind === 'esa-cdn');
  const lucky = r.certs.find((c) => c.kind === 'lucky-nas');
  assert.equal(esa.domain, '*.cdn.alanmaster.top');
  assert.equal(esa.configured, true);
  assert.equal(esa.matched, true);
  assert.equal(esa.daysLeft, 12);
  assert.equal(esa.error, '');
  assert.equal(lucky.domain, '*.nas.alanmaster.top');
  assert.equal(lucky.configured, true);
  assert.equal(lucky.matched, true);
  assert.equal(lucky.daysLeft, 40);
  assert.equal(lucky.error, '');

  // 未配置：不请求外部、不报错
  state.esaListCertCalls = 0;
  state.fetchCalls = [];
  const emptyCfg = baseConfig();
  emptyCfg.esa.accessKeyId = '';
  emptyCfg.esa.siteId = '';
  emptyCfg.lucky.baseUrl = '';
  emptyCfg.lucky.openToken = '';
  const empty = await certs.collectCertStatus(emptyCfg, { now });
  assert.equal(state.esaListCertCalls, 0);
  assert.equal(state.fetchCalls.length, 0);
  for (const entry of empty.certs) {
    assert.equal(entry.configured, false);
    assert.equal(entry.matched, false);
    assert.equal(entry.error, '');
    assert.equal(entry.daysLeft, null);
  }

  // ESA 抛错：ok:false、error 非空、不抛出，Lucky 仍采集
  state.esaCertsError = 'ESA listCertificates boom';
  state.ssl = [mkLuckySslCert(new Date(now + 20 * DAY).toISOString(), { remark: '*.nas.alanmaster.top' })];
  const failed = await certs.collectCertStatus(cfg, { now });
  const badEsa = failed.certs.find((c) => c.kind === 'esa-cdn');
  assert.equal(badEsa.ok, false);
  assert.match(badEsa.error, /ESA listCertificates boom/);
  assert.equal(badEsa.matched, false);
  const okLucky = failed.certs.find((c) => c.kind === 'lucky-nas');
  assert.equal(okLucky.matched, true);
  assert.equal(okLucky.daysLeft, 20);
});

test('getCachedCertStatus：缓存命中、refresh 强刷与缓存键变化', async () => {
  const cfg = baseConfig();
  state.esaCerts = [mkEsaCert(new Date(Date.now() + 20 * DAY).toISOString())];
  state.ssl = [mkLuckySslCert(new Date(Date.now() + 40 * DAY).toISOString(), { remark: '*.nas.alanmaster.top' })];

  _resetCertsCache();
  const before = state.esaListCertCalls;
  const first = await certs.getCachedCertStatus(cfg);
  assert.equal(state.esaListCertCalls, before + 1);
  assert.equal(first.certs.find((c) => c.kind === 'esa-cdn').daysLeft, 20);

  // 未过期：即使底层数据变化也返回缓存
  state.esaCerts = [mkEsaCert(new Date(Date.now() + 3 * DAY).toISOString())];
  const cached = await certs.getCachedCertStatus(cfg);
  assert.equal(state.esaListCertCalls, before + 1, '缓存有效期内不应重新采集');
  assert.equal(cached.certs.find((c) => c.kind === 'esa-cdn').daysLeft, 20);

  const refreshed = await certs.getCachedCertStatus(cfg, { refresh: true });
  assert.equal(state.esaListCertCalls, before + 2, 'refresh=true 应重新采集');
  assert.equal(refreshed.certs.find((c) => c.kind === 'esa-cdn').daysLeft, 3);

  // 键变化（rootDomain）：即使未过期也重新采集
  const cfg2 = baseConfig();
  cfg2.esa.rootDomain = 'example.com';
  await certs.getCachedCertStatus(cfg2);
  assert.equal(state.esaListCertCalls, before + 3, '缓存键变化应重新采集');

  // maxAgeMs=0 立即失效
  await certs.getCachedCertStatus(cfg2, { maxAgeMs: 0 });
  assert.equal(state.esaListCertCalls, before + 4);
  _resetCertsCache();
});

test('runCertCheck：生成告警、通知去重、升级 critical 再通知、远期恢复 resolved', async () => {
  const now = Date.now();
  const cfg = baseConfig();
  cfg.notifications = hookConfig(['cert_expiring']);
  writeCfg(cfg);
  state.esaCerts = [mkEsaCert(new Date(now + 20 * DAY).toISOString())];
  state.ssl = [mkLuckySslCert(new Date(now + 100 * DAY).toISOString(), { remark: '*.nas.alanmaster.top' })];

  const r1 = await certs.runCertCheck(cfg, { now });
  assert.equal(r1.checkedAt, new Date(now).toISOString());
  assert.equal(r1.certs.length, 2);
  assert.equal(r1.summary.level, 'warn');
  assert.ok(r1.summary.worstDaysLeft <= 20 && r1.summary.worstDaysLeft >= 19);
  const saved1 = readAlerts();
  assert.equal(saved1.length, 1);
  assert.equal(saved1[0].kind, 'cert_expiry');
  assert.equal(saved1[0].target, 'esa-cdn:*.cdn.alanmaster.top');
  assert.equal(saved1[0].level, 'warn');
  assert.equal(saved1[0].status, 'active');
  assert.equal(state.hookCalls.length, 1);
  assert.equal(state.hookCalls[0].body.event, 'cert_expiring');
  assert.equal(state.hookCalls[0].body.level, 'warn');
  assert.equal(state.hookCalls[0].body.target, 'cert_expiry:esa-cdn:*.cdn.alanmaster.top');
  assert.match(String(state.hookCalls[0].body.title), /^证书临期：/);

  // 再次运行同级：不重复通知 / 不产生新告警
  const r2 = await certs.runCertCheck(cfg, { now: now + 1000 });
  assert.equal(readAlerts().length, 1);
  assert.equal(state.hookCalls.length, 1, '同级重复检测不应重复发 cert_expiring');
  assert.ok(r2.alerts.length >= 1);

  // 证书过期：升级 critical 再通知一次
  const expiredAt = new Date(now - DAY).toISOString();
  state.esaCerts = [mkEsaCert(expiredAt)];
  const r3 = await certs.runCertCheck(cfg, { now: now + 2000 });
  const saved3 = readAlerts();
  assert.equal(saved3.length, 1);
  assert.equal(saved3[0].level, 'critical');
  assert.equal(state.hookCalls.length, 2, '升级 critical 应再次通知');
  assert.equal(state.hookCalls[1].body.event, 'cert_expiring');
  assert.equal(state.hookCalls[1].body.level, 'critical');
  assert.match(String(state.hookCalls[1].body.title), /^证书即将过期：/);
  assert.match(String(state.hookCalls[1].body.message), /已过期|剩余 -/);
  assert.equal(r3.summary.level, 'critical');

  // 改为远期：告警恢复 resolved，不再新增通知
  state.esaCerts = [mkEsaCert(new Date(now + 200 * DAY).toISOString())];
  const r4 = await certs.runCertCheck(cfg, { now: now + 3000 });
  const saved4 = readAlerts();
  assert.equal(saved4.length, 1);
  assert.equal(saved4[0].status, 'resolved');
  assert.equal(saved4[0].resolvedAt, new Date(now + 3000).toISOString());
  assert.equal(state.hookCalls.length, 2);
  assert.equal(r4.summary.level, 'ok');

  // 未配置/未匹配/notAfter 无效时不创建或解决告警
  clearAlertsFile();
  state.esaCerts = [mkEsaCert('bad-date')];
  state.ssl = [mkLuckySslCert('bad-date', { remark: '*.nas.alanmaster.top' })];
  const r5 = await certs.runCertCheck(cfg, { now: now + 4000 });
  assert.deepEqual(readAlerts(), [], 'notAfter 无法解析时不应创建告警');
  assert.equal(r5.summary.level, 'unknown');
});

// ======================== 5. HTTP 路由 ========================

test('HTTP：/api/alerts 列表/过滤/确认，/api/certs/status 与 refresh，/api/summary 新字段', async () => {
  const now = Date.now();
  const cfg = baseConfig();
  writeCfg(cfg);
  state.esaCerts = [mkEsaCert(new Date(now + 25 * DAY).toISOString())];
  state.esaRecords = [{ recordId: 1, recordName: 'app1.cdn.alanmaster.top', recordType: 'CNAME', data: { value: 'x.nas.alanmaster.top' }, proxied: true }];
  state.rules = [{ RuleKey: 'rk', RuleName: 'gw', ListenPort: 8443, ProxyList: [{ Key: 'manual-1' }] }];
  state.ssl = [mkLuckySslCert(new Date(now + 50 * DAY).toISOString(), { remark: '*.nas.alanmaster.top' })];
  state.tasks = [];

  const created = syncAlert(
    { kind: 'cert_expiry', target: 'esa-cdn:*.cdn.alanmaster.top', level: 'warn', message: '临期', title: '证书临期' },
    { now },
  );
  const resolvedSeed = syncAlert(
    { kind: 'cert_expiry', target: 'lucky-nas:*.nas.alanmaster.top', level: 'warn', message: '旧', title: '旧' },
    { now },
  );
  syncAlert({ kind: 'cert_expiry', target: 'lucky-nas:*.nas.alanmaster.top', level: null, message: '', title: '' }, { now: now + 10 });

  const all = await http('/api/alerts');
  assert.equal(all.status, 200);
  assert.equal(all.data.ok, true);
  assert.equal(all.data.active, 1);
  assert.equal(all.data.alerts.length, 2);
  assert.equal(all.data.alerts[0].status, 'active', 'active 排在前');

  const activeOnly = await http('/api/alerts?status=active');
  assert.equal(activeOnly.data.alerts.length, 1);
  assert.equal(activeOnly.data.alerts[0].id, created.alert.id);
  const resolvedOnly = await http('/api/alerts?status=resolved');
  assert.equal(resolvedOnly.data.alerts.length, 1);
  assert.equal(resolvedOnly.data.alerts[0].id, resolvedSeed.alert.id);
  assert.equal(resolvedOnly.data.active, 1, 'active 计数始终是当前 active 总数');

  const ackRes = await http(`/api/alerts/${created.alert.id}/ack`, { method: 'POST', body: {} });
  assert.equal(ackRes.status, 200);
  assert.equal(ackRes.data.ok, true);
  assert.ok(ackRes.data.alert.ackedAt);

  const missingAck = await http('/api/alerts/does-not-exist/ack', { method: 'POST', body: {} });
  assert.ok(missingAck.status >= 400);
  assert.match(String(missingAck.data.error), /找不到告警/);

  // /api/certs/status 与 refresh
  _resetCertsCache();
  const st1 = await http('/api/certs/status');
  assert.equal(st1.status, 200);
  assert.equal(st1.data.ok, true);
  assert.ok(Array.isArray(st1.data.certs) && st1.data.certs.length === 2);
  assert.ok(st1.data.checkedAt);
  const firstDays = st1.data.certs.find((c) => c.kind === 'esa-cdn').daysLeft;

  state.esaCerts = [mkEsaCert(new Date(now + 2 * DAY).toISOString())];
  const st2 = await http('/api/certs/status');
  assert.equal(st2.data.certs.find((c) => c.kind === 'esa-cdn').daysLeft, firstDays, 'status 应命中缓存');

  const refreshed = await http('/api/certs/refresh', { method: 'POST', body: {} });
  assert.equal(refreshed.status, 200);
  assert.equal(refreshed.data.ok, true);
  assert.equal(refreshed.data.certs.find((c) => c.kind === 'esa-cdn').daysLeft, 2, 'refresh 应强制重新采集');

  // /api/summary 新字段与旧字段兼容
  state.esaCerts = [mkEsaCert(new Date(now + 20 * DAY).toISOString())];
  _resetCertsCache();
  const summaryRes = await http('/api/summary');
  assert.equal(summaryRes.status, 200);
  const s = summaryRes.data.summary;
  assert.equal(s.alerts.active, 1);
  assert.ok(s.certs && typeof s.certs === 'object');
  assert.equal(s.certs.esaCdnDaysLeft, 20);
  assert.equal(s.certs.level, 'warn');
  assert.equal(s.esaCertificates, 1);
  assert.equal(s.esaCdnCertificate, true);
  assert.equal(s.luckySsl, 1);
  assert.equal(s.luckyNasSsl, true);
  assert.equal(s.lucky.ok, true);
  assert.equal(s.luckySubRules, 1);
  assert.equal(s.esaDomains, 1);
  assert.equal(s.configured.esa, true);
  assert.equal(s.configured.lucky, true);
});

test('HTTP：GET /api/config 返回 certs/alerts 默认值，保存后规范化', async () => {
  const r = await http(CONFIG_API);
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.config.certs, { warnDays: 30, criticalDays: 7 });
  assert.deepEqual(r.data.config.alerts, {
    enabled: true,
    failThreshold: 2,
    maintenanceWindows: [],
    renotifyMin: 0,
    maxReminders: 3,
    escalateAfterMin: 0,
  });

  const save = await http(CONFIG_API, {
    method: 'POST',
    body: { config: { certs: { warnDays: 10, criticalDays: 15 }, alerts: { enabled: false, failThreshold: 3 } } },
  });
  assert.equal(save.status, 200);
  assert.equal(save.data.config.certs.criticalDays, 10);
  assert.equal(save.data.config.alerts.enabled, false);
  assert.equal(save.data.config.alerts.failThreshold, 3);
  const disk = readCfgFile();
  assert.equal(disk.certs.warnDays, 10);
  assert.equal(disk.alerts.failThreshold, 3);
});

// ======================== 6. 证书过期预检 ========================

test('过期预检：POST /api/deploy 与 GET /api/app/precheck 拒绝已过期覆盖证书，临期给 warning', async () => {
  const now = Date.now();
  const cfg = baseConfig();
  cfg.apps = [
    {
      id: 'app-esa',
      prefix: 'esa1',
      name: 'ESA App',
      target: 'http://127.0.0.1:8080',
      luckyEnabled: true,
      esaEnabled: true,
      webAuth: false,
      status: 'pending',
    },
  ];
  writeCfg(cfg);
  const expiredIso = new Date(now - 2 * DAY).toISOString();
  state.esaCerts = [mkEsaCert(expiredIso)];

  const deploy = await http('/api/deploy', {
    method: 'POST',
    body: { appId: 'app-esa', parts: ['esa'] },
  });
  assert.ok(deploy.status >= 400, `预期失败，实际 ${deploy.status}`);
  assert.match(String(deploy.data.error), /已过期/);
  assert.ok(String(deploy.data.error).includes(expiredIso), '错误信息应包含 notAfter 原值');

  const pre = await http('/api/app/precheck?prefix=esa1');
  assert.equal(pre.status, 200);
  assert.equal(pre.data.ok, true);
  assert.equal(pre.data.precheck.esaSsl.ok, false);
  assert.match(String(pre.data.precheck.esaSsl.error || pre.data.precheck.esaSsl.message), /已过期/);
  assert.equal(pre.data.precheck.ready, false);

  // 未过期但临期（5 天 <= warnDays 30）：ok true 且 warning
  state.esaCerts = [mkEsaCert(new Date(now + 5 * DAY).toISOString())];
  const preWarn = await http('/api/app/precheck?prefix=esa1');
  assert.equal(preWarn.status, 200);
  assert.equal(preWarn.data.precheck.esaSsl.ok, true);
  assert.match(String(preWarn.data.precheck.esaSsl.warning || ''), /5/);

  // notAfter 缺失/不可解析：不阻断旧数据
  state.esaCerts = [{ id: 'old', commonName: '', sans: ['*.cdn.alanmaster.top'], notAfter: undefined }];
  const preOld = await http('/api/app/precheck?prefix=esa1');
  assert.equal(preOld.data.precheck.esaSsl.ok, true);
  const deployOld = await http('/api/deploy', { method: 'POST', body: { appId: 'app-esa', parts: ['esa'] } });
  assert.ok(!/已过期/.test(String(deployOld.data.error || '')), 'notAfter 缺失不应报已过期');
});

// ======================== 7. scheduler 连续失败阈值 ========================

test('scheduler 阈值：连续 2 次失败才告警并 app_down 一次，恢复后 resolved 且 app_up 一次', async () => {
  const cfg = baseConfig();
  cfg.notifications = hookConfig(['app_down', 'app_up']);
  cfg.alerts = { enabled: true, failThreshold: 2 };
  cfg.apps = [
    {
      id: 'sched1',
      prefix: 'sched1',
      name: '阈值应用',
      target: 'http://127.0.0.1:8080',
      luckyEnabled: true,
      esaEnabled: true,
      webAuth: false,
      status: 'live',
    },
  ];
  writeCfg(cfg);
  state.probeStatus['sched1.cdn.alanmaster.top'] = 503;

  const first = await scheduler.runOnce('health');
  assert.deepEqual(first, { apps: 1, ok: 0, failed: 1 });
  assert.equal(activeAlertCount(), 0, '首次失败未达阈值不应创建告警');
  assert.equal(state.hookCalls.length, 0, '首次失败未达阈值不应发 app_down');

  const second = await scheduler.runOnce('health');
  assert.deepEqual(second, { apps: 1, ok: 0, failed: 1 });
  const list2 = readAlerts();
  assert.equal(list2.length, 1);
  assert.equal(list2[0].kind, 'app_failure');
  assert.equal(list2[0].target, 'sched1');
  assert.equal(list2[0].level, 'critical');
  assert.equal(list2[0].status, 'active');
  assert.match(list2[0].message, /连续 2 次探测失败/);
  assert.match(list2[0].message, /503/);
  assert.equal(list2[0].title, '阈值应用 不可用');
  assert.equal(state.hookCalls.length, 1);
  assert.equal(state.hookCalls[0].body.event, 'app_down');
  assert.equal(state.hookCalls[0].body.level, 'critical');
  assert.match(String(state.hookCalls[0].body.title), /阈值应用 不可用/);
  assert.match(String(state.hookCalls[0].body.message), /连续 2 次探测失败/);
  assert.equal(readCfgFile().apps[0].status, 'failed');

  // 第三次仍失败：已 active 同级，不再重复发通知
  await scheduler.runOnce('health');
  assert.equal(state.hookCalls.length, 1);

  // 恢复：failCounts 清零，告警 resolved，app_up 通知一次
  state.probeStatus['sched1.cdn.alanmaster.top'] = 200;
  const ok = await scheduler.runOnce('health');
  assert.deepEqual(ok, { apps: 1, ok: 1, failed: 0 });
  const list3 = readAlerts();
  assert.equal(list3.length, 1);
  assert.equal(list3[0].status, 'resolved');
  assert.ok(list3[0].resolvedAt);
  assert.equal(state.hookCalls.length, 2);
  assert.equal(state.hookCalls[1].body.event, 'app_up');
  assert.match(String(state.hookCalls[1].body.title), /阈值应用/);
  assert.equal(readCfgFile().apps[0].status, 'live');
});

test('scheduler：alerts.enabled=false 时连续失败不创建告警不发通知', async () => {
  const cfg = baseConfig();
  cfg.notifications = hookConfig(['app_down', 'app_up']);
  cfg.alerts = { enabled: false, failThreshold: 2 };
  cfg.apps = [
    {
      id: 'off1',
      prefix: 'off1',
      name: '关闭应用',
      target: 'http://127.0.0.1:8080',
      luckyEnabled: true,
      esaEnabled: true,
      webAuth: false,
      status: 'live',
    },
  ];
  writeCfg(cfg);
  state.probeStatus['off1.cdn.alanmaster.top'] = 503;
  await scheduler.runOnce('health');
  await scheduler.runOnce('health');
  assert.equal(readAlerts().length, 0);
  assert.equal(state.hookCalls.length, 0);
});

// ======================== 8. 前端静态结构 ========================

test('index.html：铃铛、告警弹窗与证书告警设置卡片存在', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8').replace(/\r\n/g, '\n');
  for (const id of [
    'alert-bell',
    'alert-bell-count',
    'alerts-modal',
    'alerts-list',
    'alerts-refresh',
    'alerts-close',
    'certs-warn-days',
    'certs-critical-days',
    'alerts-enabled',
    'alerts-fail-threshold',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html 应包含 #${id}`);
  }
  assert.match(html, /证书与告警/);
  const bellIdx = html.indexOf('id="alert-bell"');
  const refreshIdx = html.indexOf('id="refresh-status"');
  assert.ok(bellIdx > 0 && refreshIdx > bellIdx, '铃铛按钮应位于 refresh-status 之前');
});
