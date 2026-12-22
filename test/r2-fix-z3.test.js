// R2 最终复核（链 B / Z3）离线回归：
// Z2-B：metrics.resolveSampleOk 与 normalizeSampleOk/classifySample 同口径，缺省 ok 时按有限数字
//   status 解析 status > 0 && status < 500（无效/0/负数返回 false，不再返回 null）；collectHealthMetrics
//   的 healthResults 分支不再提前跳过 status <= 0 / 无效或显式 ok 0/'0'/'false' 的样本；
//   appUp 不再整行缺失，appUptimeRatio24h 与 appUp 一致，Prometheus 含 edgelink_app_up 行。
// Z2-C：域名来源校验抽到 lib/normalize.js 共享函数；配置保存与配置导入（含 dryRun、建快照前）
//   对新增或相对 current 修改过的应用校验至少保留 prefix/customDomain/externalDomain/originDomain 之一，
//   未改动的旧异常应用保持兼容；模板单应用导入复用同一规则；失败 400 中文错误且不写盘不建快照不返回 diff。
// 离线：LUCKY_ESA_CONFIG_PATH 指向系统临时目录；Module._load 拦截两个阿里云 SDK；收尾关闭 server、
//   清定时器/调度器、恢复 Module._load/env、删临时目录，不触碰仓库 data/。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-r2-fix-z3-'));
const CFG = path.join(tmpDir, 'config.json');
const SNAPSHOT_DIR = path.join(tmpDir, 'snapshots');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;
const origTrustProxy = process.env.EDGELINK_TRUST_PROXY;
delete process.env.EDGELINK_TRUST_PROXY;

const X_HEADER = 'X-Panel-Token';
const CONFIG_API = '/api/config';
const PANEL_TOKEN = 'z3-panel-token-0123456789abcdef';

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
    return { body: { result: [] } };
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
const normalizeLib = require('../lib/normalize');
const healthApi = require('../lib/health');
const metricsApi = require('../lib/metrics');
const snapshotsLib = require('../lib/snapshots');
const authMod = require('../middleware/auth');
const oplog = require('../lib/oplog');
const schedulerLib = require('../lib/scheduler');
const { getServerLogs } = require('../lib/logs');

const { CONFIG_PATH, defaultConfig, readConfig } = configMod;

let httpServer = null;
let baseUrl = '';

function clone(value) {
  return value == null ? undefined : JSON.parse(JSON.stringify(value));
}

function makeApp(id, prefix, overrides = {}) {
  return {
    id,
    prefix,
    name: `App ${prefix || id}`,
    target: 'http://192.168.1.10:8080',
    group: '默认',
    luckyEnabled: false,
    esaEnabled: false,
    webAuth: false,
    status: 'live',
    ...overrides,
  };
}

function legacyBadApp() {
  return {
    id: 'legacy-bad',
    prefix: '',
    name: 'Legacy Bad',
    target: 'http://192.168.1.55:8080',
    group: '默认',
    luckyEnabled: false,
    esaEnabled: false,
    webAuth: false,
    status: 'live',
  };
}

function baseConfig(apps) {
  const cfg = defaultConfig();
  cfg.panel.token = PANEL_TOKEN;
  cfg.esa.rootDomain = 'alanmaster.top';
  cfg.scheduler = { ...cfg.scheduler, enabled: false };
  cfg.metrics = { ...cfg.metrics, enabled: false };
  cfg.notifications = {
    enabled: false,
    cooldownSec: 0,
    allowPrivateTargets: false,
    channels: [],
  };
  cfg.apps = apps || [makeApp('normal-1', 'normal-1')];
  return cfg;
}

function writeCfg(cfg) {
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2), 'utf8');
}

function readCfgFile() {
  return JSON.parse(fs.readFileSync(CFG, 'utf8'));
}

function clearTmpData() {
  for (const name of fs.readdirSync(tmpDir)) {
    try {
      fs.rmSync(path.join(tmpDir, name), { recursive: true, force: true });
    } catch {
      // 忽略清理失败
    }
  }
}

function snapshotFiles() {
  try {
    return fs
      .readdirSync(SNAPSHOT_DIR)
      .filter((n) => n.startsWith('snapshot-'))
      .sort();
  } catch {
    return [];
  }
}

function configBackupFiles() {
  try {
    return fs
      .readdirSync(tmpDir)
      .filter((n) => n.startsWith('config.json.backup-') || n.startsWith('config.json.corrupt-'))
      .sort();
  } catch {
    return [];
  }
}

function clearLiveChecks() {
  for (const st of server.liveCheckState.values()) {
    if (st && st.timer) clearTimeout(st.timer);
  }
  server.liveCheckState.clear();
}

async function http(url, opts = {}, token = PANEL_TOKEN) {
  const headers = {
    'Content-Type': 'application/json',
    ...(token ? { [X_HEADER]: token } : {}),
    ...(opts.headers || {}),
  };
  const res = await fetch(`${baseUrl}${url}`, {
    ...opts,
    headers,
    body:
      opts.body !== undefined && typeof opts.body !== 'string'
        ? JSON.stringify(opts.body)
        : opts.body,
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = {};
  }
  return { status: res.status, data, text };
}

before(async () => {
  await new Promise((resolve) => {
    httpServer = server.app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${httpServer.address().port}`;
      resolve();
    });
  });
});

after(async () => {
  schedulerLib.stop();
  clearLiveChecks();
  authMod._resetAuthRateLimit();
  if (typeof authMod._resetTokenRateLimitsForTests === 'function') {
    authMod._resetTokenRateLimitsForTests();
  }
  oplog.clearOperations();
  getServerLogs().length = 0;
  metricsApi.clearMetricsCache();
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
    delete require.cache[require.resolve('../server.js')];
  } catch {
    // ignore
  }
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // 忽略清理失败
  }
});

beforeEach(() => {
  schedulerLib.stop();
  clearLiveChecks();
  authMod._resetAuthRateLimit();
  if (typeof authMod._resetTokenRateLimitsForTests === 'function') {
    authMod._resetTokenRateLimitsForTests();
  }
  oplog.clearOperations();
  getServerLogs().length = 0;
  metricsApi.clearMetricsCache();
  clearTmpData();
  assert.equal(CONFIG_PATH, path.resolve(CFG), '配置路径必须位于临时目录');
  assert.equal(snapshotsLib.SNAPSHOT_DIR, SNAPSHOT_DIR, '快照目录必须位于临时目录');
  writeCfg(baseConfig());
});

afterEach(() => {
  clearLiveChecks();
  authMod._resetAuthRateLimit();
  if (typeof authMod._resetTokenRateLimitsForTests === 'function') {
    authMod._resetTokenRateLimitsForTests();
  }
});

// ============================================================
// Z2-B：metrics 口径残余不一致
// ============================================================

test('Z2-B metrics：缺省 ok 的 status 0/-1/"abc"/缺失/"404" 与显式 ok 均输出 appUp，uptime 一致且 Prometheus 含行', async () => {
  const cases = [
    ['app-status-0', { status: 0 }, 0],
    ['app-status-neg', { status: -1 }, 0],
    ['app-status-nan', { status: 'abc' }, 0],
    ['app-status-missing', {}, 0],
    ['app-status-404', { status: '404' }, 1],
    ['app-status-500', { status: 500 }, 0],
    ['app-ok-num-0', { status: 200, ok: 0 }, 0],
    ['app-ok-num-1', { status: 500, ok: 1 }, 1],
    ['app-ok-str-0', { status: 404, ok: '0' }, 0],
    ['app-ok-str-1', { status: 0, ok: '1' }, 1],
    ['app-ok-str-false', { status: 200, ok: 'false' }, 0],
    ['app-ok-str-true', { status: 0, ok: 'true' }, 1],
    ['app-ok-bool-false', { status: 200, ok: false }, 0],
    ['app-ok-bool-true', { status: 'abc', ok: true }, 1],
  ];
  writeCfg(baseConfig(cases.map(([id]) => makeApp(id, `pfx-${id}`))));
  const now = Date.now();
  const series = {};
  for (const [id, extra] of cases) {
    series[`${id}:cdn`] = [{ t: now - 1000, latency: 12, ...extra }];
  }
  fs.writeFileSync(healthApi.HEALTH_HISTORY_FILE, JSON.stringify({ series }), 'utf8');

  const m = await metricsApi.collectMetrics(readConfig(), { certStatus: [] });
  const up = new Map(m.appUp.map((item) => [item.app, item.value]));
  const uptime = new Map(m.appUptimeRatio24h.map((item) => [item.app, item.value]));
  for (const [id, , expected] of cases) {
    assert.equal(up.get(id), expected, `${id} appUp 应为 ${expected} 且不得整行缺失`);
    assert.equal(uptime.get(id), expected, `${id} appUptimeRatio24h 应与 appUp 一致`);
  }
  assert.equal(m.appUp.length, cases.length, '所有有样本的应用都应输出 appUp');

  const prom = metricsApi.renderPrometheus(m);
  assert.ok(prom.includes('# HELP edgelink_app_up '));
  for (const [id, , expected] of cases) {
    const line = `edgelink_app_up{app="${id}",prefix="pfx-${id}"} ${expected}`;
    assert.ok(prom.includes(line), `Prometheus 应包含 ${line}：\n${prom}`);
  }
});

test('Z2-B healthResults：status 0/负数/无效/缺失与显式 ok 0/"0"/"false" 不被提前跳过', async () => {
  const cases = [
    ['hr-ok-num-0', { label: 'cdn', ok: 0 }, 0],
    ['hr-ok-str-0', { label: 'cdn', ok: '0' }, 0],
    ['hr-ok-str-false', { label: 'cdn', ok: 'false' }, 0],
    ['hr-ok-bool-false', { label: 'cdn', ok: false }, 0],
    ['hr-status-0', { label: 'cdn', status: 0 }, 0],
    ['hr-status-neg', { label: 'cdn', status: -1 }, 0],
    ['hr-status-nan', { label: 'cdn', status: 'abc' }, 0],
    ['hr-status-missing', { label: 'cdn' }, 0],
    ['hr-status-404', { label: 'cdn', status: '404' }, 1],
    ['hr-ok-bool-true', { label: 'cdn', ok: true, status: 0 }, 1],
    ['hr-ok-str-1', { label: 'cdn', ok: '1', status: 500 }, 1],
  ];
  writeCfg(baseConfig(cases.map(([id]) => makeApp(id, `hr-${id}`))));
  fs.rmSync(healthApi.HEALTH_HISTORY_FILE, { force: true });
  const healthResults = cases.map(([id, check]) => ({
    id,
    prefix: `hr-${id}`,
    checks: [check],
  }));
  const m = await metricsApi.collectMetrics(readConfig(), {
    certStatus: [],
    healthResults,
    healthCheckedAt: new Date().toISOString(),
  });
  const up = new Map(m.appUp.map((item) => [item.app, item.value]));
  for (const [id, , expected] of cases) {
    assert.equal(up.get(id), expected, `${id} 不应被提前跳过且应输出 ${expected}`);
  }
  assert.equal(m.appUp.length, cases.length);
  const prom = metricsApi.renderPrometheus(m);
  for (const [id, , expected] of cases) {
    const line = `edgelink_app_up{app="${id}",prefix="hr-${id}"} ${expected}`;
    assert.ok(prom.includes(line), `Prometheus 应包含 ${line}`);
  }
});

// ============================================================
// Z2-C：域名来源校验覆盖配置保存 / 导入 / 模板导入
// ============================================================

test('Z2-C 共享校验函数：lib/normalize 导出 assertCandidateHasDomain/DOMAIN_SOURCE_FIELDS 且保留中文 400 语义', () => {
  assert.equal(typeof normalizeLib.assertCandidateHasDomain, 'function');
  assert.ok(Array.isArray(normalizeLib.DOMAIN_SOURCE_FIELDS));
  assert.throws(
    () => normalizeLib.assertCandidateHasDomain({ prefix: '', customDomain: '', externalDomain: '', originDomain: '' }),
    (error) =>
      error &&
      error.status === 400 &&
      /应用至少需要保留 prefix、customDomain、externalDomain、originDomain 之一/.test(error.message),
  );
  for (const field of ['prefix', 'customDomain', 'externalDomain', 'originDomain']) {
    assert.doesNotThrow(() =>
      normalizeLib.assertCandidateHasDomain({ [field]: `${field}-value` }),
    );
  }
});

test('Z2-C 配置保存：新增无域名应用 400 不写盘不备份；旧异常应用未改动放行；旧异常应用被修改 400；正常保存不受影响', async () => {
  writeCfg(baseConfig([legacyBadApp(), makeApp('normal-1', 'normal-1')]));
  const loaded = readConfig();
  const beforeRaw = fs.readFileSync(CFG, 'utf8');
  const backupsBefore = configBackupFiles();
  const snapBefore = snapshotFiles();

  // 1) 新增无域名应用：400 中文错误，不写盘、不生成配置备份/快照
  const domainless = makeApp('new-no-domain', '', { name: 'No Domain New' });
  let r = await http(CONFIG_API, {
    method: 'POST',
    body: { config: { apps: [...clone(loaded.apps), domainless] } },
  });
  assert.equal(r.status, 400, r.text);
  assert.equal(r.data.ok, false);
  assert.match(String(r.data.error), /域名|前缀|保留/);
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, '400 不得写盘');
  assert.deepEqual(configBackupFiles(), backupsBefore, '400 不得生成配置备份');
  assert.deepEqual(snapshotFiles(), snapBefore, '400 不得生成快照');

  // 2) 旧异常应用未改动（同 id 字段未变），保存其它字段放行
  r = await http(CONFIG_API, {
    method: 'POST',
    body: { config: { gateway: { listenPort: 9443 }, apps: clone(loaded.apps) } },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  let disk = readCfgFile();
  assert.equal(disk.gateway.listenPort, 9443);
  assert.ok(
    disk.apps.some((a) => a.id === 'legacy-bad' && a.prefix === ''),
    '旧异常应用未改动时应保持兼容',
  );

  // 2b) 请求未携带 apps 时合并保留当前应用，旧异常应用同样不阻断
  r = await http(CONFIG_API, {
    method: 'POST',
    body: { config: { gateway: { listenPort: 9444 } } },
  });
  assert.equal(r.status, 200, r.text);
  disk = readCfgFile();
  assert.equal(disk.gateway.listenPort, 9444);
  assert.ok(disk.apps.some((a) => a.id === 'legacy-bad'), '未携带 apps 时旧异常应用应保留');

  // 3) 旧异常应用被修改其它字段：视作修改过的应用，400 不写盘
  const rawBeforeModify = fs.readFileSync(CFG, 'utf8');
  const modified = clone(readConfig().apps);
  modified.find((a) => a.id === 'legacy-bad').name = 'Legacy Bad Renamed';
  r = await http(CONFIG_API, { method: 'POST', body: { config: { apps: modified } } });
  assert.equal(r.status, 400, r.text);
  assert.equal(r.data.ok, false);
  assert.match(String(r.data.error), /域名|前缀|保留/);
  assert.equal(fs.readFileSync(CFG, 'utf8'), rawBeforeModify, '修改旧异常应用 400 不得写盘');
  assert.equal(
    readCfgFile().apps.find((a) => a.id === 'legacy-bad').name,
    'Legacy Bad',
    '磁盘旧异常应用不得被修改',
  );

  // 4) 正常应用保存（含新增正常应用）不受影响
  const normalApps = clone(readConfig().apps);
  normalApps.push(makeApp('normal-2', 'normal-2', { name: 'Normal 2' }));
  r = await http(CONFIG_API, { method: 'POST', body: { config: { apps: normalApps } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.ok(readCfgFile().apps.some((a) => a.id === 'normal-2' && a.prefix === 'normal-2'));
});

test('Z2-C 配置导入（dryRun 与正式）：新增无域名应用 400 无 diff 无快照；旧异常应用未改动放行；修改旧异常应用 400；正常导入不受影响', async () => {
  writeCfg(baseConfig([legacyBadApp(), makeApp('normal-1', 'normal-1')]));
  const loaded = readConfig();
  const beforeRaw = fs.readFileSync(CFG, 'utf8');
  const backupsBefore = configBackupFiles();
  const snapBefore = snapshotFiles();
  const domainless = makeApp('imp-no-domain', '', { name: 'Imported No Domain' });

  // 1) dryRun 与正式导入新增无域名应用均 400，不返回 diff、不写盘、不建快照
  for (const dryRun of [true, false]) {
    const r = await http(`${CONFIG_API}/import`, {
      method: 'POST',
      body: {
        config: {
          esa: { rootDomain: 'alanmaster.top' },
          apps: [...clone(loaded.apps), domainless],
        },
        dryRun,
      },
    });
    assert.equal(r.status, 400, `${dryRun ? 'dryRun' : '正式'}应 400：${r.text}`);
    assert.equal(r.data.ok, false);
    assert.equal(r.data.diff, undefined, '校验失败不得返回 diff');
    assert.match(String(r.data.error), /域名|前缀|保留/);
    assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, '失败导入不得写盘');
    assert.deepEqual(snapshotFiles(), snapBefore, '失败导入不得创建快照');
    assert.deepEqual(configBackupFiles(), backupsBefore, '失败导入不得生成配置备份');
  }

  // 2) 旧异常应用未改动：dryRun 返回 diff 不写盘；正式导入放行（其它设置变更生效）
  const unchangedImport = {
    esa: { rootDomain: 'alanmaster.top' },
    gateway: { listenPort: 9443 },
    apps: clone(loaded.apps),
  };
  let r = await http(`${CONFIG_API}/import`, {
    method: 'POST',
    body: { config: unchangedImport, dryRun: true },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.dryRun, true);
  assert.ok(r.data.diff, '旧异常应用未改动时 dryRun 应返回 diff');
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, 'dryRun 不得写盘');
  assert.deepEqual(snapshotFiles(), snapBefore, 'dryRun 不得创建快照');

  r = await http(`${CONFIG_API}/import`, {
    method: 'POST',
    body: { config: clone(unchangedImport) },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.ok(r.data.backup, '正式导入应创建导入前自动备份快照');
  let disk = readCfgFile();
  assert.equal(disk.gateway.listenPort, 9443);
  assert.ok(
    disk.apps.some((a) => a.id === 'legacy-bad' && a.prefix === ''),
    '旧异常应用未改动导入后保持兼容',
  );

  // 3) 旧异常应用被修改其它字段：dryRun 与正式导入均 400 无快照
  const rawAfterImport = fs.readFileSync(CFG, 'utf8');
  const snapAfterImport = snapshotFiles();
  const modifiedApps = clone(readConfig().apps);
  modifiedApps.find((a) => a.id === 'legacy-bad').target = 'http://192.168.1.56:8080';
  for (const dryRun of [true, false]) {
    r = await http(`${CONFIG_API}/import`, {
      method: 'POST',
      body: {
        config: { esa: { rootDomain: 'alanmaster.top' }, apps: modifiedApps },
        dryRun,
      },
    });
    assert.equal(r.status, 400, `${dryRun ? 'dryRun' : '正式'}应 400：${r.text}`);
    assert.equal(r.data.ok, false);
    assert.equal(r.data.diff, undefined);
    assert.match(String(r.data.error), /域名|前缀|保留/);
    assert.equal(fs.readFileSync(CFG, 'utf8'), rawAfterImport, '失败导入不得写盘');
    assert.deepEqual(snapshotFiles(), snapAfterImport, '失败导入不得创建快照');
  }

  // 4) 正常配置导入不受影响
  r = await http(`${CONFIG_API}/import`, {
    method: 'POST',
    body: {
      config: {
        esa: { rootDomain: 'alanmaster.top' },
        apps: [makeApp('imp-normal', 'imp-normal', { name: 'Imported Normal' })],
      },
    },
  });
  assert.equal(r.status, 200, r.text);
  disk = readCfgFile();
  assert.deepEqual(disk.apps.map((a) => a.id), ['imp-normal']);
});

test('Z2-C 模板导入（/api/apps/import）：无域名按共享规则 400 中文错误；仅 customDomain 应用放行；正常导入不受影响', async () => {
  writeCfg(baseConfig([makeApp('normal-1', 'normal-1')]));
  const beforeRaw = fs.readFileSync(CFG, 'utf8');

  // 1) 无任何域名来源：400 共享中文错误，不写盘
  let r = await http('/api/apps/import', {
    method: 'POST',
    body: {
      app: {
        schema: 'edgelink-app/v1',
        name: 'No Domain',
        prefix: '',
        target: 'http://192.168.1.60:8080',
        luckyEnabled: false,
        esaEnabled: false,
      },
      deploy: false,
    },
  });
  assert.equal(r.status, 400, r.text);
  assert.equal(r.data.ok, false);
  assert.match(String(r.data.error), /至少需要保留|不能保存没有任何域名/);
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, '失败导入不得写盘');

  // 2) 仅 customDomain 的应用符合同一域名来源规则，应允许导入
  r = await http('/api/apps/import', {
    method: 'POST',
    body: {
      app: {
        schema: 'edgelink-app/v1',
        name: 'Custom Only',
        prefix: '',
        customDomain: 'cdonly.example.com',
        target: 'http://192.168.1.61:8080',
        luckyEnabled: false,
        esaEnabled: false,
      },
      deploy: false,
    },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.app.prefix, '');
  assert.equal(r.data.app.customDomain, 'cdonly.example.com');

  // 3) 正常 prefix 导入不受影响
  r = await http('/api/apps/import', {
    method: 'POST',
    body: {
      app: {
        schema: 'edgelink-app/v1',
        name: 'Normal Import',
        prefix: 'tpl-normal',
        target: 'http://192.168.1.62:8080',
        luckyEnabled: false,
        esaEnabled: false,
      },
      deploy: false,
    },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.app.prefix, 'tpl-normal');
});
