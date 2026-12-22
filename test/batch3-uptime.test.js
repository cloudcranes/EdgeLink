// 批次 3 feature-ux-3：应用级可用率 / 历史视图（离线回归）。
// 覆盖：
// 1) GET /api/apps/:id/history?window=24h|7d：uptime/samples/avgLatency/p95Latency/failures/series；
//    24h 与 7d 窗口差异、无样本空结构、非法 window 400、应用不存在 404；
//    旧样本缺 ok 推断、缺 latency 不计均值；
// 2) 连续失败段合并（相邻失败样本合并、长间隔断开、窗口末尾未恢复 to:null、error 透传）；
// 3) 作用域表登记为 read，read token 可访问、无 token 401；
// 4) 前端静态：api.js appHistory、main.js 不再只过滤成功应用、charts.js 失败标红、apps.js 抽屉历史区块。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；global.fetch mock。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-batch3-uptime-'));
const CFG = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_MS = 60 * 1000;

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
const configMod = require('../lib/config');
const { defaultConfig } = configMod;
const health = require('../lib/health');
const scopesMod = require('../middleware/scopes');
const { _resetAuthRateLimit } = require('../middleware/auth');

let serverOrigin = null;
let httpServer = null;
let baseUrl = '';
const realFetch = global.fetch;

async function mockFetch(url, opts = {}) {
  const u = new URL(String(url));
  if (serverOrigin && u.origin === serverOrigin) {
    return realFetch(url, opts);
  }
  // 本测试的接口均为只读历史查询，不应触网；意外外部请求直接失败
  throw new Error(`意外外部请求: ${String(url)}`);
}

function baseConfig() {
  const cfg = defaultConfig();
  cfg.apps = [
    {
      id: 'app-a',
      name: '应用 A',
      prefix: 'appa',
      target: 'http://127.0.0.1:8000',
      group: '默认',
      luckyEnabled: false,
      esaEnabled: true,
      webAuth: false,
    },
  ];
  return cfg;
}

function writeCfg(cfg) {
  fs.writeFileSync(CFG, JSON.stringify(cfg), 'utf8');
}

function writeHistory(series) {
  fs.writeFileSync(health.HEALTH_HISTORY_FILE, JSON.stringify({ series }), 'utf8');
}

function removeHistory() {
  try {
    fs.unlinkSync(health.HEALTH_HISTORY_FILE);
  } catch {
    // 不存在忽略
  }
}

async function http(url, opts = {}) {
  const res = await fetch(`${baseUrl}${url}`, opts);
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data, headers: res.headers, text };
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
  health.clearLiveCheckState();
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
    // 清理临时目录失败不影响测试结果
  }
});

beforeEach(() => {
  _resetAuthRateLimit();
  health.clearLiveCheckState();
  assert.equal(path.dirname(health.HEALTH_HISTORY_FILE), tmpDir, '健康历史必须写入临时目录');
  removeHistory();
  writeCfg(baseConfig());
});

afterEach(() => {
  _resetAuthRateLimit();
  health.clearLiveCheckState();
});

// ======================== 1. 后端历史计算 ========================

test('GET /api/apps/:id/history：计算 uptime/samples/avgLatency/p95Latency/series', async () => {
  const now = Date.now();
  const t1 = now - 40 * MIN_MS;
  const t2 = now - 30 * MIN_MS;
  const t3 = now - 20 * MIN_MS;
  const t4 = now - 10 * MIN_MS;
  writeHistory({
    'app-a:cdn': [
      { t: t1, status: 200, latency: 10, ok: true },
      { t: t2, status: 200, latency: 20, ok: true },
      { t: t3, status: 503, latency: 30, ok: false },
      { t: t4, status: 200, latency: 40, ok: true },
    ],
  });

  const r = await http('/api/apps/app-a/history');
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.appId, 'app-a');
  assert.equal(r.data.window, '24h');
  assert.equal(r.data.samples, 4);
  assert.equal(r.data.uptime, 0.75);
  assert.equal(r.data.avgLatency, 25);
  assert.equal(r.data.p95Latency, 40);
  assert.equal(r.data.failures.length, 1);
  assert.equal(r.data.failures[0].from, t3);
  assert.equal(r.data.failures[0].to, t3);
  assert.equal(r.data.series.length, 4);
  assert.deepEqual(r.data.series[0], { t: t1, ok: true, status: 200, latency: 10 });
  assert.deepEqual(r.data.series[2], { t: t3, ok: false, status: 503, latency: 30 });
});

test('GET /api/apps/:id/history?window=24h|7d：窗口过滤差异正确', async () => {
  const now = Date.now();
  const recent = now - 2 * 60 * MIN_MS;
  const old24 = now - 25 * 60 * MIN_MS; // 超过 24h 但未超过 7d
  const old7d = now - 8 * DAY_MS;
  writeHistory({
    'app-a:cdn': [
      { t: old7d, status: 200, latency: 5, ok: true },
      { t: old24, status: 200, latency: 7, ok: true },
      { t: recent, status: 200, latency: 9, ok: true },
    ],
  });

  const r24 = await http('/api/apps/app-a/history?window=24h');
  assert.equal(r24.status, 200);
  assert.equal(r24.data.window, '24h');
  assert.equal(r24.data.samples, 1);
  assert.equal(r24.data.avgLatency, 9);
  assert.equal(r24.data.uptime, 1);

  const r7 = await http('/api/apps/app-a/history?window=7d');
  assert.equal(r7.status, 200);
  assert.equal(r7.data.window, '7d');
  assert.equal(r7.data.samples, 2, '7d 应包含 25 小时前样本但不含 8 天前样本');
  assert.equal(r7.data.series[0].t, old24);
  assert.equal(r7.data.series[1].t, recent);
});

test('GET /api/apps/:id/history：窗口内无样本返回空结构', async () => {
  const now = Date.now();
  writeHistory({
    'app-a:cdn': [{ t: now - 8 * DAY_MS, status: 200, latency: 10, ok: true }],
  });
  const r = await http('/api/apps/app-a/history');
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, {
    ok: true,
    appId: 'app-a',
    window: '24h',
    uptime: null,
    samples: 0,
    avgLatency: null,
    p95Latency: null,
    failures: [],
    series: [],
  });

  // 完全没有该应用序列
  writeHistory({ 'other:cdn': [{ t: now - MIN_MS, status: 200, latency: 10, ok: true }] });
  const r2 = await http('/api/apps/app-a/history');
  assert.equal(r2.status, 200);
  assert.equal(r2.data.samples, 0);
  assert.equal(r2.data.uptime, null);
  assert.deepEqual(r2.data.failures, []);
});

test('GET /api/apps/:id/history：非法 window 返回 400；应用不存在返回 404', async () => {
  for (const bad of ['1h', '30d', 'all', '7D', '24h7d']) {
    const r = await http(`/api/apps/app-a/history?window=${encodeURIComponent(bad)}`);
    assert.equal(r.status, 400, `window=${bad} 应返回 400`);
    assert.equal(r.data.ok, false);
    assert.equal(typeof r.data.error, 'string');
  }
  const missing = await http('/api/apps/not-exist/history');
  assert.equal(missing.status, 404);
  assert.equal(missing.data.ok, false);
  assert.match(String(missing.data.error), /找不到应用/);
});

test('GET /api/apps/:id/history：旧样本缺 ok 按 status>0 且 <500 推断（与前端同口径）；缺 latency 不计入均值与 P95', async () => {
  const now = Date.now();
  writeHistory({
    'app-a:cdn': [
      { t: now - 50 * MIN_MS, status: 200, latency: 10 },
      { t: now - 40 * MIN_MS, status: 0 },
      { t: now - 30 * MIN_MS, status: 503 },
      { t: now - 20 * MIN_MS, status: 200, latency: 30 },
    ],
  });
  const r = await http('/api/apps/app-a/history');
  assert.equal(r.status, 200);
  assert.equal(r.data.samples, 4);
  assert.equal(r.data.series[0].ok, true, 'status 200 且缺 ok 应推断为成功');
  assert.equal(r.data.series[1].ok, false, 'status 0 且缺 ok 应推断为失败');
  assert.equal(r.data.series[2].ok, false, 'status >= 500 且缺 ok 按统一口径推断为失败');
  assert.equal(r.data.series[0].latency, 10);
  assert.equal(r.data.series[1].latency, null, '缺 latency 在 series 中应为 null');
  assert.equal(r.data.avgLatency, 20, '仅 10 与 30 计入均值');
  assert.equal(r.data.p95Latency, 30, '仅 10 与 30 计入 P95');
  assert.equal(r.data.uptime, 0.5);
});

test('GET /api/apps/:id/history：多 label 时优先 cdn，无 cdn 取样本最多的序列', async () => {
  const now = Date.now();
  writeHistory({
    'app-a:nas': [
      { t: now - 30 * MIN_MS, status: 200, latency: 1, ok: true },
      { t: now - 20 * MIN_MS, status: 200, latency: 2, ok: true },
      { t: now - 10 * MIN_MS, status: 200, latency: 3, ok: true },
    ],
    'app-a:cdn': [{ t: now - 10 * MIN_MS, status: 200, latency: 99, ok: true }],
  });
  const r = await http('/api/apps/app-a/history');
  assert.equal(r.data.samples, 1);
  assert.equal(r.data.avgLatency, 99);

  writeHistory({
    'app-a:nas': [
      { t: now - 30 * MIN_MS, status: 200, latency: 1, ok: true },
      { t: now - 20 * MIN_MS, status: 200, latency: 2, ok: true },
    ],
    'app-a:other': [{ t: now - 10 * MIN_MS, status: 200, latency: 88, ok: true }],
  });
  const r2 = await http('/api/apps/app-a/history');
  assert.equal(r2.data.samples, 2, '无 cdn 时应取样本最多的 nas 序列');
  assert.equal(r2.data.avgLatency, 1.5);
});

// ======================== 2. 连续失败段合并 ========================

test('连续失败段合并：相邻失败样本合并，长间隔断开，末尾未恢复 to:null，error 透传', async () => {
  const now = Date.now();
  const t0 = now - 90 * MIN_MS;
  writeHistory({
    'app-a:cdn': [
      { t: t0, status: 503, latency: 100, ok: false, error: 'HTTP 503' },
      { t: t0 + 1 * MIN_MS, status: 503, latency: 110, ok: false, error: 'HTTP 503' },
      { t: t0 + 2 * MIN_MS, status: 200, latency: 20, ok: true },
      // 间隔超过 10 分钟，应断开为独立故障段
      { t: t0 + 20 * MIN_MS, status: 502, latency: 90, ok: false, error: 'HTTP 502' },
      { t: t0 + 21 * MIN_MS, status: 502, latency: 95, ok: false, error: 'HTTP 502' },
      { t: t0 + 22 * MIN_MS, status: 200, latency: 18, ok: true },
      // 末尾持续失败，未恢复 → to 为 null
      { t: t0 + 40 * MIN_MS, status: 500, latency: 80, ok: false, error: 'HTTP 500' },
      { t: t0 + 41 * MIN_MS, status: 500, latency: 82, ok: false, error: 'HTTP 500' },
    ],
  });
  const r = await http('/api/apps/app-a/history');
  assert.equal(r.status, 200);
  assert.equal(r.data.failures.length, 3);
  assert.equal(r.data.failures[0].from, t0);
  assert.equal(r.data.failures[0].to, t0 + 1 * MIN_MS);
  assert.equal(r.data.failures[0].error, 'HTTP 503');
  assert.equal(r.data.failures[1].from, t0 + 20 * MIN_MS);
  assert.equal(r.data.failures[1].to, t0 + 21 * MIN_MS);
  assert.equal(r.data.failures[1].error, 'HTTP 502');
  assert.equal(r.data.failures[2].from, t0 + 40 * MIN_MS);
  assert.equal(r.data.failures[2].to, null, '窗口末尾未恢复的失败段 to 应为 null');
  assert.equal(r.data.failures[2].error, 'HTTP 500');
});

test('连续失败段合并：孤立单点失败（前后成功）from 与 to 相同；失败段错误取自段内样本', async () => {
  const now = Date.now();
  const t = now - 30 * MIN_MS;
  writeHistory({
    'app-a:cdn': [
      { t: t - 2 * MIN_MS, status: 200, latency: 10, ok: true },
      { t, status: 0, latency: 1000, ok: false, error: '探测超时' },
      { t: t + 2 * MIN_MS, status: 200, latency: 11, ok: true },
    ],
  });
  const r = await http('/api/apps/app-a/history');
  assert.equal(r.data.failures.length, 1);
  assert.equal(r.data.failures[0].from, t);
  assert.equal(r.data.failures[0].to, t);
  assert.equal(r.data.failures[0].error, '探测超时');
});

// ======================== 3. 作用域与 read token ========================

test('作用域表：GET /api/apps/:id/history 登记为 read；read token 可访问，无 token 401', async () => {
  assert.equal(scopesMod.ROUTE_SCOPES['GET /api/apps/:id/history'], 'read');
  assert.equal(scopesMod.resolveRequiredScope('GET', '/api/apps/app-a/history'), 'read');

  const now = Date.now();
  writeHistory({
    'app-a:cdn': [{ t: now - MIN_MS, status: 200, latency: 12, ok: true }],
  });

  // 未配置口令且无 token 时创建只读 token
  const created = await http('/api/panel/tokens', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: '只读历史', scopes: ['read'] }),
  });
  assert.equal(created.status, 200);
  const plain = created.data.token;
  assert.ok(plain);

  const denied = await http('/api/apps/app-a/history');
  assert.equal(denied.status, 401);
  assert.equal(denied.data.ok, false);

  const allowed = await http('/api/apps/app-a/history?window=24h', {
    headers: { Authorization: `Bearer ${plain}` },
  });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.data.ok, true);
  assert.equal(allowed.data.samples, 1);
  assert.equal(allowed.data.uptime, 1);
});

test('appendHealthHistory 保持同步写入语义，连续调用不丢样本且无 tmp 残留', () => {
  const now = Date.now();
  health.appendHealthHistory(
    [{ id: 'app-a', checks: [{ label: 'cdn', latency: 10, status: 200, ok: true }] }],
    new Date(now - 2000).toISOString(),
  );
  health.appendHealthHistory(
    [{ id: 'app-a', checks: [{ label: 'cdn', latency: 20, status: 200, ok: true }] }],
    new Date(now - 1000).toISOString(),
  );
  const data = JSON.parse(fs.readFileSync(health.HEALTH_HISTORY_FILE, 'utf8'));
  assert.equal(data.series['app-a:cdn'].length, 2);
  const leftovers = fs.readdirSync(tmpDir).filter((n) => n.includes('.tmp-'));
  assert.deepEqual(leftovers, [], '原子写完成后不应残留临时文件');
});

// ======================== 4. 前端静态与模块 ========================

function readFrontend(rel) {
  return fs.readFileSync(path.join(ROOT, 'public', rel), 'utf8').replace(/\r\n/g, '\n');
}

test('前端静态：api.js 提供 appHistory(id, window) GET /api/apps/:id/history?window=', () => {
  const apiSrc = readFrontend('js/api.js');
  assert.match(apiSrc, /appHistory\s*[:=]/, 'api.js 应提供 appHistory');
  assert.match(apiSrc, /\/api\/apps\/\$\{encodeURIComponent\(id\)\}\/history\?window=/, '应请求应用历史端点并携带 window');
  assert.match(apiSrc, /appHistory/, 'api 对象应暴露 appHistory');
});

test('前端静态：main.js refreshPerf 不再只保留成功应用；charts.js 保留失败应用并标红失败点/段', () => {
  const mainSrc = readFrontend('js/main.js');
  const perfRegion = mainSrc.slice(mainSrc.indexOf('async function refreshPerf()'));
  assert.ok(perfRegion.length > 0, '应能找到 refreshPerf');
  assert.doesNotMatch(
    perfRegion,
    /cdn\.ok\s*!==\s*false[\s\S]{0,120}activeIds\.add/,
    'activeIds 不应仅收成功探测的应用',
  );
  assert.doesNotMatch(perfRegion, /if\s*\(\s*cdn\s*&&\s*cdn\.ok\s*!==\s*false/, '不应仅把成功 cdn 加入图表');

  const chartsSrc = readFrontend('js/charts.js');
  assert.match(chartsSrc, /renderPerfLineChart/, '应保留 renderPerfLineChart');
  assert.match(chartsSrc, /fail|error|danger/i, 'charts.js 应包含失败点/失败段标记');
  assert.match(chartsSrc, /var\(--danger\)|perf-line-fail|has-error/, '失败点/段应使用红色样式');
  // 不再按 ok 过滤掉失败应用
  assert.doesNotMatch(chartsSrc, /keys\s*=\s*Object\.keys\(series[^)]*\)\.filter\([^)]*ok/, '不应按 ok 过滤序列');
});

test('前端静态：apps.js 抽屉含历史/可用率区块、24h/7d 切换、空态与调度提示；main.js 接线', () => {
  const appsSrc = readFrontend('js/apps.js');
  assert.match(appsSrc, /历史\s*\/\s*可用率/, '抽屉应包含「历史 / 可用率」区块');
  assert.match(appsSrc, /data-history-range="24h"/, '应提供 24h 切换按钮');
  assert.match(appsSrc, /data-history-range="7d"/, '应提供 7d 切换按钮');
  assert.match(appsSrc, /窗口内无故障/, '无故障应显示「窗口内无故障」');
  assert.match(appsSrc, /采样可能不连续/, '应提示采样可能不连续');
  assert.match(appsSrc, /api\.appHistory\(/, '应调用 api.appHistory');
  assert.match(appsSrc, /escapeHtml\(/, '渲染动态文本应 escapeHtml');
  assert.match(appsSrc, /failures/, '应渲染故障时间线');
  assert.match(appsSrc, /toLocaleString|toLocaleDateString|formatLocal|formatTime/, '故障时间应按本地时间格式化');

  const mainSrc = readFrontend('js/main.js');
  assert.match(mainSrc, /loadAppHistory/, 'main.js 应引入/调用 loadAppHistory');
  assert.match(mainSrc, /data-history-range/, 'main.js 应处理 24h/7d 切换按钮点击');
});
