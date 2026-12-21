// P2 路由修复回归（离线行为测试）：不触网、不改真实 config.json。
// 覆盖 backend-6（DELETE 响应 config 不含被删应用）、backend-8（PATCH prefix 变更跨任务清理旧 DDNS 记录）、
//      ops-6（/api/deploy 失败也推送步骤日志）、弱口令经 /api/deploy 在写盘前被拒。
// 通过 LUCKY_ESA_CONFIG_PATH 把配置指向临时目录；Module._load 拦截两个阿里云 SDK；
// global.fetch 只 mock Lucky API（测试服务器自身的 HTTP 走真实 fetch）。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-p2-routes-apps-'));
const CFG = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

// ---- 共享 mock 状态（每个测试 beforeEach 重置） ----
const state = {
  rules: [],
  rulesFail: false,
  rulePuts: [],
  rulePosts: [],
  tasks: [],
  taskDetailByKey: {},
  ddnsPuts: [],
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
const logStore = require('../lib/logs');

// ---- fetch mock：测试服务器自身请求走真实 fetch，其余当 Lucky API ----
let serverOrigin = null;
let httpServer = null;
let baseUrl = '';
const realFetch = global.fetch;

async function mockFetch(url, opts = {}) {
  const u = new URL(String(url));
  if (serverOrigin && u.origin === serverOrigin) {
    return realFetch(url, opts);
  }
  const method = (opts.method || 'GET').toUpperCase();
  const body = opts.body ? JSON.parse(opts.body) : undefined;
  // Lucky 接口路径带 pathPrefix（如 /master/api/...），剥离出 /api/... 后再匹配
  const api = u.pathname.includes('/api') ? u.pathname.slice(u.pathname.indexOf('/api')) : u.pathname;
  state.fetchCalls.push({ url: String(url), method, api, body });
  let payload = { ret: 0 };
  if (api === '/api/login') {
    payload = { ret: 0, token: 'test-fresh-token' };
  } else if (api === '/api/info') {
    payload = { ret: 0 };
  } else if (api === '/api/webservice/rules' && method === 'GET') {
    payload = state.rulesFail ? { ret: 1, msg: 'Lucky 不可用' } : { ret: 0, ruleList: state.rules };
  } else if (api === '/api/webservice/rules' && method === 'POST') {
    state.rulePosts.push(body);
    payload = { ret: 0, ruleKey: 'created-rule-key' };
  } else if (/^\/api\/webservice\/rule\//.test(api) && method === 'PUT') {
    state.rulePuts.push(body);
    // 同步内存规则集合，供 deploy 完整性自检重新读取
    const idx = state.rules.findIndex((r) => r.RuleKey === body?.RuleKey);
    if (idx >= 0) state.rules[idx] = body;
    else state.rules.push(body);
    payload = { ret: 0 };
  } else if (api === '/api/ddnstasklist') {
    payload = { ret: 0, data: state.tasks };
  } else if (/^\/api\/ddns\/task\//.test(api) && method === 'GET') {
    const key = decodeURIComponent(api.split('/').pop());
    payload = { ret: 0, task: state.taskDetailByKey[key] || { TaskKey: key, Records: [] } };
  } else if (api === '/api/ddns' && method === 'PUT') {
    state.ddnsPuts.push({ key: u.searchParams.get('key'), body });
    payload = { ret: 0 };
  }
  return { status: 200, text: async () => JSON.stringify(payload) };
}

function testConfig() {
  return {
    lucky: {
      baseUrl: 'http://192.168.1.107:16601',
      pathPrefix: '/master',
      openToken: 'test-open-token',
      account: '',
      publicIPv6: '',
      ddnsTasks: { ipv6: '', esa: '', other: '' },
    },
    esa: {
      accessKeyId: 'ak',
      accessKeySecret: 'sk',
      siteId: 123,
      siteName: 'test',
      rootDomain: 'alanmaster.top',
    },
    gateway: {
      listenIp: '::',
      listenPort: 8443,
      originScheme: 'http',
      originHttpPort: 8000,
      enableTls: false,
      originVerify: false,
      originReadTimeout: 30,
      ruleKey: '',
    },
    panel: { token: '' },
    apps: [],
  };
}

function writeCfg(cfg) {
  fs.writeFileSync(CFG, JSON.stringify(cfg), 'utf8');
}

function readCfgFile() {
  return JSON.parse(fs.readFileSync(CFG, 'utf8'));
}

function clearAllLiveChecks() {
  for (const st of server.liveCheckState.values()) {
    if (st && st.timer) clearTimeout(st.timer);
  }
  server.liveCheckState.clear();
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
  clearAllLiveChecks();
  global.fetch = realFetch;
  Module._load = origLoad;
  await new Promise((resolve) => httpServer.close(resolve));
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // 清理临时目录失败不影响测试结果
  }
});

beforeEach(() => {
  clearAllLiveChecks();
  state.rules = [];
  state.rulesFail = false;
  state.rulePuts = [];
  state.rulePosts = [];
  state.tasks = [];
  state.taskDetailByKey = {};
  state.ddnsPuts = [];
  state.fetchCalls = [];
  logStore.getServerLogs().length = 0;
  writeCfg(testConfig());
});

afterEach(() => {
  clearAllLiveChecks();
});

const http = (url, opts = {}) =>
  fetch(`${baseUrl}${url}`, opts).then(async (r) => ({ status: r.status, data: await r.json() }));

// ---- backend-6：DELETE /api/apps/:id 成功响应 config 不含被删应用 ----

test('DELETE /api/apps/:id 响应 config 与磁盘均不再包含被删应用', async () => {
  const cfg = testConfig();
  cfg.apps = [
    {
      id: 'app-1',
      prefix: 'app1',
      name: 'App One',
      target: 'http://192.168.1.50:8080',
      luckyEnabled: true,
      esaEnabled: false,
      webAuth: false,
      status: 'live',
    },
  ];
  writeCfg(cfg);
  state.rules = [];
  const r = await http('/api/apps/app-1?confirm=app-1', { method: 'DELETE' });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.ok(
    !(r.data.config.apps || []).some((a) => a.id === 'app-1'),
    '响应 config.apps 不应再含被删应用 app-1',
  );
  const disk = readCfgFile();
  assert.ok(!(disk.apps || []).some((a) => a.id === 'app-1'), '磁盘 config.apps 不应再含 app-1');
});

// ---- backend-8：PATCH prefix 变更跨任务清理旧 CNAME + AAAA ----

test('PATCH /api/apps/:id prefix 变更跨 DDNS 任务清理旧 .cdn CNAME 与 .nas AAAA', async () => {
  const cfg = testConfig();
  // 不触发 ESA 旧域名清理，聚焦跨任务 DDNS 清理
  cfg.esa.siteId = '';
  cfg.apps = [
    {
      id: 'app-1',
      prefix: 'app1',
      name: 'App One',
      target: 'http://192.168.1.50:8080',
      luckyEnabled: false,
      esaEnabled: false,
      webAuth: false,
      status: 'live',
    },
  ];
  writeCfg(cfg);
  state.tasks = [
    { TaskKey: 'T_IPV6', DNS: { Name: 'alidns' } },
    { TaskKey: 'T_ESA', DNS: { Name: 'alidns' } },
  ];
  state.taskDetailByKey = {
    T_IPV6: {
      TaskKey: 'T_IPV6',
      Records: [
        { Key: 'k-app1-nas', SyncRecordData: { type: 'AAAA', DomainName: 'alanmaster.top', SubDomainName: 'app1.nas', remark: '' } },
        { Key: 'k-other-nas', SyncRecordData: { type: 'AAAA', DomainName: 'alanmaster.top', SubDomainName: 'other.nas', remark: '' } },
      ],
    },
    T_ESA: {
      TaskKey: 'T_ESA',
      Records: [
        { Key: 'k-app1-cdn', SyncRecordData: { type: 'CNAME', DomainName: 'alanmaster.top', SubDomainName: 'app1.cdn', CNAMEContent: 'app1.cdn.esa.com', remark: '' } },
        { Key: 'k-keep-cdn', SyncRecordData: { type: 'CNAME', DomainName: 'alanmaster.top', SubDomainName: 'keep.cdn', CNAMEContent: 'keep.cdn.esa.com', remark: '' } },
      ],
    },
  };
  const r = await http('/api/apps/app-1', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prefix: 'app2' }),
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(readCfgFile().apps[0].prefix, 'app2');
  assert.equal(state.ddnsPuts.length, 2, '两个 DDNS 任务都应被改写');
  const byKey = Object.fromEntries(state.ddnsPuts.map((p) => [p.key, p.body]));
  assert.ok(byKey.T_IPV6 && byKey.T_ESA, 'PUT 应覆盖 T_IPV6 与 T_ESA');
  const subs = (task) =>
    (task.Records || []).map((x) => x.SyncRecordData?.SubDomainName || x.SubDomain || '');
  assert.ok(!subs(byKey.T_IPV6).includes('app1.nas'), 'T_IPV6 应删除 app1.nas');
  assert.ok(subs(byKey.T_IPV6).includes('other.nas'), 'T_IPV6 应保留 other.nas');
  assert.ok(!subs(byKey.T_ESA).includes('app1.cdn'), 'T_ESA 应删除 app1.cdn');
  assert.ok(subs(byKey.T_ESA).includes('keep.cdn'), 'T_ESA 应保留 keep.cdn');
  assert.ok(
    r.data.logs.some((l) => l.status === 'ok' && /DDNS/.test(String(l.step)) && /已删除/.test(String(l.detail))),
    '响应 logs 应有 ok 步骤说明旧记录已删除',
  );
});

// ---- ops-6：/api/deploy 全量失败仍推送已收集的步骤日志 ----

test('POST /api/deploy 全量失败时仍把已收集步骤日志推送到服务端日志', async () => {
  const cfg = testConfig();
  cfg.apps = [
    {
      id: 'app-1',
      prefix: 'app1',
      name: 'App One',
      target: 'http://192.168.1.50:8080',
      luckyEnabled: true,
      esaEnabled: false,
      webAuth: false,
      status: 'pending',
    },
  ];
  writeCfg(cfg);
  state.rulesFail = true;
  const r = await http('/api/deploy', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ appId: 'app-1', parts: ['lucky'] }),
  });
  assert.ok(r.status >= 400, `预期非 2xx，实际 ${r.status}`);
  assert.equal(r.status, 500);
  assert.match(String(r.data.error || ''), /同步失败/);
  const logsRes = await http('/api/logs');
  assert.equal(logsRes.status, 200);
  const entries = logsRes.data.logs || [];
  assert.ok(
    entries.some(
      (l) =>
        l.status === 'error' &&
        l.step !== '服务端' &&
        /Lucky 不可用/.test(String(l.detail || '')),
    ),
    '应存在 error 级别且 detail 含“Lucky 不可用”的步骤日志（非统一 errorMiddleware 那条）',
  );
});

// ---- ops-6 / security-6：弱口令经 /api/deploy 在写盘前被拒 ----

test('POST /api/deploy 传入弱面板口令被拒且磁盘 panel.token 保持为空', async () => {
  const cfg = testConfig();
  cfg.apps = [
    {
      id: 'app-1',
      prefix: 'app1',
      name: 'App One',
      target: 'http://192.168.1.50:8080',
      luckyEnabled: true,
      esaEnabled: false,
      webAuth: false,
      status: 'pending',
    },
  ];
  writeCfg(cfg);
  const r = await http('/api/deploy', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      appId: 'app-1',
      parts: ['lucky'],
      config: { panel: { token: 'short' } },
    }),
  });
  assert.ok(r.status >= 400, `预期非 2xx，实际 ${r.status}`);
  assert.match(String(r.data.error || ''), /16|至少/);
  assert.equal(readCfgFile().panel.token, '', '弱口令不应写盘');
});
