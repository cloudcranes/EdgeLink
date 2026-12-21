// P2 security-5 / backend-9 离线行为测试：
// - saveSnapshot 写盘剔除 panel.token 且不修改传入对象；
// - 快照恢复保留当前口令、恢复前自动备份、清理 liveCheckState、requiresSync 提示；
// - 配置导入拒绝掩码口令、忽略外部真实口令且其余字段生效；
// - 弱口令保存被拒。
// 不触网、不改真实配置：LUCKY_ESA_CONFIG_PATH 指向临时目录，Module._load 拦截阿里云 SDK，
// global.fetch 只 mock Lucky API（测试服务器自身 HTTP 请求走真实 fetch）。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-p2-snapshots-import-'));
const CFG = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

// ---- 最小 SDK mock ----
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
const { MASK } = require('../lib/constants');
const { CONFIG_PATH, defaultConfig } = require('../lib/config');
const { SNAPSHOT_DIR, saveSnapshot } = require('../lib/snapshots');

const CURRENT_TOKEN = 'current-token-abcdefgh123456'; // >= 16

// ---- fetch mock：测试服务器自身请求走真实 fetch，其余当 Lucky API ----
let serverOrigin = null;
const realFetch = global.fetch;

async function mockFetch(url, opts = {}) {
  const u = new URL(String(url));
  if (serverOrigin && u.origin === serverOrigin) {
    return realFetch(url, opts);
  }
  // Lucky 等外部调用：统一返回 { ret: 0 }（本组用例不依赖外部调用结果）
  return { status: 200, text: async () => JSON.stringify({ ret: 0 }) };
}

function testConfig() {
  const cfg = defaultConfig();
  cfg.panel.token = CURRENT_TOKEN;
  cfg.esa.rootDomain = 'initial.top';
  return cfg;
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
  clearAllLiveChecks();
  global.fetch = realFetch;
  await new Promise((resolve) => httpServer.close(resolve));
  Module._load = origLoad;
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // 清理临时目录失败不影响测试结果
  }
});

beforeEach(() => {
  clearAllLiveChecks();
  // 隔离护栏：确认配置与快照路径都在临时目录内，绝不触碰仓库 data/
  assert.equal(CONFIG_PATH, path.resolve(CFG));
  assert.equal(path.dirname(SNAPSHOT_DIR), tmpDir);
  writeCfg(testConfig());
});

afterEach(() => {
  clearAllLiveChecks();
});

const http = (url, opts = {}) =>
  fetch(`${baseUrl}${url}`, opts).then(async (r) => ({ status: r.status, data: await r.json() }));

function authed(token = CURRENT_TOKEN) {
  return token ? { 'X-Panel-Token': token } : {};
}

function postJson(url, body, token = CURRENT_TOKEN) {
  return http(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authed(token) },
    body: JSON.stringify(body),
  });
}

// ---- a) security-5：快照剔除 token ----

test('saveSnapshot 写盘剔除 panel.token 且不修改传入对象', () => {
  const cfg = defaultConfig();
  cfg.panel.token = CURRENT_TOKEN;
  cfg.esa.rootDomain = 'snap.top';
  const original = JSON.parse(JSON.stringify(cfg));

  const file = saveSnapshot(cfg, 'token-strip');

  assert.ok(file && path.dirname(file) === SNAPSHOT_DIR, `快照应写入 SNAPSHOT_DIR，实际=${file}`);
  assert.equal(cfg.panel.token, CURRENT_TOKEN, '传入对象不应被修改');
  assert.deepEqual(cfg, original, '传入对象整体不应被修改');
  const raw = fs.readFileSync(file, 'utf8');
  const saved = JSON.parse(raw);
  assert.equal(saved.label, 'token-strip');
  assert.equal(saved.config.panel.token, '', '快照内 panel.token 必须为空串');
  assert.equal(saved.config.esa.rootDomain, 'snap.top', '其余配置应保留');
  assert.ok(!raw.includes(CURRENT_TOKEN), '快照文件不得包含当前口令明文');
});

// ---- b) backend-9：快照恢复 ----

test('POST /api/snapshots/restore：保留当前口令、恢复前备份、清理 liveCheckState、requiresSync 提示', async () => {
  const cfg = testConfig();
  cfg.esa.rootDomain = 'snapshot-root.top';
  writeCfg(cfg);
  const snapFile = saveSnapshot(cfg, 'before-change');
  assert.ok(snapFile, '前置快照应创建成功');
  const snapName = path.basename(snapFile);

  // 快照之后配置被修改（模拟部署变更）
  const changed = testConfig();
  changed.esa.rootDomain = 'changed-root.top';
  writeCfg(changed);

  const ghostTimer = setTimeout(() => {}, 60000);
  server.liveCheckState.set('ghost', { timer: ghostTimer, attempts: 1 });
  try {
    const beforeList = await http('/api/snapshots', { headers: authed() });
    assert.equal(beforeList.status, 200);
    const beforeCount = beforeList.data.snapshots.length;

    const r = await postJson('/api/snapshots/restore', { file: snapName });
    assert.equal(r.status, 200);
    assert.equal(r.data.ok, true);
    assert.equal(r.data.requiresSync, true, '响应应提示远端需重新部署同步');
    assert.ok(r.data.backup, '应返回恢复前自动备份文件名');
    assert.equal(r.data.config.panel.token, MASK, '响应中口令应脱敏');
    assert.match(r.data.message, /已恢复快照/);
    assert.match(r.data.message, /Lucky\/ESA 远端状态不会自动回退/);
    assert.match(r.data.message, /备份/);

    const disk = readCfgFile();
    assert.equal(disk.panel.token, CURRENT_TOKEN, '当前 panel.token 必须保留');
    assert.equal(disk.esa.rootDomain, 'snapshot-root.top', '快照中的其他配置应恢复');
    assert.equal(server.liveCheckState.size, 0, '恢复后 liveCheckState 应清空');

    const backupPath = path.join(SNAPSHOT_DIR, r.data.backup);
    assert.ok(fs.existsSync(backupPath), '自动备份快照文件应存在');
    const backupData = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
    assert.equal(backupData.label, '恢复前自动备份');
    assert.equal(backupData.config.panel.token, '', '自动备份快照也不应含明文口令');

    const afterList = await http('/api/snapshots', { headers: authed() });
    assert.equal(afterList.data.snapshots.length, beforeCount + 1, '快照数量应 +1（恢复前自动备份）');
    assert.ok(
      afterList.data.snapshots.some((s) => s.file === r.data.backup && s.label === '恢复前自动备份'),
      '列表应包含恢复前自动备份',
    );
  } finally {
    clearTimeout(ghostTimer);
    clearAllLiveChecks();
  }
});

// ---- c) security-5：导入掩码口令报错 ----

test('POST /api/config/import：导入掩码口令被拒绝且不改磁盘口令', async () => {
  writeCfg(testConfig());
  const before = readCfgFile();
  const r = await postJson('/api/config/import', { config: { panel: { token: MASK } } });
  assert.ok(r.status < 200 || r.status >= 300, `预期非 2xx，实际 ${r.status}`);
  assert.match(String(r.data.error || ''), /掩码|\*{8}/);
  assert.equal(readCfgFile().panel.token, before.panel.token, '磁盘口令不应变化');
});

// ---- d) security-5：导入忽略外部真实口令，其余字段生效 ----

test('POST /api/config/import：外部真实口令被忽略、其余字段生效', async () => {
  const cfg = testConfig();
  cfg.esa.rootDomain = 'old.top';
  writeCfg(cfg);
  const r = await postJson('/api/config/import', {
    config: {
      panel: { token: 'external-imported-token-123456' },
      esa: { rootDomain: 'imported.top' },
    },
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.match(String(r.data.message || ''), /面板访问口令保持当前设置/);
  assert.equal(r.data.config.panel.token, MASK, '响应中口令应脱敏');
  const disk = readCfgFile();
  assert.equal(disk.esa.rootDomain, 'imported.top', '其余字段应生效');
  assert.equal(disk.panel.token, CURRENT_TOKEN, '导入不得更换当前口令');
});

// ---- e) security-6：弱口令保存被拒 ----

test('POST /api/config：保存弱口令被拒且不改磁盘口令', async () => {
  writeCfg(testConfig());
  const r = await postJson('/api/config', { config: { panel: { token: 'short' } } });
  assert.ok(r.status < 200 || r.status >= 300, `预期非 2xx，实际 ${r.status}`);
  assert.match(String(r.data.error || ''), /16/);
  assert.equal(readCfgFile().panel.token, CURRENT_TOKEN, '弱口令被拒后磁盘口令不应变化');
});
