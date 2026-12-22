// 批次 5 后端核心修复回归测试（B1 专属）：
// 覆盖对抗式审查发现 [9][10][51][11][12][22][49][13][14][15][16][17][18][23]。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；
// global.fetch 区分测试服务器自身与 Lucky / 通知 Webhook / 探测目标。
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-batch5-core-deploy-'));
const CFG = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

const LUCKY_ORIGIN = 'http://192.168.1.107:16601';
const HOOK_HOST = '203.0.113.10';

// ---- 共享 mock 状态（每个测试 beforeEach 重置） ----
const state = {
  rules: [],
  rulesFail: false,
  applyRulePut: false,
  rulePuts: [],
  rulePosts: [],
  esaRecords: [],
  esaCerts: [],
  esaCreates: [],
  esaUpdates: [],
  esaDeletes: [],
  esaCreateFail: false,
  esaUpdateFail: false,
  esaUpdateNoop: false,
  esaDeleteFailIds: [],
  tasks: [],
  ddnsPuts: [],
  ddnsPutFail: false,
  alidnsRecords: [],
  hookCalls: [],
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
    if (state.esaCreateFail) throw new Error('ESA 创建失败（mock）');
    state.esaCreates.push(req);
    const name = req && req.recordName;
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
    return { body: {} };
  }
  async updateRecord(req) {
    if (state.esaUpdateFail) throw new Error('ESA 更新失败（mock）');
    state.esaUpdates.push(req);
    if (!state.esaUpdateNoop) {
      const rec = state.esaRecords.find((r) => r.recordId === req.recordId);
      if (rec) {
        if (req.data && req.data.value !== undefined) rec.data = { ...rec.data, value: req.data.value };
        if (req.proxied !== undefined) rec.proxied = !!req.proxied;
      }
    }
    return { body: {} };
  }
  async deleteRecord(req) {
    state.esaDeletes.push(req.recordId);
    if (state.esaDeleteFailIds.includes(req.recordId)) throw new Error('删除失败（mock）');
    state.esaRecords = state.esaRecords.filter((r) => r.recordId !== req.recordId);
    return { body: {} };
  }
}

class MockAlidnsClient {
  async describeDomainRecords() {
    return { body: { domainRecords: { record: state.alidnsRecords } } };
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
const deployLib = require('../lib/deploy');
const scheduler = require('../lib/scheduler');
const { defaultConfig } = require('../lib/config');
const { buildLuckyProxy, clearLuckyTokenCache } = require('../lib/lucky');
const health = require('../lib/health');
const notify = require('../lib/notify');
const oplog = require('../lib/oplog');
const logStore = require('../lib/logs');
const { GATEWAY_RULE_NAME, PROXY_KEY_PREFIX } = require('../lib/constants');
const { _resetAuthRateLimit } = require('../middleware/auth');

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

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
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
  state.fetchCalls.push({ url: String(url), method, host: u.host, pathname: u.pathname, body });

  // 通知 Webhook 目标
  if (u.hostname === HOOK_HOST) {
    state.hookCalls.push({ url: String(url), method, body });
    return jsonResponse(200, {});
  }

  // Lucky API
  if (u.origin === LUCKY_ORIGIN) {
    if (u.pathname === '/api/login' && method === 'POST') {
      return jsonResponse(200, { ret: 0, token: 'mock-fresh-token' });
    }
    if (u.pathname === '/api/info') return jsonResponse(200, { ret: 0 });
    if (u.pathname === '/api/webservice/rules' && method === 'GET') {
      return jsonResponse(
        200,
        state.rulesFail ? { ret: 1, msg: 'Lucky 不可用（mock）' } : { ret: 0, ruleList: state.rules },
      );
    }
    if (u.pathname === '/api/webservice/rules' && method === 'POST') {
      state.rulePosts.push({ url: String(url), method, body });
      if (body && typeof body === 'object') state.rules.push(body);
      return jsonResponse(200, { ret: 0, ruleKey: (body && body.RuleKey) || 'created-rule-key' });
    }
    if (/^\/api\/webservice\/rule\//.test(u.pathname) && method === 'PUT') {
      state.rulePuts.push({ url: String(url), method, body });
      if (state.applyRulePut && body && typeof body === 'object') {
        const idx = state.rules.findIndex((r) => r && r.RuleKey === body.RuleKey);
        if (idx >= 0) state.rules[idx] = body;
        else state.rules.push(body);
      }
      return jsonResponse(200, { ret: 0 });
    }
    if (u.pathname === '/api/ddnstasklist' && method === 'GET') {
      return jsonResponse(200, { ret: 0, data: clone(state.tasks) });
    }
    if (/^\/api\/ddns\/task\//.test(u.pathname) && method === 'GET') {
      const key = decodeURIComponent(u.pathname.split('/').pop());
      const task = state.tasks.find((t) => t && t.TaskKey === key) || { TaskKey: key, Records: [] };
      return jsonResponse(200, { ret: 0, task: clone(task) });
    }
    if (u.pathname === '/api/ddns' && method === 'PUT') {
      const key = u.searchParams.get('key');
      state.ddnsPuts.push({ key, body: clone(body) });
      if (state.ddnsPutFail) return jsonResponse(200, { ret: 1, msg: 'DDNS 写入失败（mock）' });
      if (body && typeof body === 'object') {
        const idx = state.tasks.findIndex((t) => t && t.TaskKey === key);
        if (idx >= 0) state.tasks[idx] = clone(body);
        else state.tasks.push(clone(body));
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

  // 探测目标等其它请求
  return jsonResponse(200, {});
}

function baseConfig() {
  const cfg = defaultConfig();
  cfg.lucky.baseUrl = LUCKY_ORIGIN;
  cfg.lucky.openToken = 'mock-lucky-open-token';
  cfg.lucky.pathPrefix = '';
  cfg.esa.accessKeyId = 'mock-ak';
  cfg.esa.accessKeySecret = 'mock-sk';
  cfg.esa.siteId = 123;
  cfg.esa.rootDomain = 'alanmaster.top';
  cfg.gateway.ruleKey = 'gw-key';
  cfg.scheduler = { ...cfg.scheduler };
  return cfg;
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

function gatewayRule(proxies = []) {
  return {
    RuleKey: 'gw-key',
    RuleName: GATEWAY_RULE_NAME,
    ListenPort: 8443,
    Network: 'tcp6',
    Enable: true,
    ProxyList: proxies,
  };
}

function esaRecordRaw(name, value, cname = '') {
  return {
    recordId: `esa-${name}`,
    recordName: name,
    recordType: 'CNAME',
    data: { value },
    recordCname: cname || `${name}.a1.inittt.com`,
    proxied: true,
    hostPolicy: 'follow_origin_domain',
    ttl: 1,
    recordSourceType: 'Domain',
    bizName: 'web',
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

function writeCfg(cfg) {
  fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2), 'utf8');
}

function readCfgFile() {
  return JSON.parse(fs.readFileSync(CFG, 'utf8'));
}

function notifyConfig(events) {
  return {
    enabled: true,
    cooldownSec: 300,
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
        enabled: true,
      },
    ],
  };
}

async function waitFor(predicate, timeoutMs = 2000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return false;
}

const http = (url, opts = {}) =>
  realFetch(`${baseUrl}${url}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    body: opts.body && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body,
  }).then(async (r) => ({ status: r.status, data: await r.json() }));

function clearLiveChecks() {
  for (const st of server.liveCheckState.values()) {
    if (st && st.timer) clearTimeout(st.timer);
  }
  server.liveCheckState.clear();
}

function resetMockState() {
  state.rules = [];
  state.rulesFail = false;
  state.applyRulePut = false;
  state.rulePuts = [];
  state.rulePosts = [];
  state.esaRecords = [];
  state.esaCerts = [];
  state.esaCreates = [];
  state.esaUpdates = [];
  state.esaDeletes = [];
  state.esaCreateFail = false;
  state.esaUpdateFail = false;
  state.esaUpdateNoop = false;
  state.esaDeleteFailIds = [];
  state.tasks = [];
  state.ddnsPuts = [];
  state.ddnsPutFail = false;
  state.alidnsRecords = [];
  state.hookCalls = [];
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
  clearLiveChecks();
  clearLuckyTokenCache();
  scheduler._resetForTests();
  _resetAuthRateLimit();
  notify.clearNotificationState();
  oplog.clearOperations();
  logStore.getServerLogs().length = 0;
  resetMockState();
  writeCfg(baseConfig());
});

// ======================== [9] ESA 已存在记录更新回源 ========================

test('[9] enableEsaDomain 已存在记录回源不一致时更新并返回 updated；planDeploy 报告 originMismatch', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    mkApp('app-git', 'site2', { name: 'Git App', customDomain: 'git.alanmaster.top', luckyEnabled: false }),
  ];
  writeCfg(cfg);
  state.esaCerts = [
    {
      id: 'cert-esa',
      commonName: 'git.alanmaster.top',
      sans: ['git.alanmaster.top'],
      notAfter: new Date(Date.now() + 90 * 86400000).toISOString(),
    },
  ];
  state.esaRecords = [esaRecordRaw('git.alanmaster.top', 'site.nas.alanmaster.top', 'git.alanmaster.top.a1.inittt.com')];
  state.tasks = [
    { TaskKey: 'T_CNAME', DNS: { Name: 'alidns' }, Records: [] },
    { TaskKey: 'T_AAAA', DNS: { Name: 'alidns' }, Records: [] },
  ];

  const plan = await deployLib.planDeploy(cfg, { parts: ['esa'] });
  assert.deepEqual(plan.blockingErrors, []);
  assert.equal(plan.esa.domainsExist.length, 1);
  assert.equal(plan.esa.domainsExist[0].originMismatch, true);
  assert.equal(plan.esa.domainsExist[0].currentOrigin, 'site.nas.alanmaster.top');
  assert.equal(plan.esa.domainsExist[0].target, 'site2.nas.alanmaster.top');
  assert.equal(plan.esa.domainsUpdate.length, 1);
  assert.equal(plan.esa.domainsUpdate[0].domain, 'git.alanmaster.top');

  const res = await deployLib.enableEsaDomain(
    cfg,
    'git.alanmaster.top',
    'site2.nas.alanmaster.top',
    'EdgeLink Git App',
  );
  assert.equal(res.updated, true);
  assert.equal(res.esa.updated, true);
  assert.equal(res.esa.existed, true);
  assert.equal(state.esaUpdates.length, 1);
  assert.equal(state.esaUpdates[0].recordId, 'esa-git.alanmaster.top');
  assert.equal(state.esaUpdates[0].data.value, 'site2.nas.alanmaster.top');
  assert.equal(state.esaUpdates[0].proxied, true);
  assert.equal(state.esaRecords[0].data.value, 'site2.nas.alanmaster.top');
  assert.match(res.message, /更新/);

  // 已一致时再次调用不应重复更新
  const again = await deployLib.enableEsaDomain(cfg, 'git.alanmaster.top', 'site2.nas.alanmaster.top', '');
  assert.equal(again.updated, false);
  assert.equal(again.esa.existed, true);
  assert.equal(state.esaUpdates.length, 1);
});

test('[9] deploy 已存在 ESA 记录回源过期时更新并记录日志', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    mkApp('app-git', 'site2', { name: 'Git App', customDomain: 'git.alanmaster.top', luckyEnabled: false }),
  ];
  writeCfg(cfg);
  state.esaRecords = [esaRecordRaw('git.alanmaster.top', 'site.nas.alanmaster.top')];
  state.tasks = [
    { TaskKey: 'T_CNAME', DNS: { Name: 'alidns' }, Records: [] },
    { TaskKey: 'T_AAAA', DNS: { Name: 'alidns' }, Records: [] },
  ];
  const logs = [];
  const result = await deployLib.deploy(cfg, 'app-git', ['esa'], logs, { record: false, skipSnapshot: true });
  assert.equal(result.hasError, false);
  assert.equal(state.esaRecords[0].data.value, 'site2.nas.alanmaster.top');
  const esaLog = logs.find((l) => l.step === 'ESA 加速域名');
  assert.ok(esaLog && /更新/.test(String(esaLog.detail)), JSON.stringify(logs));
});

// ======================== [10][51] planDeploy / deployBatch 范围一致 ========================

test('[10/51] 显式 appIds 全选不列/不删孤儿，省略 appIds 的全量计划与部署才清理孤儿', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    mkApp('A', 'appa', { esaEnabled: false }),
    mkApp('B', 'appb', { esaEnabled: false }),
  ];
  writeCfg(cfg);
  const ghost = {
    Key: managedKey('ghost'),
    Enable: true,
    Locations: ['http://192.168.1.99:8080'],
    Domains: ['ghost.nas.alanmaster.top'],
  };
  state.rules = [gatewayRule([buildLuckyProxy(cfg.apps[0], cfg), buildLuckyProxy(cfg.apps[1], cfg), ghost])];
  state.applyRulePut = true;

  const explicit = await deployLib.planDeploy(cfg, { appIds: ['A', 'B'], parts: ['lucky'] });
  assert.deepEqual(explicit.lucky.remove, [], '显式 appIds 不应把孤儿列入 remove');

  const fullPlan = await deployLib.planDeploy(cfg, { parts: ['lucky'] });
  assert.deepEqual(fullPlan.lucky.remove.map((x) => x.key), [managedKey('ghost')]);

  // 批量执行：带显式 appIds 的 planHash，实际不应删除孤儿
  const planRes = await http('/api/deploy/plan', {
    method: 'POST',
    body: { appIds: ['A', 'B'], parts: ['lucky'] },
  });
  assert.equal(planRes.status, 200);
  const batch = await http('/api/deploy', {
    method: 'POST',
    body: {
      appIds: ['A', 'B'],
      parts: ['lucky'],
      planHash: planRes.data.plan.planHash,
      confirm: true,
    },
  });
  assert.equal(batch.status, 200);
  assert.equal(batch.data.status, 'ok');
  const keysAfterBatch = (state.rules[0].ProxyList || []).map((p) => p.Key);
  assert.ok(keysAfterBatch.includes(managedKey('ghost')), '显式 appIds 批量部署应保留范围外托管项');
  assert.ok(keysAfterBatch.includes(managedKey('A')));
  assert.ok(keysAfterBatch.includes(managedKey('B')));

  // 全量部署（省略 appIds）：计划列出孤儿，执行后真正删除
  const fullPlanRes = await http('/api/deploy/plan', { method: 'POST', body: { parts: ['lucky'] } });
  assert.equal(fullPlanRes.status, 200);
  assert.deepEqual(fullPlanRes.data.plan.lucky.remove.map((x) => x.key), [managedKey('ghost')]);
  const full = await http('/api/deploy', {
    method: 'POST',
    body: { parts: ['lucky'], planHash: fullPlanRes.data.plan.planHash, confirm: true },
  });
  assert.equal(full.status, 200);
  const keysAfterFull = (state.rules[0].ProxyList || []).map((p) => p.Key);
  assert.ok(!keysAfterFull.includes(managedKey('ghost')), '全量部署应清理孤儿');
  assert.ok(keysAfterFull.includes(managedKey('A')));
  assert.ok(keysAfterFull.includes(managedKey('B')));
});

// ======================== [11] autoHeal 成功判定 ========================

test('[11] autoHeal：DDNS 失败不计 healed/ok、不写冷却；恢复后可重试成功', async () => {
  const cfg = baseConfig();
  cfg.scheduler.autoHeal = true;
  cfg.scheduler.autoHealCooldownSec = 600;
  cfg.scheduler.maxHealPerRun = 3;
  cfg.apps = [mkApp('heal', 'heal', { name: '自愈应用', luckyEnabled: false, esaEnabled: true })];
  writeCfg(cfg);
  state.rules = [gatewayRule([])];
  state.tasks = [{ TaskKey: 'T_CNAME', DNS: { Name: 'alidns' }, Records: [] }];
  state.ddnsPutFail = true;

  const first = await scheduler.runOnce('audit');
  assert.equal(first.issues, 1);
  assert.equal(first.healed, 0, 'DDNS 失败不应计为自愈成功');
  assert.ok(
    first.errors.some((item) => /DDNS CNAME/.test(String(item))),
    `errors 应包含 DDNS 失败：${JSON.stringify(first.errors)}`,
  );
  const ops = oplog.readOperations({ action: 'auto_heal' });
  assert.equal(ops.length, 1);
  assert.notEqual(ops[0].status, 'ok');
  assert.ok(ops[0].steps.some((step) => step && step.status === 'error'));

  // 未写冷却：把 ESA 记录清空模拟问题仍在，恢复 DDNS 后应立即重试成功
  state.esaRecords = [];
  state.ddnsPutFail = false;
  const second = await scheduler.runOnce('audit');
  assert.equal(second.issues, 1);
  assert.equal(second.healed, 1, `未写冷却应允许立即重试并自愈成功：${JSON.stringify(second.errors)}`);
  const ops2 = oplog.readOperations({ action: 'auto_heal' });
  assert.equal(ops2.length, 2);
  assert.equal(ops2[0].status, 'ok', '最新一条 auto_heal 应为 ok');
});

test('[11] autoHeal：ESA 回源未达到期望（更新未生效）判失败且不写冷却，修复后重试成功', async () => {
  const cfg = baseConfig();
  cfg.scheduler.autoHeal = true;
  cfg.scheduler.autoHealCooldownSec = 600;
  cfg.scheduler.maxHealPerRun = 3;
  cfg.apps = [mkApp('heal', 'heal', { name: '自愈应用', luckyEnabled: false, esaEnabled: true })];
  writeCfg(cfg);
  state.rules = [gatewayRule([])];
  state.esaRecords = [esaRecordRaw('heal.cdn.alanmaster.top', 'wrong.nas.alanmaster.top')];
  state.tasks = [
    {
      TaskKey: 'T_CNAME',
      DNS: { Name: 'alidns' },
      Records: [
        nestedRecord('CNAME', 'heal.cdn', { CNAMEContent: 'heal.cdn.alanmaster.top.a1.inittt.com' }),
      ],
    },
    { TaskKey: 'T_AAAA', DNS: { Name: 'alidns' }, Records: [] },
  ];
  state.esaUpdateNoop = true;

  const first = await scheduler.runOnce('audit');
  assert.equal(first.issues, 1);
  assert.equal(first.healed, 0, 'ESA 回源仍不一致不应计为自愈成功');
  assert.ok(
    first.errors.some((item) => /回源/.test(String(item))),
    `errors 应说明回源未达到期望：${JSON.stringify(first.errors)}`,
  );
  const ops = oplog.readOperations({ action: 'auto_heal' });
  assert.notEqual(ops[ops.length - 1].status, 'ok');

  // 恢复更新能力后应立即重试成功（未被冷却抑制）
  state.esaUpdateNoop = false;
  const second = await scheduler.runOnce('audit');
  assert.equal(second.issues, 1);
  assert.equal(second.healed, 1, `修复后应重试成功：${JSON.stringify(second.errors)}`);
  assert.equal(state.esaRecords[0].data.value, 'heal.nas.alanmaster.top');
  const ops2 = oplog.readOperations({ action: 'auto_heal' });
  assert.equal(ops2.length, 2);
  assert.equal(ops2[0].status, 'ok', '最新一条 auto_heal 应为 ok');
});

// ======================== [12][22][49] 调度器禁用后重新启用 ========================

test('[12/22/49] PATCH /api/scheduler/config 禁用后可重新启用，并遵循 EDGELINK_SCHEDULER=0', async () => {
  const cfg = baseConfig();
  cfg.scheduler.enabled = true;
  cfg.scheduler.healthIntervalSec = 3600;
  cfg.apps = [];
  writeCfg(cfg);
  scheduler.start();
  assert.equal(scheduler.isRunning(), true);

  let r = await http('/api/scheduler/config', { method: 'PATCH', body: { enabled: false } });
  assert.equal(r.status, 200);
  assert.equal(r.data.state.running, false);
  assert.equal(r.data.state.disabled, true);

  r = await http('/api/scheduler/config', {
    method: 'PATCH',
    body: { enabled: true, healthIntervalSec: 1800 },
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.state.running, true, '禁用后重新启用应启动调度器');
  assert.equal(r.data.state.disabled, false);
  assert.equal(r.data.state.tasks.health.intervalSec, 1800);
  scheduler.stop();

  // 启动时配置即禁用：通过 PATCH 启用同样应启动
  scheduler._resetForTests();
  const cfg2 = baseConfig();
  cfg2.scheduler.enabled = false;
  cfg2.apps = [];
  writeCfg(cfg2);
  scheduler.start();
  assert.equal(scheduler.isRunning(), false);
  r = await http('/api/scheduler/config', { method: 'PATCH', body: { enabled: true } });
  assert.equal(r.status, 200);
  assert.equal(r.data.state.running, true, '配置禁用启动后 PATCH 启用应启动调度器');
  scheduler.stop();

  // 环境变量禁用优先：PATCH 不应启动
  scheduler._resetForTests();
  process.env.EDGELINK_SCHEDULER = '0';
  try {
    r = await http('/api/scheduler/config', { method: 'PATCH', body: { enabled: true } });
    assert.equal(r.status, 200);
    assert.equal(r.data.state.running, false);
    assert.equal(r.data.state.disabled, true);
  } finally {
    delete process.env.EDGELINK_SCHEDULER;
    scheduler.stop();
  }
});

// ======================== [13] 旧版 esa-cname 诊断域外域名 ========================

test('[13] 旧版 esa-cname：域外 customDomain / externalDomain 返回 manual 且 fixable:false，fix 不报成功', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    mkApp('app-out', 'site', { name: 'Outside', customDomain: 'git.other.com', luckyEnabled: false }),
    mkApp('app-legacy', '', { name: 'Legacy', externalDomain: 'legacy.other.com', luckyEnabled: false }),
  ];
  writeCfg(cfg);
  state.esaRecords = [
    esaRecordRaw('git.other.com', 'site.nas.alanmaster.top'),
    esaRecordRaw('legacy.other.com', 'legacy.nas.alanmaster.top'),
  ];
  state.alidnsRecords = [];

  const r = await http('/api/diagnostics/esa-cname');
  assert.equal(r.status, 200);
  const out = r.data.items.find((i) => i.appId === 'app-out');
  assert.ok(out);
  assert.equal(out.status, 'manual');
  assert.equal(out.fixable, false);
  assert.match(String(out.message), /手动|根域/);
  const legacy = r.data.items.find((i) => i.appId === 'app-legacy');
  assert.ok(legacy);
  assert.equal(legacy.status, 'manual');
  assert.equal(legacy.fixable, false);

  // fix 路由：域外域名跳过 CNAME 时不得记为成功/已修复
  const fix = await http('/api/diagnostics/esa-cname/fix', {
    method: 'POST',
    body: { appId: 'app-out' },
  });
  assert.equal(fix.status, 200);
  assert.equal(fix.data.fixed, false);
  assert.equal(fix.data.manual, true);
  const logsRes = await http('/api/logs');
  const entry = (logsRes.data.logs || []).find((l) => l.step === '自愈修复 ESA CNAME');
  assert.ok(entry, '应写入服务端日志');
  assert.notEqual(entry.status, 'ok', '跳过 CNAME 不得记录为成功');

  // 根域内应用 DDNS 同步失败同样不得记成功
  const cfg2 = baseConfig();
  cfg2.apps = [mkApp('app-in', 'inapp', { name: 'Inside', luckyEnabled: false })];
  writeCfg(cfg2);
  state.esaRecords = [];
  state.tasks = [];
  const fix2 = await http('/api/diagnostics/esa-cname/fix', {
    method: 'POST',
    body: { appId: 'app-in' },
  });
  assert.equal(fix2.status, 200);
  assert.equal(fix2.data.fixed, false);
  assert.ok(fix2.data.ddns && fix2.data.ddns.error);
  const logsRes2 = await http('/api/logs');
  const entry2 = (logsRes2.data.logs || [])
    .filter((l) => l.step === '自愈修复 ESA CNAME')
    .pop();
  assert.ok(entry2);
  assert.equal(entry2.status, 'error');
});

// ======================== [14] stepDdns 校验 CNAME 指向 ========================

test('[14] 七步诊断 stepDdns 校验 CNAME 指向：旧节点 fail 且 fixAction=esa-cname-fix，更新后 ok', async () => {
  const cfg = baseConfig();
  cfg.apps = [mkApp('app-1', 'appone', { name: 'App One' })];
  writeCfg(cfg);
  state.rules = [gatewayRule([buildLuckyProxy(cfg.apps[0], cfg)])];
  state.esaRecords = [
    esaRecordRaw('appone.cdn.alanmaster.top', 'appone.nas.alanmaster.top', 'new.a1.inittt.com'),
  ];
  state.esaCerts = [
    {
      id: 'cert-esa',
      commonName: '*.cdn.alanmaster.top',
      sans: ['*.cdn.alanmaster.top'],
      notAfter: new Date(Date.now() + 90 * 86400000).toISOString(),
    },
  ];
  state.tasks = [
    {
      TaskKey: 'T_CNAME',
      DNS: { Name: 'alidns' },
      Records: [nestedRecord('CNAME', 'appone.cdn', { CNAMEContent: 'old.a1.inittt.com' })],
    },
    {
      TaskKey: 'T_AAAA',
      DNS: { Name: 'alidns' },
      Records: [nestedRecord('AAAA', 'appone.nas', { ipv6Address: '{ipv6Addr}' })],
    },
  ];

  let r = await http('/api/apps/app-1/diagnose');
  assert.equal(r.status, 200);
  let ddns = r.data.steps.find((s) => s.key === 'ddns');
  assert.equal(ddns.status, 'fail');
  assert.equal(ddns.fixable, true);
  assert.equal(ddns.fixAction, 'esa-cname-fix');
  assert.match(ddns.detail, /old\.a1\.inittt\.com/);
  assert.match(ddns.detail, /new\.a1\.inittt\.com/);

  // 修正为期望节点后应通过
  state.tasks[0].Records = [
    nestedRecord('CNAME', 'appone.cdn', { CNAMEContent: 'new.a1.inittt.com' }),
  ];
  r = await http('/api/apps/app-1/diagnose');
  ddns = r.data.steps.find((s) => s.key === 'ddns');
  assert.equal(ddns.status, 'ok');
  assert.equal(ddns.fixable, false);
});

// ======================== [15] audit/fix purgeOrphans dryRun ========================

test('[15] audit/fix purgeOrphans 无孤儿时也立即 dryRun，不执行普通修复', async () => {
  const cfg = baseConfig();
  cfg.apps = [mkApp('app-1', 'appone', { esaEnabled: false, luckyEnabled: true })];
  writeCfg(cfg);
  state.rules = [gatewayRule([])];

  const r = await http('/api/audit/fix', { method: 'POST', body: { purgeOrphans: true } });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.dryRun, true);
  assert.deepEqual(r.data.willRemove, []);
  assert.equal(state.rulePuts.length, 0, '无孤儿 dryRun 不得执行普通 Lucky 修复');
});

// ======================== [16] audit/fix 失败不报已修复 ========================

test('[16] audit/fix：enableEsaDomain 的 DDNS/AAAA 失败以 error 记录且不加入 fixed', async () => {
  const cfg = baseConfig();
  cfg.apps = [mkApp('app-1', 'appone', { esaEnabled: true, luckyEnabled: false })];
  writeCfg(cfg);
  state.rules = [gatewayRule([])];
  state.esaRecords = [];
  state.tasks = [{ TaskKey: 'T_CNAME', DNS: { Name: 'alidns' }, Records: [] }];
  state.ddnsPutFail = true;

  const r = await http('/api/audit/fix', { method: 'POST', body: { appId: 'app-1' } });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.deepEqual(r.data.fixed, []);
  assert.equal(r.data.errors.length, 1);
  assert.ok(r.data.logs.some((l) => l && l.status === 'error'));
  const ops = oplog.readOperations({ action: 'audit_fix' });
  assert.equal(ops.length, 1);
  assert.notEqual(ops[0].status, 'ok');
});

// ======================== [17] audit/fix 孤儿清理响应保留日志 ========================

test('[17] audit/fix 清理孤儿后无其它可修项时保留清理日志并说明孤儿数量', async () => {
  const cfg = baseConfig();
  cfg.apps = [];
  cfg.esa.siteId = '';
  writeCfg(cfg);
  state.rules = [
    gatewayRule([
      {
        Key: managedKey('ghost'),
        Enable: true,
        Locations: ['http://192.168.1.99:8080'],
        Domains: ['ghost.nas.alanmaster.top'],
      },
    ]),
  ];

  const r = await http('/api/audit/fix', {
    method: 'POST',
    body: { purgeOrphans: true, confirm: 'yes-i-am-sure' },
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(state.rulePuts.length, 1);
  assert.equal(r.data.cleanedOrphans, 1);
  assert.ok(Array.isArray(r.data.logs) && r.data.logs.length > 0);
  assert.ok(r.data.logs.some((l) => l.step === '孤儿 Lucky 子规则' && l.status === 'ok'));
  assert.match(String(r.data.message), /孤儿/);
});

// ======================== [18] PATCH preview 清理预告 ========================

test('[18] PATCH preview 清理预告与真实执行共用判定（prefix / 域外 / migrate）', async () => {
  // 1) 根域内 customDomain 改 prefix：只清理旧 AAAA，不删 ESA/CNAME
  let cfg = baseConfig();
  cfg.apps = [
    mkApp('app-cd', 'site', {
      name: 'Git App',
      customDomain: 'git.alanmaster.top',
      luckyEnabled: false,
      esaEnabled: false,
    }),
  ];
  writeCfg(cfg);
  state.rules = [gatewayRule([])];
  let r = await http('/api/apps/app-cd?preview=1', { method: 'PATCH', body: { prefix: 'site2' } });
  assert.equal(r.status, 200);
  assert.equal(r.data.plan.willDeleteOldCdn, false);
  assert.equal(r.data.plan.willDeleteOldDdnsCname, false);
  assert.equal(r.data.plan.willDeleteOldDdnsAaaa, true);
  assert.deepEqual(r.data.plan.willDeleteOldDdnsTargets, [{ sub: 'site.nas', type: 'AAAA' }]);
  assert.equal(state.ddnsPuts.length, 0, 'preview 不应改写 DDNS');

  state.tasks = [
    {
      TaskKey: 'T_CNAME',
      DNS: { Name: 'alidns' },
      Records: [nestedRecord('AAAA', 'site.nas', { ipv6Address: '{ipv6Addr}' })],
    },
  ];
  const real = await http('/api/apps/app-cd', { method: 'PATCH', body: { prefix: 'site2' } });
  assert.equal(real.status, 200);
  assert.ok(state.ddnsPuts.length >= 1, '真实执行应清理旧 AAAA');
  const ddnsLog = real.data.logs.find((l) => l.step === 'DDNS 旧记录');
  assert.ok(ddnsLog);
  assert.match(String(ddnsLog.detail), /site\.nas \(AAAA\)/);

  // 2) 域外 customDomain 改域名（esaEnabled:false）：删除旧 ESA，不删 CNAME；未启用 ESA 且
  //    prefix 未变（新旧派生目标同为 site.nas）不预删 prefix AAAA
  cfg = baseConfig();
  cfg.apps = [
    mkApp('app-out', 'site', {
      name: 'Out App',
      customDomain: 'git.other.com',
      luckyEnabled: false,
      esaEnabled: false,
    }),
  ];
  writeCfg(cfg);
  state.rules = [gatewayRule([])];
  r = await http('/api/apps/app-out?preview=1', {
    method: 'PATCH',
    body: { customDomain: 'git2.other.com' },
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.plan.willDeleteOldCdn, true);
  assert.equal(r.data.plan.willDeleteOldDdnsCname, false);
  assert.equal(r.data.plan.willDeleteOldDdnsAaaa, false);
  assert.deepEqual(r.data.plan.willDeleteOldDdnsTargets, []);

  // 3) migrate=1：不预告清理
  cfg = baseConfig();
  cfg.apps = [mkApp('app-legacy', 'site', { name: 'Legacy', luckyEnabled: false, esaEnabled: false })];
  writeCfg(cfg);
  r = await http('/api/apps/app-legacy?preview=1&migrate=1', {
    method: 'PATCH',
    body: { prefix: 'site2' },
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.plan.willDeleteOldCdn, false);
  assert.equal(r.data.plan.willDeleteOldDdnsCname, false);
  assert.equal(r.data.plan.willDeleteOldDdnsAaaa, false);
  assert.deepEqual(r.data.plan.willDeleteOldDdnsTargets, []);

  // 4) legacy 非 migrate 改 prefix：预告删除旧 ESA + CNAME + AAAA
  r = await http('/api/apps/app-legacy?preview=1', { method: 'PATCH', body: { prefix: 'site2' } });
  assert.equal(r.status, 200);
  assert.equal(r.data.plan.willDeleteOldCdn, true);
  assert.equal(r.data.plan.willDeleteOldDdnsCname, true);
  assert.equal(r.data.plan.willDeleteOldDdnsAaaa, true);
  assert.deepEqual(r.data.plan.willDeleteOldDdnsTargets, [
    { sub: 'site.cdn', type: 'CNAME' },
    { sub: 'site.nas', type: 'AAAA' },
  ]);
});

// ======================== [23] 部署/DDNS 通知事件 ========================

test('[23] 单应用部署失败 / 部分失败 / DDNS 失败触发对应通知事件', async () => {
  // 1) 单应用失败 -> deploy_failed
  let cfg = baseConfig();
  cfg.apps = [mkApp('app-fail', 'failapp', { esaEnabled: false })];
  cfg.notifications = notifyConfig(['deploy_failed']);
  writeCfg(cfg);
  state.rulesFail = true;
  const failed = await http('/api/deploy', {
    method: 'POST',
    body: { appId: 'app-fail', parts: ['lucky'] },
  });
  assert.ok(failed.status >= 400);
  assert.ok(
    await waitFor(() => state.hookCalls.some((h) => h.body && h.body.event === 'deploy_failed')),
    `应发送 deploy_failed 通知：${JSON.stringify(state.hookCalls)}`,
  );
  let call = state.hookCalls.find((h) => h.body && h.body.event === 'deploy_failed');
  assert.equal(call.body.target, 'app-fail');
  assert.match(String(call.body.title), /部署失败/);

  // 2) 单应用部分失败 -> deploy_partial
  state.hookCalls = [];
  notify.clearNotificationState();
  cfg = baseConfig();
  cfg.apps = [mkApp('app-part', 'partapp', { name: 'Part App', luckyEnabled: true, esaEnabled: true })];
  cfg.notifications = notifyConfig(['deploy_partial']);
  writeCfg(cfg);
  state.rulesFail = false;
  state.rules = [gatewayRule([])];
  state.esaCerts = [
    {
      id: 'cert',
      commonName: '*.cdn.alanmaster.top',
      sans: ['*.cdn.alanmaster.top'],
      notAfter: new Date(Date.now() + 30 * 86400000).toISOString(),
    },
  ];
  state.esaCreateFail = true;
  const partial = await http('/api/deploy', {
    method: 'POST',
    body: { appId: 'app-part', parts: ['lucky', 'esa'] },
  });
  assert.equal(partial.status, 200);
  assert.equal(partial.data.status, 'partial');
  assert.ok(
    await waitFor(() => state.hookCalls.some((h) => h.body && h.body.event === 'deploy_partial')),
    `应发送 deploy_partial 通知：${JSON.stringify(state.hookCalls)}`,
  );
  call = state.hookCalls.find((h) => h.body && h.body.event === 'deploy_partial');
  assert.equal(call.body.target, 'app-part');

  // 3) DDNS 失败 -> ddns_error（及 deploy_failed）
  state.hookCalls = [];
  notify.clearNotificationState();
  cfg = baseConfig();
  cfg.apps = [mkApp('app-ddns', 'ddnsapp', { name: 'DDNS App', luckyEnabled: false, esaEnabled: true })];
  cfg.notifications = notifyConfig(['ddns_error', 'deploy_failed']);
  writeCfg(cfg);
  state.rules = [gatewayRule([])];
  state.esaCerts = [
    {
      id: 'cert',
      commonName: '*.cdn.alanmaster.top',
      sans: ['*.cdn.alanmaster.top'],
      notAfter: new Date(Date.now() + 30 * 86400000).toISOString(),
    },
  ];
  state.esaCreateFail = false;
  state.tasks = [];
  const ddnsRes = await http('/api/deploy', {
    method: 'POST',
    body: { appId: 'app-ddns', parts: ['esa'] },
  });
  assert.ok(ddnsRes.status >= 400);
  assert.ok(
    await waitFor(() => state.hookCalls.some((h) => h.body && h.body.event === 'ddns_error')),
    `应发送 ddns_error 通知：${JSON.stringify(state.hookCalls)}`,
  );
  call = state.hookCalls.find((h) => h.body && h.body.event === 'ddns_error');
  assert.equal(call.body.target, 'app-ddns');
  assert.ok(await waitFor(() => state.hookCalls.some((h) => h.body && h.body.event === 'deploy_failed')));
});

test('[23] 批量部署部分失败触发 deploy_partial；routes/ddns.js 写入失败触发 ddns_error', async () => {
  // 1) 批量部分失败 -> deploy_partial（target=batch）
  let cfg = baseConfig();
  cfg.apps = [
    mkApp('app-a', 'appa', { name: 'App A', luckyEnabled: false, esaEnabled: false }),
    mkApp('app-b', 'appb', { name: 'App B', luckyEnabled: false, esaEnabled: true }),
  ];
  cfg.notifications = notifyConfig(['deploy_partial']);
  writeCfg(cfg);
  state.rules = [gatewayRule([])];
  state.esaCerts = [
    {
      id: 'cert',
      commonName: '*.cdn.alanmaster.top',
      sans: ['*.cdn.alanmaster.top'],
      notAfter: new Date(Date.now() + 30 * 86400000).toISOString(),
    },
  ];
  state.esaCreateFail = true;
  const planRes = await http('/api/deploy/plan', {
    method: 'POST',
    body: { appIds: ['app-a', 'app-b'], parts: ['esa'] },
  });
  assert.equal(planRes.status, 200);
  const batch = await http('/api/deploy', {
    method: 'POST',
    body: {
      appIds: ['app-a', 'app-b'],
      parts: ['esa'],
      planHash: planRes.data.plan.planHash,
      confirm: true,
    },
  });
  assert.equal(batch.status, 200);
  assert.equal(batch.data.status, 'partial');
  assert.ok(
    await waitFor(() => state.hookCalls.some((h) => h.body && h.body.event === 'deploy_partial')),
    `批量部分失败应发送 deploy_partial：${JSON.stringify(state.hookCalls)}`,
  );
  let call = state.hookCalls.find((h) => h.body && h.body.event === 'deploy_partial');
  assert.equal(call.body.target, 'batch');

  // 2) routes/ddns.js TXT 写入失败 -> ddns_error
  state.hookCalls = [];
  notify.clearNotificationState();
  cfg = baseConfig();
  cfg.notifications = notifyConfig(['ddns_error']);
  writeCfg(cfg);
  state.tasks = [];
  const txt = await http('/api/lucky/ddns/txt', {
    method: 'POST',
    body: { subDomain: '_acme-challenge', content: 'value', siteRoot: 'alanmaster.top' },
  });
  assert.ok(txt.status >= 400);
  assert.ok(
    await waitFor(() => state.hookCalls.some((h) => h.body && h.body.event === 'ddns_error')),
    `TXT 写入失败应发送 ddns_error：${JSON.stringify(state.hookCalls)}`,
  );
  call = state.hookCalls.find((h) => h.body && h.body.event === 'ddns_error');
  assert.match(String(call.body.target), /_acme-challenge/);
});
