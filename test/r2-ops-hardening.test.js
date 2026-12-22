// R2 运维加固回归（A6/A7/E2/E3/E5/E6/E7/D7b/D9b，离线）：
// A6 安全响应头；A7 SSE 连接上限/心跳/慢客户端/空闲回收；E2 CI concurrency/timeout 与多架构构建；
// E3 deploy.sh 数据目录可配置与 README-DOCKER 文档纠正；E5 优雅退出与 scheduler.stopAndWait；
// E6 Node >= 22；E7 访问日志与启动日志；D7b enable-domain 校验与 DDNS 通配符拒绝；
// D9b findDdnsTaskByType 显式配置 TaskKey 未命中时明确失败，仅未配置时兼容回退。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；
// global.fetch mock（测试服务器自身请求走 realFetch）；收尾关闭 server、恢复 Module._load 与 fetch、
// 清定时器、删临时目录。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');

const ROOT = path.join(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-r2-ops-hardening-'));
const CFG = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

function readRepoFile(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
}

const state = {
  esaRecords: [],
  esaCreates: [],
  esaUpdates: [],
  esaSites: [],
  esaCertCalls: 0,
  certGate: null,
  alidnsCalls: [],
  luckyRules: [],
  tasks: [],
  taskDetailByKey: {},
  ddnsPuts: [],
  ddnsDetailCalls: [],
  fetchCalls: [],
};

class MockReq {
  constructor(opts = {}) {
    Object.assign(this, opts);
  }
}

class MockEsaClient {
  async listSites() {
    return { body: { sites: state.esaSites } };
  }
  async listOriginRules() {
    return { body: { configs: [] } };
  }
  async listRecords() {
    return { body: { records: state.esaRecords } };
  }
  async listCertificates() {
    state.esaCertCalls += 1;
    if (state.certGate) await state.certGate.promise;
    return { body: { result: [] } };
  }
  async createRecord(req) {
    state.esaCreates.push(req);
    const name = req && req.recordName;
    if (!state.esaRecords.some((r) => r.recordName === name)) {
      state.esaRecords.push({
        recordId: `esa-${state.esaRecords.length + 1}`,
        recordName: name,
        recordType: (req && req.type) || 'CNAME',
        data: { value: (req && req.data && req.data.value) || '' },
        recordCname: `${name}.a1.inittt.com`,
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
    const rec = state.esaRecords.find((r) => r.recordId === req.recordId || r.recordName === req.recordName);
    if (rec) {
      if (req.data && req.data.value !== undefined) rec.data = { ...rec.data, value: req.data.value };
    }
    return { body: {} };
  }
  async deleteRecord(req) {
    state.esaRecords = state.esaRecords.filter((r) => r.recordId !== req.recordId);
    return { body: {} };
  }
}

class MockAlidnsClient {
  async describeDomainRecords(req) {
    state.alidnsCalls.push({ method: 'describeDomainRecords', req });
    return { body: { domainRecords: { record: [] } } };
  }
  async deleteDomainRecord(req) {
    state.alidnsCalls.push({ method: 'deleteDomainRecord', req });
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
const { defaultConfig } = configMod;
const deployLib = require('../lib/deploy');
const ddnsLib = require('../lib/ddns');
const logStore = require('../lib/logs');
const scheduler = require('../lib/scheduler');
const luckyLib = require('../lib/lucky');
const { _resetAuthRateLimit } = require('../middleware/auth');

const realFetch = global.fetch;
let httpServer = null;
let baseUrl = '';
let serverOrigin = null;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 1500, stepMs = 5) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(stepMs);
  }
  return predicate();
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

async function mockFetch(url, opts = {}) {
  const u = new URL(String(url));
  if (serverOrigin && u.origin === serverOrigin) {
    return realFetch(url, opts);
  }
  const method = (opts.method || 'GET').toUpperCase();
  const api = u.pathname.includes('/api')
    ? u.pathname.slice(u.pathname.indexOf('/api'))
    : u.pathname;
  state.fetchCalls.push({ url: String(url), path: u.pathname, api, method });
  let payload = { ret: 0 };
  if (api === '/api/info') {
    payload = { ret: 0 };
  } else if (api === '/api/login') {
    payload = { ret: 0, token: 'mock-fresh-token' };
  } else if (api === '/api/webservice/rules') {
    payload = { ret: 0, ruleList: state.luckyRules };
  } else if (api === '/api/ddnstasklist') {
    payload = { ret: 0, data: state.tasks };
  } else if (/^\/api\/ddns\/task\//.test(api)) {
    const key = decodeURIComponent(api.split('/').pop());
    state.ddnsDetailCalls.push(key);
    payload = { ret: 0, task: state.taskDetailByKey[key] || { TaskKey: key, Records: [] } };
  } else if (api === '/api/ddns' && method === 'PUT') {
    state.ddnsPuts.push({ key: u.searchParams.get('key'), body: JSON.parse(opts.body) });
    payload = { ret: 0 };
  } else if (/^\/api\/ddns\/manualSync\//.test(api)) {
    payload = { ret: 0 };
  }
  return jsonResponse(200, payload);
}

function writeCfg(cfg) {
  fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2), 'utf8');
}

async function http(url, opts = {}) {
  const res = await realFetch(`${baseUrl}${url}`, opts);
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data, headers: res.headers, text, raw: res };
}

function postJson(url, body) {
  return http(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function setEnv(vars) {
  const prev = {};
  for (const [key, value] of Object.entries(vars)) {
    prev[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = String(value);
  }
  return () => {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function resetState() {
  state.esaRecords = [];
  state.esaCreates = [];
  state.esaUpdates = [];
  state.esaSites = [];
  state.esaCertCalls = 0;
  state.certGate = null;
  state.alidnsCalls = [];
  state.luckyRules = [];
  state.tasks = [];
  state.taskDetailByKey = {};
  state.ddnsPuts = [];
  state.ddnsDetailCalls = [];
  state.fetchCalls = [];
}

function baseEsaConfig() {
  const cfg = defaultConfig();
  cfg.lucky.baseUrl = 'http://192.168.1.107:16601';
  cfg.lucky.pathPrefix = '';
  cfg.lucky.openToken = '';
  cfg.lucky.account = '';
  cfg.esa.accessKeyId = 'mock-ak';
  cfg.esa.accessKeySecret = 'mock-sk';
  cfg.esa.siteId = 123;
  cfg.esa.rootDomain = 'alanmaster.top';
  cfg.panel.token = '';
  cfg.panel.tokens = [];
  cfg.notifications = { enabled: false, cooldownSec: 300, allowPrivateTargets: false, channels: [] };
  cfg.metrics = { ...(cfg.metrics || {}), enabled: false };
  return cfg;
}

function mkApp(id, prefix, overrides = {}) {
  return {
    id,
    prefix,
    name: prefix || id,
    target: 'http://192.168.1.50:8080',
    luckyEnabled: true,
    esaEnabled: true,
    webAuth: false,
    ...overrides,
  };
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
  if (typeof luckyLib.clearLuckyTokenCache === 'function') luckyLib.clearLuckyTokenCache();
  scheduler._resetForTests();
  if (typeof logStore.closeAllLogClients === 'function') logStore.closeAllLogClients();
  logStore.getServerLogs().length = 0;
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
  resetState();
  scheduler._resetForTests();
  if (typeof logStore.closeAllLogClients === 'function') logStore.closeAllLogClients();
  logStore.getServerLogs().length = 0;
  _resetAuthRateLimit();
  writeCfg(defaultConfig());
});

afterEach(() => {
  scheduler._resetForTests();
  if (typeof logStore.closeAllLogClients === 'function') logStore.closeAllLogClients();
  logStore.getServerLogs().length = 0;
});

// ======================== A6：安全响应头 ========================

test('A6 安全响应头：/api/health、首页与静态 JS 均带 CSP/防点击劫持/nosniff/no-referrer', async () => {
  for (const url of ['/api/health', '/', '/js/main.js']) {
    const res = await http(url);
    assert.ok(res.status === 200 || res.status === 304, `${url} 状态异常: ${res.status}`);
    const headers = res.headers;
    const csp = headers.get('content-security-policy') || '';
    assert.match(csp, /default-src\s+'self'/, `${url} 缺少 default-src`);
    assert.match(csp, /script-src\s+'self'/, `${url} 缺少 script-src 'self'`);
    assert.match(csp, /style-src\s+'self'\s+'unsafe-inline'/, `${url} 缺少 style-src`);
    assert.match(csp, /frame-ancestors\s+'none'/, `${url} 缺少 frame-ancestors 'none'`);
    assert.match(csp, /object-src\s+'none'/, `${url} 缺少 object-src 'none'`);
    assert.match(csp, /base-uri\s+'none'/, `${url} 缺少 base-uri 'none'`);
    // theme.css 引用了 Google Fonts（外部样式/字体），CSP 需按实际资源放宽
    assert.match(csp, /style-src[^;]*fonts\.googleapis\.com/, `${url} CSP 应允许主题字体样式源`);
    assert.match(csp, /font-src[^;]*fonts\.gstatic\.com/, `${url} CSP 应允许主题字体文件源`);
    assert.equal(headers.get('x-frame-options'), 'DENY', `${url} 缺少 X-Frame-Options: DENY`);
    assert.equal(headers.get('x-content-type-options'), 'nosniff', `${url} 缺少 nosniff`);
    assert.equal(headers.get('referrer-policy'), 'no-referrer', `${url} 缺少 Referrer-Policy`);
  }

  // 静态页面不依赖内联脚本（CSP script-src 'self' 生效）
  const indexHtml = readRepoFile('public/index.html');
  assert.doesNotMatch(indexHtml, /<script(?![^>]*\bsrc=)[^>]*>/i, 'index.html 不应包含无 src 的内联脚本');
});

// ======================== A7：SSE 日志流防护 ========================

test('A7 lib/logs：心跳注释帧、取消订阅清定时器、慢客户端主动断开', async () => {
  const writes = [];
  const fakeRes = {
    write(chunk) {
      writes.push(chunk);
      return true;
    },
    endCalled: false,
    destroyed: false,
    end() {
      this.endCalled = true;
    },
    destroy() {
      this.destroyed = true;
    },
  };
  const subscribed = logStore.subscribeLogClient(fakeRes, {
    ip: '198.51.100.7',
    heartbeatMs: 15,
    idleTimeoutMs: 1000,
  });
  assert.equal(subscribed, true);
  assert.equal(await waitFor(() => writes.includes(': ping\n\n'), 500), true, '应写入 SSE 心跳注释帧');
  assert.equal(logStore.getSseClientCount(), 1);
  logStore.unsubscribeLogClient(fakeRes);
  assert.equal(logStore.getSseClientCount(), 0, '取消订阅后计数应清理');
  const countAfter = writes.length;
  await sleep(45);
  assert.equal(writes.length, countAfter, '取消订阅后不应再写心跳');

  // 慢客户端：res.write 返回 false 时应主动断开并从集合移除
  const slow = {
    write() {
      return false;
    },
    destroyed: false,
    ended: false,
    end() {
      this.ended = true;
    },
    destroy() {
      this.destroyed = true;
    },
  };
  assert.equal(logStore.subscribeLogClient(slow, { ip: '198.51.100.8', heartbeatMs: 5000, idleTimeoutMs: 1000 }), true);
  logStore.pushServerLog('慢客户端测试', 'ok', 'payload');
  assert.equal(slow.destroyed || slow.ended, true, '写缓冲返回 false 的慢客户端应被断开');
  assert.equal(logStore.getSseClientCount(), 0, '慢客户端断开后计数应归零');
  assert.doesNotThrow(() => logStore.pushServerLog('慢客户端测试', 'ok', 'again'));
});

test('A7 lib/logs：全局与单 IP 上限可配置，空闲超时自动回收', async () => {
  const mkFake = () => ({
    write() {
      return true;
    },
    endCalled: false,
    destroyed: false,
    end() {
      this.endCalled = true;
    },
    destroy() {
      this.destroyed = true;
    },
  });
  const a1 = mkFake();
  const a2 = mkFake();
  const b1 = mkFake();
  const a3 = mkFake();
  assert.equal(logStore.subscribeLogClient(a1, { ip: '203.0.113.1', maxClients: 2, maxClientsPerIp: 1, heartbeatMs: 5000 }), true);
  assert.equal(logStore.subscribeLogClient(a2, { ip: '203.0.113.1', maxClients: 2, maxClientsPerIp: 1, heartbeatMs: 5000 }), false, '同 IP 超限应拒绝');
  assert.equal(logStore.subscribeLogClient(b1, { ip: '203.0.113.2', maxClients: 2, maxClientsPerIp: 1, heartbeatMs: 5000 }), true);
  assert.equal(logStore.subscribeLogClient(a3, { ip: '203.0.113.3', maxClients: 2, maxClientsPerIp: 1, heartbeatMs: 5000 }), false, '全局超限应拒绝');
  assert.equal(logStore.getSseClientCount(), 2);
  assert.equal(logStore.getSseClientCount('203.0.113.1'), 1);
  logStore.closeAllLogClients();
  assert.equal(logStore.getSseClientCount(), 0);
  assert.equal(a1.destroyed || a1.endCalled, true);
  assert.equal(b1.destroyed || b1.endCalled, true);

  // 空闲超时：心跳间隔大于空闲超时，长时间无数据写入应关闭连接
  const idle = mkFake();
  assert.equal(logStore.subscribeLogClient(idle, { ip: '203.0.113.9', heartbeatMs: 5000, idleTimeoutMs: 20 }), true);
  assert.equal(await waitFor(() => idle.destroyed || idle.endCalled, 500), true, '空闲超时应关闭连接');
  assert.equal(logStore.getSseClientCount(), 0, '空闲超时后应清理客户端');
});

test('A7 HTTP /api/logs/stream：超限 503，断开后计数清理；带 X-Accel-Buffering 与心跳帧', async () => {
  writeCfg(defaultConfig());
  const restoreEnv = setEnv({
    EDGELINK_SSE_MAX_CLIENTS: '2',
    EDGELINK_SSE_MAX_CLIENTS_PER_IP: '1',
  });
  const controller = new AbortController();
  let res = null;
  try {
    res = await realFetch(`${baseUrl}/api/logs/stream`, {
      headers: { Accept: 'text/event-stream' },
      signal: controller.signal,
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-accel-buffering'), 'no', 'SSE 应设置 X-Accel-Buffering: no');
    assert.equal(logStore.getSseClientCount(), 1);
    const limited = await realFetch(`${baseUrl}/api/logs/stream`, {
      headers: { Accept: 'text/event-stream' },
    });
    assert.equal(limited.status, 503, '超过单 IP/全局上限应返回 503');
    const limitBody = await limited.json();
    assert.equal(limitBody.ok, false);
    assert.match(String(limitBody.error), /上限/);
    controller.abort();
    try {
      await res.body?.cancel();
    } catch {
      // abort 后 cancel 可能抛错，忽略
    }
    res = null;
    assert.equal(await waitFor(() => logStore.getSseClientCount() === 0, 1000), true, '客户端断开后应清理计数');
  } finally {
    controller.abort();
    try {
      await res?.body?.cancel();
    } catch {
      // 忽略
    }
    restoreEnv();
    logStore.closeAllLogClients();
  }

  // 心跳：调小间隔后连接应收到 ": ping" 注释帧
  const restoreHeartbeat = setEnv({
    EDGELINK_SSE_HEARTBEAT_MS: '30',
    EDGELINK_SSE_IDLE_TIMEOUT_MS: '5000',
    EDGELINK_SSE_MAX_CLIENTS: '8',
    EDGELINK_SSE_MAX_CLIENTS_PER_IP: '8',
  });
  const hbController = new AbortController();
  let hbRes = null;
  try {
    hbRes = await realFetch(`${baseUrl}/api/logs/stream`, {
      headers: { Accept: 'text/event-stream' },
      signal: hbController.signal,
    });
    assert.equal(hbRes.status, 200);
    const reader = hbRes.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const deadline = Date.now() + 2000;
    while (!buffer.includes(': ping') && Date.now() < deadline) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('等待心跳超时')), 1500)),
      ]);
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
    }
    assert.match(buffer, /: ping\n\n/, 'SSE 应收到心跳注释帧');
    hbController.abort();
    try {
      await reader.cancel();
    } catch {
      // 忽略
    }
    hbRes = null;
    assert.equal(await waitFor(() => logStore.getSseClientCount() === 0, 1000), true, '心跳连接断开后应清理');
  } finally {
    hbController.abort();
    try {
      await hbRes?.body?.cancel();
    } catch {
      // 忽略
    }
    restoreHeartbeat();
    logStore.closeAllLogClients();
  }
});

// ======================== E2：CI 与多架构 ========================

test('E2 ci.yml：concurrency 取消旧任务、job 超时、PR 仅构建不推送；Dockerfile deps 使用 BUILDPLATFORM', () => {
  const ci = readRepoFile('.github/workflows/ci.yml');

  assert.match(ci, /^concurrency:\s*$/m, 'ci.yml 顶层应有 concurrency');
  assert.match(ci, /group:\s*ci-\$\{\{\s*github\.ref\s*\}\}/, 'concurrency group 应为 ci-${{ github.ref }}');
  assert.match(ci, /cancel-in-progress:\s*true/);

  const testStart = ci.indexOf('\n  test:');
  const dockerStart = ci.indexOf('\n  docker:');
  assert.ok(testStart >= 0 && dockerStart > testStart);
  const testJob = ci.slice(testStart, dockerStart);
  const dockerJob = ci.slice(dockerStart);
  assert.match(testJob, /timeout-minutes:\s*15\b/, 'test job 应设置 timeout-minutes: 15');
  assert.match(dockerJob, /timeout-minutes:\s*45\b/, 'docker job 应设置 timeout-minutes: 45');

  // docker job 不再以 job 级 if 排除 PR；改为 build-push-action 的 push 表达式
  const dockerHeader = dockerJob.slice(0, dockerJob.indexOf('\n    steps:'));
  assert.doesNotMatch(dockerHeader, /^\s+if:/m, 'docker job 不应保留 job 级 if 排除 PR');
  assert.match(
    dockerJob,
    /push:\s*\$\{\{\s*github\.event_name\s*!=\s*['"]pull_request['"]\s*\}\}/,
    'build-push-action 应仅在非 PR 时 push',
  );
  assert.doesNotMatch(dockerJob, /push:\s*true\b/, '不应无条件 push: true');

  const df = readRepoFile('Dockerfile');
  assert.match(df, /^FROM\s+--platform=\$BUILDPLATFORM\s+node:22-alpine\s+AS\s+deps\s*$/m);
  assert.match(df, /^FROM\s+node:22-alpine\s+AS\s+runtime\s*$/m);
});

// ======================== E3：部署文档与脚本 ========================

test('E3 deploy.sh：DATA_DIR 可被环境变量覆盖且 bash -n 通过；README-DOCKER 修正 deploy.sh 获取与 docker rm -v 说明', (t) => {
  const deploy = readRepoFile('deploy.sh');
  assert.match(deploy, /DATA_DIR="\$\{DATA_DIR:-\$HOME\/edgelink-data\}"/);

  const res = spawnSync('bash', ['-n', path.join(ROOT, 'deploy.sh')], { encoding: 'utf8' });
  if (res.error && res.error.code === 'ENOENT') {
    t.diagnostic('未找到 bash，跳过 deploy.sh 语法校验');
  } else {
    assert.equal(res.status, 0, `bash -n 失败：${res.stderr || res.error || ''}`);
  }

  const doc = readRepoFile('README-DOCKER.md');
  assert.doesNotMatch(doc, /curl[^\n]*deploy\.sh/i, 'README 不应再引导 curl 不存在的 /deploy.sh');
  assert.match(doc, /scp[^\n]*deploy\.sh|git[^\n]*deploy\.sh/, '应说明用 scp 或 git 获取 deploy.sh');
  assert.match(doc, /以普通用户|普通用户执行|sudo/, '应写明 deploy.sh 执行用户/权限');
  assert.match(doc, /docker rm -v[^\n]*(bind mount|绑定挂载)/, 'docker rm -v 应说明对 bind mount 无效');
  assert.match(doc, /手动删除|不会删除|仍保留/, '应说明 bind mount 数据仍在宿主机');
});

// ======================== E5：优雅退出 ========================

test('E5 scheduler.stopAndWait：等待在途 runOnce 完成，超时返回未完成状态', async () => {
  cfgWithEsaForCert();
  const gate = deferred();
  state.certGate = gate;
  const runPromise = scheduler.runOnce('cert');
  assert.equal(await waitFor(() => state.esaCertCalls >= 1, 1000), true, 'cert 任务应进入在途状态');

  let settled = false;
  const waitPromise = scheduler.stopAndWait(1000).then((result) => {
    settled = true;
    return result;
  });
  await sleep(30);
  assert.equal(settled, false, 'stopAndWait 应等待在途 runOnce');
  gate.resolve();
  await runPromise;
  const waited = await waitPromise;
  assert.equal(settled, true);
  assert.equal(waited.ok, true);
  assert.equal(waited.timedOut, false);
  assert.equal(waited.pending, 0);

  // 超时分支：在途任务未结束，stopAndWait 应按 timeout 返回 timedOut
  const gate2 = deferred();
  state.certGate = gate2;
  const run2 = scheduler.runOnce('cert');
  assert.equal(await waitFor(() => state.esaCertCalls >= 2, 1000), true);
  const started = Date.now();
  const timedOut = await scheduler.stopAndWait(25);
  const elapsed = Date.now() - started;
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.timedOut, true);
  assert.ok(timedOut.pending >= 1);
  assert.ok(elapsed >= 15, `超时应等待约 25ms，实际 ${elapsed}ms`);
  gate2.resolve();
  await run2;
  state.certGate = null;
});

test('E5 server.js：shutdown 先 stopAndWait 再关闭 HTTP 服务并有兜底超时与防重入', () => {
  const src = readRepoFile('server.js');
  assert.match(src, /const\s+httpServer\s*=\s*app\.listen\(/, '应保存 app.listen 返回的 httpServer');
  assert.match(src, /scheduler\.stopAndWait\(8000\)/, 'shutdown 应先等待调度器在途任务');
  assert.match(src, /httpServer\.close\(/, 'shutdown 应关闭 HTTP 服务');
  assert.match(src, /httpServer\.closeIdleConnections/, 'shutdown 应调用 closeIdleConnections');
  assert.match(src, /FORCE_EXIT_TIMEOUT_MS\s*=\s*10000|setTimeout\([\s\S]{0,120}?10000/, '应有 10s 兜底超时');
  assert.match(src, /setTimeout\([\s\S]{0,200}?process\.exit\(1\)/, '兜底超时应 process.exit(1)');
  assert.match(src, /shuttingDown/, 'shutdown 应避免重复进入');
  assert.match(src, /closeAllLogClients/, 'shutdown 应关闭 SSE 连接以便 httpServer.close 收敛');
  const stopIdx = src.indexOf('scheduler.stopAndWait(8000)');
  const closeIdx = src.indexOf('httpServer.close(', stopIdx);
  assert.ok(stopIdx > 0 && closeIdx > stopIdx, 'stopAndWait 应先于 httpServer.close');
  assert.doesNotMatch(src, /scheduler\.stop\(\);\s*\n\s*process\.exit\(0\);/, '不应再无条件下立即 exit(0)');
});

function cfgWithEsaForCert() {
  const cfg = baseEsaConfig();
  cfg.metrics = { ...(cfg.metrics || {}), enabled: false };
  writeCfg(cfg);
  return cfg;
}

// ======================== E6：Node 版本声明 ========================

test('E6 engines 与 README 声明 Node.js >= 22，保留拒绝 Node 20 EOL', () => {
  const pkg = JSON.parse(readRepoFile('package.json'));
  assert.equal(pkg.engines && pkg.engines.node, '>=22');
  const readme = readRepoFile('README.md');
  assert.match(readme, /Node\.js\s*>=\s*22/);
  assert.doesNotMatch(readme, /Node\.js\s*>=\s*20/);
  assert.match(readme, /22\s*\/\s*24|22\/24/);
  assert.match(readme, /node:22-alpine/);
});

// ======================== E7：可观测性 ========================

test('E7 访问日志：单行 JSON、去敏 path、含 scope/via/tokenLabel、不输出原始 token、跳过 health', () => {
  assert.equal(typeof logStore.sanitizeLogPath, 'function');
  assert.equal(typeof logStore.buildAccessLogEntry, 'function');
  assert.equal(typeof logStore.createAccessLogMiddleware, 'function');
  assert.equal(typeof logStore.buildStartupLog, 'function');

  assert.equal(logStore.sanitizeLogPath('/api/apps?token=raw-secret&sig=abc'), '/api/apps');
  assert.equal(logStore.sanitizeLogPath('/api/logs#frag'), '/api/logs');

  const lines = [];
  const mw = logStore.createAccessLogMiddleware({
    enabled: true,
    write: (line) => lines.push(line),
    now: () => 1000,
  });
  const req = {
    method: 'POST',
    originalUrl: '/api/apps?token=raw-secret-value',
    url: '/api/apps?token=raw-secret-value',
    path: '/api/apps',
  };
  req.auth = {
    via: 'token',
    id: 'tok-1',
    label: '只读令牌',
    scopes: ['read'],
  };
  const res = new EventEmitter();
  res.statusCode = 201;
  let nextCalled = 0;
  mw(req, res, () => {
    nextCalled += 1;
  });
  assert.equal(nextCalled, 1);
  res.emit('finish');
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /\n/, '访问日志应为单行 JSON');
  assert.doesNotMatch(lines[0], /raw-secret-value/, '日志不得包含 query 敏感值');
  const entry = JSON.parse(lines[0]);
  assert.equal(entry.type, 'access');
  assert.equal(entry.level, 'info');
  assert.match(entry.time, /^\d{4}-\d{2}-\d{2}T.*Z$/);
  assert.equal(entry.method, 'POST');
  assert.equal(entry.path, '/api/apps');
  assert.equal(entry.status, 201);
  assert.equal(typeof entry.durationMs, 'number');
  assert.equal(entry.via, 'token');
  assert.equal(entry.scope, 'read');
  assert.equal(entry.tokenLabel, '只读令牌');

  // 跳过 /api/health
  const healthReq = { method: 'GET', originalUrl: '/api/health', url: '/api/health', path: '/api/health' };
  const healthRes = new EventEmitter();
  healthRes.statusCode = 200;
  mw(healthReq, healthRes, () => {});
  healthRes.emit('finish');
  assert.equal(lines.length, 1, '默认应跳过 /api/health 访问日志');

  // 关闭时不记录
  const offLines = [];
  const offMw = logStore.createAccessLogMiddleware({
    enabled: false,
    write: (line) => offLines.push(line),
  });
  const offReq = { method: 'GET', originalUrl: '/api/apps', url: '/api/apps', path: '/api/apps' };
  const offRes = new EventEmitter();
  offRes.statusCode = 200;
  offMw(offReq, offRes, () => {});
  offRes.emit('finish');
  assert.equal(offLines.length, 0);
});

test('E7 启动日志：含版本、仅配置路径、调度器 enabled/running；server.js 挂载访问日志中间件', () => {
  const entry = logStore.buildStartupLog({
    version: '9.9.9',
    configPath: '/tmp/edgelink-config/config.json',
    schedulerState: { enabled: true, running: true, disabled: false, disabledReason: '' },
    port: 8787,
    host: '127.0.0.1',
    time: '2026-01-01T00:00:00.000Z',
  });
  assert.equal(entry.type, 'startup');
  assert.equal(entry.time, '2026-01-01T00:00:00.000Z');
  assert.equal(entry.version, '9.9.9');
  assert.equal(entry.configPath, '/tmp/edgelink-config/config.json');
  assert.equal(entry.scheduler.enabled, true);
  assert.equal(entry.scheduler.running, true);
  assert.doesNotMatch(JSON.stringify(entry), /\n/);

  const src = readRepoFile('server.js');
  assert.match(src, /require\(['"]\.\/package\.json['"]\)|version/i);
  assert.match(src, /buildStartupLog/);
  const accessIdx = src.indexOf('createAccessLogMiddleware');
  const staticIdx = src.indexOf('express.static');
  assert.ok(accessIdx > 0 && staticIdx > accessIdx, '访问日志中间件应挂载在静态资源之前');
  assert.match(src, /Content-Security-Policy/);
  const cspIdx = src.indexOf('Content-Security-Policy');
  assert.ok(cspIdx > 0 && cspIdx < staticIdx, '安全响应头中间件应位于静态资源之前');
});

// ======================== D7b：enable-domain 校验 ========================

test('D7b /api/esa/enable-domain：拒绝通配/域外/多级 domain 与非法 target，不创建 ESA 记录', async () => {
  const cfg = baseEsaConfig();
  cfg.apps = [mkApp('app-demo', 'demo')];
  writeCfg(cfg);

  const badCases = [
    ['通配 domain', { domain: '*.cdn.alanmaster.top', target: 'demo.nas.alanmaster.top' }],
    ['域外 domain', { domain: 'demo.cdn.evil.top', target: 'demo.nas.evil.top' }],
    ['多级 domain', { domain: 'a.demo.cdn.alanmaster.top', target: 'demo.nas.alanmaster.top' }],
    ['通配 target', { domain: 'demo.cdn.alanmaster.top', target: '*.nas.alanmaster.top' }],
    ['非法 target 格式', { domain: 'demo.cdn.alanmaster.top', target: 'not a domain' }],
    ['target 协议串', { domain: 'demo.cdn.alanmaster.top', target: 'http://demo.nas.alanmaster.top' }],
    ['域外 target', { domain: 'demo.cdn.alanmaster.top', target: 'demo.nas.evil.top' }],
    ['target 与应用不匹配', { domain: 'demo.cdn.alanmaster.top', target: 'other.nas.alanmaster.top' }],
    ['无对应应用或规则', { domain: 'ghost.cdn.alanmaster.top', target: 'ghost.nas.alanmaster.top' }],
    ['空 body', {}],
  ];
  for (const [label, body] of badCases) {
    const r = await postJson('/api/esa/enable-domain', body);
    assert.equal(r.status, 400, `${label} 应返回 400，实际 ${r.status}: ${r.text}`);
    assert.equal(r.data.ok, false);
  }
  // 非 JSON / 无 body 请求也应 400 而非 500
  const noBody = await http('/api/esa/enable-domain', { method: 'POST' });
  assert.equal(noBody.status, 400, `空请求应返回 400，实际 ${noBody.status}: ${noBody.text}`);
  assert.equal(state.esaCreates.length, 0, '非法请求不得创建 ESA 记录');
  assert.equal(state.esaRecords.length, 0);
  assert.equal(state.ddnsPuts.length, 0);
});

test('D7b /api/esa/enable-domain：合法托管应用、自定义域名与 Lucky 规则场景通过', async () => {
  const cfg = baseEsaConfig();
  cfg.apps = [
    mkApp('app-demo', 'demo'),
    mkApp('app-git', 'gitapp', { customDomain: 'git.alanmaster.top' }),
  ];
  writeCfg(cfg);

  // 1) {prefix}.cdn.{root} -> {prefix}.nas.{root}
  const managed = await postJson('/api/esa/enable-domain', {
    domain: 'demo.cdn.alanmaster.top',
    target: 'demo.nas.alanmaster.top',
  });
  assert.equal(managed.status, 200, managed.text);
  assert.equal(state.esaCreates.length, 1);
  assert.equal(state.esaCreates[0].recordName, 'demo.cdn.alanmaster.top');
  assert.equal(state.esaCreates[0].data.value, 'demo.nas.alanmaster.top');

  // 2) 根域内自定义域名 -> 应用 prefix 派生的 nas 回源
  const custom = await postJson('/api/esa/enable-domain', {
    domain: 'git.alanmaster.top',
    target: 'gitapp.nas.alanmaster.top',
  });
  assert.equal(custom.status, 200, custom.text);
  assert.equal(state.esaCreates.length, 2);
  assert.equal(state.esaCreates[1].recordName, 'git.alanmaster.top');
  assert.equal(state.esaCreates[1].data.value, 'gitapp.nas.alanmaster.top');

  // 3) 无托管应用时按 Lucky 规则一致性校验
  state.luckyRules = [
    {
      RuleKey: 'r-legacy',
      RuleName: 'gateway',
      ListenPort: 8443,
      Domains: ['legacy.nas.alanmaster.top'],
      ProxyList: [
        {
          Key: 'manual-legacy',
          Domains: ['legacy.nas.alanmaster.top'],
          Locations: ['http://127.0.0.1:8000'],
        },
      ],
    },
  ];
  const rule = await postJson('/api/esa/enable-domain', {
    domain: 'legacy.cdn.alanmaster.top',
    target: 'legacy.nas.alanmaster.top',
  });
  assert.equal(rule.status, 200, rule.text);
  assert.equal(state.esaCreates.length, 3);
  assert.equal(state.esaCreates[2].recordName, 'legacy.cdn.alanmaster.top');
  assert.ok(
    state.fetchCalls.some((c) => c.path.endsWith('/api/webservice/rules')),
    '无托管应用时应查询 Lucky 规则校验回源目标',
  );
});

test('D7b deploy.enableEsaDomain：派生 DDNS 子域含 * 时拒绝写 CNAME/AAAA', async () => {
  const cfg = baseEsaConfig();
  cfg.apps = [];
  cfg.lucky.openToken = 'mock-open-token';
  cfg.lucky.ddnsTasks = { ipv6: '', esa: '', other: '' };
  state.tasks = [{ TaskKey: 'T_ESA', DNS: { Name: 'alidns' }, Records: [] }];
  state.taskDetailByKey = { T_ESA: { TaskKey: 'T_ESA', DNS: { Name: 'alidns' }, Records: [] } };
  state.esaRecords = [
    {
      recordId: 'esa-wild',
      recordName: '*.cdn.alanmaster.top',
      recordType: 'CNAME',
      data: { value: 'wild.nas.alanmaster.top' },
      recordCname: 'wild.a1.inittt.com',
      proxied: true,
      hostPolicy: 'follow_origin_domain',
      ttl: 1,
    },
  ];
  writeCfg(cfg);

  const result = await deployLib.enableEsaDomain(
    cfg,
    '*.cdn.alanmaster.top',
    'wild.nas.alanmaster.top',
    '',
  );
  assert.equal(state.ddnsPuts.length, 0, '含通配符的派生 DDNS 子域不得写入 Lucky');
  assert.equal(state.alidnsCalls.length, 0, '不得触发任何 alidns 写入');
  assert.equal(result.ddns.added, false);
  assert.equal(result.ddns.updated, false);
  assert.equal(result.nasAaaa.added, false);
  assert.match(String(result.ddns.error || result.ddns.warning || ''), /通配符|拒绝/);
  assert.match(String(result.nasAaaa.error || result.nasAaaa.warning || ''), /通配符|拒绝/);
});

// ======================== D9b：DDNS TaskKey 严格匹配 ========================

test('D9b findDdnsTaskByType：显式配置 TaskKey 未命中抛错不回退；未配置时保持兼容回退', () => {
  const fallback = { TaskKey: 'T_FALLBACK', DNS: { Name: 'alidns' }, Records: [{ SubDomain: 'demo.cdn', Type: 'CNAME' }] };
  const ipv6 = { TaskKey: 'T_IPV6', DNS: { Name: 'alidns' }, Records: [{ SubDomain: 'demo.nas', Type: 'AAAA' }] };
  const tasks = [fallback, ipv6];

  assert.throws(
    () => ddnsLib.findDdnsTaskByType(tasks, 'AAAA', { ipv6: 'T_NONEXIST', esa: '', other: '' }),
    /T_NONEXIST|未找到/,
    '配置了不存在的 TaskKey 应明确失败而非静默回退',
  );
  assert.throws(
    () => ddnsLib.findDdnsTaskByType(tasks, 'CNAME', { ipv6: '', esa: 'T_NONEXIST', other: '' }),
    /T_NONEXIST|未找到/,
  );
  assert.equal(
    ddnsLib.findDdnsTaskByType(tasks, 'AAAA', { ipv6: '', esa: '', other: '' }).TaskKey,
    'T_FALLBACK',
    '未配置 TaskKey 时仍回退自动选择',
  );
  assert.equal(
    ddnsLib.findDdnsTaskByType(tasks, 'AAAA', { ipv6: 'T_IPV6', esa: '', other: '' }).TaskKey,
    'T_IPV6',
  );
});

test('D9b addDdnsRecord：配置的 TaskKey 不存在时报错且不写 Lucky/alibdns 记录', async () => {
  const cfg = baseEsaConfig();
  cfg.lucky.openToken = 'mock-open-token';
  cfg.lucky.ddnsTasks = { ipv6: '', esa: 'T_MISSING', other: '' };
  state.tasks = [
    { TaskKey: 'T_ALT', DNS: { Name: 'alidns' }, Records: [] },
  ];
  state.taskDetailByKey = {
    T_ALT: { TaskKey: 'T_ALT', DNS: { Name: 'alidns' }, Records: [] },
  };
  state.fetchCalls = [];

  await assert.rejects(
    () => ddnsLib.addDdnsRecord(cfg, 'demo.cdn', 'CNAME', 'CNAMEContent', 'target.example.com', 'alanmaster.top', ''),
    /T_MISSING|未找到/,
  );
  assert.equal(state.ddnsPuts.length, 0, '不得向任意 alidns 任务写入记录');
  assert.equal(state.ddnsDetailCalls.length, 0, '未命中时不应查询其他任务明细');
  assert.equal(
    state.fetchCalls.some((c) => c.method === 'PUT' || c.path.includes('/api/ddns/')),
    false,
    '不应发起 Lucky DDNS 写入/明细请求',
  );
});
