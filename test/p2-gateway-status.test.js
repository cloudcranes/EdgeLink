// P2 ops-7 回归（离线行为测试）：网关规则识别统一走 findGatewayRule（ruleKey 优先 → 规则名 → 端口）。
// 通过 LUCKY_ESA_CONFIG_PATH 把配置指向临时目录；Module._load 拦截两个阿里云 SDK；
// global.fetch 只 mock Lucky API（测试服务器自身的 HTTP 走真实 fetch）。
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-p2-gateway-status-'));
const CFG = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

const state = {
  rules: [],
  rulesFail: false,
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
  const api = u.pathname.includes('/api') ? u.pathname.slice(u.pathname.indexOf('/api')) : u.pathname;
  let payload = { ret: 0 };
  if (api === '/api/login') {
    payload = { ret: 0, token: 'test-fresh-token' };
  } else if (api === '/api/info') {
    payload = { ret: 0 };
  } else if (api === '/api/webservice/rules' && method === 'GET') {
    payload = state.rulesFail ? { ret: 1, msg: 'Lucky 不可用' } : { ret: 0, ruleList: state.rules };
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
  Module._load = origLoad;
  await new Promise((resolve) => httpServer.close(resolve));
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // 清理临时目录失败不影响测试结果
  }
});

beforeEach(() => {
  state.rules = [];
  state.rulesFail = false;
  writeCfg(testConfig());
});

const http = (url, opts = {}) =>
  fetch(`${baseUrl}${url}`, opts).then(async (r) => ({ status: r.status, data: await r.json() }));

test('GET /api/status 按 gateway.ruleKey 识别网关规则（端口变化也不误判）', async () => {
  const cfg = testConfig();
  cfg.gateway.ruleKey = 'gw-key';
  cfg.gateway.listenPort = 9443;
  writeCfg(cfg);
  state.rules = [
    {
      RuleKey: 'gw-key',
      RuleName: '',
      ListenPort: 8443,
      Enable: true,
      ProxyList: [{ Key: `${PROXY_KEY_PREFIX}app1` }],
    },
  ];
  const r = await http('/api/status');
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.status.lucky.ok, true);
  assert.equal(r.data.status.lucky.gatewayRule, true);
  assert.equal(r.data.status.gateway.listening, true);
  assert.equal(r.data.status.lucky.managedProxies, 1);
});

test('GET /api/status 同名网关规则优先于同端口其它规则', async () => {
  const cfg = testConfig();
  cfg.gateway.ruleKey = '';
  cfg.gateway.listenPort = 8443;
  writeCfg(cfg);
  state.rules = [
    { RuleKey: 'other', RuleName: '别的规则', ListenPort: 8443, Enable: true, ProxyList: [] },
    { RuleKey: 'gw', RuleName: GATEWAY_RULE_NAME, ListenPort: 8443, Enable: false, ProxyList: [] },
  ];
  const r = await http('/api/status');
  assert.equal(r.status, 200);
  assert.equal(r.data.status.lucky.gatewayRule, true);
  assert.equal(r.data.status.gateway.listening, false);
  assert.match(String(r.data.status.gateway.error || ''), /未启用/);
});

test('GET /api/precheck/ports：gatewayClash 仅列出占用端口的其它规则，不含网关规则自身', async () => {
  const cfg = testConfig();
  cfg.gateway.ruleKey = 'gw-key';
  cfg.gateway.listenPort = 9443;
  writeCfg(cfg);
  state.rules = [
    { RuleKey: 'gw-key', RuleName: '', ListenPort: 9443, Enable: true, ProxyList: [] },
    { RuleKey: 'x', RuleName: '占用者', ListenPort: 9443, Enable: true, ProxyList: [] },
  ];
  const r = await http('/api/precheck/ports');
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.deepEqual(r.data.gatewayClash, ['占用者']);
});

test('GET /api/precheck/ports：按端口识别到的无 RuleName 网关规则不计入 gatewayClash', async () => {
  const cfg = testConfig();
  cfg.gateway.ruleKey = '';
  cfg.gateway.listenPort = 8443;
  writeCfg(cfg);
  state.rules = [
    { RuleKey: 'gw-by-port', RuleName: '', ListenPort: 8443, Enable: true, ProxyList: [] },
    { RuleKey: 'x2', RuleName: '占用者2', ListenPort: 8443, Enable: true, ProxyList: [] },
  ];
  const r = await http('/api/precheck/ports');
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.deepEqual(r.data.gatewayClash, ['占用者2']);
});
