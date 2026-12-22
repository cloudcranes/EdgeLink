// R2 核心正确性修复第二阶段回归（B5–B9，离线）：
// B5 PATCH /api/apps/:id prefix 格式/重复/冲突校验（含 customDomain/派生 host），失败不写盘不部署；部署失败不再吞错；
// B6 PATCH / batch-patch / 模板导入 deploy 路径复用 ESA 证书预检（未覆盖/过期 400 不写盘不部署）；
// B7 planDeploy / POST /api/deploy/plan 纳入 ESA 证书门控，快照 restore redeploy 与备份 import redeploy 被拒；
// B8 部署/预演/巡检修复/诊断修复/调度自愈统一 DDNS remark，修复后 plan 收敛为 unchanged；
// B9 单应用诊断 stepEsa 对所有 esaEnabled!==false 应用校验回源（错/空均 fail，esaEnabled=false skip）。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；
// global.fetch mock（测试服务器自身请求走 realFetch）；收尾关闭 server、恢复 Module._load 与 fetch、清定时器、删临时目录。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-r2-core2-'));
const CFG = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

const DAY = 86400000;

// ---- 共享 mock 状态（每个测试 beforeEach 重置） ----
const state = {
  rules: [],
  rulesFail: false,
  rulePuts: [],
  rulePosts: [],
  esaRecords: [],
  esaCertificates: [],
  esaCertError: '',
  esaCertCalls: 0,
  esaCreates: [],
  esaUpdates: [],
  esaDeletes: [],
  tasks: [],
  taskDetailByKey: {},
  listStripsContent: false,
  taskDetailFail: false,
  taskDetailEmpty: false,
  taskDetailFailKeys: [],
  taskDetailFailAfter: 0,
  taskDetailCalls: 0,
  ddnsPuts: [],
  ddnsPutFail: false,
  ssl: [],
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
    state.esaCertCalls += 1;
    if (state.esaCertError) throw new Error(state.esaCertError);
    return { body: { result: clone(state.esaCertificates) } };
  }
  async createRecord(req) {
    state.esaCreates.push(req);
    const recordName = req && req.recordName;
    if (!state.esaRecords.some((r) => r.recordName === recordName)) {
      state.esaRecords.push({
        recordId: `esa-${recordName}`,
        recordName,
        recordType: (req && req.type) || 'CNAME',
        data: { value: (req && req.data && req.data.value) || '' },
        recordCname: `${recordName}.a1.inittt.com`,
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
    state.esaUpdates.push(req);
    const rec = state.esaRecords.find(
      (r) => String(r.recordId) === String(req.recordId) || r.recordName === req.recordName,
    );
    if (rec && req.data && req.data.value !== undefined) {
      rec.data = { ...(rec.data || {}), value: req.data.value };
    }
    return { body: {} };
  }
  async deleteRecord(req) {
    state.esaDeletes.push(req.recordId);
    state.esaRecords = state.esaRecords.filter((r) => String(r.recordId) !== String(req.recordId));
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
const deployLib = require('../lib/deploy');
const ddnsLib = require('../lib/ddns');
const certs = require('../lib/certs');
const scheduler = require('../lib/scheduler');
const health = require('../lib/health');
const notify = require('../lib/notify');
const oplog = require('../lib/oplog');
const logsStore = require('../lib/logs');
const snapshots = require('../lib/snapshots');
const { GATEWAY_RULE_NAME, PROXY_KEY_PREFIX } = require('../lib/constants');
const { clearLuckyTokenCache } = require('../lib/lucky');
const { _resetAuthRateLimit } = require('../middleware/auth');
const packageVersion = require('../package.json').version;

const { defaultConfig } = configMod;
const realFetch = global.fetch;
let serverOrigin = null;
let httpServer = null;
let baseUrl = '';

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function jsonResponse(status, payload) {
  const text = JSON.stringify(payload);
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

function findTask(key) {
  let task = state.tasks.find((t) => t.TaskKey === key);
  if (!task) {
    task = { TaskKey: key, DNS: { Name: 'alidns' }, Records: [] };
    state.tasks.push(task);
  }
  if (!Array.isArray(task.Records)) task.Records = [];
  return task;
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
    payload = { ret: 0, token: 'fresh-lucky-token' };
  } else if (api === '/api/webservice/rules' && method === 'GET') {
    payload = state.rulesFail
      ? { ret: 1, msg: 'Lucky 不可用' }
      : { ret: 0, ruleList: clone(state.rules) };
  } else if (api === '/api/webservice/rules' && method === 'POST') {
    state.rulePosts.push(body);
    payload = { ret: 0, ruleKey: (body && body.RuleKey) || 'created-rule-key' };
  } else if (/^\/api\/webservice\/rule\//.test(api) && method === 'PUT') {
    state.rulePuts.push(body);
    const key = decodeURIComponent(api.slice('/api/webservice/rule/'.length));
    const ruleKey = body && body.RuleKey ? body.RuleKey : key;
    const idx = state.rules.findIndex((r) => r.RuleKey === ruleKey || r.RuleKey === key);
    if (idx >= 0) state.rules[idx] = clone(body);
    else if (body) state.rules.push(clone(body));
    payload = { ret: 0 };
  } else if (api === '/api/ddnstasklist' && method === 'GET') {
    const tasks = state.listStripsContent
      ? state.tasks.map((task) => ({
          ...clone(task),
          Records: (Array.isArray(task.Records) ? task.Records : []).map((record) => {
            const d = record && record.SyncRecordData && typeof record.SyncRecordData === 'object'
              ? record.SyncRecordData
              : record || {};
            // 真实 Lucky list 记录只有扁平字段，不含 SyncRecordData/CNAMEContent/ipv6Address
            return {
              Remark: d.remark || record.Remark || '',
              DomainName: d.DomainName || record.DomainName || '',
              SubDomain: d.SubDomainName || record.SubDomain || '',
              UpdateStatus: 0,
              Type: d.type || record.Type || '',
              Key: record.Key,
              Line: d.line || record.Line || '',
              Enable: true,
            };
          }),
        }))
      : state.tasks;
    payload = { ret: 0, data: clone(tasks) };
  } else if (/^\/api\/ddns\/task\//.test(api) && method === 'GET') {
    const key = decodeURIComponent(api.slice('/api/ddns/task/'.length));
    state.taskDetailCalls += 1;
    if (
      state.taskDetailFail ||
      state.taskDetailFailKeys.includes(key) ||
      (state.taskDetailFailAfter > 0 && state.taskDetailCalls > state.taskDetailFailAfter)
    ) {
      payload = { ret: 1, msg: '任务明细读取失败' };
    } else if (state.taskDetailEmpty) {
      payload = { ret: 0 };
    } else {
      const task =
        state.taskDetailByKey[key] ||
        state.tasks.find((t) => t.TaskKey === key) || { TaskKey: key, DNS: { Name: 'alidns' }, Records: [] };
      payload = { ret: 0, task: clone(task) };
    }
  } else if (api === '/api/ddns' && method === 'PUT') {
    const key = u.searchParams.get('key') || '';
    state.ddnsPuts.push({ key, body });
    if (state.ddnsPutFail) throw new Error('DDNS 写入失败（mock）');
    const task = findTask(key);
    task.Records = clone((body && body.Records) || []);
    payload = { ret: 0 };
  } else if (/^\/api\/ddns\/manualSync\//.test(api)) {
    payload = { ret: 0 };
  } else if (api === '/api/ssl' && method === 'GET') {
    payload = { ret: 0, list: clone(state.ssl) };
  }
  return jsonResponse(200, payload);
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
  return { status: res.status, data, text };
}

function baseConfig() {
  const cfg = defaultConfig();
  cfg.lucky.baseUrl = 'http://192.168.1.107:16601';
  cfg.lucky.pathPrefix = '/master';
  cfg.lucky.openToken = 'test-lucky-open-token';
  cfg.lucky.account = '';
  cfg.lucky.password = '';
  cfg.lucky.ddnsTasks = { ipv6: 'T_AAAA', esa: 'T_CNAME', other: '' };
  cfg.esa.accessKeyId = 'ak';
  cfg.esa.accessKeySecret = 'sk';
  cfg.esa.siteId = 123;
  cfg.esa.rootDomain = 'alanmaster.top';
  cfg.gateway.ruleKey = 'gw-key';
  cfg.gateway.listenPort = 8443;
  cfg.metrics.enabled = false;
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

function esaRecordRaw(name, value, cname) {
  return {
    recordId: `esa-${name}`,
    recordName: name,
    recordType: 'CNAME',
    data: { value: value == null ? '' : value },
    recordCname: cname === undefined ? `${name}.a1.inittt.com` : cname,
    proxied: true,
    hostPolicy: 'follow_origin_domain',
    ttl: 1,
    recordSourceType: 'Domain',
    bizName: 'web',
  };
}

function esaCert(notAfter, sans = ['*.cdn.alanmaster.top'], commonName = '') {
  return {
    id: 'cert-1',
    name: 'esa cert',
    commonName: commonName || sans[0] || '',
    sans,
    notAfter,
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

function ddnsTask(key, type) {
  return { TaskKey: key, DNS: { Name: 'alidns' }, Records: [] };
}

function writeCfg(cfg) {
  fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2), 'utf8');
}

function readCfgFile() {
  return JSON.parse(fs.readFileSync(CFG, 'utf8'));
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
  state.rules = [];
  state.rulesFail = false;
  state.rulePuts = [];
  state.rulePosts = [];
  state.esaRecords = [];
  state.esaCertificates = [];
  state.esaCertError = '';
  state.esaCertCalls = 0;
  state.esaCreates = [];
  state.esaUpdates = [];
  state.esaDeletes = [];
  state.tasks = [];
  state.taskDetailByKey = {};
  state.listStripsContent = false;
  state.taskDetailFail = false;
  state.taskDetailEmpty = false;
  state.taskDetailFailKeys = [];
  state.taskDetailFailAfter = 0;
  state.taskDetailCalls = 0;
  state.ddnsPuts = [];
  state.ddnsPutFail = false;
  state.ssl = [];
  state.fetchCalls = [];
}

function clearLiveChecks() {
  for (const st of server.liveCheckState.values()) {
    if (st && st.timer) clearTimeout(st.timer);
  }
  server.liveCheckState.clear();
}

function recordBySub(type, sub) {
  for (const task of state.tasks) {
    for (const record of task.Records || []) {
      const d = record && record.SyncRecordData ? record.SyncRecordData : record;
      if (d && String(d.type || '').toUpperCase() === type && d.SubDomainName === sub) return d;
    }
  }
  return null;
}

function remarkBySub(type, sub) {
  const d = recordBySub(type, sub);
  return d ? String(d.remark || '') : null;
}

function esaStepOfDiagnose(data) {
  return (data.steps || []).find((step) => step.key === 'esa');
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
  clearLuckyTokenCache();
  _resetAuthRateLimit();
  oplog.clearOperations();
  logsStore.getServerLogs().length = 0;
  clearTmpFiles();
  clearLiveChecks();
  resetState();
  writeCfg(baseConfig());
});

afterEach(() => {
  clearLiveChecks();
  clearLuckyTokenCache();
  scheduler._resetForTests();
});

// ======================== B5：PATCH prefix 校验 / 冲突 / 失败语义 ========================

test('B5 PATCH prefix：非法格式/重复/与其它应用 host 冲突返回 400 且不写盘不部署；合法变更可成功', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    mkApp('app-1', 'a1', { name: 'App One', luckyEnabled: false, esaEnabled: true }),
    mkApp('app-2', 'a2', {
      name: 'App Two',
      luckyEnabled: false,
      esaEnabled: true,
      customDomain: 'taken.cdn.alanmaster.top',
      originHostHeader: 'taken2.nas.alanmaster.top',
    }),
  ];
  writeCfg(cfg);
  state.rules = [gatewayRule([])];
  state.tasks = [ddnsTask('T_CNAME', 'CNAME'), ddnsTask('T_AAAA', 'AAAA')];
  // 证书齐全，确保以下拒绝只来自 prefix 校验/冲突，而非证书门控
  state.esaCertificates = [esaCert(new Date(Date.now() + 60 * DAY).toISOString(), ['*.cdn.alanmaster.top'])];

  const beforeApps = readCfgFile().apps;
  for (const bad of ['', '   ', 'bad prefix', 'bad/prefix', '*.wild', 'a.b', '-bad', 'bad-']) {
    const r = await http('/api/apps/app-1', { method: 'PATCH', body: { prefix: bad } });
    assert.equal(r.status, 400, `非法 prefix ${JSON.stringify(bad)} 应返回 400：${r.text}`);
    assert.equal(r.data.ok, false);
    assert.match(String(r.data.error || ''), /前缀|格式/);
    assert.deepEqual(readCfgFile().apps, beforeApps, `非法 prefix ${JSON.stringify(bad)} 不得写盘`);
  }

  // 与其它应用 prefix 重复
  let r = await http('/api/apps/app-1', { method: 'PATCH', body: { prefix: 'a2' } });
  assert.equal(r.status, 400, r.text);
  assert.match(String(r.data.error || ''), /前缀|冲突|已存在/);
  assert.deepEqual(readCfgFile().apps, beforeApps);

  // 派生 cdnDomain 与其它应用 customDomain 冲突
  r = await http('/api/apps/app-1', { method: 'PATCH', body: { prefix: 'taken' } });
  assert.equal(r.status, 400, r.text);
  assert.match(String(r.data.error || ''), /冲突|已存在|taken/);
  assert.deepEqual(readCfgFile().apps, beforeApps);

  // 派生 nasDomain 与其它应用 originHost 冲突
  r = await http('/api/apps/app-1', { method: 'PATCH', body: { prefix: 'taken2' } });
  assert.equal(r.status, 400, r.text);
  assert.match(String(r.data.error || ''), /冲突|已存在|taken2/);
  assert.deepEqual(readCfgFile().apps, beforeApps);
  assert.equal(state.rulePuts.length, 0, '校验失败不得触发部署写入 Lucky');
  assert.equal(state.rulePosts.length, 0);
  assert.equal(state.esaCreates.length, 0, '校验失败不得触发 ESA 创建');
  assert.equal(state.esaUpdates.length, 0);
  assert.equal(state.esaDeletes.length, 0, '校验失败不得清理旧 ESA 域名');
  assert.equal(state.ddnsPuts.length, 0, '校验失败不得清理/写入 DDNS');

  // 合法变更：证书覆盖新域名，正常落盘并部署
  r = await http('/api/apps/app-1', { method: 'PATCH', body: { prefix: 'a3' } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.app.prefix, 'a3');
  assert.equal(readCfgFile().apps.find((a) => a.id === 'app-1').prefix, 'a3');
  assert.ok(state.esaCreates.some((c) => c.recordName === 'a3.cdn.alanmaster.top'), '合法变更应部署新 ESA 域名');
});

test('B5 PATCH 部署抛错不再吞掉返回 ok（返回失败且记录 app_patch failed）', async () => {
  const cfg = baseConfig();
  cfg.apps = [mkApp('app-1', 'p1', { name: 'Patch Fail', luckyEnabled: true, esaEnabled: false })];
  writeCfg(cfg);
  state.rulesFail = true;

  const r = await http('/api/apps/app-1', { method: 'PATCH', body: { name: 'Patch Fail Renamed' } });
  assert.ok(r.status >= 400, `部署失败应返回非 2xx，实际 ${r.status}：${r.text}`);
  assert.equal(r.data.ok, false);
  assert.match(String(r.data.error || ''), /同步失败|Lucky/);
  const ops = oplog.readOperations({ action: 'app_patch' });
  assert.ok(ops.length >= 1 && ops[ops.length - 1].status === 'failed', '应记录 app_patch failed');
});

// ======================== B6：ESA 证书预检覆盖 PATCH / batch-patch / 模板导入 ========================

test('B6 lib/certs 导出共享 precheckEsaCertsForApps，未覆盖/过期返回阻断列表且尊重 esaEnabled/siteId', async () => {
  assert.equal(typeof certs.precheckEsaCertsForApps, 'function', '应导出 precheckEsaCertsForApps');
  const cfg = baseConfig();
  const app = mkApp('app-1', 'appone', { esaEnabled: true });
  state.esaCertificates = [];
  const missing = await certs.precheckEsaCertsForApps(cfg, [app]);
  assert.ok(Array.isArray(missing));
  assert.ok(missing.some((m) => /未覆盖/.test(m) && m.includes('appone.cdn.alanmaster.top')), JSON.stringify(missing));

  const expiredIso = new Date(Date.now() - 2 * DAY).toISOString();
  state.esaCertificates = [esaCert(expiredIso, ['*.cdn.alanmaster.top'])];
  const expired = await certs.precheckEsaCertsForApps(cfg, [app]);
  assert.ok(expired.some((m) => /已过期/.test(m) && m.includes(expiredIso)), JSON.stringify(expired));

  state.esaCertificates = [esaCert(new Date(Date.now() + 60 * DAY).toISOString(), ['*.cdn.alanmaster.top'])];
  assert.deepEqual(await certs.precheckEsaCertsForApps(cfg, [app]), []);
  assert.deepEqual(await certs.precheckEsaCertsForApps(cfg, [{ ...app, esaEnabled: false }]), []);
  assert.deepEqual(await certs.precheckEsaCertsForApps({ ...cfg, esa: { ...cfg.esa, siteId: '' } }, [app]), []);
});

test('B6 PATCH：域名变更或 esaEnabled false→true，证书未覆盖/过期返回 400 且不写盘不部署', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    mkApp('app-1', 'p1', { name: 'Patch Cert', luckyEnabled: false, esaEnabled: true }),
    mkApp('app-2', 'e2', { name: 'Enable Cert', luckyEnabled: false, esaEnabled: false }),
  ];
  writeCfg(cfg);
  state.rules = [gatewayRule([])];
  state.tasks = [ddnsTask('T_CNAME', 'CNAME'), ddnsTask('T_AAAA', 'AAAA')];
  state.esaCertificates = [];

  let beforeApps = readCfgFile().apps;
  let r = await http('/api/apps/app-1', { method: 'PATCH', body: { prefix: 'p2' } });
  assert.equal(r.status, 400, r.text);
  assert.match(String(r.data.error || ''), /证书|未覆盖/);
  assert.deepEqual(readCfgFile().apps, beforeApps, '证书未覆盖不得写盘');
  assert.equal(state.esaCreates.length, 0);
  assert.equal(state.esaUpdates.length, 0);
  assert.equal(state.esaDeletes.length, 0, '预检失败不得清理旧域名');
  assert.equal(state.esaCertCalls, 1);

  const expiredIso = new Date(Date.now() - 2 * DAY).toISOString();
  state.esaCertificates = [esaCert(expiredIso, ['*.cdn.alanmaster.top'])];
  beforeApps = readCfgFile().apps;
  r = await http('/api/apps/app-1', { method: 'PATCH', body: { prefix: 'p2' } });
  assert.equal(r.status, 400, r.text);
  assert.match(String(r.data.error || ''), /已过期/);
  assert.ok(String(r.data.error || '').includes(expiredIso));
  assert.deepEqual(readCfgFile().apps, beforeApps);
  assert.equal(state.esaCreates.length, 0);

  // false→true 且未覆盖
  state.esaCertificates = [esaCert(new Date(Date.now() + 60 * DAY).toISOString(), ['p2.cdn.alanmaster.top'])];
  beforeApps = readCfgFile().apps;
  r = await http('/api/apps/app-2', { method: 'PATCH', body: { esaEnabled: true } });
  assert.equal(r.status, 400, r.text);
  assert.match(String(r.data.error || ''), /证书|未覆盖/);
  assert.equal(readCfgFile().apps.find((a) => a.id === 'app-2').esaEnabled, false);
  assert.deepEqual(readCfgFile().apps, beforeApps);

  // false→true 且过期
  state.esaCertificates = [esaCert(expiredIso, ['e2.cdn.alanmaster.top'])];
  r = await http('/api/apps/app-2', { method: 'PATCH', body: { esaEnabled: true } });
  assert.equal(r.status, 400, r.text);
  assert.match(String(r.data.error || ''), /已过期/);
  assert.equal(readCfgFile().apps.find((a) => a.id === 'app-2').esaEnabled, false);
  assert.equal(state.esaCreates.length, 0, '证书预检失败不得触发 ESA 部署');
  assert.equal(state.rulePuts.length, 0);
});

test('B6 batch-patch 开启 ESA：未覆盖/过期返回 400 不写盘不部署；证书覆盖后成功', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    mkApp('bp-1', 'bp1', { name: 'Batch One', luckyEnabled: false, esaEnabled: false }),
  ];
  writeCfg(cfg);
  state.rules = [gatewayRule([])];
  state.tasks = [ddnsTask('T_CNAME', 'CNAME'), ddnsTask('T_AAAA', 'AAAA')];
  state.esaCertificates = [];

  let beforeApps = readCfgFile().apps;
  let r = await http('/api/apps/batch-patch', {
    method: 'POST',
    body: { appIds: ['bp-1'], patch: { esaEnabled: true } },
  });
  assert.equal(r.status, 400, r.text);
  assert.match(String(r.data.error || ''), /证书|未覆盖/);
  assert.deepEqual(readCfgFile().apps, beforeApps, '预检失败不得写盘');
  assert.equal(state.esaCreates.length, 0);
  assert.equal(state.rulePuts.length, 0);
  assert.equal(state.ddnsPuts.length, 0);

  const expiredIso = new Date(Date.now() - 2 * DAY).toISOString();
  state.esaCertificates = [esaCert(expiredIso, ['bp1.cdn.alanmaster.top'])];
  r = await http('/api/apps/batch-patch', {
    method: 'POST',
    body: { appIds: ['bp-1'], patch: { esaEnabled: true } },
  });
  assert.equal(r.status, 400, r.text);
  assert.match(String(r.data.error || ''), /已过期/);
  assert.deepEqual(readCfgFile().apps, beforeApps);
  assert.equal(state.esaCreates.length, 0);

  state.esaCertificates = [esaCert(new Date(Date.now() + 60 * DAY).toISOString(), ['*.cdn.alanmaster.top'])];
  r = await http('/api/apps/batch-patch', {
    method: 'POST',
    body: { appIds: ['bp-1'], patch: { esaEnabled: true } },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.equal(readCfgFile().apps.find((a) => a.id === 'bp-1').esaEnabled, true);
  assert.ok(state.esaCreates.some((c) => c.recordName === 'bp1.cdn.alanmaster.top'));
});

test('B6 模板导入 deploy:true：证书未覆盖/过期返回 400 不写盘不部署；证书覆盖后成功', async () => {
  const cfg = baseConfig();
  cfg.apps = [mkApp('existing', 'existing', { luckyEnabled: false, esaEnabled: false })];
  writeCfg(cfg);
  state.rules = [gatewayRule([])];
  state.tasks = [ddnsTask('T_CNAME', 'CNAME'), ddnsTask('T_AAAA', 'AAAA')];
  state.esaCertificates = [];
  const importBody = {
    app: {
      schema: 'edgelink-app/v1',
      name: 'Import App',
      prefix: 'imp1',
      target: 'http://192.168.1.51:8080',
      luckyEnabled: false,
      esaEnabled: true,
      webAuth: false,
    },
    deploy: true,
  };

  let beforeApps = readCfgFile().apps;
  let r = await http('/api/apps/import', { method: 'POST', body: importBody });
  assert.equal(r.status, 400, r.text);
  assert.match(String(r.data.error || ''), /证书|未覆盖/);
  assert.deepEqual(readCfgFile().apps, beforeApps, '预检失败不得写入新应用');
  assert.equal(state.esaCreates.length, 0);
  assert.equal(state.rulePuts.length, 0);

  const expiredIso = new Date(Date.now() - 2 * DAY).toISOString();
  state.esaCertificates = [esaCert(expiredIso, ['*.cdn.alanmaster.top'])];
  r = await http('/api/apps/import', { method: 'POST', body: importBody });
  assert.equal(r.status, 400, r.text);
  assert.match(String(r.data.error || ''), /已过期/);
  assert.deepEqual(readCfgFile().apps, beforeApps);
  assert.equal(state.esaCreates.length, 0);

  state.esaCertificates = [esaCert(new Date(Date.now() + 60 * DAY).toISOString(), ['*.cdn.alanmaster.top'])];
  r = await http('/api/apps/import', { method: 'POST', body: importBody });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.status, 'ok', JSON.stringify(r.data.logs));
  assert.equal(readCfgFile().apps.some((a) => a.prefix === 'imp1'), true);
  assert.ok(state.esaCreates.some((c) => c.recordName === 'imp1.cdn.alanmaster.top'));
});

// ======================== B7：部署预演证书门控 + 快照/备份恢复被拒 ========================

test('B7 planDeploy 与 /api/deploy/plan：ESA 证书未覆盖/过期进入 blockingErrors，覆盖后清空', async () => {
  const cfg = baseConfig();
  cfg.apps = [mkApp('b7-app', 'b7app', { name: 'Plan App', luckyEnabled: false, esaEnabled: true })];
  writeCfg(cfg);
  state.esaCerts = undefined;
  state.esaRecords = [];
  state.esaCertificates = [];
  state.tasks = [ddnsTask('T_CNAME', 'CNAME'), ddnsTask('T_AAAA', 'AAAA')];

  const missingPlan = await deployLib.planDeploy(cfg, { parts: ['esa'] });
  assert.ok(
    missingPlan.blockingErrors.some((m) => /证书/.test(m) && m.includes('b7app.cdn.alanmaster.top')),
    `预演应阻断未覆盖证书：${JSON.stringify(missingPlan.blockingErrors)}`,
  );

  const planRes = await http('/api/deploy/plan', { method: 'POST', body: { parts: ['esa'] } });
  assert.equal(planRes.status, 200, planRes.text);
  assert.ok(
    (planRes.data.plan.blockingErrors || []).some(
      (m) => /证书/.test(m) && m.includes('b7app.cdn.alanmaster.top'),
    ),
    `HTTP 预演应返回证书阻断：${JSON.stringify(planRes.data.plan.blockingErrors)}`,
  );

  const expiredIso = new Date(Date.now() - 2 * DAY).toISOString();
  state.esaCertificates = [esaCert(expiredIso, ['*.cdn.alanmaster.top'])];
  const expiredPlan = await deployLib.planDeploy(cfg, { parts: ['esa'] });
  assert.ok(
    expiredPlan.blockingErrors.some((m) => /已过期/.test(m) && m.includes(expiredIso)),
    `预演应阻断过期证书：${JSON.stringify(expiredPlan.blockingErrors)}`,
  );

  state.esaCertificates = [esaCert(new Date(Date.now() + 60 * DAY).toISOString(), ['*.cdn.alanmaster.top'])];
  const okPlan = await deployLib.planDeploy(cfg, { parts: ['esa'] });
  assert.deepEqual(okPlan.blockingErrors, []);
});

test('B7 快照 restore redeploy 与备份 import redeploy：证书未覆盖被拒且不执行部署写入', async () => {
  state.rules = [gatewayRule([])];
  state.tasks = [ddnsTask('T_CNAME', 'CNAME'), ddnsTask('T_AAAA', 'AAAA')];
  state.esaCertificates = [];

  // 1) 快照 restore redeploy
  writeCfg(baseConfig());
  const snapCfg = baseConfig();
  snapCfg.apps = [mkApp('snap-app', 'snapapp', { name: 'Snap App', luckyEnabled: false, esaEnabled: true })];
  const snapFile = snapshots.saveSnapshot(snapCfg, 'b7-cert-gate');
  const snapName = path.basename(snapFile);
  let r = await http('/api/snapshots/restore', {
    method: 'POST',
    body: { file: snapName, redeploy: true },
  });
  assert.equal(r.status, 500, r.text);
  assert.equal(r.data.ok, false);
  assert.ok(
    /证书/.test(String(r.data.error || '')) && String(r.data.error || '').includes('snapapp.cdn.alanmaster.top'),
    `快照恢复应因证书阻断：${r.data.error}`,
  );
  assert.equal(state.rulePuts.length, 0, '证书阻断后不得执行 Lucky 部署');
  assert.equal(state.rulePosts.length, 0);
  assert.equal(state.esaCreates.length, 0, '证书阻断后不得创建 ESA 域名');
  assert.equal(state.ddnsPuts.length, 0);

  // 2) 备份 import redeploy
  writeCfg(baseConfig());
  const target = baseConfig();
  target.apps = [mkApp('bak-app', 'bakapp', { name: 'Bak App', luckyEnabled: false, esaEnabled: true })];
  const bundle = {
    manifest: {
      schemaVersion: 1,
      createdAt: new Date().toISOString(),
      appVersion: packageVersion,
      encrypted: false,
    },
    config: target,
    snapshots: [],
    healthHistory: JSON.stringify({ series: {} }),
    operations: [],
  };
  r = await http('/api/backup/import', {
    method: 'POST',
    body: { bundle, confirm: true, redeploy: true },
  });
  assert.equal(r.status, 500, r.text);
  assert.equal(r.data.ok, false);
  assert.ok(
    /证书/.test(String(r.data.error || '')) && String(r.data.error || '').includes('bakapp.cdn.alanmaster.top'),
    `备份恢复应因证书阻断：${r.data.error}`,
  );
  assert.equal(state.rulePuts.length, 0, '证书阻断后不得执行 Lucky 部署');
  assert.equal(state.rulePosts.length, 0);
  assert.equal(state.esaCreates.length, 0, '证书阻断后不得创建 ESA 域名');
  assert.equal(state.ddnsPuts.length, 0);
});

// ======================== B8：统一 DDNS remark，修复/自愈后 plan 收敛 ========================

test('B8 lib/ddns 导出 ddnsRemarkForApp：name 优先，缺省回退 prefix/id', () => {
  assert.equal(typeof ddnsLib.ddnsRemarkForApp, 'function', '应导出 ddnsRemarkForApp');
  assert.equal(ddnsLib.ddnsRemarkForApp({ name: 'My App', prefix: 'p' }), 'EdgeLink My App');
  assert.equal(ddnsLib.ddnsRemarkForApp({ name: '', prefix: 'p' }), 'EdgeLink p');
  assert.equal(ddnsLib.ddnsRemarkForApp({ prefix: '', id: 'id-1' }), 'EdgeLink id-1');
});

test('B8 audit/fix 写入统一 EdgeLink remark，随后 plan DDNS 收敛为 unchanged', async () => {
  const cfg = baseConfig();
  cfg.apps = [mkApp('audit-app', 'auditapp', { name: 'Audit App', luckyEnabled: false, esaEnabled: true })];
  writeCfg(cfg);
  state.rules = [gatewayRule([])];
  state.tasks = [ddnsTask('T_CNAME', 'CNAME'), ddnsTask('T_AAAA', 'AAAA')];
  state.esaRecords = [];
  state.esaCertificates = [esaCert(new Date(Date.now() + 60 * DAY).toISOString(), ['*.cdn.alanmaster.top'])];

  const r = await http('/api/audit/fix', { method: 'POST', body: { appId: 'audit-app' } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.deepEqual(r.data.errors, []);
  assert.ok(r.data.fixed.includes('Audit App'));
  assert.equal(remarkBySub('CNAME', 'auditapp.cdn'), 'EdgeLink Audit App');
  assert.equal(remarkBySub('AAAA', 'auditapp.nas'), 'EdgeLink Audit App');

  const plan = await deployLib.planDeploy(readCfgFile(), { parts: ['esa'] });
  assert.deepEqual(plan.blockingErrors, []);
  const cname = plan.esa.cnames.find((item) => item.appId === 'audit-app');
  const aaaa = plan.esa.aaaa.find((item) => item.appId === 'audit-app');
  assert.equal(cname.status, 'unchanged');
  assert.equal(aaaa.status, 'unchanged');
  assert.equal(plan.ddns.update.some((item) => item.appId === 'audit-app'), false);
});

test('B8 diagnostics esa-cname/fix 写入统一 EdgeLink remark，随后 plan DDNS 收敛为 unchanged', async () => {
  const cfg = baseConfig();
  cfg.apps = [mkApp('diag-app', 'diagapp', { name: 'Diag App', luckyEnabled: false, esaEnabled: true })];
  writeCfg(cfg);
  state.rules = [gatewayRule([])];
  state.tasks = [ddnsTask('T_CNAME', 'CNAME'), ddnsTask('T_AAAA', 'AAAA')];
  state.esaRecords = [];
  state.esaCertificates = [esaCert(new Date(Date.now() + 60 * DAY).toISOString(), ['*.cdn.alanmaster.top'])];

  const r = await http('/api/diagnostics/esa-cname/fix', {
    method: 'POST',
    body: { appId: 'diag-app' },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.fixed, true);
  assert.equal(remarkBySub('CNAME', 'diagapp.cdn'), 'EdgeLink Diag App');
  assert.equal(remarkBySub('AAAA', 'diagapp.nas'), 'EdgeLink Diag App');

  const plan = await deployLib.planDeploy(readCfgFile(), { parts: ['esa'] });
  assert.deepEqual(plan.blockingErrors, []);
  assert.equal(plan.esa.cnames.find((item) => item.appId === 'diag-app').status, 'unchanged');
  assert.equal(plan.esa.aaaa.find((item) => item.appId === 'diag-app').status, 'unchanged');
  assert.equal(plan.ddns.update.some((item) => item.appId === 'diag-app'), false);
});

test('B8 scheduler autoHeal 修复时统一改写 remark（内容相同仅 remark 过期也不反复改写），plan 收敛 unchanged', async () => {
  const cfg = baseConfig();
  cfg.scheduler.autoHeal = true;
  cfg.scheduler.autoHealCooldownSec = 0;
  cfg.scheduler.maxHealPerRun = 3;
  cfg.apps = [mkApp('heal-app', 'healapp', { name: 'Heal App', luckyEnabled: false, esaEnabled: true })];
  writeCfg(cfg);
  state.rules = [gatewayRule([])];
  state.esaRecords = [
    esaRecordRaw(
      'healapp.cdn.alanmaster.top',
      'old.nas.alanmaster.top',
      'healapp.cdn.alanmaster.top.a1.inittt.com',
    ),
  ];
  state.esaCertificates = [esaCert(new Date(Date.now() + 60 * DAY).toISOString(), ['*.cdn.alanmaster.top'])];
  state.tasks = [
    {
      TaskKey: 'T_CNAME',
      DNS: { Name: 'alidns' },
      Records: [
        nestedRecord('CNAME', 'healapp.cdn', {
          CNAMEContent: 'healapp.cdn.alanmaster.top.a1.inittt.com',
          remark: '',
        }),
      ],
    },
    {
      TaskKey: 'T_AAAA',
      DNS: { Name: 'alidns' },
      Records: [
        nestedRecord('AAAA', 'healapp.nas', {
          ipv6Address: '{ipv6Addr}',
          remark: '',
        }),
      ],
    },
  ];

  const result = await scheduler.runOnce('audit');
  assert.equal(result.issues, 1, JSON.stringify(result.details));
  assert.equal(result.healed, 1, `自愈应成功：${JSON.stringify(result.errors)}`);
  assert.deepEqual(result.errors, []);
  assert.equal(
    state.esaRecords.find((rec) => rec.recordName === 'healapp.cdn.alanmaster.top').data.value,
    'healapp.nas.alanmaster.top',
  );
  assert.equal(remarkBySub('CNAME', 'healapp.cdn'), 'EdgeLink Heal App');
  assert.equal(remarkBySub('AAAA', 'healapp.nas'), 'EdgeLink Heal App');

  const plan = await deployLib.planDeploy(readCfgFile(), { parts: ['esa'] });
  assert.deepEqual(plan.blockingErrors, []);
  assert.equal(plan.esa.cnames.find((item) => item.appId === 'heal-app').status, 'unchanged');
  assert.equal(plan.esa.aaaa.find((item) => item.appId === 'heal-app').status, 'unchanged');
  assert.equal(plan.ddns.update.some((item) => item.appId === 'heal-app'), false);
});

test('DDNS 预演：Lucky list 记录无内容字段时按 Key 从任务明细补全，已一致记录判 unchanged 而非 update', async () => {
  const cfg = baseConfig();
  cfg.apps = [mkApp('plan-app', 'planapp', { name: 'Plan App', luckyEnabled: false, esaEnabled: true })];
  writeCfg(cfg);
  state.rules = [gatewayRule([])];
  state.esaRecords = [
    esaRecordRaw(
      'planapp.cdn.alanmaster.top',
      'planapp.nas.alanmaster.top',
      'planapp.cdn.alanmaster.top.a1.inittt.com',
    ),
  ];
  state.esaCertificates = [esaCert(new Date(Date.now() + 60 * DAY).toISOString(), ['*.cdn.alanmaster.top'])];
  // 真实 Lucky list 记录：只有扁平字段（无 SyncRecordData/CNAMEContent/ipv6Address），由 mock 按 listStripsContent 剥离
  state.tasks = [
    {
      TaskKey: 'T_CNAME',
      DNS: { Name: 'alidns' },
      Records: [
        nestedRecord('CNAME', 'planapp.cdn', {
          CNAMEContent: 'planapp.cdn.alanmaster.top.a1.inittt.com',
          remark: 'EdgeLink Plan App',
        }),
      ],
    },
    {
      TaskKey: 'T_AAAA',
      DNS: { Name: 'alidns' },
      Records: [
        nestedRecord('AAAA', 'planapp.nas', {
          ipv6Address: '{ipv6Addr}',
          remark: 'EdgeLink Plan App',
        }),
      ],
    },
  ];
  state.listStripsContent = true;
  state.fetchCalls = [];
  const plan = await deployLib.planDeploy(readCfgFile(), { parts: ['esa'] });
  assert.deepEqual(plan.blockingErrors, []);
  const cname = plan.esa.cnames.find((item) => item.appId === 'plan-app');
  const aaaa = plan.esa.aaaa.find((item) => item.appId === 'plan-app');
  assert.equal(cname.status, 'unchanged', `CNAME 不应误报 update：${JSON.stringify(cname)}`);
  assert.equal(aaaa.status, 'unchanged', `AAAA 不应误报 update：${JSON.stringify(aaaa)}`);
  assert.equal(plan.ddns.update.some((item) => item.appId === 'plan-app'), false);
  const luckyApis = state.fetchCalls
    .filter((call) => call.host === '192.168.1.107' && call.pathname.includes('/api/'))
    .map((call) => call.pathname.slice(call.pathname.indexOf('/api/')))
    .sort();
  assert.deepEqual(
    luckyApis,
    ['/api/ddns/task/T_AAAA', '/api/ddns/task/T_CNAME', '/api/ddnstasklist', '/api/info'],
    '应复用 list 登录会话，不重复探测 /api/info',
  );
});

test('调度自愈后置校验：Lucky list 记录无内容字段时按明细校验 CNAME 内容，不误判自愈失败', async () => {
  const cfg = baseConfig();
  cfg.scheduler.autoHeal = true;
  cfg.scheduler.autoHealCooldownSec = 0;
  cfg.scheduler.maxHealPerRun = 3;
  cfg.apps = [mkApp('heallist-app', 'heallist', { name: 'Heal List App', luckyEnabled: false, esaEnabled: true })];
  writeCfg(cfg);
  state.rules = [gatewayRule([])];
  state.esaRecords = [
    esaRecordRaw(
      'heallist.cdn.alanmaster.top',
      'old.nas.alanmaster.top',
      'heallist.cdn.alanmaster.top.a1.inittt.com',
    ),
  ];
  state.esaCertificates = [esaCert(new Date(Date.now() + 60 * DAY).toISOString(), ['*.cdn.alanmaster.top'])];
  state.tasks = [
    {
      TaskKey: 'T_CNAME',
      DNS: { Name: 'alidns' },
      Records: [
        nestedRecord('CNAME', 'heallist.cdn', {
          CNAMEContent: 'heallist.cdn.alanmaster.top.a1.inittt.com',
          remark: 'EdgeLink Heal List App',
        }),
      ],
    },
    {
      TaskKey: 'T_AAAA',
      DNS: { Name: 'alidns' },
      Records: [
        nestedRecord('AAAA', 'heallist.nas', {
          ipv6Address: '{ipv6Addr}',
          remark: 'EdgeLink Heal List App',
        }),
      ],
    },
    {
      TaskKey: 'T_OTHER',
      DNS: { Name: 'alidns' },
      Records: [
        nestedRecord('CNAME', 'unrelated.cdn', {
          CNAMEContent: 'unrelated.cdn.alanmaster.top.a1.inittt.com',
          remark: 'Other',
        }),
      ],
    },
  ];
  state.listStripsContent = true;
  // 无关任务明细读取失败不应拖累本应用后置校验
  state.taskDetailFailKeys = ['T_OTHER'];
  const result = await scheduler.runOnce('audit');
  assert.equal(result.issues, 1, JSON.stringify(result.details));
  assert.equal(result.healed, 1, `自愈后置校验不应误判失败：${JSON.stringify(result.errors)}`);
  assert.deepEqual(result.errors, []);
  assert.equal(
    state.esaRecords.find((rec) => rec.recordName === 'heallist.cdn.alanmaster.top').data.value,
    'heallist.nas.alanmaster.top',
  );
});

test('DDNS 预演：list 记录无内容且任务明细读取失败时阻断并报告读取失败，不误报 update', async () => {
  const cfg = baseConfig();
  cfg.apps = [mkApp('planfail-app', 'planfail', { name: 'Plan Fail App', luckyEnabled: false, esaEnabled: true })];
  writeCfg(cfg);
  state.rules = [gatewayRule([])];
  state.esaRecords = [
    esaRecordRaw(
      'planfail.cdn.alanmaster.top',
      'planfail.nas.alanmaster.top',
      'planfail.cdn.alanmaster.top.a1.inittt.com',
    ),
  ];
  state.esaCertificates = [esaCert(new Date(Date.now() + 60 * DAY).toISOString(), ['*.cdn.alanmaster.top'])];
  state.tasks = [
    {
      TaskKey: 'T_CNAME',
      DNS: { Name: 'alidns' },
      Records: [
        nestedRecord('CNAME', 'planfail.cdn', {
          CNAMEContent: 'planfail.cdn.alanmaster.top.a1.inittt.com',
          remark: 'EdgeLink Plan Fail App',
        }),
      ],
    },
    {
      TaskKey: 'T_AAAA',
      DNS: { Name: 'alidns' },
      Records: [
        nestedRecord('AAAA', 'planfail.nas', {
          ipv6Address: '{ipv6Addr}',
          remark: 'EdgeLink Plan Fail App',
        }),
      ],
    },
  ];
  state.listStripsContent = true;
  state.taskDetailFail = true;
  const plan = await deployLib.planDeploy(readCfgFile(), { parts: ['esa'] });
  assert.ok(plan.blockingErrors.length >= 1, JSON.stringify(plan.blockingErrors));
  assert.ok(
    plan.blockingErrors.some((item) => /Lucky DDNS 不可达：Lucky DDNS 任务明细读取失败（T_(CNAME|AAAA)）：/.test(item)),
    JSON.stringify(plan.blockingErrors),
  );
  assert.equal(
    plan.ddns.update.some((item) => item.appId === 'planfail-app'),
    false,
    '明细读取失败不应把已一致记录误报为 update',
  );

  // 明细响应缺少 task/data：不得回退为无内容的 list 记录
  state.taskDetailFail = false;
  state.taskDetailEmpty = true;
  const emptyPlan = await deployLib.planDeploy(readCfgFile(), { parts: ['esa'] });
  assert.ok(
    emptyPlan.blockingErrors.some((item) => /任务明细读取失败（T_(CNAME|AAAA)）：明细记录为空/.test(item)),
    JSON.stringify(emptyPlan.blockingErrors),
  );
  assert.equal(emptyPlan.ddns.update.some((item) => item.appId === 'planfail-app'), false);

  // 明细记录仍无内容：不得当作空内容比对
  state.taskDetailEmpty = false;
  state.taskDetailByKey = {
    T_CNAME: { TaskKey: 'T_CNAME', Records: [{ Key: 'CNAME-planfail.cdn', SyncRecordData: {} }] },
  };
  const contentlessPlan = await deployLib.planDeploy(readCfgFile(), { parts: ['esa'] });
  assert.ok(
    contentlessPlan.blockingErrors.some((item) => /任务明细读取失败（T_CNAME）：明细缺少记录内容/.test(item)),
    JSON.stringify(contentlessPlan.blockingErrors),
  );
  assert.equal(contentlessPlan.ddns.update.some((item) => item.appId === 'planfail-app'), false);
});

test('调度自愈后置校验：list 记录无内容且任务明细读取失败时报读取失败，不误报 CNAME 缺失', async () => {
  const cfg = baseConfig();
  cfg.scheduler.autoHeal = true;
  cfg.scheduler.autoHealCooldownSec = 0;
  cfg.scheduler.maxHealPerRun = 3;
  cfg.apps = [mkApp('healfail-app', 'healfail', { name: 'Heal Fail App', luckyEnabled: false, esaEnabled: true })];
  writeCfg(cfg);
  state.rules = [gatewayRule([])];
  state.esaRecords = [
    esaRecordRaw(
      'healfail.cdn.alanmaster.top',
      'old.nas.alanmaster.top',
      'healfail.cdn.alanmaster.top.a1.inittt.com',
    ),
  ];
  state.esaCertificates = [esaCert(new Date(Date.now() + 60 * DAY).toISOString(), ['*.cdn.alanmaster.top'])];
  state.tasks = [
    {
      TaskKey: 'T_CNAME',
      DNS: { Name: 'alidns' },
      Records: [
        nestedRecord('CNAME', 'healfail.cdn', {
          CNAMEContent: 'healfail.cdn.alanmaster.top.a1.inittt.com',
          remark: 'EdgeLink Heal Fail App',
        }),
      ],
    },
    {
      TaskKey: 'T_AAAA',
      DNS: { Name: 'alidns' },
      Records: [
        nestedRecord('AAAA', 'healfail.nas', {
          ipv6Address: '{ipv6Addr}',
          remark: 'EdgeLink Heal Fail App',
        }),
      ],
    },
  ];
  state.listStripsContent = true;
  // 自愈写入时读取明细成功（前 2 次），后置校验时明细读取失败
  state.taskDetailFailAfter = 2;
  const result = await scheduler.runOnce('audit');
  assert.equal(result.issues, 1, JSON.stringify(result.details));
  assert.equal(result.healed, 0);
  assert.equal(result.errors.length, 1, JSON.stringify(result.errors));
  assert.match(result.errors[0], /Lucky DDNS 任务明细读取失败（T_(CNAME|AAAA)）/);
  assert.doesNotMatch(result.errors[0], /当前 （缺失）/);
  assert.equal(
    state.esaRecords.find((rec) => rec.recordName === 'healfail.cdn.alanmaster.top').data.value,
    'healfail.nas.alanmaster.top',
  );
  // 写入阶段 CNAME 与 AAAA 均成功落盘，仅后置校验的明细读取失败
  assert.equal(remarkBySub('CNAME', 'healfail.cdn'), 'EdgeLink Heal Fail App');
  assert.equal(remarkBySub('AAAA', 'healfail.nas'), 'EdgeLink Heal Fail App');
});

// ======================== B9：单应用诊断 stepEsa 全校验回源 ========================

test('B9 diagnose stepEsa：普通应用回源错误/空值判 fail（fixAction=esa-enable），正确 ok，esaEnabled=false skip', async () => {
  const cfg = baseConfig();
  cfg.apps = [mkApp('normal-app', 'normalapp', { name: 'Normal App', luckyEnabled: false, esaEnabled: true })];
  writeCfg(cfg);
  state.rules = [gatewayRule([])];
  state.esaCertificates = [esaCert(new Date(Date.now() + 60 * DAY).toISOString(), ['*.cdn.alanmaster.top'])];
  state.tasks = [ddnsTask('T_CNAME', 'CNAME'), ddnsTask('T_AAAA', 'AAAA')];

  const diagnose = async () => {
    const r = await http('/api/apps/normal-app/diagnose');
    assert.equal(r.status, 200, r.text);
    return esaStepOfDiagnose(r.data);
  };

  // 错回源
  state.esaRecords = [
    esaRecordRaw('normalapp.cdn.alanmaster.top', 'other.nas.alanmaster.top', 'normalapp.cdn.alanmaster.top.a1.inittt.com'),
  ];
  let step = await diagnose();
  assert.equal(step.status, 'fail', JSON.stringify(step));
  assert.equal(step.fixable, true);
  assert.equal(step.fixAction, 'esa-enable');
  assert.match(String(step.detail), /other\.nas\.alanmaster\.top|normalapp\.nas\.alanmaster\.top|应指向/);

  // 空回源（recordCname 正常仍需 fail）
  state.esaRecords = [
    esaRecordRaw('normalapp.cdn.alanmaster.top', '', 'normalapp.cdn.alanmaster.top.a1.inittt.com'),
  ];
  step = await diagnose();
  assert.equal(step.status, 'fail', JSON.stringify(step));
  assert.equal(step.fixable, true);
  assert.equal(step.fixAction, 'esa-enable');

  // 空回源且缺 recordCname（回源校验优先，仍需 fail）
  state.esaRecords = [esaRecordRaw('normalapp.cdn.alanmaster.top', '', '')];
  step = await diagnose();
  assert.equal(step.status, 'fail', JSON.stringify(step));
  assert.equal(step.fixable, true);
  assert.equal(step.fixAction, 'esa-enable');

  // 回源正确 -> ok
  state.esaRecords = [
    esaRecordRaw(
      'normalapp.cdn.alanmaster.top',
      'normalapp.nas.alanmaster.top',
      'normalapp.cdn.alanmaster.top.a1.inittt.com',
    ),
  ];
  step = await diagnose();
  assert.equal(step.status, 'ok', JSON.stringify(step));
  assert.equal(step.fixable, false);

  // esaEnabled=false 仍 skip
  const offCfg = readCfgFile();
  offCfg.apps[0].esaEnabled = false;
  writeCfg(offCfg);
  state.esaRecords = [esaRecordRaw('normalapp.cdn.alanmaster.top', '', '')];
  step = await diagnose();
  assert.equal(step.status, 'skip', JSON.stringify(step));
});
