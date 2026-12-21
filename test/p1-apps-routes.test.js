// P1 应用路由回归（离线行为测试）：不触网、不改真实 config.json。
// 覆盖：/api/deploy save+deploy 落盘一致性、PATCH 停用 Lucky 同步子规则、
//       recheck 对未启用 ESA/缺少探测域名/不存在应用的保护。
// 通过 LUCKY_ESA_CONFIG_PATH 把配置指向临时目录；Module._load 拦截两个阿里云 SDK；
// global.fetch 只 mock Lucky API（测试服务器自身的 HTTP 走真实 fetch）。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-apps-routes-'));
const CFG = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

// ---- 共享 mock 状态（每个测试 beforeEach 重置） ----
const state = {
  rules: [],
  rulePuts: [],
  rulePosts: [],
  fetchCalls: [],
  staleOpenToken: '',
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
const { GATEWAY_RULE_NAME, PROXY_KEY_PREFIX } = require('../lib/constants');
const managedKey = (appId) => `${PROXY_KEY_PREFIX}${appId}`;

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
  const headers = opts.headers || {};
  let payload = { ret: 0 };
  if (api === '/api/login') {
    payload = { ret: 0, token: 'mock-fresh-token' };
  } else if (api === '/api/info') {
    // 旧 openToken 触发 login invalid，强制走账号登录分支
    if (state.staleOpenToken && headers.OpenToken === state.staleOpenToken) {
      payload = { ret: -1, msg: 'login invalid' };
    } else {
      payload = { ret: 0 };
    }
  } else if (api === '/api/webservice/rules' && method === 'GET') {
    payload = { ret: 0, ruleList: state.rules };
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

function clearLiveCheck(appId) {
  const st = server.liveCheckState.get(appId);
  if (st && st.timer) clearTimeout(st.timer);
  server.liveCheckState.delete(appId);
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
  state.rulePuts = [];
  state.rulePosts = [];
  state.fetchCalls = [];
  state.staleOpenToken = '';
  writeCfg(testConfig());
});

afterEach(() => {
  clearAllLiveChecks();
});

const http = (url, opts = {}) =>
  fetch(`${baseUrl}${url}`, opts).then(async (r) => ({ status: r.status, data: await r.json() }));

// ---- backend-1：/api/deploy save+deploy 落盘一致性 ----

test('POST /api/deploy 将合并后的配置落盘，响应与磁盘一致（含 deploy 写入的 gateway.ruleKey）', async () => {
  const cfg = testConfig();
  cfg.lucky.openToken = 'stale-token';
  cfg.apps = [
    {
      id: 'app-deploy',
      prefix: 'appdeploy',
      name: 'App Deploy',
      target: 'http://192.168.1.50:8080',
      luckyEnabled: true,
      esaEnabled: false,
      webAuth: false,
      status: 'pending',
    },
  ];
  writeCfg(cfg);
  state.staleOpenToken = 'stale-token';
  state.rules = [
    {
      RuleKey: 'gw-rule-1',
      RuleName: GATEWAY_RULE_NAME,
      ListenPort: 8443,
      Network: 'tcp6',
      Enable: true,
      ProxyList: [],
    },
  ];
  const newBaseUrl = 'http://10.0.0.9:16601';
  const r = await http('/api/deploy', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      config: { lucky: { baseUrl: newBaseUrl } },
      appId: 'app-deploy',
      parts: ['lucky'],
    }),
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);

  const disk = readCfgFile();
  assert.equal(disk.lucky.baseUrl, newBaseUrl, '磁盘 config.json 应持久化新的 lucky.baseUrl');
  assert.equal(r.data.config.lucky.baseUrl, disk.lucky.baseUrl, '响应 config.lucky.baseUrl 应与磁盘一致');
  assert.equal(disk.gateway.ruleKey, 'gw-rule-1', 'deploy 学到的 gateway.ruleKey 应落盘');
  assert.equal(r.data.config.gateway.ruleKey, disk.gateway.ruleKey, '响应 config 应包含 deploy 写入的 gateway.ruleKey');

  // deploy 实际走 Lucky login + rules + PUT（且使用新 baseUrl）
  assert.ok(
    state.fetchCalls.some((c) => c.api === '/api/login' && c.url.startsWith(`${newBaseUrl}/master/`)),
    '应使用新 baseUrl 调用 Lucky 登录',
  );
  assert.ok(state.rulePuts.length >= 1, '应 PUT 网关规则');
  const putBody = state.rulePuts[state.rulePuts.length - 1];
  const managed = (putBody.ProxyList || []).find((p) => p.Key === managedKey('app-deploy'));
  assert.ok(managed, 'PUT 规则应包含该应用的托管子规则');
  assert.equal(managed.Enable, true);
});

// ---- backend-2：PATCH /api/apps/:id 停用 Lucky 仍同步子规则 ----

test('PATCH /api/apps/:id luckyEnabled=false 会 PUT Lucky 并把托管子规则 Enable 置为 false（保留既有规则）', async () => {
  const cfg = testConfig();
  cfg.apps = [
    {
      id: 'app-patch',
      prefix: 'apppatch',
      name: 'App Patch',
      target: 'http://192.168.1.50:8080',
      luckyEnabled: true,
      esaEnabled: false,
      webAuth: false,
      status: 'live',
    },
  ];
  writeCfg(cfg);
  state.rules = [
    {
      RuleKey: 'gw-rule-2',
      RuleName: GATEWAY_RULE_NAME,
      ListenPort: 8443,
      Network: 'tcp6',
      Enable: true,
      ProxyList: [
        {
          Key: managedKey('app-patch'),
          GroupKey: '',
          WebServiceType: 'reverseproxy',
          Enable: true,
          Locations: ['http://192.168.1.50:8080'],
          Domains: ['apppatch.nas.alanmaster.top'],
          Remark: 'App Patch',
        },
        {
          Key: 'manual-keep',
          GroupKey: '',
          WebServiceType: 'reverseproxy',
          Enable: true,
          Locations: ['http://192.168.1.60:8080'],
          Domains: ['other.nas.alanmaster.top'],
          Remark: 'keep',
        },
      ],
    },
  ];

  const r = await http('/api/apps/app-patch', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ luckyEnabled: false }),
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(readCfgFile().apps[0].luckyEnabled, false);

  assert.ok(state.rulePuts.length >= 1, '启用→停用 Lucky 必须触发 Lucky 同步');
  const put = state.rulePuts[state.rulePuts.length - 1];
  const proxies = put.ProxyList || [];
  const managed = proxies.find((p) => p.Key === managedKey('app-patch'));
  assert.ok(managed, 'PUT 规则应包含该应用托管子规则');
  assert.equal(managed.Enable, false, '停用后托管子规则 Enable 应为 false');
  const manual = proxies.find((p) => p.Key === 'manual-keep');
  assert.ok(manual, '既有非托管规则应保留');
  assert.equal(manual.Enable, true);
});

test('PATCH preview=1 对启用→停用 Lucky 仍报告 willDeploy=true，且不写盘不部署', async () => {
  const cfg = testConfig();
  cfg.apps = [
    {
      id: 'app-preview',
      prefix: 'apppreview',
      name: 'App Preview',
      target: 'http://192.168.1.53:8080',
      luckyEnabled: true,
      esaEnabled: false,
      webAuth: false,
      status: 'live',
    },
  ];
  writeCfg(cfg);
  state.rules = [
    {
      RuleKey: 'gw-rule-3',
      RuleName: GATEWAY_RULE_NAME,
      ListenPort: 8443,
      Network: 'tcp6',
      Enable: true,
      ProxyList: [],
    },
  ];
  const beforeRaw = fs.readFileSync(CFG, 'utf8');
  const r = await http('/api/apps/app-preview?preview=1', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ luckyEnabled: false }),
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.preview, true);
  assert.equal(r.data.plan.willDeploy, true, '启用→停用也需部署以同步 Lucky');
  assert.equal(r.data.plan.after.luckyEnabled, false);
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, 'preview 不应写盘');
  assert.equal(state.rulePuts.length, 0, 'preview 不应调用 Lucky');
});

// ---- backend-4：recheck 对禁用/缺少探测域名/不存在应用的保护 ----

test('POST /api/apps/status/recheck：未启用 ESA 返回 ok:false 且状态不变；启用应用置 building', async () => {
  const cfg = testConfig();
  cfg.apps = [
    {
      id: 'app-noesa',
      prefix: 'noesa',
      name: 'No ESA',
      target: 'http://192.168.1.51:8080',
      luckyEnabled: true,
      esaEnabled: false,
      status: 'live',
    },
    {
      id: 'app-esa',
      prefix: 'appesa',
      name: 'With ESA',
      target: 'http://192.168.1.52:8080',
      luckyEnabled: true,
      esaEnabled: true,
      status: 'live',
    },
  ];
  writeCfg(cfg);

  try {
    const r = await http('/api/apps/status/recheck', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appId: 'app-noesa' }),
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.ok, false);
    assert.match(String(r.data.error || ''), /ESA|探测/, '应返回中文说明');
    const saved = readCfgFile().apps.find((a) => a.id === 'app-noesa');
    assert.equal(saved.status, 'live', '未启用 ESA 不应改写为 building');
    assert.equal(server.liveCheckState.has('app-noesa'), false, '未启用 ESA 不应调度轮询');
  } finally {
    clearLiveCheck('app-noesa');
  }

  try {
    const r = await http('/api/apps/status/recheck', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appId: 'app-esa' }),
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.ok, true);
    const saved = readCfgFile().apps.find((a) => a.id === 'app-esa');
    assert.equal(saved.status, 'building', '启用应用重探后状态应为 building');
    const live = server.liveCheckState.get('app-esa');
    assert.ok(live && live.timer, '应调度后台轮询');
  } finally {
    clearLiveCheck('app-esa');
  }
});

test('POST /api/apps/status/recheck：缺少探测域名（cdnProbeUrl 为空）返回 ok:false 且不改状态', async () => {
  const cfg = testConfig();
  cfg.apps = [
    {
      id: 'app-nourl',
      prefix: '',
      name: 'No URL',
      target: 'http://192.168.1.54:8080',
      luckyEnabled: true,
      esaEnabled: true,
      status: 'pending',
    },
  ];
  writeCfg(cfg);
  try {
    const r = await http('/api/apps/status/recheck', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appId: 'app-nourl' }),
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.ok, false);
    assert.match(String(r.data.error || ''), /ESA|探测/);
    const saved = readCfgFile().apps.find((a) => a.id === 'app-nourl');
    assert.equal(saved.status, 'pending', '无探测 URL 不应改写状态');
    assert.equal(server.liveCheckState.has('app-nourl'), false, '无探测 URL 不应调度轮询');
  } finally {
    clearLiveCheck('app-nourl');
  }
});

test('POST /api/apps/status/recheck：不存在的 appId 返回错误 JSON', async () => {
  writeCfg(testConfig());
  try {
    const r = await http('/api/apps/status/recheck', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appId: 'app-missing' }),
    });
    assert.ok(r.status >= 400, `预期非 2xx，实际 ${r.status}`);
    assert.equal(r.data.ok, false);
    assert.match(String(r.data.error || ''), /找不到应用/);
  } finally {
    clearLiveCheck('app-missing');
  }
});
