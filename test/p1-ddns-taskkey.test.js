// P1 修复：DDNS 记录删除传递 taskKey（前端 api.js/ddns.js + 后端按 taskKey 精确定位任务）
// 离线行为测试：不触网、不改真实 config.json；前端复制 public/js 到临时目录按 ESM 加载。
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { pathToFileURL } = require('node:url');

// ---------- 前端临时 ESM 目录 ----------
const feTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-ddns-taskkey-fe-'));
const feJsDir = path.join(feTmpDir, 'js');
let feApi;

// ---------- 后端离线配置临时目录 ----------
const beTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-ddns-taskkey-'));
const CFG = path.join(beTmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

const state = {
  tasks: [],
  taskDetailByKey: {},
  ddnsPuts: [],
  detailCalls: [],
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
  state.fetchCalls.push({ url: String(url), method });
  const api = u.pathname.includes('/api') ? u.pathname.slice(u.pathname.indexOf('/api')) : u.pathname;
  let payload = { ret: 0 };
  if (api === '/api/info') {
    payload = { ret: 0 };
  } else if (api === '/api/ddnstasklist') {
    payload = { ret: 0, data: state.tasks };
  } else if (/^\/api\/ddns\/task\//.test(api)) {
    const key = decodeURIComponent(api.split('/').pop());
    state.detailCalls.push(key);
    payload = { ret: 0, task: state.taskDetailByKey[key] || { TaskKey: key, Records: [] } };
  } else if (api === '/api/ddns' && method === 'PUT') {
    state.ddnsPuts.push({ key: u.searchParams.get('key'), body: JSON.parse(opts.body) });
    payload = { ret: 0 };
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
    panel: { token: '' },
    apps: [],
  };
}

function writeCfg(cfg) {
  fs.writeFileSync(CFG, JSON.stringify(cfg), 'utf8');
}

function setupDdnsFixtures() {
  // 两个任务：T_IPV6 在首位、T_ESA 在第二位；记录 k-esa 只存在于 T_ESA
  state.tasks = [
    { TaskKey: 'T_IPV6', TaskName: 'IPv6 任务', DNS: { Name: 'alidns' }, Records: [{ Key: 'k-ipv6' }] },
    { TaskKey: 'T_ESA', TaskName: 'ESA 任务', DNS: { Name: 'alidns' }, Records: [{ Key: 'k-esa' }] },
  ];
  state.taskDetailByKey = {
    T_IPV6: {
      TaskKey: 'T_IPV6',
      TaskName: 'IPv6 任务',
      Records: [
        { Key: 'k-ipv6', SyncRecordData: { type: 'AAAA', DomainName: 'alanmaster.top', SubDomainName: 'app1.nas', remark: '' } },
        { Key: 'k-ipv6-2', SyncRecordData: { type: 'AAAA', DomainName: 'alanmaster.top', SubDomainName: 'app2.nas', remark: '' } },
      ],
    },
    T_ESA: {
      TaskKey: 'T_ESA',
      TaskName: 'ESA 任务',
      Records: [
        { Key: 'k-esa', SyncRecordData: { type: 'CNAME', DomainName: 'alanmaster.top', SubDomainName: 'app1.cdn', CNAMEContent: 'app1.cdn.esa.com', remark: '' } },
        { Key: 'k-esa-2', SyncRecordData: { type: 'CNAME', DomainName: 'alanmaster.top', SubDomainName: 'app2.cdn', CNAMEContent: 'app2.cdn.esa.com', remark: '' } },
      ],
    },
  };
}

before(async () => {
  fs.cpSync(path.join(__dirname, '..', 'public', 'js'), feJsDir, { recursive: true });
  fs.writeFileSync(path.join(feJsDir, 'package.json'), JSON.stringify({ type: 'module' }));
  feApi = (await import(pathToFileURL(path.join(feJsDir, 'api.js')).href)).api;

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
  if (httpServer) {
    await new Promise((resolve) => httpServer.close(resolve));
  }
  try {
    fs.rmSync(feTmpDir, { recursive: true, force: true });
  } catch {
    // 清理临时目录失败不影响测试结果
  }
  try {
    fs.rmSync(beTmpDir, { recursive: true, force: true });
  } catch {
    // 清理临时目录失败不影响测试结果
  }
});

beforeEach(() => {
  state.tasks = [];
  state.taskDetailByKey = {};
  state.ddnsPuts = [];
  state.detailCalls = [];
  state.fetchCalls = [];
  writeCfg(testConfig());
});

const http = (url, opts = {}) =>
  fetch(`${baseUrl}${url}`, opts).then(async (r) => ({ status: r.status, data: await r.json() }));

// ---------- a) 前端：api.recordDeleteDdns 透传 taskKey + ddns.js 读取 data-task-key ----------

test('api.js recordDeleteDdns 将 taskKey 写入 body 并保留 dryRun=1 查询参数', async () => {
  const fetchCalls = [];
  const prevFetch = global.fetch;
  const prevStorage = global.sessionStorage;
  const prevDocument = global.document;
  const prevWindow = global.window;
  global.fetch = async (url, opts = {}) => {
    fetchCalls.push({
      url: String(url),
      method: opts.method,
      body: opts.body ? JSON.parse(opts.body) : undefined,
      headers: opts.headers || {},
    });
    return { status: 200, ok: true, json: async () => ({ ok: true, removed: 0 }) };
  };
  global.sessionStorage = {
    getItem: () => null,
    setItem() {},
    removeItem() {},
  };
  global.document = {
    getElementById: () => null,
    createElement: () => ({ style: {} }),
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  global.window = { confirm: () => false, prompt: () => null };
  try {
    const r = await feApi.recordDeleteDdns('k', { dryRun: true, taskKey: 'T2' });
    assert.equal(r.ok, true);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].method, 'POST');
    assert.equal(fetchCalls[0].url, '/api/lucky/ddns/record-delete?dryRun=1');
    assert.deepEqual(fetchCalls[0].body, { recordKey: 'k', taskKey: 'T2' });

    // 无 taskKey 时不写入该字段（undefined 被 JSON.stringify 省略）
    await feApi.recordDeleteDdns('k2', { dryRun: true });
    assert.equal(fetchCalls[1].url, '/api/lucky/ddns/record-delete?dryRun=1');
    assert.deepEqual(fetchCalls[1].body, { recordKey: 'k2' });

    // 真删也透传 taskKey，且不带 dryRun 查询参数
    await feApi.recordDeleteDdns('k3', { taskKey: 'T2' });
    assert.equal(fetchCalls[2].url, '/api/lucky/ddns/record-delete');
    assert.deepEqual(fetchCalls[2].body, { recordKey: 'k3', taskKey: 'T2' });
  } finally {
    global.fetch = prevFetch;
    global.sessionStorage = prevStorage;
    global.document = prevDocument;
    global.window = prevWindow;
  }
});

test('ddns.js handleDdnsRecordDelete 读取 dataset.taskKey 并传入 dryRun 与真删两次调用', () => {
  const ddnsJs = fs
    .readFileSync(path.join(__dirname, '..', 'public', 'js', 'ddns.js'), 'utf8')
    .replace(/\r\n/g, '\n');
  assert.match(ddnsJs, /btn\.dataset\.taskKey\s*\|\|\s*['"]{2}/);
  assert.match(ddnsJs, /api\.recordDeleteDdns\(\s*recordKey\s*,\s*\{\s*dryRun:\s*true\s*,\s*taskKey\s*\}\s*\)/);
  assert.match(ddnsJs, /api\.recordDeleteDdns\(\s*recordKey\s*,\s*\{\s*taskKey\s*\}\s*\)/);
});

// ---------- b) 后端：record-delete 按 taskKey 定位目标任务 ----------

test('record-delete 带 taskKey 的 dryRun 定位 T_ESA 并返回预览，不写回 Lucky', async () => {
  setupDdnsFixtures();
  const r = await http('/api/lucky/ddns/record-delete?dryRun=1', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ recordKey: 'k-esa', taskKey: 'T_ESA' }),
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.dryRun, true);
  assert.equal(r.data.taskKey, 'T_ESA');
  assert.equal(r.data.willRemove, 1);
  assert.equal(r.data.records.length, 1);
  assert.equal(r.data.records[0].key, 'k-esa');
  assert.equal(r.data.records[0].subDomain, 'app1.cdn');
  assert.deepEqual(state.detailCalls, ['T_ESA']);
  assert.equal(state.ddnsPuts.length, 0, 'dryRun 不应写回 Lucky');
});

test('record-delete 带 taskKey 的真删从 T_ESA 移除 k-esa 并 PUT 写回 key=T_ESA，T_IPV6 不受影响', async () => {
  setupDdnsFixtures();
  const r = await http('/api/lucky/ddns/record-delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ recordKey: 'k-esa', taskKey: 'T_ESA' }),
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.removed, 1);
  assert.equal(r.data.taskKey, 'T_ESA');
  assert.deepEqual(state.detailCalls, ['T_ESA']);
  assert.equal(state.ddnsPuts.length, 1);
  assert.equal(state.ddnsPuts[0].key, 'T_ESA');
  const keptKeys = state.ddnsPuts[0].body.Records.map((x) => x.Key);
  assert.ok(!keptKeys.includes('k-esa'), 'k-esa 应被移除');
  assert.ok(keptKeys.includes('k-esa-2'), 'T_ESA 内其他记录应保留');
  const ipv6Keys = state.taskDetailByKey.T_IPV6.Records.map((x) => x.Key);
  assert.deepEqual(ipv6Keys, ['k-ipv6', 'k-ipv6-2'], 'T_IPV6 记录不应被修改');
});

test('record-delete 不带 taskKey 时回退旧行为（选首个 alidns 任务 T_IPV6）', async () => {
  setupDdnsFixtures();
  // 旧行为可删除 T_IPV6 内的记录
  const okRes = await http('/api/lucky/ddns/record-delete?dryRun=1', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ recordKey: 'k-ipv6' }),
  });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.data.ok, true);
  assert.equal(okRes.data.taskKey, 'T_IPV6');
  assert.equal(okRes.data.records[0].key, 'k-ipv6');
  assert.deepEqual(state.detailCalls, ['T_IPV6']);

  // 旧行为不会去查 T_ESA：k-esa 仍报未找到且 taskKey 为 T_IPV6
  state.detailCalls = [];
  const missRes = await http('/api/lucky/ddns/record-delete?dryRun=1', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ recordKey: 'k-esa' }),
  });
  assert.equal(missRes.status, 200);
  assert.equal(missRes.data.ok, false);
  assert.match(missRes.data.error, /未找到 recordKey=k-esa/);
  assert.equal(missRes.data.taskKey, 'T_IPV6');
  assert.deepEqual(state.detailCalls, ['T_IPV6']);
  assert.equal(state.ddnsPuts.length, 0);
});

test('record-delete 的 taskKey 找不到任务时回退旧行为', async () => {
  setupDdnsFixtures();
  const r = await http('/api/lucky/ddns/record-delete?dryRun=1', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ recordKey: 'k-ipv6', taskKey: 'T_NOT_EXIST' }),
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.taskKey, 'T_IPV6');
  assert.equal(r.data.records[0].key, 'k-ipv6');
  assert.deepEqual(state.detailCalls, ['T_IPV6']);
});
