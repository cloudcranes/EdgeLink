// P2 ops-8 核心路由行为回归（离线 HTTP 测试）：不触网、不改真实 config.json。
// 覆盖：/api/panel/token 生成/清除口令与鉴权联动、/api/panel/theme 白名单持久化、
//       /api/logs 环形日志、/api/precheck/ports 端口冲突、/api/audit/fix 孤儿清理 confirm 门禁、
//       /api/diagnostics/esa-cname 一致性诊断、/api/logs/stream SSE 实时流。
// 通过 LUCKY_ESA_CONFIG_PATH 把配置指向临时目录；Module._load 拦截两个阿里云 SDK；
// global.fetch 只 mock Lucky API（测试服务器自身的 HTTP 走真实 fetch）。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-p2-core-routes-'));
const CFG = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

// 配置 API 路由（由真实字面替换占位符）
const CONFIG_API = '/api/config';

// ---- 共享 mock 状态（每个测试 beforeEach 重置） ----
const state = {
  rules: [],
  rulePuts: [],
  rulePosts: [],
  rulesFail: false,
  esaRecords: [],
  esaCerts: [],
  esaCreates: [],
  alidnsRecords: [],
  alidnsDescribeCalls: [],
  alidnsDeletes: [],
  tasks: [],
  taskDetailByKey: {},
  ddnsPuts: [],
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
    return { body: { records: state.esaRecords } };
  }
  async listCertificates() {
    return { body: { result: state.esaCerts } };
  }
  async createRecord(req) {
    state.esaCreates.push(req);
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
  async describeDomainRecords(req) {
    state.alidnsDescribeCalls.push(req);
    return { body: { domainRecords: { record: state.alidnsRecords } } };
  }
  async deleteDomainRecord(req) {
    state.alidnsDeletes.push(req);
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
const { GATEWAY_RULE_NAME, PROXY_KEY_PREFIX, PANEL_THEMES } = require('../lib/constants');
const { _resetAuthRateLimit } = require('../middleware/auth');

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
  let body;
  if (opts.body) {
    try {
      body = JSON.parse(opts.body);
    } catch {
      body = opts.body;
    }
  }
  // Lucky 接口路径带 pathPrefix（如 /master/api/...），剥离出 /api/... 后再匹配
  const api = u.pathname.includes('/api') ? u.pathname.slice(u.pathname.indexOf('/api')) : u.pathname;
  state.fetchCalls.push({ url: String(url), method, api, body });
  let payload = { ret: 0 };
  if (api === '/api/login') {
    payload = { ret: 0, token: 'mock-lucky-fresh-token' };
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
    state.ddnsPuts.push({ key: u.searchParams.get('key'), body });
    payload = { ret: 0 };
  } else if (api.startsWith('/api/ddns/manualSync/')) {
    payload = { ret: 0 };
  } else if (api === '/api/ssl' && method === 'GET') {
    payload = { ret: 0, list: state.ssl };
  }
  return { status: 200, text: async () => JSON.stringify(payload) };
}

function testConfig() {
  return {
    lucky: {
      baseUrl: 'http://192.168.1.107:16601',
      pathPrefix: '/master',
      openToken: 'mock-open-token',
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
    panel: { token: '', theme: 'brutal-sun' },
    apps: [],
  };
}

function writeCfg(cfg) {
  fs.writeFileSync(CFG, JSON.stringify(cfg), 'utf8');
}

function readCfgFile() {
  return JSON.parse(fs.readFileSync(CFG, 'utf8'));
}

function resetState() {
  state.rules = [];
  state.rulePuts = [];
  state.rulePosts = [];
  state.rulesFail = false;
  state.esaRecords = [];
  state.esaCerts = [];
  state.esaCreates = [];
  state.alidnsRecords = [];
  state.alidnsDescribeCalls = [];
  state.alidnsDeletes = [];
  state.tasks = [];
  state.taskDetailByKey = {};
  state.ddnsPuts = [];
  state.ssl = [];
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
  _resetAuthRateLimit();
  global.fetch = realFetch;
  Module._load = origLoad;
  await new Promise((resolve) => {
    httpServer.close(resolve);
    if (typeof httpServer.closeAllConnections === 'function') {
      httpServer.closeAllConnections();
    }
  });
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // 清理临时目录失败不影响测试结果
  }
});

beforeEach(() => {
  _resetAuthRateLimit();
  resetState();
  logStore.getServerLogs().length = 0;
  writeCfg(testConfig());
});

afterEach(() => {
  _resetAuthRateLimit();
  logStore.getServerLogs().length = 0;
});

const http = (url, opts = {}) =>
  fetch(`${baseUrl}${url}`, opts).then(async (r) => ({ status: r.status, data: await r.json() }));

// ---- 1. 面板口令生成 / 清除 + 鉴权联动 ----

test('POST /api/panel/token 生成/清除口令并控制 /api/summary 鉴权', async () => {
  state.rules = [
    {
      RuleKey: 'gw-main',
      RuleName: GATEWAY_RULE_NAME,
      ListenPort: 8443,
      Network: 'tcp6',
      Enable: true,
      ProxyList: [{ Key: `${PROXY_KEY_PREFIX}app-demo`, Enable: true }],
    },
  ];
  state.esaRecords = [
    {
      recordId: 'esa-1',
      recordName: 'demo.cdn.alanmaster.top',
      recordType: 'CNAME',
      data: { value: 'demo.nas.alanmaster.top' },
      recordCname: 'demo.cdn.alanmaster.top.a1.inittt.com',
      proxied: true,
    },
  ];
  state.esaCerts = [
    {
      id: 'cert-1',
      name: 'wildcard-cdn',
      commonName: '*.cdn.alanmaster.top',
      sans: ['*.cdn.alanmaster.top'],
      notAfter: '2027-01-01T00:00:00Z',
      status: 'issued',
    },
  ];

  const gen = await http('/api/panel/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(gen.status, 200);
  assert.equal(gen.data.ok, true);
  assert.equal(typeof gen.data.token, 'string');
  assert.ok(gen.data.token.length >= 16, '生成的口令长度应不少于 16');
  assert.equal(readCfgFile().panel.token, gen.data.token, '磁盘 panel.token 应等于返回口令');

  const denied = await http('/api/summary');
  assert.equal(denied.status, 401, '带口令后无口令访问应 401');
  assert.equal(denied.data.ok, false);

  const allowed = await http('/api/summary', { headers: { 'X-Panel-Token': gen.data.token } });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.data.ok, true);
  assert.equal(allowed.data.summary.luckySubRules, 1);
  assert.equal(allowed.data.summary.luckyPanelProxies, 1);
  assert.equal(allowed.data.summary.esaDomains, 1);
  assert.equal(allowed.data.summary.esaCertificates, 1);
  assert.equal(allowed.data.summary.esaCdnCertificate, true);

  const cleared = await http('/api/panel/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Panel-Token': gen.data.token },
    body: JSON.stringify({ clear: true }),
  });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.data.ok, true);
  assert.equal(cleared.data.token, '');
  assert.equal(readCfgFile().panel.token, '', '磁盘 panel.token 应清空');

  const open = await http('/api/summary');
  assert.equal(open.status, 200, '清除口令后无口令访问应放行');
  assert.equal(open.data.ok, true);
});

// ---- 2. 主题白名单与持久化 ----

test('PATCH /api/panel/theme 校验白名单并持久化主题', async () => {
  const validTheme = [...PANEL_THEMES][0];
  const ok = await http('/api/panel/theme', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ theme: validTheme }),
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.ok, true);
  assert.equal(ok.data.theme, validTheme);
  assert.equal(readCfgFile().panel.theme, validTheme, '磁盘 config.panel.theme 应更新');

  const bad = await http('/api/panel/theme', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ theme: 'not-a-theme' }),
  });
  assert.ok(bad.status >= 400, `非法主题应返回非 2xx，实际 ${bad.status}`);
  assert.equal(bad.data.ok, false);
  assert.match(String(bad.data.error || ''), /未知主题/);
  assert.equal(readCfgFile().panel.theme, validTheme, '非法主题不应改写磁盘主题');
});

// ---- 3. 服务端日志环形缓冲与条目结构 ----

test('GET /api/logs 返回成功写操作 pushServerLog 的步骤记录', async () => {
  const save = await http(CONFIG_API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(save.status, 200);
  assert.equal(save.data.ok, true);

  const r = await http('/api/logs');
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.ok(Array.isArray(r.data.logs), 'logs 应为数组');
  const entry = r.data.logs.find((l) => l.step === '保存配置');
  assert.ok(entry, '应包含配置保存步骤日志');
  assert.equal(entry.status, 'ok');
  assert.equal(typeof entry.detail, 'string');
  assert.ok(entry.detail.length > 0);
  assert.equal(typeof entry.time, 'string');
  assert.ok(!Number.isNaN(Date.parse(entry.time)), 'time 应为可解析的 ISO 时间');
  assert.equal(new Date(entry.time).toISOString(), entry.time);
});

// ---- 4. 端口冲突预检 ----

test('GET /api/precheck/ports 报告重复监听端口与网关端口占用', async () => {
  const cfg = testConfig();
  cfg.gateway.ruleKey = 'gw-main';
  cfg.gateway.listenPort = 8443;
  writeCfg(cfg);
  state.rules = [
    { RuleKey: 'gw-main', RuleName: '自定义网关规则名', ListenPort: 8443, Network: 'tcp6', Enable: true, ProxyList: [] },
    { RuleKey: 'gw-clash', RuleName: '占用网关端口', ListenPort: 8443, Network: 'tcp6', Enable: true, ProxyList: [] },
    { RuleKey: 'dup-a', RuleName: '重复规则A', ListenPort: 8080, Network: 'tcp', Enable: true, ProxyList: [] },
    { RuleKey: 'dup-b', RuleName: '重复规则B', ListenPort: 8080, Network: 'tcp', Enable: true, ProxyList: [] },
    { RuleKey: 'other-net', RuleName: '另一协议同端口', ListenPort: 8080, Network: 'tcp6', Enable: true, ProxyList: [] },
    { RuleKey: 'same-1', RuleName: '同名规则', ListenPort: 9090, Network: 'tcp', Enable: true, ProxyList: [] },
    { RuleKey: 'same-2', RuleName: '同名规则', ListenPort: 9090, Network: 'tcp', Enable: true, ProxyList: [] },
  ];

  const r = await http('/api/precheck/ports');
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.gatewayPort, 8443);
  assert.ok(Array.isArray(r.data.conflicts));
  const conflict8080 = r.data.conflicts.find((c) => c.listen === '8080/tcp');
  assert.ok(conflict8080, '应列出 8080/tcp 重复监听');
  assert.deepEqual(conflict8080.rules, ['重复规则A', '重复规则B']);
  assert.ok(!r.data.conflicts.some((c) => c.listen === '8080/tcp6'), '仅一条规则的端口不应报冲突');
  const conflict9090 = r.data.conflicts.find((c) => c.listen === '9090/tcp');
  assert.ok(conflict9090, '同名重复规则也应列出');
  assert.deepEqual(conflict9090.rules, ['同名规则'], '重复规则名应去重');
  assert.ok(Array.isArray(r.data.gatewayClash));
  assert.ok(r.data.gatewayClash.includes('占用网关端口'), 'gatewayClash 应包含占用网关端口的其它规则');
  assert.ok(
    !r.data.gatewayClash.includes('自定义网关规则名'),
    'gatewayClash 不应包含由 ruleKey 识别的网关规则自身',
  );
  assert.ok(!r.data.gatewayClash.includes('重复规则A'), '非网关端口规则不应计入 gatewayClash');
});

// ---- 5. audit/fix purgeOrphans 的 confirm 门禁 ----

test('POST /api/audit/fix purgeOrphans 默认 dryRun 不 PUT，confirm="yes-i-am-sure" 才删除孤儿', async () => {
  const cfg = testConfig();
  cfg.gateway.ruleKey = 'gw-rule-1';
  cfg.apps = [];
  writeCfg(cfg);
  const ghostKey = `${PROXY_KEY_PREFIX}ghost`;
  state.rules = [
    {
      RuleKey: 'gw-rule-1',
      RuleName: GATEWAY_RULE_NAME,
      ListenPort: 8443,
      Network: 'tcp6',
      Enable: true,
      ProxyList: [
        {
          Key: ghostKey,
          GroupKey: '',
          WebServiceType: 'reverseproxy',
          Enable: true,
          Locations: ['http://192.168.1.99:8080'],
          Domains: ['ghost.nas.alanmaster.top'],
          Remark: '孤儿子规则',
        },
        {
          Key: 'manual-keep',
          GroupKey: '',
          WebServiceType: 'reverseproxy',
          Enable: true,
          Locations: ['http://192.168.1.88:8080'],
          Domains: ['manual.nas.alanmaster.top'],
          Remark: '非托管规则',
        },
      ],
    },
  ];

  const dry = await http('/api/audit/fix', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ purgeOrphans: true }),
  });
  assert.equal(dry.status, 200);
  assert.equal(dry.data.ok, true);
  assert.equal(dry.data.dryRun, true, '不带 confirm 应返回 dryRun');
  assert.ok(Array.isArray(dry.data.willRemove), '应返回 willRemove 清单');
  assert.deepEqual(dry.data.willRemove.map((x) => x.key), [ghostKey]);
  assert.deepEqual(dry.data.willRemove[0].domains, ['ghost.nas.alanmaster.top']);
  assert.equal(state.rulePuts.length, 0, 'dryRun 不应向 Lucky PUT 规则');
  assert.ok(!state.fetchCalls.some((c) => c.method === 'PUT'), 'dryRun 不应发送任何 PUT');
  assert.ok(state.rules[0].ProxyList.some((p) => p.Key === ghostKey), 'dryRun 不应改动 Lucky 规则');

  const purge = await http('/api/audit/fix', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ purgeOrphans: true, confirm: 'yes-i-am-sure' }),
  });
  assert.equal(purge.status, 200);
  assert.equal(purge.data.ok, true);
  assert.equal(state.rulePuts.length, 1, 'confirm 后应 PUT 一次网关规则');
  const put = state.rulePuts[0];
  assert.equal(put.method, 'PUT');
  assert.match(put.url, /\/api\/webservice\/rule\/gw-rule-1$/);
  assert.equal(put.api, '/api/webservice/rule/gw-rule-1');
  assert.equal(put.body.RuleKey, 'gw-rule-1');
  const keys = (put.body.ProxyList || []).map((p) => p.Key);
  assert.ok(!keys.includes(ghostKey), 'PUT 的 ProxyList 不应再含孤儿 key');
  assert.ok(keys.includes('manual-keep'), '非托管子规则应保留');

  const logsRes = await http('/api/logs');
  assert.ok(
    (logsRes.data.logs || []).some((l) => l.step === '孤儿 Lucky 子规则' && l.status === 'ok'),
    '孤儿清理结果应写入服务端日志',
  );
});

// ---- 6. 自愈诊断 esa-cname 状态分类 ----

test('GET /api/diagnostics/esa-cname 返回一致/缺失场景的诊断项', async () => {
  const cfg = testConfig();
  cfg.apps = [
    {
      id: 'app-ok',
      prefix: 'okapp',
      name: 'OK App',
      target: 'http://192.168.1.50:8080',
      luckyEnabled: true,
      esaEnabled: true,
      webAuth: false,
      status: 'live',
    },
    {
      id: 'app-miss',
      prefix: 'missapp',
      name: 'Missing App',
      target: 'http://192.168.1.51:8080',
      luckyEnabled: true,
      esaEnabled: true,
      webAuth: false,
      status: 'live',
    },
  ];
  writeCfg(cfg);
  state.esaRecords = [
    {
      recordId: 'esa-ok',
      recordName: 'okapp.cdn.alanmaster.top',
      recordType: 'CNAME',
      data: { value: 'okapp.nas.alanmaster.top' },
      recordCname: 'okapp.cdn.alanmaster.top.a1.inittt.com',
      proxied: true,
    },
  ];
  state.alidnsRecords = [
    {
      recordId: 'dns-ok',
      domainName: 'alanmaster.top',
      RR: 'okapp.cdn',
      type: 'CNAME',
      value: 'okapp.cdn.alanmaster.top.a1.inittt.com',
      TTL: 600,
      line: 'default',
      status: 'ENABLE',
      locked: false,
      weight: 0,
    },
  ];

  const r = await http('/api/diagnostics/esa-cname');
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.rootDomain, 'alanmaster.top');
  assert.ok(Array.isArray(r.data.items), 'items 应为数组');
  assert.equal(r.data.items.length, 2);

  const okItem = r.data.items.find((i) => i.appId === 'app-ok');
  assert.ok(okItem);
  assert.equal(okItem.domain, 'okapp.cdn.alanmaster.top');
  assert.equal(okItem.cnameTarget, 'okapp.cdn.alanmaster.top.a1.inittt.com');
  assert.equal(okItem.dnsValue, 'okapp.cdn.alanmaster.top.a1.inittt.com');
  assert.equal(okItem.status, 'ok');
  assert.equal(okItem.fixable, false);
  assert.equal(typeof okItem.message, 'string');

  const missItem = r.data.items.find((i) => i.appId === 'app-miss');
  assert.ok(missItem);
  assert.equal(missItem.domain, 'missapp.cdn.alanmaster.top');
  assert.equal(missItem.status, 'esa-missing');
  assert.equal(missItem.fixable, true);
  assert.equal(missItem.cnameTarget, '');
  assert.equal(missItem.dnsValue, '');
});

// ---- 7. SSE 日志实时流 ----

test('GET /api/logs/stream 返回 text/event-stream、可接收日志，abort 后服务端正常清理', async () => {
  const controller = new AbortController();
  const res = await fetch(`${baseUrl}/api/logs/stream`, {
    headers: { Accept: 'text/event-stream' },
    signal: controller.signal,
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/event-stream/i);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  try {
    logStore.pushServerLog('SSE 测试', 'ok', '流式推送验证');
    let buffer = '';
    const deadline = Date.now() + 3000;
    while (!buffer.includes('SSE 测试') && Date.now() < deadline) {
      const result = await Promise.race([
        reader.read(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('等待 SSE 数据超时')), 1500)),
      ]);
      if (result.done) break;
      buffer += decoder.decode(result.value, { stream: true });
    }
    assert.match(buffer, /^data: /m, 'SSE 事件应以 data: 前缀输出');
    assert.match(buffer, /SSE 测试/);
  } finally {
    controller.abort();
    try {
      await reader.cancel();
    } catch {
      // abort 后 cancel 可能抛 AbortError，忽略
    }
  }
  // 留出事件循环处理 close 事件；关闭后再推送日志不应触发未清理异常
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.doesNotThrow(() => logStore.pushServerLog('SSE 测试', 'ok', '关闭后推送'));
});
