// F5 部署预演（plan/apply）与真实回滚/重新同步（离线行为测试）。
// 覆盖：planDeploy 只读性、create/update/conflicts 判定、planHash 稳定与变化、appIds 校验、
//       ESA/DDNS 差异与脱敏、POST /api/deploy/plan、POST /api/deploy 旧调用兼容/409/批量 400 与 items+snapshot、
//       POST /api/snapshots/restore { redeploy:true } 成功与失败、前端静态结构断言。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；
// global.fetch 区分测试服务器自身与 Lucky API（测试服务器请求走捕获的 realFetch）。
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-batch2-deploy-plan-'));
const CFG = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

// ---- 共享 mock 状态（每个测试 beforeEach 重置） ----
const state = {
  rules: [],
  rulesFail: false,
  rulePuts: [],
  rulePosts: [],
  esaRecords: [],
  esaCreates: [],
  esaCerts: [],
  tasks: [],
  taskDetailByKey: {},
  ddnsPuts: [],
  ddnsManualSyncs: [],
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
    state.esaCreates.push(req);
    const domain = req.recordName;
    state.esaRecords.push({
      recordId: `created-${state.esaCreates.length}`,
      recordName: domain,
      recordType: 'CNAME',
      data: { value: req.data?.value || '' },
      recordCname: `${domain}.a1.inittt.com`,
      proxied: true,
      hostPolicy: 'follow_origin_domain',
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
const deployLib = require('../lib/deploy');
const { planDeploy } = deployLib;
const { defaultConfig } = require('../lib/config');
const { SNAPSHOT_DIR } = require('../lib/snapshots');
const { readOperations, clearOperations } = require('../lib/oplog');
const { GATEWAY_RULE_NAME, PROXY_KEY_PREFIX, MASK } = require('../lib/constants');
const { _resetAuthRateLimit } = require('../middleware/auth');
const lucky = require('../lib/lucky');

const managedKey = (id) => `${PROXY_KEY_PREFIX}${id}`;
const CURRENT_TOKEN = 'current-panel-token-123456';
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
  const api = u.pathname.includes('/api') ? u.pathname.slice(u.pathname.indexOf('/api')) : u.pathname;
  state.fetchCalls.push({ url: String(url), method, api, body });
  let payload = { ret: 0 };
  if (api === '/api/login') {
    payload = { ret: 0, token: 'fresh-token-batch2' };
  } else if (api === '/api/info') {
    payload = { ret: 0 };
  } else if (api === '/api/webservice/rules' && method === 'GET') {
    payload = state.rulesFail ? { ret: 1, msg: 'Lucky 不可用' } : { ret: 0, ruleList: state.rules };
  } else if (api === '/api/webservice/rules' && method === 'POST') {
    state.rulePosts.push({ url: String(url), method, api, body });
    payload = { ret: 0, ruleKey: body?.RuleKey || 'created-rule-key' };
  } else if (/^\/api\/webservice\/rule\//.test(api) && method === 'PUT') {
    state.rulePuts.push({ url: String(url), method, api, body });
    const ruleKey = decodeURIComponent(api.slice('/api/webservice/rule/'.length));
    const idx = state.rules.findIndex((r) => r.RuleKey === body?.RuleKey || r.RuleKey === ruleKey);
    if (idx >= 0) state.rules[idx] = body;
    else state.rules.push(body);
    payload = { ret: 0 };
  } else if (api === '/api/ddnstasklist') {
    payload = { ret: 0, data: state.tasks };
  } else if (/^\/api\/ddns\/task\//.test(api) && method === 'GET') {
    const key = decodeURIComponent(api.split('/').pop());
    payload = { ret: 0, task: state.taskDetailByKey[key] || { TaskKey: key, Records: [] } };
  } else if (api === '/api/ddns' && method === 'PUT') {
    const key = u.searchParams.get('key');
    state.ddnsPuts.push({ key, body });
    const detail = state.taskDetailByKey[key];
    if (detail) detail.Records = body.Records;
    const task = state.tasks.find((t) => t.TaskKey === key);
    if (task) task.Records = body.Records;
    payload = { ret: 0 };
  } else if (api.startsWith('/api/ddns/manualSync/')) {
    state.ddnsManualSyncs.push(api);
    payload = { ret: 0 };
  } else if (api === '/api/ssl' && method === 'GET') {
    payload = { ret: 0, list: [] };
  }
  return jsonResponse(200, payload);
}

function baseConfig() {
  const cfg = defaultConfig();
  cfg.lucky.baseUrl = 'http://192.168.1.107:16601';
  cfg.lucky.pathPrefix = '/master';
  cfg.lucky.openToken = 'lucky-open-token-secret';
  cfg.lucky.basicAuth = {
    enabled: true,
    reuse: true,
    users: [{ username: 'alice', 'password': 'basic-secret-pass' }],
  };
  cfg.lucky.ddnsTasks = { ipv6: 'T_AAAA', esa: 'T_CNAME', other: '' };
  cfg.esa.accessKeyId = 'esa-ak-id';
  cfg.esa.accessKeySecret = 'esa-access-secret-value';
  cfg.esa.siteId = 123;
  cfg.esa.rootDomain = 'alanmaster.top';
  cfg.gateway.ruleKey = 'gw-rule-1';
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

function mkEsaCert(sans, days = 60) {
  return {
    id: `cert-${sans.join(',')}`,
    name: 'test-cert',
    commonName: sans[0] || '',
    sans,
    notAfter: new Date(Date.now() + days * 86400000).toISOString(),
    status: 'issued',
  };
}

function writeCfg(cfg) {
  fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2), 'utf8');
}

function readCfgFile() {
  return JSON.parse(fs.readFileSync(CFG, 'utf8'));
}

function snapshotFiles() {
  try {
    return fs.readdirSync(SNAPSHOT_DIR).filter((n) => n.startsWith('snapshot-'));
  } catch {
    return [];
  }
}

function clearSnapshots() {
  try {
    fs.rmSync(SNAPSHOT_DIR, { recursive: true, force: true });
  } catch {
    // 忽略
  }
}

function clearLiveChecks() {
  for (const st of server.liveCheckState.values()) {
    if (st && st.timer) clearTimeout(st.timer);
  }
  server.liveCheckState.clear();
}

function clearOps() {
  clearOperations();
  try {
    fs.unlinkSync(path.join(tmpDir, 'operations.jsonl'));
  } catch {
    // 忽略
  }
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
  clearLiveChecks();
  lucky.clearLuckyTokenCache();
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
    // 忽略
  }
});

beforeEach(() => {
  clearLiveChecks();
  lucky.clearLuckyTokenCache();
  _resetAuthRateLimit();
  clearOps();
  clearSnapshots();
  state.rules = [];
  state.rulesFail = false;
  state.rulePuts = [];
  state.rulePosts = [];
  state.esaRecords = [];
  state.esaCreates = [];
  state.esaCerts = [];
  state.tasks = [];
  state.taskDetailByKey = {};
  state.ddnsPuts = [];
  state.ddnsManualSyncs = [];
  state.fetchCalls = [];
  writeCfg(baseConfig());
});

// ======================== 1. planDeploy 纯只读与差异判定 ========================

function setupPlanFixture() {
  const cfg = baseConfig();
  cfg.apps = [
    mkApp('app-1', 'appone', { name: 'App One' }),
    mkApp('app-2', 'apptwo', { name: 'App Two' }),
  ];
  writeCfg(cfg);
  state.rules = [
    {
      RuleKey: 'gw-rule-1',
      RuleName: GATEWAY_RULE_NAME,
      ListenPort: 8443,
      Network: 'tcp6',
      Enable: true,
      ProxyList: [
        {
          // app-1 现有托管子规则（旧值 => update）
          Key: managedKey('app-1'),
          Enable: true,
          Locations: ['http://192.168.1.99:9999'],
          Domains: ['appone.nas.alanmaster.top'],
          Remark: '旧名称',
        },
        // 孤儿托管子规则 => remove（全量范围）
        {
          Key: managedKey('ghost'),
          Enable: true,
          Locations: ['http://192.168.1.77:7777'],
          Domains: ['ghost.nas.alanmaster.top'],
        },
        // 手动规则与 app-2 将生成的域名重叠 => conflicts
        {
          Key: 'manual-conflict',
          Enable: true,
          Locations: ['http://192.168.1.88:8888'],
          Domains: ['apptwo.nas.alanmaster.top'],
        },
        {
          Key: 'manual-keep',
          Enable: true,
          Locations: ['http://192.168.1.66:6666'],
          Domains: ['other.nas.alanmaster.top'],
        },
      ],
    },
  ];
  return cfg;
}

test('planDeploy 只读：不写 config、不调写 API、不存快照、不排健康探测、不写 oplog', async () => {
  const cfg = setupPlanFixture();
  const beforeRaw = fs.readFileSync(CFG, 'utf8');
  const beforeCfg = JSON.parse(beforeRaw);
  const snapsBefore = snapshotFiles().length;
  const liveBefore = server.liveCheckState.size;

  const plan = await planDeploy(cfg, {});

  assert.ok(plan && typeof plan === 'object');
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, 'config.json 不应被改写');
  assert.deepEqual(cfg, beforeCfg, '传入 config 对象不应被修改');
  assert.equal(snapshotFiles().length, snapsBefore, '不应保存快照');
  assert.equal(server.liveCheckState.size, liveBefore, '不应调度健康探测');
  assert.equal(readOperations().length, 0, '不应写 oplog');
  assert.equal(
    state.fetchCalls.some((c) => ['PUT', 'POST'].includes(c.method)),
    false,
    `不应调用任何写 API，实际：${JSON.stringify(state.fetchCalls.filter((c) => ['PUT', 'POST'].includes(c.method)))}`,
  );
  assert.equal(state.rulePuts.length, 0);
  assert.equal(state.rulePosts.length, 0);
  assert.equal(state.esaCreates.length, 0);
  assert.equal(state.ddnsPuts.length, 0);
});

test('planDeploy Lucky 差异：create/update/remove/conflicts 判定与部分 appIds 范围', async () => {
  const cfg = setupPlanFixture();
  state.esaCerts = [mkEsaCert(['*.cdn.alanmaster.top'])];
  state.tasks = [
    { TaskKey: 'T_CNAME', DNS: { Name: 'alidns' }, Records: [] },
    { TaskKey: 'T_AAAA', DNS: { Name: 'alidns' }, Records: [] },
  ];
  const plan = await planDeploy(cfg, {});

  assert.equal(typeof plan.planHash, 'string');
  assert.match(plan.planHash, /^[0-9a-f]{64}$/);
  assert.deepEqual(plan.lucky.create.map((x) => x.key), [managedKey('app-2')]);
  assert.deepEqual(plan.lucky.update.map((x) => x.key), [managedKey('app-1')]);
  assert.ok(
    plan.lucky.update[0].changedFields.includes('Locations'),
    `update 应列出变化字段，实际：${JSON.stringify(plan.lucky.update[0].changedFields)}`,
  );
  assert.deepEqual(plan.lucky.remove.map((x) => x.key), [managedKey('ghost')]);
  assert.deepEqual(plan.lucky.conflicts.map((x) => x.key), ['manual-conflict']);
  assert.deepEqual(plan.blockingErrors, []);

  // 部分 appIds 范围：不列范围外托管项 remove，只算选中应用
  const partial = await planDeploy(cfg, { appIds: ['app-1'], parts: ['lucky'] });
  assert.deepEqual(partial.lucky.create, []);
  assert.deepEqual(partial.lucky.update.map((x) => x.key), [managedKey('app-1')]);
  assert.deepEqual(partial.lucky.remove, [], '部分范围不应把范围外托管项列入 remove');
  assert.deepEqual(partial.lucky.conflicts, [], '未选中 app-2 时不应把其域名冲突列入 conflicts');
  assert.notEqual(partial.planHash, plan.planHash, '范围变化应改变 planHash');

  // 计划脱敏：不含凭据原文
  const serialized = JSON.stringify(plan);
  for (const secret of [
    'lucky-open-token-secret',
    'basic-secret-pass',
    'esa-access-secret-value',
    'esa-ak-id',
  ]) {
    assert.ok(!serialized.includes(secret), `计划不应包含敏感值 ${secret}`);
  }
});

test('planDeploy ESA/DDNS 差异：domainsCreate/domainsExist、ddns add/update/remove 与 pending', async () => {
  const cfg = baseConfig();
  cfg.apps = [
    mkApp('app-1', 'appone', { name: 'App One' }),
    mkApp('app-2', 'apptwo', { name: 'App Two' }),
    mkApp('app-3', 'appthree', { name: 'App Three' }),
  ];
  writeCfg(cfg);
  state.rules = [
    { RuleKey: 'gw-rule-1', RuleName: GATEWAY_RULE_NAME, ListenPort: 8443, ProxyList: [] },
  ];
  state.esaCerts = [mkEsaCert(['*.cdn.alanmaster.top'])];
  state.esaRecords = [
    {
      recordId: 'r-1',
      recordName: 'appone.cdn.alanmaster.top',
      recordType: 'CNAME',
      data: { value: 'appone.nas.alanmaster.top' },
      recordCname: 'appone.cdn.alanmaster.top.a1.inittt.com',
      proxied: true,
    },
    {
      recordId: 'r-3',
      recordName: 'appthree.cdn.alanmaster.top',
      recordType: 'CNAME',
      data: { value: 'appthree.nas.alanmaster.top' },
      recordCname: 'appthree.cdn.alanmaster.top.a1.inittt.com',
      proxied: true,
    },
  ];
  state.tasks = [
    {
      TaskKey: 'T_CNAME',
      DNS: { Name: 'alidns' },
      Records: [
        {
          Key: 'c-1',
          SyncRecordData: {
            type: 'CNAME',
            DomainName: 'alanmaster.top',
            SubDomainName: 'appone.cdn',
            CNAMEContent: 'appone.cdn.alanmaster.top.a1.inittt.com',
            remark: 'EdgeLink App One',
          },
        },
        {
          // appthree CNAME 值不一致 => update
          Key: 'c-3',
          SyncRecordData: {
            type: 'CNAME',
            DomainName: 'alanmaster.top',
            SubDomainName: 'appthree.cdn',
            CNAMEContent: 'old.cdn.alanmaster.top',
            remark: 'EdgeLink App Three',
          },
        },
        {
          // 孤儿记录 => remove（全量范围）
          Key: 'c-old',
          SyncRecordData: {
            type: 'CNAME',
            DomainName: 'alanmaster.top',
            SubDomainName: 'old.cdn',
            CNAMEContent: 'old.cdn.alanmaster.top',
            remark: '',
          },
        },
      ],
    },
    {
      TaskKey: 'T_AAAA',
      DNS: { Name: 'alidns' },
      Records: [
        {
          Key: 'a-1',
          SyncRecordData: {
            type: 'AAAA',
            DomainName: 'alanmaster.top',
            SubDomainName: 'appone.nas',
            ipv6Address: '{ipv6Addr}',
            remark: 'EdgeLink App One',
          },
        },
        {
          // 孤儿 nas AAAA => remove
          Key: 'a-old',
          SyncRecordData: {
            type: 'AAAA',
            DomainName: 'alanmaster.top',
            SubDomainName: 'old.nas',
            ipv6Address: '{ipv6Addr}',
            remark: '',
          },
        },
      ],
    },
  ];

  const plan = await planDeploy(cfg, {});
  assert.deepEqual(plan.esa.domainsCreate.map((x) => x.domain), ['apptwo.cdn.alanmaster.top']);
  assert.deepEqual(
    plan.esa.domainsExist.map((x) => x.domain).sort(),
    ['appone.cdn.alanmaster.top', 'appthree.cdn.alanmaster.top'],
  );
  const cnameBySub = Object.fromEntries(plan.esa.cnames.map((x) => [x.sub, x]));
  assert.equal(cnameBySub['appone.cdn'].status, 'unchanged');
  assert.equal(cnameBySub['appthree.cdn'].status, 'update');
  assert.equal(cnameBySub['apptwo.cdn'].status, 'pending');
  const aaaaBySub = Object.fromEntries(plan.esa.aaaa.map((x) => [x.sub, x]));
  assert.equal(aaaaBySub['appone.nas'].status, 'unchanged');
  assert.equal(aaaaBySub['apptwo.nas'].status, 'pending');
  assert.equal(aaaaBySub['appthree.nas'].status, 'add');

  assert.ok(plan.ddns.add.some((x) => x.type === 'AAAA' && x.sub === 'appthree.nas'));
  assert.ok(plan.ddns.update.some((x) => x.type === 'CNAME' && x.sub === 'appthree.cdn'));
  assert.ok(plan.ddns.remove.some((x) => x.type === 'CNAME' && x.sub === 'old.cdn'));
  assert.ok(plan.ddns.remove.some((x) => x.type === 'AAAA' && x.sub === 'old.nas'));
  assert.equal(plan.blockingErrors.length, 0, `不应有阻塞错误：${JSON.stringify(plan.blockingErrors)}`);
  // 脱敏：plan 中不应出现凭据 / target URL 的用户信息
  const serialized = JSON.stringify(plan);
  for (const secret of [
    'esa-access-secret-value',
    'lucky-open-token-secret',
    'basic-secret-pass',
    'esa-ak-id',
  ]) {
    assert.ok(!serialized.includes(secret), `计划不应包含敏感值 ${secret}`);
  }
  // 即便应用 target 带 userinfo，规范化后也不会返回用户口令
  const cfgCred = baseConfig();
  cfgCred.apps = [
    mkApp('app-cred', 'credapp', { target: 'http://user:topsecret@192.168.1.50:8080', esaEnabled: false }),
  ];
  writeCfg(cfgCred);
  state.rules = [{ RuleKey: 'gw-rule-1', RuleName: GATEWAY_RULE_NAME, ListenPort: 8443, ProxyList: [] }];
  const planCred = await planDeploy(cfgCred, { parts: ['lucky'] });
  assert.ok(!JSON.stringify(planCred).includes('topsecret'), '计划不应返回 target 用户信息');
  assert.ok(!JSON.stringify(planCred).includes('user:'), '计划不应返回 target 用户信息');
});

test('planDeploy planHash：同一配置与远端状态两次相同，影响计划的字段变化使 hash 变化', async () => {
  const cfg = setupPlanFixture();
  const first = await planDeploy(cfg, {});
  const second = await planDeploy(cfg, {});
  assert.equal(first.planHash, second.planHash, '同一配置与远端状态 planHash 应稳定');

  // 远端状态变化（规则内容变化）=> hash 变化
  state.rules[0].ProxyList.push({
    Key: managedKey('app-2'),
    Enable: true,
    Locations: ['http://192.168.1.51:8080'],
    Domains: ['apptwo.nas.alanmaster.top'],
    Remark: 'App Two',
  });
  const afterRemote = await planDeploy(cfg, {});
  assert.notEqual(afterRemote.planHash, first.planHash, '远端状态变化应改变 planHash');

  // 本地配置变化 => hash 变化
  const cfg2 = setupPlanFixture();
  cfg2.apps[0].target = 'http://192.168.1.60:8080';
  const afterConfig = await planDeploy(cfg2, {});
  assert.notEqual(afterConfig.planHash, first.planHash, '配置变化应改变 planHash');
});

test('planDeploy appIds 校验：非数组/非字符串/超过 100/不存在应用均抛 400', async () => {
  const cfg = setupPlanFixture();
  await assert.rejects(() => planDeploy(cfg, { appIds: 'app-1' }), (err) => err.status === 400);
  await assert.rejects(() => planDeploy(cfg, { appIds: [1] }), (err) => err.status === 400);
  await assert.rejects(
    () => planDeploy(cfg, { appIds: Array.from({ length: 101 }, (_, i) => `a-${i}`) }),
    (err) => err.status === 400,
  );
  await assert.rejects(() => planDeploy(cfg, { appIds: ['no-such-app'] }), (err) => err.status === 400);
});

test('planDeploy 远端不可达写入 blockingErrors（Lucky/ESA 完全不可达不落半截状态）', async () => {
  const cfg = setupPlanFixture();
  state.rulesFail = true;
  const plan = await planDeploy(cfg, { parts: ['lucky'] });
  assert.ok(plan.blockingErrors.some((m) => /Lucky 不可达/.test(m)), JSON.stringify(plan.blockingErrors));
  assert.deepEqual(plan.lucky.create, []);
  assert.deepEqual(plan.lucky.update, []);
  assert.deepEqual(plan.lucky.remove, []);

  const cfg2 = setupPlanFixture();
  cfg2.esa.accessKeyId = '';
  cfg2.esa.accessKeySecret = '';
  const plan2 = await planDeploy(cfg2, { parts: ['esa'] });
  assert.ok(plan2.blockingErrors.some((m) => /ESA|AccessKey/.test(m)), JSON.stringify(plan2.blockingErrors));
  assert.deepEqual(plan2.esa.domainsCreate, []);
});

// ======================== 2. POST /api/deploy/plan ========================

test('POST /api/deploy/plan 返回 { ok:true, plan } 且只读不写盘', async () => {
  const cfg = setupPlanFixture();
  const beforeRaw = fs.readFileSync(CFG, 'utf8');
  const snapsBefore = snapshotFiles().length;

  const r = await http('/api/deploy/plan', { method: 'POST', body: { parts: ['lucky'] } });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.ok(r.data.plan && typeof r.data.plan.planHash === 'string');
  assert.equal(r.data.plan.lucky.create.length, 1);
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, 'plan 路由不应写 config');
  assert.equal(snapshotFiles().length, snapsBefore, 'plan 路由不应保存快照');
  assert.equal(readOperations().length, 0, 'plan 路由不应写 oplog');

  const filtered = await http('/api/deploy/plan', {
    method: 'POST',
    body: { appIds: ['app-1'], parts: ['lucky'] },
  });
  assert.equal(filtered.status, 200);
  assert.deepEqual(filtered.data.plan.lucky.update.map((x) => x.key), [managedKey('app-1')]);
  assert.deepEqual(filtered.data.plan.lucky.create, []);

  const bad = await http('/api/deploy/plan', { method: 'POST', body: { appIds: 'app-1' } });
  assert.equal(bad.status, 400);
  assert.equal(bad.data.ok, false);
  assert.match(String(bad.data.error), /appIds/);
});

// ======================== 3. POST /api/deploy 扩展 ========================

test('POST /api/deploy 旧单应用调用（无 planHash）仍直接执行并自动快照', async () => {
  const cfg = baseConfig();
  cfg.apps = [mkApp('app-1', 'appone', { name: 'App One', esaEnabled: false })];
  writeCfg(cfg);
  state.rules = [
    { RuleKey: 'gw-rule-1', RuleName: GATEWAY_RULE_NAME, ListenPort: 8443, ProxyList: [] },
  ];

  const r = await http('/api/deploy', {
    method: 'POST',
    body: { appId: 'app-1', parts: ['lucky'] },
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.ok(Array.isArray(r.data.logs));
  assert.ok(r.data.config && r.data.config.panel, '旧响应字段 config 应保留');
  assert.ok(r.data.snapshot && r.data.snapshot.startsWith('snapshot-'), '响应应带快照文件名');
  assert.ok(snapshotFiles().includes(r.data.snapshot), '快照文件应真实存在');
  assert.ok(state.rulePuts.length >= 1, '应实际 PUT Lucky 网关规则');
  const managed = (state.rulePuts[state.rulePuts.length - 1].body.ProxyList || []).find(
    (p) => p.Key === managedKey('app-1'),
  );
  assert.ok(managed, 'PUT 应包含托管子规则');
  const ops = readOperations({ action: 'deploy' });
  assert.ok(ops.length >= 1, '应记录 deploy oplog');
  assert.equal(ops[0].status, 'ok');
});

test('POST /api/deploy planHash 不一致返回 409 计划已过期并附最新 plan', async () => {
  const cfg = setupPlanFixture();
  cfg.apps = [mkApp('app-1', 'appone', { name: 'App One', esaEnabled: false })];
  writeCfg(cfg);
  state.rules = [
    { RuleKey: 'gw-rule-1', RuleName: GATEWAY_RULE_NAME, ListenPort: 8443, ProxyList: [] },
  ];
  const planned = await http('/api/deploy/plan', {
    method: 'POST',
    body: { appIds: ['app-1'], parts: ['lucky'] },
  });
  assert.equal(planned.status, 200);
  const staleHash = planned.data.plan.planHash;

  // 远端状态变化，使计划过期
  state.rules[0].ProxyList.push({
    Key: managedKey('app-1'),
    Enable: true,
    Locations: ['http://192.168.1.50:8080'],
    Domains: ['appone.nas.alanmaster.top'],
    Remark: 'App One',
  });

  const r = await http('/api/deploy', {
    method: 'POST',
    body: { appIds: ['app-1'], parts: ['lucky'], planHash: staleHash, confirm: true },
  });
  assert.equal(r.status, 409);
  assert.equal(r.data.ok, false);
  assert.match(String(r.data.error), /计划已过期/);
  assert.ok(r.data.plan && typeof r.data.plan.planHash === 'string');
  assert.notEqual(r.data.plan.planHash, staleHash);
  assert.equal(state.rulePuts.length, 0, '计划过期不得执行写入');
});

test('POST /api/deploy 批量 appIds 缺 confirm/planHash 或同时给 appId 返回 400', async () => {
  const cfg = setupPlanFixture();
  cfg.apps = [
    mkApp('app-1', 'appone', { name: 'App One', esaEnabled: false }),
    mkApp('app-2', 'apptwo', { name: 'App Two', esaEnabled: false }),
  ];
  writeCfg(cfg);
  state.rules = [
    { RuleKey: 'gw-rule-1', RuleName: GATEWAY_RULE_NAME, ListenPort: 8443, ProxyList: [] },
  ];
  const planned = await http('/api/deploy/plan', {
    method: 'POST',
    body: { appIds: ['app-1', 'app-2'], parts: ['lucky'] },
  });
  const planHash = planned.data.plan.planHash;

  const noConfirm = await http('/api/deploy', {
    method: 'POST',
    body: { appIds: ['app-1', 'app-2'], parts: ['lucky'], planHash },
  });
  assert.equal(noConfirm.status, 400);
  assert.equal(noConfirm.data.ok, false);
  assert.match(String(noConfirm.data.error), /confirm/);

  const noHash = await http('/api/deploy', {
    method: 'POST',
    body: { appIds: ['app-1', 'app-2'], parts: ['lucky'], confirm: true },
  });
  assert.equal(noHash.status, 400);
  assert.match(String(noHash.data.error), /planHash/);

  const both = await http('/api/deploy', {
    method: 'POST',
    body: { appId: 'app-1', appIds: ['app-1', 'app-2'], parts: ['lucky'], planHash, confirm: true },
  });
  assert.equal(both.status, 400);
  assert.match(String(both.data.error), /appId/);
  assert.equal(state.rulePuts.length, 0, '参数校验失败不得写入 Lucky');
});

test('POST /api/deploy 批量 appIds 执行成功返回 items 与 snapshot，oplog target 可区分', async () => {
  const cfg = setupPlanFixture();
  cfg.apps = [
    mkApp('app-1', 'appone', { name: 'App One', esaEnabled: false }),
    mkApp('app-2', 'apptwo', { name: 'App Two', esaEnabled: false }),
  ];
  writeCfg(cfg);
  state.rules = [
    { RuleKey: 'gw-rule-1', RuleName: GATEWAY_RULE_NAME, ListenPort: 8443, ProxyList: [] },
  ];
  const planned = await http('/api/deploy/plan', {
    method: 'POST',
    body: { appIds: ['app-1', 'app-2'], parts: ['lucky'] },
  });
  assert.equal(planned.status, 200);
  const planHash = planned.data.plan.planHash;
  const snapsBefore = snapshotFiles().length;

  const r = await http('/api/deploy', {
    method: 'POST',
    body: { appIds: ['app-1', 'app-2'], parts: ['lucky'], planHash, confirm: true },
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.status, 'ok');
  assert.ok(Array.isArray(r.data.items));
  assert.deepEqual(r.data.items.map((x) => x.appId), ['app-1', 'app-2']);
  for (const item of r.data.items) {
    assert.equal(item.status, 'ok');
    assert.ok(Array.isArray(item.logs));
    assert.equal(item.error, '');
  }
  assert.ok(r.data.snapshot && r.data.snapshot.startsWith('snapshot-'));
  assert.ok(snapshotFiles().includes(r.data.snapshot), '批量部署快照应存在');
  assert.equal(snapshotFiles().length, snapsBefore + 1, '批量部署只应保存一次快照');
  assert.ok(Array.isArray(r.data.logs) && r.data.logs.length > 0);
  assert.ok(r.data.config && typeof r.data.config === 'object');

  const putBody = state.rulePuts[state.rulePuts.length - 1].body;
  const keys = (putBody.ProxyList || []).map((p) => p.Key);
  assert.ok(keys.includes(managedKey('app-1')));
  assert.ok(keys.includes(managedKey('app-2')));

  const ops = readOperations({ action: 'deploy' });
  assert.ok(ops.length >= 1, '应记录 deploy oplog');
  assert.equal(ops[0].status, 'ok');
  assert.ok(
    Array.isArray(ops[0].target?.appIds) && ops[0].target.appIds.length === 2,
    `批量 oplog target 应包含 appIds，实际：${JSON.stringify(ops[0].target)}`,
  );
  assert.equal(ops[0].snapshotFile, r.data.snapshot);
});

// ======================== 4. snapshots restore redeploy ========================

test('POST /api/snapshots/restore { redeploy:true } 成功返回 deployed 与 backup', async () => {
  // 当前配置（恢复前）
  const current = baseConfig();
  current.panel.token = CURRENT_TOKEN;
  current.esa.rootDomain = 'changed.top';
  current.apps = [mkApp('old-app', 'oldapp', { esaEnabled: false })];
  writeCfg(current);
  // 快照中的配置（恢复目标）
  const snapCfg = baseConfig();
  snapCfg.panel.token = '';
  snapCfg.esa.rootDomain = 'restored.top';
  snapCfg.apps = [mkApp('restored-app', 'restored', { name: 'Restored', esaEnabled: false })];
  const snapFile = require('../lib/snapshots').saveSnapshot(snapCfg, 'redeploy-target');
  assert.ok(snapFile);
  const snapName = path.basename(snapFile);
  state.rules = [
    { RuleKey: 'gw-rule-1', RuleName: GATEWAY_RULE_NAME, ListenPort: 8443, ProxyList: [] },
  ];

  const r = await http('/api/snapshots/restore', {
    method: 'POST',
    headers: { 'X-Panel-Token': CURRENT_TOKEN },
    body: { file: snapName, redeploy: true },
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.ok, true);
  assert.equal(r.data.requiresSync, true);
  assert.equal(r.data.redeploy, true);
  assert.ok(r.data.backup && r.data.backup.startsWith('snapshot-'), '应返回恢复前自动备份文件名');
  assert.ok(snapshotFiles().includes(r.data.backup), '自动备份文件应存在');
  assert.ok(r.data.deployed && Array.isArray(r.data.deployed.logs));
  assert.ok(r.data.deployed.logs.length > 0, 'deployed.logs 不应为空');
  assert.ok(Array.isArray(r.data.deployed.items), 'deployed.items 应为数组');
  assert.equal(r.data.deployed.items[0].appId, 'restored-app');
  assert.equal(r.data.deployed.items[0].status, 'ok');
  assert.equal(r.data.config.esa.rootDomain, 'restored.top');
  assert.equal(r.data.config.panel.token, MASK, '响应中口令应脱敏');

  const disk = readCfgFile();
  assert.equal(disk.esa.rootDomain, 'restored.top', '本地配置应恢复');
  assert.equal(disk.panel.token, CURRENT_TOKEN, '恢复不得回滚当前 panel.token');
  assert.ok(state.rulePuts.length >= 1, 'redeploy 应实际同步 Lucky');
  const managed = (state.rulePuts[state.rulePuts.length - 1].body.ProxyList || []).find(
    (p) => p.Key === managedKey('restored-app'),
  );
  assert.ok(managed, 'Lucky 应包含恢复配置的应用托管子规则');
  assert.ok(
    readOperations().some((o) => o.action === 'snapshot_restore' && o.status === 'ok'),
    '应记录 snapshot_restore ok',
  );
});

test('POST /api/snapshots/restore { redeploy:true } 失败返回 500 且带 backup 名，记 oplog failed', async () => {
  const current = baseConfig();
  current.panel.token = CURRENT_TOKEN;
  current.esa.rootDomain = 'changed.top';
  writeCfg(current);
  const snapCfg = baseConfig();
  snapCfg.esa.rootDomain = 'restored.top';
  snapCfg.apps = [mkApp('restored-app', 'restored', { name: 'Restored', esaEnabled: false })];
  const snapFile = require('../lib/snapshots').saveSnapshot(snapCfg, 'redeploy-fail');
  const snapName = path.basename(snapFile);
  state.rulesFail = true;

  const r = await http('/api/snapshots/restore', {
    method: 'POST',
    headers: { 'X-Panel-Token': CURRENT_TOKEN },
    body: { file: snapName, redeploy: true },
  });
  assert.equal(r.status, 500);
  assert.equal(r.data.ok, false);
  assert.ok(String(r.data.error || '').length > 0);
  assert.ok(r.data.backup && r.data.backup.startsWith('snapshot-'), '失败响应应带 backup 名');
  assert.ok(snapshotFiles().includes(r.data.backup), '自动备份文件应存在');
  assert.equal(r.data.requiresSync, true);
  assert.ok(Array.isArray(r.data.logs));
  assert.ok(r.data.config && r.data.config.panel.token === MASK, '失败响应 config 应脱敏');
  const disk = readCfgFile();
  assert.equal(disk.esa.rootDomain, 'restored.top', '本地配置已恢复');
  assert.equal(disk.panel.token, CURRENT_TOKEN, '口令仍保留');
  const ops = readOperations();
  assert.ok(
    ops.some((o) => o.status === 'failed' && (o.action === 'snapshot_restore' || o.action === 'deploy')),
    `redeploy 失败应记 oplog failed，实际：${JSON.stringify(ops.map((o) => ({ a: o.action, s: o.status })))}`,
  );
});

// ======================== 5. 前端静态断言 ========================

function readFrontend(rel) {
  return fs.readFileSync(path.join(ROOT, 'public', rel), 'utf8').replace(/\r\n/g, '\n');
}

test('前端静态：index.html #deploy-all 与预演弹窗、main.js 绑定', () => {
  const html = readFrontend('index.html');
  assert.ok(html.includes('id="deploy-all"'), 'index.html 应包含 #deploy-all');
  assert.ok(html.includes('id="deploy-plan-modal"'), 'index.html 应包含部署预演弹窗');
  assert.ok(html.includes('id="deploy-plan-body"'), 'index.html 应包含预演内容容器');
  const mainSrc = readFrontend('js/main.js');
  assert.match(mainSrc, /getElementById\(['"]deploy-all['"]\)[\s\S]{0,120}deployApps\(/, 'main.js 应绑定 #deploy-all 到 deployApps');
});

test('前端静态：api.js deployPlan 与 deploy 扩展参数', () => {
  const apiSrc = readFrontend('js/api.js');
  assert.match(apiSrc, /deployPlan\s*[:=]/, 'api.js 应提供 deployPlan');
  assert.match(apiSrc, /['"]\/api\/deploy\/plan['"]/, 'deployPlan 应 POST /api/deploy/plan');
  assert.match(apiSrc, /deploy:\s*\([^)]*\)\s*=>/, 'deploy 应保持函数形式');
  assert.match(apiSrc, /appIds/, 'deploy 应支持 appIds');
  assert.match(apiSrc, /planHash/, 'deploy 应支持 planHash');
  assert.match(apiSrc, /confirm/, 'deploy 应支持 confirm');
});

test('前端静态：apps.js 先 deployPlan 后 deploy、planHash/confirm 与 escapeHtml', () => {
  const src = readFrontend('js/apps.js');
  const start = src.indexOf('export async function deployApps(');
  const end = src.indexOf('function buildQrSvg(');
  assert.ok(start >= 0 && end > start, '应能找到 deployApps 区域');
  const region = src.slice(start, end);
  const planIdx = region.indexOf('api.deployPlan(');
  const deployIdx = region.indexOf('api.deploy(');
  assert.ok(planIdx >= 0, 'deployApps 应先调用 api.deployPlan');
  assert.ok(deployIdx > planIdx, 'api.deploy 应在 api.deployPlan 之后');
  assert.match(region, /planHash/, 'deploy 调用应带 planHash');
  assert.match(region, /confirm:\s*true/, 'deploy 调用应带 confirm:true');
  assert.match(region, /escapeHtml\(/, '计划清单动态文本应 escapeHtml');
  assert.match(src, /['"]\+['"]|创建/, '计划清单应展示创建项');
  assert.match(src, /~|更新/, '计划清单应展示更新项');
  assert.match(src, /−|删除/, '计划清单应展示删除项');
  assert.match(src, /blockingErrors/, '计划清单应展示 blockingErrors');
  assert.match(src, /warnings/, '计划清单应展示 warnings');
  assert.match(src, /冲突/, '计划清单应展示冲突项');
});

test('前端静态：maintenance.js redeploy 勾选与 ui.js confirmDialog 兼容 checkbox', () => {
  const maint = readFrontend('js/maintenance.js');
  assert.match(maint, /恢复后重新同步到 Lucky\/ESA/, '恢复弹窗应有 redeploy 勾选文案');
  assert.match(maint, /快照不含远端状态|不含远端/, '文案应说明快照不含远端状态');
  assert.match(maint, /已删除的 ESA\/DDNS 记录不会找回/, '文案应说明已删除的 ESA/DDNS 记录不会找回');
  assert.match(maint, /redeploy:\s*true/, '勾选时应传 redeploy:true');
  assert.match(maint, /checkbox\s*:/, 'restoreSnapshot 应通过 confirmDialog checkbox 选项');
  assert.match(maint, /checked:\s*false/, 'redeploy 勾选默认不勾');
  const ui = readFrontend('js/ui.js');
  assert.match(ui, /export function confirmDialog\(\{[^}]*checkbox/, 'confirmDialog 应支持可选 checkbox');
  assert.match(ui, /checkboxInput|checkbox\.label/, 'confirmDialog 应渲染 checkbox 标签');
  // 保持既有调用兼容：无 checkbox 时仍 resolve true/false/null
  assert.match(ui, /okBtn\.onclick\s*=\s*\(\)\s*=>\s*finish\(/, 'confirmDialog 仍使用 finish 语义');
});
