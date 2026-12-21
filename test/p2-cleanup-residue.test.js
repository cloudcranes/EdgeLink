// P2 security-9 回归（离线行为测试）：cleanup-residue 不信任客户端 recordId。
// 客户端只提供 rr/type/value 作为筛选条件；recordId 必须来自本次 alidnsListRecords 的服务端记录。
// 通过 LUCKY_ESA_CONFIG_PATH 把配置指向临时目录；Module._load 拦截两个阿里云 SDK。
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-p2-cleanup-residue-'));
const CFG = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

const state = {
  alidnsRecords: [],
  alidnsDeletes: [],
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
    return { body: { domainRecords: { record: state.alidnsRecords } } };
  }
  async deleteDomainRecord(req) {
    state.alidnsDeletes.push(String(req.recordId));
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

let serverOrigin = null;
let httpServer = null;
let baseUrl = '';
const realFetch = global.fetch;

async function mockFetch(url, opts = {}) {
  const u = new URL(String(url));
  if (serverOrigin && u.origin === serverOrigin) {
    return realFetch(url, opts);
  }
  // cleanup-residue 只直连 alidns，不应触达 Lucky / 外网
  return { status: 200, text: async () => JSON.stringify({ ret: 0 }) };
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
  state.alidnsRecords = [];
  state.alidnsDeletes = [];
  writeCfg(testConfig());
});

const http = (url, opts = {}) =>
  fetch(`${baseUrl}${url}`, opts).then(async (r) => ({ status: r.status, data: await r.json() }));

const setServerRecords = () => {
  state.alidnsRecords = [
    { recordId: 'r-good', RR: 'ghost', type: 'A', value: '1.1.1.1' },
    { recordId: 'r-victim', RR: 'victim', type: 'A', value: '2.2.2.2' },
  ];
};

test('显式 records 忽略客户端伪造 recordId，只删除服务端匹配到的 r-good', async () => {
  setServerRecords();
  const r = await http('/api/lucky/ddns/cleanup-residue?confirm=yes-i-am-sure', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      domainName: 'alanmaster.top',
      records: [{ recordId: 'r-victim', rr: 'ghost', type: 'A', value: '1.1.1.1' }],
    }),
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.deepEqual(
    state.alidnsDeletes,
    ['r-good'],
    '只应删除服务端匹配到的 r-good，绝不能用客户端传入的 r-victim',
  );
  assert.equal(r.data.deleted.length, 1);
  assert.equal(r.data.deleted[0].recordId, 'r-good');
  assert.equal(r.data.deleted[0].rr, 'ghost');
  assert.equal(r.data.deleted[0].type, 'A');
  assert.equal(r.data.deleted[0].value, '1.1.1.1');
});

test('显式 records 的 value 不匹配时不删除任何记录，未命中进 notFound', async () => {
  setServerRecords();
  const r = await http('/api/lucky/ddns/cleanup-residue?confirm=yes-i-am-sure', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      domainName: 'alanmaster.top',
      records: [{ recordId: 'r-victim', rr: 'ghost', type: 'A', value: '9.9.9.9' }],
    }),
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.deepEqual(state.alidnsDeletes, [], 'value 不匹配时不得删除任何记录');
  assert.equal(r.data.deleted.length, 0);
  assert.ok(
    r.data.notFound.some((t) => t.rr === 'ghost'),
    '未命中的 ghost 记录应出现在 notFound 中',
  );
});

test('dryRun 的 willDelete 使用服务端匹配记录的 recordId，不采用客户端 recordId', async () => {
  setServerRecords();
  const r = await http('/api/lucky/ddns/cleanup-residue?dryRun=1', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      domainName: 'alanmaster.top',
      // 客户端大写 RR / 小写 type 也应规范化后命中服务端记录
      records: [{ recordId: 'r-victim', rr: 'GHOST', type: 'a', value: '1.1.1.1' }],
    }),
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.dryRun, true);
  assert.equal(r.data.willDelete.length, 1);
  assert.equal(r.data.willDelete[0].recordId, 'r-good', 'willDelete.recordId 必须来自服务端记录');
  assert.notEqual(r.data.willDelete[0].recordId, 'r-victim');
  assert.equal(r.data.willDelete[0].rr, 'ghost');
  assert.equal(r.data.willDelete[0].type, 'A');
  assert.equal(r.data.willDelete[0].value, '1.1.1.1');
  assert.deepEqual(state.alidnsDeletes, [], 'dryRun 不应调用删除');
});

test('rrPrefix 场景仍按服务端记录删除（回归）', async () => {
  state.alidnsRecords = [
    { recordId: 'r-1', RR: 'aiusage', type: 'A', value: '1.2.3.4' },
    { recordId: 'r-2', RR: 'keep', type: 'A', value: '2.2.2.2' },
    { recordId: 'r-3', RR: 'aiusage.sub', type: 'A', value: '3.3.3.3' },
  ];
  const r = await http('/api/lucky/ddns/cleanup-residue', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rrPrefix: 'aiusage', domainName: 'alanmaster.top', confirm: 'yes-i-am-sure' }),
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.deepEqual(state.alidnsDeletes.slice().sort(), ['r-1', 'r-3']);
  assert.equal(r.data.deleted.length, 2);
});
