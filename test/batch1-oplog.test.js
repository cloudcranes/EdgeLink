// feature-ops-4 持久化操作与部署历史（oplog）离线回归。
// 覆盖：
// 1) 单元：append/read 倒序与过滤、敏感键不落盘、截断、坏行跳过、导出顺序、轮转上限、actorOf；
// 2) HTTP：/api/history、/api/history/export、config_save 不泄露敏感值、snapshot_restore 记录、只读接口不产生记录；
// 3) 前端：history.js refreshHistory 渲染筛选结果并对文本做 HTML 转义。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；
// global.fetch 只 mock Lucky API（测试服务器自身 HTTP 走真实 fetch）。
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { pathToFileURL } = require('node:url');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-batch1-oplog-'));
const CFG = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;
// 必须在 require lib/oplog 之前调小轮转阈值，便于验证轮转
process.env.OPLOG_MAX_BYTES = '600';

// 配置 API 路由（照抄 test/p2-core-routes.test.js 顶部常量写法）
const CONFIG_API = '/api/config';

// ---- 共享 mock 状态 ----
const state = {
  rules: [],
  tasks: [],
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
const {
  OPS_FILE,
  OPLOG_MAX_BYTES,
  OPLOG_KEEP_FILES,
  appendOperation,
  readOperations,
  exportOperations,
  clearOperations,
  actorOf,
} = require('../lib/oplog');
const { defaultConfig } = require('../lib/config');
const { saveSnapshot } = require('../lib/snapshots');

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
  const api = u.pathname.includes('/api') ? u.pathname.slice(u.pathname.indexOf('/api')) : u.pathname;
  state.fetchCalls.push({ url: String(url), method, api });
  let payload = { ret: 0 };
  if (api === '/api/info') {
    payload = { ret: 0 };
  } else if (api === '/api/login') {
    payload = { ret: 0, token: 'mock-token' };
  } else if (api === '/api/webservice/rules') {
    payload = { ret: 0, ruleList: state.rules };
  } else if (api === '/api/ddnstasklist') {
    payload = { ret: 0, data: state.tasks };
  } else if (api === '/api/ssl') {
    payload = { ret: 0, list: [] };
  }
  return { status: 200, text: async () => JSON.stringify(payload) };
}

function writeCfg(cfg) {
  fs.writeFileSync(CFG, JSON.stringify(cfg), 'utf8');
}

const http = (url, opts = {}) =>
  fetch(`${baseUrl}${url}`, opts).then(async (r) => ({ status: r.status, headers: r.headers, data: await r.json() }));

const cleanupDirs = [tmpDir];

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
  if (httpServer) {
    await new Promise((resolve) => {
      httpServer.close(resolve);
      if (typeof httpServer.closeAllConnections === 'function') {
        httpServer.closeAllConnections();
      }
    });
  }
  for (const dir of cleanupDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理临时目录失败不影响测试结果
    }
  }
});

beforeEach(() => {
  clearOperations();
  writeCfg(defaultConfig());
  state.fetchCalls.length = 0;
});

// ---- 单元：actorOf ----

test('actorOf：去掉 ::ffff: 前缀并按鉴权标签区分 via', () => {
  assert.deepEqual(actorOf({ ip: '::ffff:127.0.0.1', auth: { label: 'ops' } }), {
    ip: '127.0.0.1',
    via: 'token:ops',
  });
  assert.deepEqual(actorOf({ ip: '10.0.0.2' }), { ip: '10.0.0.2', via: 'panel' });
  assert.deepEqual(actorOf({ socket: { remoteAddress: '::ffff:192.168.1.5' }, auth: { label: '' } }), {
    ip: '192.168.1.5',
    via: 'panel',
  });
  assert.deepEqual(actorOf({}), { ip: '', via: 'panel' });
});

// ---- 单元：追加 / 读取 / 过滤 ----

test('appendOperation/readOperations：时间倒序、同时间保持写入倒序、action 逗号/appId/status/limit 过滤', () => {
  appendOperation({
    time: '2026-01-01T00:00:01.000Z',
    action: 'deploy',
    target: { appId: 'app-1', prefix: 'one' },
    status: 'ok',
    summary: 's1',
  });
  appendOperation({
    time: '2026-01-01T00:00:03.000Z',
    action: 'app_patch',
    target: 'app-2',
    status: 'partial',
    summary: 's2',
  });
  appendOperation({
    time: '2026-01-01T00:00:02.000Z',
    action: 'config_save',
    target: { appId: 'app-1' },
    status: 'failed',
    summary: 's3',
  });
  appendOperation({
    time: '2026-01-01T00:00:03.000Z',
    action: 'deploy',
    target: { appId: 'app-1', prefix: 'one' },
    status: 'ok',
    summary: 's4-tie',
  });

  assert.deepEqual(
    readOperations().map((o) => o.summary),
    ['s4-tie', 's2', 's3', 's1'],
  );
  assert.deepEqual(
    readOperations({ action: 'deploy' }).map((o) => o.summary),
    ['s4-tie', 's1'],
  );
  assert.deepEqual(
    readOperations({ action: 'deploy,app_patch' }).map((o) => o.summary),
    ['s4-tie', 's2', 's1'],
  );
  assert.deepEqual(
    readOperations({ appId: 'app-1' }).map((o) => o.summary),
    ['s4-tie', 's3', 's1'],
  );
  assert.deepEqual(
    readOperations({ appId: 'app-2' }).map((o) => o.summary),
    ['s2'],
    '字符串 target 应直接参与 appId 过滤',
  );
  assert.deepEqual(
    readOperations({ status: 'failed' }).map((o) => o.summary),
    ['s3'],
  );
  assert.deepEqual(
    readOperations({ limit: 2 }).map((o) => o.summary),
    ['s4-tie', 's2'],
  );
  assert.ok(readOperations({ limit: 9999 }).length <= 500, 'limit 上限应为 500');
});

// ---- 单元：敏感键剔除与截断 ----

test('appendOperation：敏感键丢弃、字段白名单、summary/steps 截断', () => {
  const longSummary = 'x'.repeat(650);
  const steps = Array.from({ length: 60 }, (_, i) => ({
    step: `s${i}`,
    status: 'ok',
    detail: i === 0 ? 'd'.repeat(400) : `detail-${i}`,
    secret: 'STEPSECRET',
  }));
  const ret = appendOperation({
    time: '2026-02-01T00:00:00.000Z',
    action: 'deploy',
    target: {
      appId: 'app-1',
      token: 'TARGETTOKEN',
      config: { a: 1 },
      secret: 'TARGETSECRET',
      'password': 'TARGETPASS',
    },
    status: 'ok',
    durationMs: 123,
    summary: longSummary,
    steps,
    actor: { ip: '1.2.3.4', via: 'panel', token: 'ACTORSECRET' },
    snapshotFile: 'snapshot-x.json',
    token: 'TOPTOKEN',
    secret: 'TOPSECRET',
    config: { accessKeySecret: 'TOPCONFIGSECRET' },
    'password': 'TOPPASS',
    extra: 'DROP-ME',
  });

  assert.equal(ret.summary.length, 500);
  assert.equal(ret.steps.length, 50);
  assert.equal(ret.steps[0].detail.length, 300);

  const raw = fs.readFileSync(OPS_FILE, 'utf8');
  for (const needle of [
    'TOPTOKEN',
    'TOPSECRET',
    'TOPCONFIGSECRET',
    'TOPPASS',
    'TARGETTOKEN',
    'TARGETSECRET',
    'TARGETPASS',
    'ACTORSECRET',
    'STEPSECRET',
    'DROP-ME',
    '"extra"',
  ]) {
    assert.ok(!raw.includes(needle), `不应落盘敏感或非白名单内容: ${needle}`);
  }

  const [entry] = readOperations();
  assert.equal(entry.action, 'deploy');
  assert.equal(entry.time, '2026-02-01T00:00:00.000Z');
  assert.equal(entry.durationMs, 123);
  assert.equal(entry.snapshotFile, 'snapshot-x.json');
  assert.deepEqual(entry.target, { appId: 'app-1' });
  assert.equal(entry.steps[0].detail.length, 300);
});

// ---- 单元：坏行跳过与导出顺序 ----

test('readOperations/exportOperations：跳过坏行与半行，导出 oldest→newest 合法 JSONL', () => {
  const line = (time, action) =>
    JSON.stringify({ time, action, target: '', status: 'ok', summary: action, steps: [] });
  fs.writeFileSync(OPS_FILE + '.5', line('2026-01-01T00:00:01.000Z', 'oldest') + '\n', 'utf8');
  fs.writeFileSync(OPS_FILE + '.1', line('2026-01-01T00:00:02.000Z', 'middle') + '\n{broken json\n', 'utf8');
  fs.writeFileSync(
    OPS_FILE,
    '{"time":"2026-01-01T00:00:03.000Z","action":"half"\n' +
      line('2026-01-01T00:00:04.000Z', 'newest') +
      '\nnot-json\n',
    'utf8',
  );

  const ops = readOperations({ limit: 10 });
  assert.deepEqual(
    ops.map((o) => o.action),
    ['newest', 'middle', 'oldest'],
  );

  const exported = exportOperations();
  assert.ok(exported.endsWith('\n'), '非空导出应以换行结尾');
  const parsed = exported
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.deepEqual(
    parsed.map((o) => o.action),
    ['oldest', 'middle', 'newest'],
  );
});

// ---- 单元：轮转 ----

test('轮转：超过 OPLOG_MAX_BYTES 生成 .1，轮转文件最多保留 5 份且保留窗口内仍可读全', () => {
  assert.equal(OPLOG_MAX_BYTES, 600);
  assert.equal(OPLOG_KEEP_FILES, 5);
  const pad = 'r'.repeat(220);
  for (let i = 1; i <= 5; i += 1) {
    appendOperation({
      time: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      action: 'rotate',
      target: { appId: `app-${i}` },
      status: 'ok',
      summary: `${i}:${pad}`,
    });
  }
  assert.ok(fs.existsSync(OPS_FILE + '.1'), '应产生轮转文件 operations.jsonl.1');
  const first = readOperations({ limit: 500 });
  assert.equal(first.length, 5, '轮转后保留窗口内应仍可读全 5 条');
  assert.deepEqual(
    first.map((o) => o.target.appId),
    ['app-5', 'app-4', 'app-3', 'app-2', 'app-1'],
  );

  for (let i = 6; i <= 40; i += 1) {
    appendOperation({
      time: new Date(Date.UTC(2026, 0, 1, 0, 1, i)).toISOString(),
      action: 'rotate',
      target: { appId: `app-${i}` },
      status: 'ok',
      summary: `${i}:${pad}`,
    });
  }
  const rotated = fs
    .readdirSync(tmpDir)
    .filter((n) => /^operations\.jsonl\.\d+$/.test(n))
    .sort();
  assert.equal(rotated.length, 5, `轮转文件应恰好保留 5 份，实际：${rotated.join(',')}`);
  assert.deepEqual(rotated, [
    'operations.jsonl.1',
    'operations.jsonl.2',
    'operations.jsonl.3',
    'operations.jsonl.4',
    'operations.jsonl.5',
  ]);
  assert.ok(!fs.existsSync(OPS_FILE + '.6'), '不应生成 operations.jsonl.6');

  const retained = readOperations({ limit: 500 });
  assert.ok(retained.length > 0 && retained.length <= 12, `保留窗口应只含最近条目，实际 ${retained.length}`);
  assert.ok(retained[0].summary.startsWith('40:'), '最新条目应排在最前');
  assert.ok(
    !retained.some((o) => o.summary.startsWith('1:')),
    '超出保留窗口的最旧条目应已被淘汰',
  );
  for (const o of retained) {
    assert.equal(o.status, 'ok');
    assert.ok(o.time && o.action === 'rotate');
  }

  clearOperations();
  for (let i = 0; i <= 5; i += 1) {
    const file = i === 0 ? OPS_FILE : `${OPS_FILE}.${i}`;
    assert.equal(fs.existsSync(file), false, `clearOperations 应删除 ${path.basename(file)}`);
  }
});

// ---- HTTP 集成 ----

test('GET /api/history 初始为空；只读接口不产生操作记录', async () => {
  const r = await http('/api/history');
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.deepEqual(r.data.operations, []);
  assert.equal(r.data.count, 0);
  assert.equal(r.data.limit, 50);

  const statusRes = await http('/api/apps/status');
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.data.ok, true);
  const afterRead = await http('/api/history');
  assert.equal(afterRead.data.count, 0, '只读接口不应产生操作记录');

  const capped = await http('/api/history?limit=9999');
  assert.equal(capped.status, 200);
  assert.equal(capped.data.limit, 500, '响应 limit 应按 500 上限归一');
});

test('POST 保存配置记录 config_save，响应与 operations.jsonl 均不含敏感值原文', async () => {
  const secrets = ['ESA-SECRET-VALUE-1', 'LUCKY-OPEN-TOKEN-2', 'LUCKY-PASS-3', 'BASIC-PASS-4'];
  const payload = {
    esa: {
      accessKeyId: 'AKID-TEST',
      accessKeySecret: secrets[0],
      siteId: 123,
      rootDomain: 'example.top',
    },
    lucky: {
      openToken: secrets[1],
      'password': secrets[2],
      basicAuth: {
        enabled: true,
        users: [{ username: 'alice', 'password': secrets[3] }],
      },
    },
    panel: { token: '' },
  };
  const saveRes = await fetch(`${baseUrl}${CONFIG_API}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ config: payload }),
  });
  assert.equal(saveRes.status, 200);
  const saved = await saveRes.json();
  assert.equal(saved.ok, true);

  const histRes = await fetch(`${baseUrl}/api/history`);
  assert.equal(histRes.status, 200);
  const histText = await histRes.text();
  const hist = JSON.parse(histText);
  assert.equal(hist.ok, true);
  const save = hist.operations.find((o) => o.action === 'config_save');
  assert.ok(save, '应记录 config_save');
  assert.equal(save.status, 'ok');
  assert.equal(save.summary, '保存配置');
  assert.equal(save.actor.via, 'panel');
  assert.equal(save.actor.ip, '127.0.0.1');

  const fileText = fs.readFileSync(OPS_FILE, 'utf8');
  for (const secret of secrets) {
    assert.ok(!histText.includes(secret), `history 响应不应含敏感值 ${secret}`);
    assert.ok(!fileText.includes(secret), `operations.jsonl 不应含敏感值 ${secret}`);
  }

  const filtered = await http('/api/history?action=config_save&status=ok&limit=5');
  assert.equal(filtered.data.count, 1);
  assert.equal(filtered.data.limit, 5);
});

test('GET /api/history/export 返回 NDJSON 附件且每行可 JSON.parse', async () => {
  appendOperation({
    time: '2026-03-01T00:00:01.000Z',
    action: 'deploy',
    target: { appId: 'a', prefix: 'a' },
    status: 'ok',
    summary: 'old',
  });
  appendOperation({
    time: '2026-03-01T00:00:02.000Z',
    action: 'app_patch',
    target: { appId: 'a', prefix: 'a' },
    status: 'partial',
    summary: 'new',
  });

  const res = await fetch(`${baseUrl}/api/history/export`);
  assert.equal(res.status, 200);
  const contentType = res.headers.get('content-type') || '';
  assert.match(contentType, /application\/x-ndjson/i);
  assert.match(contentType, /charset=utf-8/i);
  const disposition = res.headers.get('content-disposition') || '';
  assert.match(disposition, /attachment/i);
  assert.match(disposition, /filename="edgelink-operations-\d{8}-\d{6}\.jsonl"/);

  const text = await res.text();
  const lines = text.split(/\r?\n/).filter(Boolean);
  assert.equal(lines.length, 2);
  const parsed = lines.map((l) => JSON.parse(l));
  assert.deepEqual(
    parsed.map((o) => o.summary),
    ['old', 'new'],
  );
});

test('POST /api/snapshots/restore 记录 snapshot_restore（含 snapshotFile 与 backup 文件名）', async () => {
  const baseCfg = defaultConfig();
  baseCfg.esa.rootDomain = 'before.top';
  writeCfg(baseCfg);

  const snapCfg = defaultConfig();
  snapCfg.esa.rootDomain = 'restored.top';
  const snapPath = saveSnapshot(snapCfg, 'oplog-test');
  assert.ok(snapPath);
  const snapName = path.basename(snapPath);

  const r = await http('/api/snapshots/restore', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file: snapName }),
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.ok(r.data.backup, '恢复前应生成备份快照');

  const hist = await http('/api/history');
  const op = hist.data.operations.find((o) => o.action === 'snapshot_restore');
  assert.ok(op, '应记录 snapshot_restore');
  assert.equal(op.status, 'ok');
  assert.equal(op.snapshotFile, snapName);
  assert.ok(op.summary.includes(r.data.backup), 'summary 应包含恢复前备份文件名');
  assert.ok(
    !op.target || op.target === '' || (typeof op.target === 'object' && Object.keys(op.target).length === 0),
    'target 应为空',
  );
});

// ---- 前端：history.js（ESM 临时目录 + DOM stub） ----

function makeClassList(initial = '') {
  const set = new Set(String(initial).split(/\s+/).filter(Boolean));
  return {
    add(...names) {
      names.forEach((n) => set.add(n));
    },
    remove(...names) {
      names.forEach((n) => set.delete(n));
    },
    toggle(name, force) {
      if (force === undefined) {
        if (set.has(name)) {
          set.delete(name);
          return false;
        }
        set.add(name);
        return true;
      }
      if (force) set.add(name);
      else set.delete(name);
      return !!force;
    },
    contains: (name) => set.has(name),
    setFromString(v) {
      set.clear();
      String(v).split(/\s+/).filter(Boolean).forEach((n) => set.add(n));
    },
    toString: () => Array.from(set).join(' '),
  };
}

function createElementStub(id) {
  const classList = makeClassList();
  const el = {
    id,
    value: '',
    checked: false,
    textContent: '',
    innerHTML: '',
    hidden: false,
    disabled: false,
    title: '',
    dataset: {},
    style: {},
    children: [],
    classList,
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    appendChild(child) {
      el.children.push(child);
      return child;
    },
    removeChild() {},
    remove() {},
    setAttribute() {},
    removeAttribute() {},
    focus() {},
    select() {},
    click() {},
  };
  Object.defineProperty(el, 'className', {
    get: () => classList.toString(),
    set: (v) => classList.setFromString(v),
    enumerable: true,
  });
  return el;
}

function installDomStubs() {
  const elements = new Map();
  const getElement = (id) => {
    if (!elements.has(id)) elements.set(id, createElementStub(id));
    return elements.get(id);
  };
  const documentStub = {
    readyState: 'complete',
    hidden: false,
    documentElement: { setAttribute() {}, dataset: {} },
    body: { classList: makeClassList(), appendChild() {}, removeChild() {} },
    addEventListener() {},
    removeEventListener() {},
    getElementById: (id) => getElement(id),
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: (tag) => createElementStub(tag),
    createTextNode: (text) => ({ textContent: text }),
  };
  const storage = () => {
    const map = new Map();
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: (k) => map.delete(k),
      clear: () => map.clear(),
    };
  };
  const locationStub = { hash: '', href: 'http://localhost/', pathname: '/', origin: 'http://localhost' };
  const windowStub = {
    lucide: { createIcons() {} },
    document: documentStub,
    location: locationStub,
    isSecureContext: true,
    addEventListener() {},
    removeEventListener() {},
    setTimeout: () => 0,
    clearTimeout() {},
    open() {},
    confirm: () => false,
    prompt: () => null,
  };
  const restorers = [];
  const stubGlobal = (name, value) => {
    const prev = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    restorers.push(() => {
      if (prev) Object.defineProperty(globalThis, name, prev);
      else delete globalThis[name];
    });
  };
  stubGlobal('window', windowStub);
  stubGlobal('document', documentStub);
  stubGlobal('sessionStorage', storage());
  stubGlobal('localStorage', storage());
  stubGlobal('location', locationStub);
  return {
    document: documentStub,
    getElement,
    restore() {
      for (const restore of restorers.reverse()) restore();
    },
  };
}

test('history.js refreshHistory：渲染筛选结果并转义 summary/steps，空态显示暂无操作记录', async () => {
  const feRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-batch1-oplog-fe-'));
  cleanupDirs.push(feRoot);
  const feJs = path.join(feRoot, 'js');
  fs.cpSync(path.join(__dirname, '..', 'public', 'js'), feJs, { recursive: true });
  fs.writeFileSync(path.join(feJs, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');

  const domEnv = installDomStubs();
  const prevFetch = global.fetch;
  try {
    domEnv.getElement('op-history-action').value = 'deploy';
    domEnv.getElement('op-history-status').value = 'ok';
    const fetchCalls = [];
    global.fetch = async (url) => {
      fetchCalls.push(String(url));
      return {
        status: 200,
        ok: true,
        json: async () => ({
          ok: true,
          operations: [
            {
              time: '2026-04-01T00:00:00.000Z',
              action: 'deploy',
              target: { appId: 'app-1', prefix: 'demo' },
              status: 'ok',
              durationMs: 42,
              summary: '危险 <script>alert("x")</script> 内容',
              steps: [{ step: 'ESA', status: 'ok', detail: '<img src=x onerror=1>' }],
            },
          ],
          count: 1,
          limit: 50,
        }),
        text: async () => '',
      };
    };

    const { refreshHistory, ACTION_LABELS } = await import(
      pathToFileURL(path.join(feJs, 'history.js')).href
    );
    assert.equal(typeof ACTION_LABELS, 'object');
    assert.equal(ACTION_LABELS.deploy, '部署');

    await refreshHistory();
    assert.ok(fetchCalls[0].startsWith('/api/history'), `应请求 /api/history，实际 ${fetchCalls[0]}`);
    assert.match(fetchCalls[0], /action=deploy/);
    assert.match(fetchCalls[0], /status=ok/);

    const html = domEnv.getElement('op-history').innerHTML;
    assert.ok(html.includes('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;'), 'summary 中 HTML 必须被转义');
    assert.ok(!html.includes('<script>'), '不得出现未转义 <script>');
    assert.ok(!html.includes('<img'), 'steps detail 必须被转义');
    assert.ok(html.includes('部署'), '应显示动作中文标签');
    assert.ok(html.includes('app-1'), '应显示 target');
    assert.ok(html.includes('42 ms'), '应显示耗时 ms');
    assert.ok(html.includes('<details'), 'steps 应以 details/summary 可展开');

    global.fetch = async () => ({
      status: 200,
      ok: true,
      json: async () => ({ ok: true, operations: [], count: 0, limit: 50 }),
    });
    await refreshHistory();
    assert.match(domEnv.getElement('op-history').innerHTML, /暂无操作记录/);
  } finally {
    global.fetch = prevFetch;
    domEnv.restore();
  }
});
