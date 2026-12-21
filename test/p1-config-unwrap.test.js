// 离线行为测试：POST /api/lucky/test 与 POST /api/esa/sites 必须解包请求体 { config }，
// 使用前端传来的候选配置（而非忽略 req.body.config 回退到磁盘旧配置）。
// 不触网、不改真实 config.json：LUCKY_ESA_CONFIG_PATH 指向临时目录，Module._load 拦截阿里云 SDK，
// global.fetch 只 mock Lucky API（测试服务器自身的 HTTP 请求走真实 fetch）。
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-config-unwrap-'));
const CFG = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

// ---- 共享 mock 状态（每个测试 beforeEach 重置） ----
const state = {
  sites: [],
  esaClientConfigs: [],
  fetchCalls: [],
};

class MockReq {
  constructor(opts = {}) {
    Object.assign(this, opts);
  }
}

// 记录 getEsaClient 构造客户端时实际传入的凭据配置
class MockEsaClient {
  constructor(clientConfig) {
    state.esaClientConfigs.push(clientConfig || {});
  }
  async listSites() {
    return { body: { sites: state.sites } };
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

class MockAlidnsClient {}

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

// ---- fetch mock：测试服务器自身请求走真实 fetch，其余当 Lucky API ----
let serverOrigin = null;
const realFetch = global.fetch;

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
  state.fetchCalls.push({
    url: String(url),
    origin: u.origin,
    pathname: u.pathname,
    method,
    headers: opts.headers || {},
    body,
  });
  const api = u.pathname.includes('/api') ? u.pathname.slice(u.pathname.indexOf('/api')) : u.pathname;
  let payload = { ret: 0 };
  if (/^\/api\/login/.test(api)) {
    payload = { ret: 0, token: 'fresh-login-token' };
  } else if (api === '/api/info') {
    // 模拟候选 openToken 在 Lucky 端失效：登录流程继续走 /api/login，
    // 这样同时验证候选 baseUrl 与 openToken 被真正采用。
    payload = { ret: 1, msg: 'login invalid' };
  }
  return { status: 200, text: async () => JSON.stringify(payload) };
}

function testConfig() {
  return {
    lucky: {
      baseUrl: 'http://127.0.0.1:16601',
      pathPrefix: '',
      openToken: '',
      account: '',
      publicIPv6: '',
      ddnsTasks: { ipv6: '', esa: '', other: '' },
    },
    esa: {
      accessKeyId: 'saved-ak',
      accessKeySecret: 'saved-sk',
      siteId: 123,
      siteName: 'saved-site',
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

let httpServer = null;
let baseUrl = '';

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
  global.fetch = realFetch;
  await new Promise((resolve) => httpServer.close(resolve));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  state.sites = [];
  state.esaClientConfigs = [];
  state.fetchCalls = [];
  fs.writeFileSync(CFG, JSON.stringify(testConfig()), 'utf8');
});

const postJson = (url, body) =>
  fetch(`${baseUrl}${url}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, data: await r.json() }));

test('POST /api/lucky/test 使用请求体 { config } 中的候选 Lucky 配置', async () => {
  const r = await postJson('/api/lucky/test', {
    config: {
      lucky: { baseUrl: 'http://10.9.8.7:16601', openToken: 'candidate-open-token' },
    },
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.ok(state.fetchCalls.length > 0, '应发起 Lucky 探活/登录请求');
  assert.ok(
    state.fetchCalls.every((c) => c.origin === 'http://10.9.8.7:16601'),
    '所有 Lucky 请求都应发往候选 baseUrl，而不是磁盘旧 baseUrl',
  );
  const infoCalls = state.fetchCalls.filter((c) => c.pathname === '/api/info');
  assert.equal(infoCalls.length, 1, '应先带候选 openToken 探测 /api/info');
  assert.equal(infoCalls[0].headers.OpenToken, 'candidate-open-token');
  const loginCalls = state.fetchCalls.filter((c) => c.pathname === '/api/login' && c.method === 'POST');
  assert.equal(loginCalls.length, 1, '候选 openToken 失效后应发起一次 /api/login');
  assert.equal(loginCalls[0].url, 'http://10.9.8.7:16601/api/login');
});

test('POST /api/esa/sites 使用请求体 { config } 中的候选 ESA 凭据并返回站点', async () => {
  state.sites = [{ siteId: 456, siteName: 'candidate-site' }];
  const r = await postJson('/api/esa/sites', {
    config: {
      esa: { accessKeyId: 'candidate-ak', accessKeySecret: 'candidate-sk' },
    },
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.deepEqual(r.data.sites, state.sites);
  assert.equal(state.esaClientConfigs.length, 1, '应构造一次 ESA 客户端');
  assert.equal(state.esaClientConfigs[0].accessKeyId, 'candidate-ak');
  assert.equal(state.esaClientConfigs[0].accessKeySecret, 'candidate-sk');
});
