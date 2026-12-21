// F10 feature-ops-7：数据卷整体备份 / 恢复（bundle + 校验 + 可选加密）离线测试。
// 覆盖：
// 1) 导出：未加密 bundle 结构、Content-Disposition、凭据、快照/健康历史/操作日志、oplog backup_export；
// 2) 加密导出：无口令 400、有口令输出 AES-256-GCM 密文且不含明文凭据/口令、可按规格解密、oplog 不含口令；
// 3) dryRun：差异摘要、不写任何文件（含不写 oplog/不清理 liveCheckState）、直接 bundle 请求体与 query 标志；
// 4) 校验：schemaVersion、文件名白名单（路径穿越/绝对路径/分隔符/反斜杠）、content 类型、大小上限、非 confirm 拒绝；
// 5) confirm 导入：pre-restore 备份、config 恢复与当前口令/tokens 保留、快照/健康历史/操作历史落盘、
//    liveCheckState 清空、oplog backup_import（无凭据/口令）、保留最近 10 份 pre-restore；
// 6) 加密包导入：缺失/错误口令 400、正确口令 dryRun 与 confirm 成功、直接 bundle 请求体；
// 7) redeploy：复用 planDeploy + deployBatch，成功返回 deployed，失败 500 带 backup 与已完成恢复说明；
// 8) 权限：read/ops token 403，admin token 与旧面板口令通过；作用域表登记 admin；
// 9) 大包：>1MB 可导入（route 专用解析器），其它路由仍限 1MB；坏 JSON 返回 400 JSON；
// 10) 前端静态与模块：api.js / backup-ui.js / main.js / index.html 接线、escapeHtml 与 DOM stub 行为。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；global.fetch mock
//（测试服务器自身请求走捕获的 realFetch，其余当 Lucky API）。测试收尾恢复并清理临时目录。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Module = require('module');
const { pathToFileURL } = require('url');

const ROOT = path.join(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-batch3-backup-'));
const CFG = path.join(tmpDir, 'config.json');
const BACKUP_DIR = path.join(tmpDir, 'backups');
const SNAP_DIR = path.join(tmpDir, 'snapshots');
const HEALTH_FILE = path.join(tmpDir, 'health-history.json');
const OPS_FILE = path.join(tmpDir, 'operations.jsonl');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

const X_HEADER = 'X-Panel-Token';
const MASK = '********';
const CURRENT_TOKEN = 'current-panel-token-0123456789';
const READ_TOKEN = 'read-token-abcdefghijklmnop';
const OPS_TOKEN = 'ops-token-abcdefghijklmnopq';
const ADMIN_TOKEN = 'admin-token-abcdefghijklmno';

// ---- 共享 mock 状态（每个测试 beforeEach 重置） ----
const state = {
  rules: [],
  rulesFail: false,
  rulePuts: [],
  rulePosts: [],
  esaRecords: [],
  esaCerts: [],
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
    const domain = req.recordName;
    state.esaRecords.push({
      recordId: `created-${state.esaRecords.length + 1}`,
      recordName: domain,
      recordType: 'CNAME',
      data: { value: req.data?.value || '' },
      recordCname: `${domain}.a1.inittt.com`,
      proxied: true,
      hostPolicy: 'follow_origin_domain',
    });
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
const {
  CONFIG_PATH,
  defaultConfig,
  readConfig,
  writeConfig,
  mergeConfig,
  sanitizeConfig,
} = configMod;
const { readOperations, clearOperations } = require('../lib/oplog');
const { _resetAuthRateLimit } = require('../middleware/auth');
const scopesMod = require('../middleware/scopes');
const lucky = require('../lib/lucky');
const backupLib = require('../lib/backup');
const { GATEWAY_RULE_NAME, PROXY_KEY_PREFIX } = require('../lib/constants');
const packageVersion = require('../package.json').version;

// ---- fetch mock：测试服务器自身请求走真实 fetch，其余当 Lucky API ----
let serverOrigin = null;
let httpServer = null;
let baseUrl = '';
const realFetch = global.fetch;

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
  let body;
  if (opts.body !== undefined) {
    try {
      body = JSON.parse(opts.body);
    } catch {
      body = opts.body;
    }
  }
  const api = u.pathname.includes('/api') ? u.pathname.slice(u.pathname.indexOf('/api')) : u.pathname;
  state.fetchCalls.push({ url: String(url), method, api, body });
  let payload = { ret: 0 };
  if (api === '/api/login') {
    payload = { ret: 0, token: 'lucky-fresh-token-0001' };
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
    const key = u.searchParams.get('key');
    state.ddnsPuts.push({ key, body });
    const detail = state.taskDetailByKey[key];
    if (detail) detail.Records = body.Records;
    const task = state.tasks.find((t) => t.TaskKey === key);
    if (task) task.Records = body.Records;
    payload = { ret: 0 };
  } else if (api.startsWith('/api/ddns/manualSync/')) {
    payload = { ret: 0 };
  } else if (api === '/api/ssl' && method === 'GET') {
    payload = { ret: 0, list: state.ssl };
  }
  return jsonResponse(200, payload);
}

// ---- 配置与工具 ----
function hashToken(salt, plain) {
  return crypto.createHash('sha256').update(String(salt) + String(plain), 'utf8').digest('hex');
}

function makeTokenRecord(plain, opts = {}) {
  const salt = opts.salt !== undefined ? opts.salt : crypto.randomBytes(16).toString('hex');
  return {
    id: opts.id || crypto.randomBytes(6).toString('hex'),
    label: opts.label || '测试令牌',
    hash: opts.hash !== undefined ? opts.hash : hashToken(salt, plain),
    salt,
    scopes: opts.scopes || ['read'],
    createdAt: opts.createdAt || '2026-01-01T00:00:00.000Z',
    expiresAt: opts.expiresAt !== undefined ? opts.expiresAt : null,
    revokedAt: opts.revokedAt !== undefined ? opts.revokedAt : null,
    prefix: opts.prefix || String(plain).slice(0, 8),
  };
}

function mkApp(id, prefix, overrides = {}) {
  return {
    id,
    prefix,
    name: overrides.name || `App ${prefix}`,
    target: overrides.target || 'http://192.168.1.50:8080',
    luckyEnabled: overrides.luckyEnabled !== false,
    esaEnabled: overrides.esaEnabled !== false,
    webAuth: overrides.webAuth === true,
    status: overrides.status || 'pending',
    ...overrides,
  };
}

function baseConfig(overrides = {}) {
  const cfg = defaultConfig();
  cfg.lucky.baseUrl = 'http://192.168.1.107:16601';
  cfg.lucky.pathPrefix = '/master';
  cfg.lucky.openToken = 'lucky-open-token-1';
  cfg.lucky.basicAuth = {
    enabled: true,
    reuse: true,
    users: [{ username: 'alice', password: 'lucky-basic-pass-1' }],
  };
  cfg.lucky.ddnsTasks = { ipv6: 'T_AAAA', esa: 'T_CNAME', other: '' };
  cfg.esa.accessKeyId = 'esa-ak-id';
  cfg.esa.accessKeySecret = 'esa-secret-value-XYZ';
  cfg.esa.siteId = 123;
  cfg.esa.rootDomain = 'alanmaster.top';
  cfg.gateway.ruleKey = 'gateway-rule-key-1';
  cfg.panel.token = CURRENT_TOKEN;
  cfg.panel.tokens = [
    makeTokenRecord(READ_TOKEN, { id: 'read-1', label: '只读脚本', scopes: ['read'] }),
    makeTokenRecord(OPS_TOKEN, { id: 'ops-1', label: '运维脚本', scopes: ['ops'] }),
    makeTokenRecord(ADMIN_TOKEN, { id: 'admin-1', label: '管理脚本', scopes: ['admin'] }),
  ];
  cfg.apps = [mkApp('app-1', 'demo')];
  return Object.assign(cfg, overrides);
}

function writeCfg(cfg) {
  fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2), 'utf8');
}

function readCfgFile() {
  return JSON.parse(fs.readFileSync(CFG, 'utf8'));
}

function resetTmpDir() {
  for (const name of fs.readdirSync(tmpDir)) {
    fs.rmSync(path.join(tmpDir, name), { recursive: true, force: true });
  }
}

function clearLiveChecks() {
  for (const st of server.liveCheckState.values()) {
    if (st && st.timer) clearTimeout(st.timer);
  }
  server.liveCheckState.clear();
}

async function http(url, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.body !== undefined && !headers['Content-Type'] && typeof opts.body !== 'string') {
    headers['Content-Type'] = 'application/json';
  }
  const res = await realFetch(`${baseUrl}${url}`, {
    ...opts,
    headers,
    body: opts.body !== undefined && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body,
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data, text, headers: res.headers };
}

function authHeaders(token = ADMIN_TOKEN, extra = {}) {
  return token ? { [X_HEADER]: token, ...extra } : { ...extra };
}

function postJson(url, body, token = ADMIN_TOKEN) {
  return http(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders(token) },
    body: JSON.stringify(body),
  });
}

function exportRequest(opts = {}) {
  const { encrypt = false, passphrase, token = ADMIN_TOKEN } = opts;
  const headers = authHeaders(token);
  if (passphrase !== undefined) headers['X-Backup-Passphrase'] = passphrase;
  return http(encrypt ? '/api/backup/export?encrypt=1' : '/api/backup/export', { headers });
}

function importRequest(body, opts = {}) {
  const { token = ADMIN_TOKEN, query = '' } = opts;
  return http(`/api/backup/import${query}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders(token) },
    body: JSON.stringify(body),
  });
}

function writeSnapshotFile(name, content) {
  fs.mkdirSync(SNAP_DIR, { recursive: true });
  fs.writeFileSync(path.join(SNAP_DIR, name), content, 'utf8');
}

function snapshotNames() {
  try {
    return fs.readdirSync(SNAP_DIR).filter((n) => n.startsWith('snapshot-')).sort();
  } catch {
    return [];
  }
}

function writeHealthFile(value) {
  fs.writeFileSync(HEALTH_FILE, typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
}

function writeOpsFile(name, content) {
  fs.writeFileSync(path.join(tmpDir, name), content, 'utf8');
}

function readOpsFile(name) {
  return fs.readFileSync(path.join(tmpDir, name), 'utf8');
}

function preRestoreFiles() {
  try {
    return fs.readdirSync(BACKUP_DIR).filter((n) => n.startsWith('pre-restore-'));
  } catch {
    return [];
  }
}

function makeRestoredConfig(overrides = {}) {
  const cfg = defaultConfig();
  cfg.lucky.baseUrl = 'http://192.168.1.107:16601';
  cfg.lucky.pathPrefix = '/master';
  cfg.lucky.openToken = 'restored-open-token-1';
  cfg.lucky.basicAuth = {
    enabled: false,
    reuse: true,
    users: [{ username: 'bob', password: 'restored-basic-pass-1' }],
  };
  cfg.lucky.ddnsTasks = { ipv6: '', esa: '', other: '' };
  cfg.esa.accessKeyId = 'restored-ak-id';
  cfg.esa.accessKeySecret = 'restored-secret-value-ABC';
  cfg.esa.siteId = 456;
  cfg.esa.rootDomain = 'restored.top';
  cfg.panel.token = '';
  cfg.panel.tokens = [];
  cfg.panel.theme = 'neon';
  cfg.apps = [
    mkApp('restored-a', 'resta', { name: 'Restored A', esaEnabled: false }),
    mkApp('restored-b', 'restb', { name: 'Restored B', esaEnabled: false }),
  ];
  return Object.assign(cfg, overrides);
}

function makeBundle(overrides = {}) {
  const bundle = {
    manifest: {
      schemaVersion: 1,
      createdAt: '2026-01-02T03:04:05.000Z',
      appVersion: packageVersion,
      encrypted: false,
    },
    config: makeRestoredConfig(),
    snapshots: [
      {
        name: 'snapshot-20260101T010101-aaaaaa.json',
        content: JSON.stringify({ label: 'restored-1', time: '2026-01-01T01:01:01.000Z', config: {} }),
      },
      {
        name: 'snapshot-20260102T020202-bbbbbb.json',
        content: JSON.stringify({ label: 'restored-2', time: '2026-01-02T02:02:02.000Z', config: {} }),
      },
    ],
    healthHistory: JSON.stringify({
      series: {
        'restored-a:nas': [{ t: '2026-01-01T00:00:00.000Z', status: 'ok', latency: 10, ok: true }],
        'restored-b:nas': [{ t: '2026-01-01T00:01:00.000Z', status: 'ok', latency: 12, ok: true }],
      },
    }),
    operations: [
      {
        name: 'operations.jsonl',
        content: `${JSON.stringify({ time: '2026-01-02T00:00:00.000Z', action: 'deploy', status: 'ok', summary: 'restored current' })}\n`,
      },
      {
        name: 'operations.jsonl.1',
        content: `${JSON.stringify({ time: '2026-01-01T00:00:00.000Z', action: 'config_save', status: 'ok', summary: 'restored rotated' })}\n`,
      },
    ],
  };
  return { ...bundle, ...overrides };
}

function walkFiles(dir, prefix = '') {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    const stat = fs.statSync(full);
    if (stat.isDirectory()) out.push(...walkFiles(full, rel));
    else out.push({ rel, content: fs.readFileSync(full, 'utf8') });
  }
  return out;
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
  clearLiveChecks();
  lucky.clearLuckyTokenCache();
  _resetAuthRateLimit();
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
  clearLiveChecks();
  lucky.clearLuckyTokenCache();
  _resetAuthRateLimit();
  resetTmpDir();
  state.rules = [];
  state.rulesFail = false;
  state.rulePuts = [];
  state.rulePosts = [];
  state.esaRecords = [];
  state.esaCerts = [];
  state.tasks = [];
  state.taskDetailByKey = {};
  state.ddnsPuts = [];
  state.ssl = [];
  state.fetchCalls = [];
  assert.equal(CONFIG_PATH, path.resolve(CFG), '配置路径必须位于临时目录');
  assert.equal(path.dirname(backupLib.BACKUP_DIR), tmpDir, '备份目录必须位于临时目录');
  writeCfg(baseConfig());
});

afterEach(() => {
  clearLiveChecks();
  _resetAuthRateLimit();
});

// ======================== 1. 导出 ========================

test('GET /api/backup/export 未加密：bundle 结构完整、含凭据与数据、附件头正确、oplog backup_export', async () => {
  const cfg = baseConfig({ esa: { ...baseConfig().esa, rootDomain: 'export-root.top' } });
  writeCfg(cfg);
  const snapA = '{"label":"快照A","time":"2026-01-01T00:00:00.000Z","config":{}}\n';
  const snapB = '{"label":"快照B","time":"2026-01-02T00:00:00.000Z","config":{}}\n';
  writeSnapshotFile('snapshot-20260101T000000-aaaaaa.json', snapA);
  writeSnapshotFile('snapshot-20260102T000000-bbbbbb.json', snapB);
  fs.writeFileSync(path.join(SNAP_DIR, 'notes.txt'), 'not a snapshot', 'utf8');
  const healthRaw = JSON.stringify({
    series: { 'app-1:nas': [{ t: '2026-01-01T00:00:00.000Z', status: 'ok', latency: 5, ok: true }] },
  });
  writeHealthFile(healthRaw);
  const opsCurrent = '{"time":"2026-03-01T00:00:00.000Z","action":"deploy","status":"ok","summary":"old-current"}\n';
  const opsRotated = '{"time":"2026-02-01T00:00:00.000Z","action":"config_save","status":"ok","summary":"old-rotated"}\n';
  writeOpsFile('operations.jsonl', opsCurrent);
  writeOpsFile('operations.jsonl.1', opsRotated);

  const r = await exportRequest({ token: CURRENT_TOKEN });
  assert.equal(r.status, 200, r.text);
  assert.match(String(r.headers.get('content-type')), /application\/json/);
  const disp = String(r.headers.get('content-disposition') || '');
  assert.match(disp, /^attachment; filename="edgelink-backup-[^"]+\.json"$/);
  assert.ok(!disp.includes('.enc.json'));
  const data = r.data;
  assert.equal(data.manifest.schemaVersion, 1);
  assert.equal(data.manifest.encrypted, false);
  assert.ok(Number.isFinite(Date.parse(data.manifest.createdAt)));
  assert.equal(data.manifest.appVersion, packageVersion);
  assert.equal(data.config.esa.rootDomain, 'export-root.top');
  assert.equal(data.config.esa.accessKeySecret, 'esa-secret-value-XYZ');
  assert.equal(data.config.lucky.openToken, 'lucky-open-token-1');
  assert.equal(data.config.lucky.basicAuth.users[0].password, 'lucky-basic-pass-1');
  assert.equal(data.config.panel.token, CURRENT_TOKEN);
  assert.equal(data.config.panel.tokens.length, 3);
  assert.equal(data.config.apps[0].id, 'app-1');
  assert.equal(data.snapshots.length, 2);
  const snapAOut = data.snapshots.find((s) => s.name === 'snapshot-20260101T000000-aaaaaa.json');
  assert.ok(snapAOut, '应导出快照 A');
  assert.equal(snapAOut.content, snapA);
  assert.equal(data.healthHistory, healthRaw);
  assert.ok(Array.isArray(data.operations));
  assert.ok(data.operations.some((o) => o.name === 'operations.jsonl' && o.content === opsCurrent));
  assert.ok(data.operations.some((o) => o.name === 'operations.jsonl.1' && o.content === opsRotated));
  assert.ok(!JSON.stringify(data.operations).includes('backup_export'), '导出内容应基于导出前数据');

  const ops = readOperations({ action: 'backup_export' });
  assert.equal(ops.length, 1);
  assert.equal(ops[0].status, 'ok');
  assert.ok(ops[0].summary.includes('导出备份'));
  assert.ok(!JSON.stringify(ops[0]).includes('esa-secret-value-XYZ'));
  assert.ok(!JSON.stringify(ops[0]).includes(CURRENT_TOKEN));

  // 无快照 / 健康历史 / 操作历史时导出空值
  fs.rmSync(SNAP_DIR, { recursive: true, force: true });
  fs.rmSync(HEALTH_FILE, { force: true });
  for (const name of fs.readdirSync(tmpDir)) {
    if (name.startsWith('operations.jsonl')) fs.rmSync(path.join(tmpDir, name), { force: true });
  }
  const emptyRes = await exportRequest({ token: CURRENT_TOKEN });
  assert.equal(emptyRes.status, 200, emptyRes.text);
  assert.deepEqual(emptyRes.data.snapshots, []);
  assert.equal(emptyRes.data.healthHistory, null);
  assert.deepEqual(emptyRes.data.operations, []);
});

test('GET /api/backup/export?encrypt=1：无口令 400；有口令输出加密信封且不含明文凭据/口令；可解密；oplog 不含口令', async () => {
  const passphrase = 'super-secret-backup-passphrase-2026';
  const missing = await exportRequest({ encrypt: true, token: CURRENT_TOKEN });
  assert.equal(missing.status, 400);
  assert.equal(missing.data.ok, false);
  assert.match(String(missing.data.error), /口令|passphrase/i);
  assert.ok(!missing.text.includes('esa-secret-value-XYZ'));
  const failedOps = readOperations({ action: 'backup_export', status: 'failed' });
  assert.equal(failedOps.length, 1);
  assert.ok(!JSON.stringify(failedOps[0]).includes(passphrase));

  const r = await exportRequest({ encrypt: true, passphrase, token: CURRENT_TOKEN });
  assert.equal(r.status, 200, r.text);
  const disp = String(r.headers.get('content-disposition') || '');
  assert.match(disp, /^attachment; filename="edgelink-backup-[^"]+\.enc\.json"$/);
  assert.ok(!r.text.includes('esa-secret-value-XYZ'));
  assert.ok(!r.text.includes('lucky-open-token-1'));
  assert.ok(!r.text.includes('lucky-basic-pass-1'));
  assert.ok(!r.text.includes(CURRENT_TOKEN));
  assert.ok(!r.text.includes(passphrase));
  assert.ok(!r.text.includes('"config"'));
  assert.ok(!r.text.includes('gateway-rule-key-1'));
  const env = r.data;
  assert.equal(env.manifest.schemaVersion, 1);
  assert.equal(env.manifest.encrypted, true);
  assert.equal(env.manifest.kdf, 'scrypt');
  assert.equal(env.manifest.cipher, 'aes-256-gcm');
  assert.match(env.manifest.salt, /^[0-9a-f]{32}$/);
  assert.match(env.manifest.iv, /^[0-9a-f]{24}$/);
  assert.match(env.manifest.tag, /^[0-9a-f]{32}$/);
  assert.ok(typeof env.ciphertext === 'string' && env.ciphertext.length > 0);

  const key = crypto.scryptSync(passphrase, env.manifest.salt, 32);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(env.manifest.iv, 'hex'));
  decipher.setAuthTag(Buffer.from(env.manifest.tag, 'hex'));
  const plain = Buffer.concat([decipher.update(Buffer.from(env.ciphertext, 'base64')), decipher.final()]).toString('utf8');
  const inner = JSON.parse(plain);
  assert.equal(inner.manifest.schemaVersion, 1);
  assert.equal(inner.manifest.encrypted, false);
  assert.equal(inner.config.esa.accessKeySecret, 'esa-secret-value-XYZ');
  assert.equal(inner.config.panel.token, CURRENT_TOKEN);
  assert.equal(inner.config.esa.rootDomain, 'alanmaster.top');
  assert.equal(inner.snapshots.length, 0);
  assert.equal(inner.healthHistory, null);

  const okOps = readOperations({ action: 'backup_export', status: 'ok' });
  assert.equal(okOps.length, 1);
  assert.ok(!JSON.stringify(okOps[0]).includes(passphrase));
  assert.ok(!JSON.stringify(readOperations({ action: 'backup_export' })).includes(passphrase));
  assert.ok(!JSON.stringify(readOperations({ action: 'backup_export' })).includes('esa-secret-value-XYZ'));

  // 错误口令 / 缺失口令在 lib 解密层明确报错
  assert.throws(() => backupLib.decryptBundle(env, 'wrong-passphrase'), (error) => error && error.status === 400 && /口令|损坏/.test(error.message));
  assert.throws(() => backupLib.decryptBundle(env, ''), (error) => error && error.status === 400 && /口令|passphrase/i.test(error.message));
});

// ======================== 2. dryRun ========================

test('POST /api/backup/import dryRun：返回摘要与差异、不写任何文件、不清理 liveCheckState、不记 oplog', async () => {
  const current = baseConfig();
  current.esa.rootDomain = 'current.top';
  current.apps = [mkApp('current-app', 'cur', { esaEnabled: false })];
  writeCfg(current);
  writeSnapshotFile('snapshot-current-111111.json', '{"label":"current"}\n');
  const currentHealth = JSON.stringify({ series: { 'current-app:nas': [{ t: 1, status: 'ok', latency: 1, ok: true }] } });
  writeHealthFile(currentHealth);
  writeOpsFile('operations.jsonl', '{"time":"2026-01-01T00:00:00.000Z","action":"deploy","status":"ok","summary":"current-op"}\n');
  server.liveCheckState.set('current-app', { timer: null, attempts: 1, lastUrl: '', lastError: '', lastCheckedAt: '' });

  const bundle = makeBundle({
    snapshots: [
      { name: 'snapshot-20260201T000000-aaaaaa.json', content: '{"label":"new-snap"}\n' },
      { name: 'snapshot-current-111111.json', content: '{"label":"overwrite-snap"}\n' },
    ],
  });
  const beforeConfig = fs.readFileSync(CFG, 'utf8');
  const beforeFiles = walkFiles(tmpDir);
  const beforeOps = readOpsFile('operations.jsonl');

  const r = await importRequest({ bundle, dryRun: true }, { token: CURRENT_TOKEN });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.dryRun, true);
  const s = r.data.summary;
  assert.equal(s.schemaVersion, 1);
  assert.equal(s.createdAt, '2026-01-02T03:04:05.000Z');
  assert.equal(s.encrypted, false);
  assert.equal(s.config.appCount, 2);
  assert.equal(s.config.rootDomain, 'restored.top');
  assert.equal(s.config.luckyConfigured, true);
  assert.equal(s.config.esaConfigured, true);
  assert.equal(s.config.credentialsComplete, true);
  assert.equal(s.snapshots.count, 2);
  assert.deepEqual(s.snapshots.names, [
    'snapshot-20260201T000000-aaaaaa.json',
    'snapshot-current-111111.json',
  ]);
  assert.equal(s.healthHistory.exists, true);
  assert.equal(s.healthHistory.seriesCount, 2);
  assert.equal(s.operations.count, 2);
  assert.deepEqual(s.operations.names, ['operations.jsonl', 'operations.jsonl.1']);
  assert.ok(Array.isArray(s.changes) && s.changes.length > 0);
  const changeText = s.changes.join('\n');
  assert.match(changeText, /应用/);
  assert.match(changeText, /快照/);
  assert.match(changeText, /凭据/);
  assert.ok(changeText.includes('snapshot-20260201T000000-aaaaaa.json'));
  assert.ok(changeText.includes('snapshot-current-111111.json'));
  assert.ok(!JSON.stringify(s).includes('esa-secret-value-XYZ'));
  assert.ok(!JSON.stringify(s).includes('lucky-basic-pass-1'));

  // 不写任何文件（含不写 oplog / 不创建 backups 目录 / 不清 liveCheckState）
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeConfig);
  assert.deepEqual(walkFiles(tmpDir), beforeFiles);
  assert.equal(fs.existsSync(BACKUP_DIR), false);
  assert.equal(readOpsFile('operations.jsonl'), beforeOps);
  assert.equal(server.liveCheckState.size, 1);
  assert.equal(readOperations({ action: 'backup_import' }).length, 0);

  // 直接 bundle 请求体 + query dryRun=1
  const direct = await importRequest(bundle, { token: CURRENT_TOKEN, query: '?dryRun=1' });
  assert.equal(direct.status, 200, direct.text);
  assert.equal(direct.data.dryRun, true);
  assert.equal(direct.data.summary.config.appCount, 2);
  assert.equal(fs.existsSync(BACKUP_DIR), false);
  assert.equal(server.liveCheckState.size, 1);

  // 空数据摘要
  const emptyBundle = makeBundle({ snapshots: [], healthHistory: null, operations: [] });
  const emptyRes = await importRequest({ bundle: emptyBundle, dryRun: true }, { token: CURRENT_TOKEN });
  assert.equal(emptyRes.status, 200, emptyRes.text);
  assert.equal(emptyRes.data.summary.snapshots.count, 0);
  assert.equal(emptyRes.data.summary.healthHistory.exists, false);
  assert.equal(emptyRes.data.summary.healthHistory.seriesCount, 0);
  assert.equal(emptyRes.data.summary.operations.count, 0);
});

// ======================== 3. 校验 ========================

test('校验：schemaVersion、文件名白名单、content 类型、大小上限与非 confirm 均拒绝且不写盘', async () => {
  const base = makeBundle();
  const expect400 = async (payload, pattern, opts = {}) => {
    const r = await importRequest(payload, { token: CURRENT_TOKEN, query: opts.query || '?dryRun=1' });
    assert.equal(r.status, 400, `应 400，实际 ${r.status}: ${r.text}`);
    assert.equal(r.data.ok, false);
    if (pattern) assert.match(String(r.data.error || ''), pattern);
    return r;
  };

  await expect400({ bundle: makeBundle({ manifest: { schemaVersion: 2 } }) }, /升级|schemaVersion/);
  await expect400({ bundle: makeBundle({ manifest: { schemaVersion: 0 } }) }, /版本|schemaVersion/);
  await expect400({ bundle: makeBundle({ manifest: { schemaVersion: '1' } }) }, /schemaVersion/);
  await expect400({ bundle: { manifest: {}, config: base.config } }, /schemaVersion/);
  await expect400({ bundle: { config: base.config } }, /manifest/);
  await expect400({ manifest: null }, /manifest|无效/);

  // 非 confirm 拒绝（不带 dryRun）
  const noConfirm = await importRequest({ bundle: base }, { token: CURRENT_TOKEN });
  assert.equal(noConfirm.status, 400, noConfirm.text);
  assert.equal(noConfirm.data.ok, false);
  assert.match(String(noConfirm.data.error), /确认|confirm/);
  assert.equal(fs.existsSync(BACKUP_DIR), false);
  assert.equal(readOperations({ action: 'backup_import' }).length, 0);

  // 快照文件名白名单
  for (const badName of [
    '../evil.json',
    '/etc/evil.json',
    'snapshot-a/b.json',
    'snapshot-a\\b.json',
    'snapshot-..json',
    'other.json',
    'snapshot-evil.txt',
    'C:\\evil.json',
    'C:/evil.json',
    'snapshot-',
  ]) {
    await expect400({ bundle: makeBundle({ snapshots: [{ name: badName, content: '{}' }] }) }, /快照|文件名|白名单|非法/);
  }
  // 操作历史文件名白名单
  for (const badName of [
    '../operations.jsonl',
    'operations.jsonl/evil',
    'operations.jsonl\\1',
    'other.jsonl',
    '/abs/operations.jsonl',
    'operations.jsonl.0',
    'operations.jsonl.abc',
    'operations.jsonl.6',
  ]) {
    await expect400({ bundle: makeBundle({ operations: [{ name: badName, content: '{}\n' }] }) }, /操作历史|文件名|白名单|非法/);
  }
  // 条目 content 类型
  await expect400({ bundle: makeBundle({ snapshots: [{ name: 'snapshot-x.json', content: { a: 1 } }] }) }, /content|字符串/);
  await expect400({ bundle: makeBundle({ snapshots: [{ name: 'snapshot-x.json', content: 123 }] }) }, /content|字符串/);
  await expect400({ bundle: makeBundle({ snapshots: 'not-array' }) }, /snapshots|数组/);
  await expect400({ bundle: makeBundle({ operations: [{ name: 'operations.jsonl', content: null }] }) }, /content|字符串/);
  await expect400({ bundle: makeBundle({ operations: {} }) }, /operations|数组/);
  await expect400({ bundle: makeBundle({ config: null }) }, /config/);
  await expect400({ bundle: makeBundle({ config: [] }) }, /config/);
  await expect400({ bundle: makeBundle({ healthHistory: '{broken' }) }, /healthHistory|JSON/);
  await expect400({ bundle: makeBundle({ healthHistory: [] }) }, /healthHistory/);
  await expect400({ bundle: makeBundle({ snapshots: [{ name: 'snapshot-dup.json', content: '{}' }, { name: 'snapshot-dup.json', content: '{}' }] }) }, /重复/);

  // 单文件 20MB 上限（HTTP 走 route 解析器 + validateBundle）
  const bigContent = 'a'.repeat(20 * 1024 * 1024 + 16);
  const bigRes = await expect400({ bundle: makeBundle({ snapshots: [{ name: 'snapshot-big.json', content: bigContent }] }) }, /单文件|上限|20MB/);
  assert.equal(bigRes.status, 400);

  // 总量 50MB 上限（直接调用 lib 校验，避免超过 30MB 请求体限制）
  const chunk = 'b'.repeat(18 * 1024 * 1024);
  const bigBundle = makeBundle({
    snapshots: [
      { name: 'snapshot-1.json', content: chunk },
      { name: 'snapshot-2.json', content: chunk },
      { name: 'snapshot-3.json', content: chunk },
    ],
  });
  assert.throws(
    () => backupLib.validateBundle(bigBundle),
    (error) => error && error.status === 400 && /总大小|上限|50MB/.test(error.message),
  );
  assert.equal(fs.existsSync(BACKUP_DIR), false);
  assert.equal(readOperations({ action: 'backup_import' }).length, 0);
});

// ======================== 4. confirm 导入 ========================

test('POST /api/backup/import confirm：先写 pre-restore 备份，再恢复 config/快照/健康历史/操作历史，保留当前面板令牌与令牌表，清 liveCheckState，记 oplog', async () => {
  const current = baseConfig();
  current.esa.rootDomain = 'alanmaster.top';
  current.panel.theme = 'light';
  writeCfg(current);
  const currentSnapName = 'snapshot-20260101T000000-cccccc.json';
  const currentSnapContent = '{"label":"current-snap"}\n';
  writeSnapshotFile(currentSnapName, currentSnapContent);
  const currentHealth = JSON.stringify({
    series: { 'app-1:nas': [{ t: '2026-01-01T00:00:00.000Z', status: 'ok', latency: 8, ok: true }] },
  });
  writeHealthFile(currentHealth);
  const currentOps = `${JSON.stringify({ time: '2026-03-01T00:00:00.000Z', action: 'deploy', status: 'ok', summary: 'current-op' })}\n`;
  const currentOpsRot = `${JSON.stringify({ time: '2026-02-01T00:00:00.000Z', action: 'config_save', status: 'ok', summary: 'current-rotated' })}\n`;
  writeOpsFile('operations.jsonl', currentOps);
  writeOpsFile('operations.jsonl.1', currentOpsRot);
  server.liveCheckState.set('app-1', { timer: null, attempts: 1, lastUrl: '', lastError: '', lastCheckedAt: '' });

  const bundle = makeBundle();
  // bundle 中 panel.tokens 为空且 panel.token 为空 → 应保留当前令牌与令牌表
  const r = await importRequest({ bundle, confirm: true }, { token: ADMIN_TOKEN });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.match(String(r.data.backup), /^pre-restore-.*\.json$/);
  assert.ok(fs.existsSync(path.join(BACKUP_DIR, r.data.backup)));
  assert.deepEqual(r.data.restored, {
    config: true,
    snapshots: 2,
    healthHistory: true,
    operations: 2,
    redeployed: false,
  });

  // 恢复前备份包含当前全部数据
  const pre = JSON.parse(fs.readFileSync(path.join(BACKUP_DIR, r.data.backup), 'utf8'));
  assert.equal(pre.manifest.schemaVersion, 1);
  assert.equal(pre.manifest.encrypted, false);
  assert.equal(pre.config.esa.rootDomain, 'alanmaster.top');
  assert.equal(pre.config.esa.accessKeySecret, 'esa-secret-value-XYZ');
  assert.equal(pre.config.apps[0].id, 'app-1');
  assert.equal(pre.config.panel.token, CURRENT_TOKEN);
  assert.equal(pre.config.panel.tokens.length, 3);
  assert.ok(pre.snapshots.some((s) => s.name === currentSnapName && s.content === currentSnapContent));
  assert.equal(pre.healthHistory, currentHealth);
  assert.ok(pre.operations.some((o) => o.name === 'operations.jsonl' && o.content === currentOps));
  assert.ok(pre.operations.some((o) => o.name === 'operations.jsonl.1' && o.content === currentOpsRot));

  // 响应脱敏、无明文凭据
  assert.equal(r.data.config.esa.rootDomain, 'restored.top');
  assert.equal(r.data.config.esa.accessKeySecret, MASK);
  assert.equal(r.data.config.panel.token, MASK);
  assert.equal(r.data.config.lucky.openToken, MASK);
  assert.equal(r.data.config.panel.tokens.length, 3);
  for (const t of r.data.config.panel.tokens) {
    assert.equal(t.hash, MASK);
    assert.equal(t.salt, MASK);
  }
  assert.ok(!r.text.includes(CURRENT_TOKEN));
  assert.ok(!r.text.includes('restored-secret-value-ABC'));
  assert.ok(!r.text.includes('restored-basic-pass-1'));
  assert.ok(!r.text.includes('lucky-open-token-1'));

  // 磁盘配置：导入新值 + 兜底新字段 + 保留当前令牌与令牌表
  const disk = readCfgFile();
  assert.equal(disk.esa.rootDomain, 'restored.top');
  assert.equal(disk.esa.siteId, 456);
  assert.equal(disk.esa.accessKeyId, 'restored-ak-id');
  assert.equal(disk.esa.accessKeySecret, 'restored-secret-value-ABC');
  assert.equal(disk.lucky.openToken, 'restored-open-token-1');
  assert.equal(disk.lucky.basicAuth.users[0].password, 'restored-basic-pass-1');
  assert.deepEqual(disk.apps.map((a) => a.id), ['restored-a', 'restored-b']);
  assert.equal(disk.panel.theme, 'neon');
  assert.equal(disk.panel.token, CURRENT_TOKEN, '当前面板访问令牌必须保留');
  assert.equal(disk.panel.tokens.length, 3);
  assert.deepEqual(disk.panel.tokens.map((t) => t.id), ['read-1', 'ops-1', 'admin-1']);
  assert.equal(disk.panel.tokens[0].hash, hashToken(disk.panel.tokens[0].salt, READ_TOKEN));
  assert.equal(disk.panel.tokens[2].hash, hashToken(disk.panel.tokens[2].salt, ADMIN_TOKEN));
  assert.equal(disk.panel.tokens[0].hash, current.panel.tokens[0].hash);
  assert.ok(disk.metrics && typeof disk.metrics === 'object', '新字段应由 mergeConfig 兜底');

  // 快照写入目标文件，旧快照不强制删除
  assert.deepEqual(snapshotNames(), [
    'snapshot-20260101T000000-cccccc.json',
    'snapshot-20260101T010101-aaaaaa.json',
    'snapshot-20260102T020202-bbbbbb.json',
  ]);
  assert.equal(fs.readFileSync(path.join(SNAP_DIR, 'snapshot-20260101T010101-aaaaaa.json'), 'utf8'), bundle.snapshots[0].content);
  assert.equal(fs.readFileSync(path.join(SNAP_DIR, 'snapshot-20260102T020202-bbbbbb.json'), 'utf8'), bundle.snapshots[1].content);
  assert.equal(fs.readFileSync(path.join(SNAP_DIR, currentSnapName), 'utf8'), currentSnapContent);

  // 健康历史恢复为 bundle 内容
  assert.equal(fs.readFileSync(HEALTH_FILE, 'utf8'), bundle.healthHistory);
  assert.equal(JSON.parse(fs.readFileSync(HEALTH_FILE, 'utf8')).series['restored-a:nas'].length, 1);

  // 操作历史恢复并追加 backup_import；旧操作被覆盖
  const opsRaw = readOpsFile('operations.jsonl');
  assert.ok(opsRaw.startsWith(bundle.operations[0].content));
  assert.equal(readOpsFile('operations.jsonl.1'), bundle.operations[1].content);
  const allOps = readOperations({ limit: 200 });
  assert.ok(allOps.some((o) => o.summary === 'restored current'));
  assert.ok(allOps.some((o) => o.summary === 'restored rotated'));
  assert.ok(!allOps.some((o) => o.summary === 'current-op'));
  const importOps = readOperations({ action: 'backup_import' });
  assert.equal(importOps.length, 1);
  assert.equal(importOps[0].status, 'ok');
  assert.equal(importOps[0].actor.via, 'token:管理脚本');
  assert.ok(String(importOps[0].summary).includes(r.data.backup));
  const opsText = JSON.stringify(readOperations({ limit: 500 }));
  assert.ok(!opsText.includes(CURRENT_TOKEN));
  assert.ok(!opsText.includes('restored-secret-value-ABC'));
  assert.ok(!opsText.includes('restored-basic-pass-1'));
  assert.ok(!opsText.includes(READ_TOKEN));
  assert.ok(!opsText.includes(OPS_TOKEN));
  assert.ok(!opsText.includes(ADMIN_TOKEN));

  assert.equal(server.liveCheckState.size, 0, '恢复后应清空实时探测状态');

  if (process.platform !== 'win32') {
    const stDir = fs.statSync(BACKUP_DIR);
    assert.equal(stDir.mode & 0o777, 0o700);
    const stFile = fs.statSync(path.join(BACKUP_DIR, r.data.backup));
    assert.equal(stFile.mode & 0o777, 0o600);
  }
});

test('导入 panel.tokens 规则：恢复始终保留当前令牌表，不导入 bundle 中的 Token（防回滚/复活已吊销凭据）', async () => {
  writeCfg(baseConfig());
  const newSalt = 'salt-new-token-01';
  const newPlain = 'new-token-plain-0001';
  const bundleWithToken = makeBundle({
    config: makeRestoredConfig({
      panel: {
        token: '',
        tokens: [makeTokenRecord(newPlain, { id: 'new-tok', label: '新令牌', salt: newSalt, scopes: ['read'], prefix: 'new-toke' })],
        theme: 'neon',
      },
    }),
  });
  const r1 = await importRequest({ bundle: bundleWithToken, confirm: true }, { token: ADMIN_TOKEN });
  assert.equal(r1.status, 200, r1.text);
  const disk1 = readCfgFile();
  assert.equal(disk1.panel.token, CURRENT_TOKEN, '当前面板访问令牌始终保留');
  assert.deepEqual(disk1.panel.tokens.map((t) => t.id), ['read-1', 'ops-1', 'admin-1'], '不得导入 bundle 中的 Token');
  assert.equal(disk1.panel.tokens[0].hash, hashToken(disk1.panel.tokens[0].salt, READ_TOKEN));
  assert.equal(disk1.panel.tokens[2].hash, hashToken(disk1.panel.tokens[2].salt, ADMIN_TOKEN));
  assert.equal(r1.data.config.panel.tokens[0].hash, MASK);
  assert.equal(disk1.panel.theme, 'neon');

  // 仅掩码 tokens → 同样保留当前令牌表
  writeCfg(baseConfig());
  const maskedBundle = makeBundle({
    config: makeRestoredConfig({
      panel: {
        token: MASK,
        tokens: [
          { id: 'read-1', label: '只读脚本', hash: MASK, salt: MASK, scopes: ['read'], createdAt: '2026-01-01T00:00:00.000Z', expiresAt: null, revokedAt: null, prefix: 'read-tok' },
        ],
        theme: 'neon',
      },
    }),
  });
  const r2 = await importRequest({ bundle: maskedBundle, confirm: true }, { token: ADMIN_TOKEN });
  assert.equal(r2.status, 200, r2.text);
  const disk2 = readCfgFile();
  assert.equal(disk2.panel.token, CURRENT_TOKEN);
  assert.deepEqual(disk2.panel.tokens.map((t) => t.id), ['read-1', 'ops-1', 'admin-1']);
  assert.equal(disk2.panel.tokens[0].hash, hashToken(disk2.panel.tokens[0].salt, READ_TOKEN));
  assert.equal(disk2.panel.tokens[1].hash, hashToken(disk2.panel.tokens[1].salt, OPS_TOKEN));
  assert.equal(disk2.panel.tokens[2].hash, hashToken(disk2.panel.tokens[2].salt, ADMIN_TOKEN));

  // 已吊销 Token 不会被旧备份（revokedAt=null）复活
  const cur = baseConfig();
  cur.panel.tokens[0].revokedAt = '2026-02-02T00:00:00.000Z';
  writeCfg(cur);
  const revivedBundle = makeBundle({
    config: makeRestoredConfig({
      panel: {
        token: '',
        tokens: [makeTokenRecord(READ_TOKEN, { id: 'read-1', label: '只读脚本', scopes: ['read'], revokedAt: null })],
      },
    }),
  });
  const r3 = await importRequest({ bundle: revivedBundle, confirm: true }, { token: ADMIN_TOKEN });
  assert.equal(r3.status, 200, r3.text);
  const disk3 = readCfgFile();
  assert.equal(disk3.panel.tokens[0].revokedAt, '2026-02-02T00:00:00.000Z', '已吊销 Token 不得被旧备份复活');
  const check = await http('/api/summary', { headers: authHeaders(READ_TOKEN) });
  assert.equal(check.status, 401, '已吊销 Token 恢复后仍不可用');
});

test('恢复操作历史：先清理现有 operations.jsonl 及轮转文件，再按 bundle 写回（不残留旧历史）', async () => {
  writeCfg(baseConfig());
  const oldCurrent = `${JSON.stringify({ time: '2026-04-01T00:00:00.000Z', action: 'deploy', status: 'ok', summary: 'stale-current' })}\n`;
  const oldRot1 = `${JSON.stringify({ time: '2026-03-01T00:00:00.000Z', action: 'deploy', status: 'ok', summary: 'stale-rot1' })}\n`;
  const oldRot2 = `${JSON.stringify({ time: '2026-02-01T00:00:00.000Z', action: 'deploy', status: 'ok', summary: 'stale-rot2' })}\n`;
  writeOpsFile('operations.jsonl', oldCurrent);
  writeOpsFile('operations.jsonl.1', oldRot1);
  writeOpsFile('operations.jsonl.2', oldRot2);

  const newOps = `${JSON.stringify({ time: '2026-05-01T00:00:00.000Z', action: 'config_save', status: 'ok', summary: 'fresh-op' })}\n`;
  const bundle = makeBundle({ operations: [{ name: 'operations.jsonl', content: newOps }] });
  const r = await importRequest({ bundle, confirm: true }, { token: ADMIN_TOKEN });
  assert.equal(r.status, 200, r.text);
  assert.ok(readOpsFile('operations.jsonl').startsWith(newOps));
  assert.equal(fs.existsSync(path.join(tmpDir, 'operations.jsonl.1')), false, '旧轮转文件 .1 应被清理');
  assert.equal(fs.existsSync(path.join(tmpDir, 'operations.jsonl.2')), false, '旧轮转文件 .2 应被清理');
  const all = readOperations({ limit: 200 });
  assert.ok(all.some((o) => o.summary === 'fresh-op'));
  assert.ok(!all.some((o) => String(o.summary || '').startsWith('stale-')));

  // bundle 不含 operations → 恢复为空历史（仅剩本次 backup_import 记录）
  const r2 = await importRequest({ bundle: makeBundle({ operations: [] }), confirm: true }, { token: ADMIN_TOKEN });
  assert.equal(r2.status, 200, r2.text);
  assert.equal(fs.existsSync(path.join(tmpDir, 'operations.jsonl.1')), false);
  assert.ok(!readOperations({ limit: 200 }).some((o) => o.summary === 'fresh-op'));
});

test('pre-restore 备份保留最近 10 份，自动清理更旧备份', async () => {
  writeCfg(baseConfig());
  fs.mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 });
  for (let i = 0; i < 12; i += 1) {
    const name = `pre-restore-20200101T000000-${String(i).padStart(6, '0')}.json`;
    const full = path.join(BACKUP_DIR, name);
    fs.writeFileSync(full, JSON.stringify({ manifest: { schemaVersion: 1, encrypted: false }, config: {}, snapshots: [], healthHistory: null, operations: [] }), 'utf8');
    const t = new Date(Date.now() - (1000 - i) * 1000);
    fs.utimesSync(full, t, t);
  }
  assert.equal(preRestoreFiles().length, 12);

  const r = await importRequest({ bundle: makeBundle(), confirm: true }, { token: ADMIN_TOKEN });
  assert.equal(r.status, 200, r.text);
  const files = preRestoreFiles().sort();
  assert.equal(files.length, 10);
  assert.ok(files.includes(r.data.backup));
  assert.ok(!files.includes('pre-restore-20200101T000000-000000.json'));
  assert.ok(!files.includes('pre-restore-20200101T000000-000001.json'));
  assert.ok(!files.includes('pre-restore-20200101T000000-000002.json'));
  assert.ok(files.includes('pre-restore-20200101T000000-000003.json'));
  assert.ok(files.includes('pre-restore-20200101T000000-000011.json'));
});

// ======================== 5. 加密导入 ========================

test('加密导出 → 导入：缺口令/错口令 400 且不写盘；正确口令 dryRun 与 confirm 成功；支持直接 bundle + passphrase 与 query confirm', async () => {
  const passphrase = 'super-secret-backup-passphrase-2026';
  const target = baseConfig();
  target.esa.rootDomain = 'encrypted-target.top';
  target.apps = [mkApp('app-enc', 'enc')];
  writeCfg(target);
  writeSnapshotFile('snapshot-20260110T000000-eeeeee.json', '{"label":"enc-snap"}\n');

  const exp = await exportRequest({ encrypt: true, passphrase, token: ADMIN_TOKEN });
  assert.equal(exp.status, 200, exp.text);
  const envelope = exp.data;
  assert.equal(envelope.manifest.encrypted, true);

  // 篡改当前配置，便于验证恢复效果与“不写盘”
  const changed = baseConfig();
  changed.esa.rootDomain = 'changed-after-export.top';
  changed.panel.token = 'changed-token-1234567890';
  changed.apps = [mkApp('app-changed', 'chg')];
  writeCfg(changed);
  const changedRaw = fs.readFileSync(CFG, 'utf8');
  // 清掉导出产生的 oplog，便于断言导入失败不新增 backup_import
  for (const name of fs.readdirSync(tmpDir)) {
    if (name.startsWith('operations.jsonl')) fs.rmSync(path.join(tmpDir, name), { force: true });
  }
  const changedOps = `${JSON.stringify({ time: '2026-04-01T00:00:00.000Z', action: 'deploy', status: 'ok', summary: 'sentinel-op' })}\n`;
  writeOpsFile('operations.jsonl', changedOps);

  const missing = await importRequest({ bundle: envelope, confirm: true }, { token: ADMIN_TOKEN });
  assert.equal(missing.status, 400, missing.text);
  assert.equal(missing.data.ok, false);
  assert.match(String(missing.data.error), /口令|passphrase/i);
  assert.ok(!missing.text.includes(passphrase));
  assert.equal(fs.readFileSync(CFG, 'utf8'), changedRaw);
  assert.equal(fs.existsSync(BACKUP_DIR), false);
  assert.equal(readOperations({ action: 'backup_import' }).length, 0);

  const wrong = await importRequest({ bundle: envelope, passphrase: 'wrong-passphrase-xyz', confirm: true }, { token: ADMIN_TOKEN });
  assert.equal(wrong.status, 400, wrong.text);
  assert.equal(wrong.data.ok, false);
  assert.match(String(wrong.data.error), /口令错误|损坏|口令/);
  assert.ok(!wrong.text.includes('wrong-passphrase-xyz'));
  assert.equal(fs.readFileSync(CFG, 'utf8'), changedRaw);
  assert.equal(fs.existsSync(BACKUP_DIR), false);
  assert.equal(readOperations({ action: 'backup_import' }).length, 0);
  assert.equal(readOpsFile('operations.jsonl'), changedOps);

  const dry = await importRequest({ bundle: envelope, passphrase, dryRun: true }, { token: ADMIN_TOKEN });
  assert.equal(dry.status, 200, dry.text);
  assert.equal(dry.data.dryRun, true);
  assert.equal(dry.data.summary.encrypted, true);
  assert.equal(dry.data.summary.config.appCount, 1);
  assert.equal(dry.data.summary.config.rootDomain, 'encrypted-target.top');
  assert.equal(dry.data.summary.snapshots.count, 1);
  assert.ok(!JSON.stringify(dry.data).includes(passphrase));
  assert.ok(!JSON.stringify(dry.data).includes('changed-token-1234567890'));
  assert.equal(fs.readFileSync(CFG, 'utf8'), changedRaw);
  assert.equal(fs.existsSync(BACKUP_DIR), false);
  assert.equal(server.liveCheckState.size, 0);

  const ok = await importRequest({ bundle: envelope, passphrase, confirm: true }, { token: ADMIN_TOKEN });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.data.ok, true);
  assert.equal(ok.data.restored.config, true);
  assert.equal(ok.data.restored.snapshots, 1);
  assert.equal(ok.data.config.esa.rootDomain, 'encrypted-target.top');
  assert.equal(ok.data.config.panel.token, MASK);
  const disk = readCfgFile();
  assert.equal(disk.esa.rootDomain, 'encrypted-target.top');
  assert.equal(disk.apps[0].id, 'app-enc');
  assert.equal(disk.panel.token, 'changed-token-1234567890', '加密导入也应保留当前面板访问令牌');
  assert.equal(fs.readFileSync(path.join(SNAP_DIR, 'snapshot-20260110T000000-eeeeee.json'), 'utf8'), '{"label":"enc-snap"}\n');
  const pre = JSON.parse(fs.readFileSync(path.join(BACKUP_DIR, ok.data.backup), 'utf8'));
  assert.equal(pre.config.esa.rootDomain, 'changed-after-export.top');
  assert.equal(pre.config.panel.token, 'changed-token-1234567890');
  assert.ok(!ok.text.includes(passphrase));
  assert.ok(!JSON.stringify(readOperations({ limit: 500 })).includes(passphrase));
  assert.ok(!JSON.stringify(readOperations({ limit: 500 })).includes('changed-token-1234567890'));

  // 直接 bundle 请求体（带 passphrase）+ query confirm=1
  const beforeDirect = baseConfig();
  beforeDirect.esa.rootDomain = 'before-direct.top';
  writeCfg(beforeDirect);
  const direct = await importRequest({ ...envelope, passphrase }, { token: ADMIN_TOKEN, query: '?confirm=1' });
  assert.equal(direct.status, 200, direct.text);
  assert.equal(direct.data.ok, true);
  assert.equal(readCfgFile().esa.rootDomain, 'encrypted-target.top');
  assert.equal(readCfgFile().panel.token, CURRENT_TOKEN);

  // 未加密 bundle + query confirm=1
  const plain = await importRequest({ bundle: makeBundle() }, { token: ADMIN_TOKEN, query: '?confirm=1' });
  assert.equal(plain.status, 200, plain.text);
  assert.equal(plain.data.ok, true);
  assert.equal(readCfgFile().esa.rootDomain, 'restored.top');
});

// ======================== 6. redeploy ========================

test('导入 + redeploy=true：恢复后重新同步 Lucky/ESA 成功；失败时返回 500 并保留已恢复数据与 pre-restore 备份', async () => {
  const current = baseConfig();
  current.esa.rootDomain = 'changed.top';
  current.apps = [mkApp('old-app', 'old', { esaEnabled: false })];
  writeCfg(current);
  writeSnapshotFile('snapshot-20260101T000000-dddddd.json', '{"label":"current-before-redeploy"}\n');

  const target = makeRestoredConfig({
    gateway: { ...defaultConfig().gateway, ruleKey: 'restored-rule-key-1' },
  });
  state.rules = [
    {
      RuleKey: 'restored-rule-key-1',
      RuleName: GATEWAY_RULE_NAME,
      ListenIP: '',
      ListenPort: 8443,
      Enable: true,
      ProxyList: [],
    },
  ];
  const successBundle = makeBundle({ config: target });
  const okRes = await importRequest({ bundle: successBundle, confirm: true, redeploy: true }, { token: ADMIN_TOKEN });
  assert.equal(okRes.status, 200, okRes.text);
  assert.equal(okRes.data.ok, true);
  assert.equal(okRes.data.restored.config, true);
  assert.equal(okRes.data.restored.snapshots, 2);
  assert.equal(okRes.data.restored.redeployed, true);
  assert.ok(okRes.data.restored.deployed);
  assert.equal(okRes.data.restored.deployed.items.length, 2);
  assert.deepEqual(okRes.data.restored.deployed.items.map((i) => i.appId), ['restored-a', 'restored-b']);
  assert.ok(okRes.data.restored.deployed.items.every((i) => i.status === 'ok'));
  assert.ok(Array.isArray(okRes.data.restored.deployed.logs) && okRes.data.restored.deployed.logs.length > 0);
  assert.match(String(okRes.data.backup), /^pre-restore-.*\.json$/);
  assert.ok(fs.existsSync(path.join(BACKUP_DIR, okRes.data.backup)));
  assert.equal(okRes.data.config.esa.rootDomain, 'restored.top');
  assert.equal(okRes.data.config.panel.token, MASK);
  assert.ok(state.rulePuts.length >= 1, 'redeploy 应写回 Lucky 网关规则');
  const lastPut = state.rulePuts[state.rulePuts.length - 1];
  const proxyKeys = (lastPut.body.ProxyList || []).map((p) => p.Key);
  assert.ok(proxyKeys.includes(`${PROXY_KEY_PREFIX}restored-a`), '应包含 restored-a 子规则');
  assert.ok(proxyKeys.includes(`${PROXY_KEY_PREFIX}restored-b`), '应包含 restored-b 子规则');
  assert.ok(!proxyKeys.some((k) => k.includes('old-app')), '旧应用子规则应被移除');
  const diskOk = readCfgFile();
  assert.equal(diskOk.esa.rootDomain, 'restored.top');
  assert.equal(diskOk.panel.token, CURRENT_TOKEN);
  assert.equal(diskOk.panel.tokens.length, 3);
  const okOps = readOperations({ action: 'backup_import' });
  assert.equal(okOps.length, 1);
  assert.equal(okOps[0].status, 'ok');
  assert.ok(!okOps.some((o) => o.action === 'deploy'), 'redeploy 不应额外记录 deploy oplog');

  // 失败场景：Lucky 不可达 → 500，但恢复已完成且有 pre-restore 备份
  const failCurrent = baseConfig();
  failCurrent.esa.rootDomain = 'changed2.top';
  failCurrent.apps = [mkApp('old-app-2', 'old2', { esaEnabled: false })];
  writeCfg(failCurrent);
  state.rulesFail = true;
  const failTarget = makeRestoredConfig({
    esa: { ...defaultConfig().esa, accessKeyId: 'restored-ak-id', accessKeySecret: 'restored-secret-value-ABC', siteId: 456, rootDomain: 'restored-fail.top' },
    gateway: { ...defaultConfig().gateway, ruleKey: 'restored-fail-rule-key' },
    apps: [mkApp('restored-fail-a', 'rfail', { name: 'Restored Fail A', esaEnabled: false })],
  });
  const failBundle = makeBundle({ config: failTarget });
  const failRes = await importRequest({ bundle: failBundle, confirm: true, redeploy: true }, { token: ADMIN_TOKEN });
  assert.equal(failRes.status, 500, failRes.text);
  assert.equal(failRes.data.ok, false);
  assert.ok(String(failRes.data.error || '').length > 0);
  assert.match(String(failRes.data.error), /Lucky|不可达|重新同步/);
  assert.match(String(failRes.data.backup), /^pre-restore-.*\.json$/);
  assert.ok(fs.existsSync(path.join(BACKUP_DIR, failRes.data.backup)));
  assert.equal(failRes.data.requiresSync, true);
  assert.equal(failRes.data.restored.config, true);
  assert.equal(failRes.data.restored.redeployed, false);
  assert.equal(failRes.data.restored.snapshots, 2);
  assert.ok(Array.isArray(failRes.data.logs) && failRes.data.logs.length > 0);
  assert.equal(failRes.data.config.esa.rootDomain, 'restored-fail.top');
  assert.equal(failRes.data.config.panel.token, MASK);
  assert.match(String(failRes.data.message || ''), /恢复|重新同步|backup|pre-restore/);
  const diskFail = readCfgFile();
  assert.equal(diskFail.esa.rootDomain, 'restored-fail.top');
  assert.equal(diskFail.panel.token, CURRENT_TOKEN);
  assert.equal(diskFail.apps[0].id, 'restored-fail-a');
  const preFail = JSON.parse(fs.readFileSync(path.join(BACKUP_DIR, failRes.data.backup), 'utf8'));
  assert.equal(preFail.config.esa.rootDomain, 'changed2.top');
  const failOps = readOperations({ action: 'backup_import', status: 'failed' });
  assert.equal(failOps.length, 1);
  assert.ok(String(failOps[0].summary).includes(failRes.data.backup));
  assert.ok(!JSON.stringify(readOperations({ limit: 500 })).includes('restored-secret-value-ABC'));
});

// ======================== 7. 权限与作用域 ========================

test('备份路由全部要求 admin 作用域：只读/运维令牌 403，admin 令牌与旧面板口令可用，未认证 401', async () => {
  assert.equal(scopesMod.resolveRequiredScope('GET', '/api/backup/export'), 'admin');
  assert.equal(scopesMod.resolveRequiredScope('POST', '/api/backup/import'), 'admin');

  const cfg = baseConfig();
  cfg.panel.token = '';
  writeCfg(cfg);

  for (const [method, pathName] of [
    ['GET', '/api/backup/export'],
    ['POST', '/api/backup/import'],
  ]) {
    const noAuth = await http(pathName, {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(method === 'POST' ? { body: JSON.stringify({ bundle: makeBundle(), dryRun: true }) } : {}),
    });
    assert.equal(noAuth.status, 401, `${method} ${pathName} 未认证应 401`);
    for (const token of [READ_TOKEN, OPS_TOKEN]) {
      const denied = await http(pathName, {
        method,
        headers: { 'Content-Type': 'application/json', ...authHeaders(token) },
        ...(method === 'POST' ? { body: JSON.stringify({ bundle: makeBundle(), dryRun: true }) } : {}),
      });
      assert.equal(denied.status, 403, `${method} ${pathName} 非 admin 应 403`);
      assert.equal(denied.data.ok, false);
      assert.match(String(denied.data.error), /权限不足/);
    }
  }

  const adminExport = await exportRequest({ token: ADMIN_TOKEN });
  assert.equal(adminExport.status, 200, adminExport.text);
  const adminDry = await importRequest({ bundle: makeBundle(), dryRun: true }, { token: ADMIN_TOKEN });
  assert.equal(adminDry.status, 200, adminDry.text);
  assert.equal(adminDry.data.dryRun, true);

  // 403 不应消耗失败限流；只读令牌仍可访问只读路由
  const snaps = await http('/api/snapshots', { headers: authHeaders(READ_TOKEN) });
  assert.equal(snaps.status, 200, snaps.text);

  // 旧版面板访问口令仍可作为 admin
  const legacyCfg = baseConfig();
  legacyCfg.panel.token = CURRENT_TOKEN;
  writeCfg(legacyCfg);
  const legacyExport = await exportRequest({ token: CURRENT_TOKEN });
  assert.equal(legacyExport.status, 200, legacyExport.text);
  const legacyDry = await importRequest({ bundle: makeBundle(), dryRun: true }, { token: CURRENT_TOKEN });
  assert.equal(legacyDry.status, 200, legacyDry.text);
});

// ======================== 8. 大包与解析器 ========================

test('大包导入：/api/backup/import 支持 >1MB 请求体；其它路由仍限 1MB 返回 413；非法 JSON 返回 400', async () => {
  const bigSnapshot = JSON.stringify({ label: 'big', payload: 'x'.repeat(1.5 * 1024 * 1024) });
  const bundle = makeBundle({
    snapshots: [{ name: 'snapshot-big-body.json', content: bigSnapshot }],
    healthHistory: null,
    operations: [],
  });
  assert.ok(JSON.stringify({ bundle }).length > 1024 * 1024);
  const r = await importRequest({ bundle, confirm: true }, { token: ADMIN_TOKEN });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.restored.snapshots, 1);
  assert.equal(fs.readFileSync(path.join(SNAP_DIR, 'snapshot-big-body.json'), 'utf8'), bigSnapshot);
  assert.ok(fs.existsSync(path.join(BACKUP_DIR, r.data.backup)));

  // 其它路由仍受全局 1MB 限制
  const bigOther = await postJson(
    '/api/config',
    { config: { esa: { rootDomain: 'x.top' } }, padding: 'y'.repeat(1.5 * 1024 * 1024) },
    ADMIN_TOKEN,
  );
  assert.equal(bigOther.status, 413, `其它路由大包应 413，实际 ${bigOther.status}: ${bigOther.text.slice(0, 200)}`);
  assert.equal(bigOther.data.ok, false);
  assert.ok(String(bigOther.data.error || '').length > 0);

  // /api/backup/import 非法 JSON → 400 结构化错误
  const badJson = await http('/api/backup/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders(ADMIN_TOKEN) },
    body: '{"bundle": {bad json',
  });
  assert.equal(badJson.status, 400, badJson.text);
  assert.equal(badJson.data.ok, false);
  assert.match(String(badJson.data.error), /JSON|解析/);
});

// ======================== 9. 前端静态与模块 ========================

test('前端静态：api.js / backup-ui.js / main.js / index.html / style.css 均接入备份与恢复', () => {
  const apiJs = fs.readFileSync(path.join(ROOT, 'public', 'js', 'api.js'), 'utf8');
  assert.match(apiJs, /exportBackup/);
  assert.match(apiJs, /importBackup/);
  assert.match(apiJs, /\/api\/backup\/export/);
  assert.match(apiJs, /\/api\/backup\/import/);
  assert.match(apiJs, /X-Backup-Passphrase/);
  assert.match(apiJs, /dryRun/);
  assert.match(apiJs, /confirm/);
  assert.match(apiJs, /redeploy/);

  const uiJs = fs.readFileSync(path.join(ROOT, 'public', 'js', 'backup-ui.js'), 'utf8');
  assert.match(uiJs, /export function initBackupUI\s*\(/);
  assert.match(uiJs, /escapeHtml/);
  assert.match(uiJs, /promptDialog/);
  assert.match(uiJs, /confirmDialog/);
  assert.match(uiJs, /api\.exportBackup/);
  assert.match(uiJs, /api\.importBackup/);
  assert.match(uiJs, /dryRun/);
  assert.match(uiJs, /confirm/);
  assert.match(uiJs, /redeploy/);
  assert.doesNotMatch(uiJs, /from\s*['"]\.\/state\.js['"]/, 'backup-ui 不得依赖 state.js');

  const mainJs = fs.readFileSync(path.join(ROOT, 'public', 'js', 'main.js'), 'utf8');
  assert.match(mainJs, /import\s*\{[^}]*\binitBackupUI\b[^}]*\}\s*from\s*['"]\.\/backup-ui\.js['"]/);
  assert.match(mainJs, /initBackupUI\s*\(/);

  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const maintIdx = html.indexOf('维护</h2>');
  assert.ok(maintIdx > 0, '应存在维护卡片');
  const cardIdx = html.indexOf('id="backup-card"');
  assert.ok(cardIdx > 0, '应存在 #backup-card');
  assert.ok(cardIdx > maintIdx, '#backup-card 应位于维护卡片之后，避免破坏既有卡片顺序断言');
  for (const id of [
    'backup-card',
    'backup-encrypt',
    'backup-export',
    'backup-import-file',
    'backup-paste',
    'backup-preview',
    'backup-preview-result',
    'backup-redeploy',
    'backup-import',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html 应包含 #${id}`);
  }
  const cardStart = html.lastIndexOf('<section', cardIdx);
  const cardEnd = html.indexOf('</section>', cardIdx);
  const cardHtml = html.slice(cardStart, cardEnd);
  assert.match(cardHtml, /备份与恢复/);
  assert.match(cardHtml, /凭据/);
  assert.match(cardHtml, /加密/);
  assert.match(cardHtml, /口令/);
  assert.match(cardHtml, /重新同步/);
  assert.match(cardHtml, /Lucky/);
  assert.match(cardHtml, /ESA/);

  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  assert.match(css, /\.backup-import-box/);
});

test('前端模块：backup-ui.js 在最小 DOM stub 下可加载、初始化、渲染摘要并转义所有动态文本', async () => {
  const feRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-batch3-backup-fe-'));
  const feJs = path.join(feRoot, 'js');
  fs.cpSync(path.join(ROOT, 'public', 'js'), feJs, { recursive: true });
  fs.writeFileSync(path.join(feJs, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');

  const elements = new Map();
  const makeEl = (id) => {
    const listeners = {};
    const el = {
      id,
      value: '',
      checked: false,
      textContent: '',
      innerHTML: '',
      hidden: false,
      disabled: false,
      dataset: {},
      style: {},
      children: [],
      listeners,
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      addEventListener(type, fn) {
        if (!listeners[type]) listeners[type] = [];
        listeners[type].push(fn);
      },
      removeEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
      appendChild(child) {
        el.children.push(child);
        return child;
      },
      remove() {},
      setAttribute() {},
      removeAttribute() {},
      focus() {},
      select() {},
      click() {},
      closest: () => null,
    };
    return el;
  };
  const getElement = (id) => {
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  };
  const documentStub = {
    readyState: 'complete',
    hidden: false,
    documentElement: { setAttribute() {}, dataset: {} },
    body: { classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, appendChild() {}, removeChild() {} },
    addEventListener() {},
    removeEventListener() {},
    getElementById: (id) => getElement(id),
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => makeEl('created'),
    createTextNode: (text) => ({ textContent: text }),
    execCommand: () => true,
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
  const locationStub = { hash: '', href: 'http://localhost/', pathname: '/', origin: 'http://localhost', reload() {} };
  const windowStub = {
    lucide: { createIcons() {} },
    document: documentStub,
    location: locationStub,
    isSecureContext: true,
    addEventListener() {},
    removeEventListener() {},
    setTimeout: () => 0,
    clearTimeout() {},
    confirm: () => true,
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
  stubGlobal('navigator', { clipboard: { writeText: async () => {} } });
  stubGlobal('requestAnimationFrame', () => 0);
  stubGlobal('cancelAnimationFrame', () => {});
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    status: 200,
    ok: true,
    json: async () => ({ ok: true }),
    text: async () => JSON.stringify({ ok: true }),
  });

  try {
    const backupUi = await import(pathToFileURL(path.join(feJs, 'backup-ui.js')).href);
    assert.equal(typeof backupUi.initBackupUI, 'function');
    assert.equal(typeof backupUi.renderBackupPreview, 'function');
    assert.equal(typeof backupUi.parseBackupJson, 'function');

    // 解析校验：空文本 / 非对象 / 非法 JSON
    assert.throws(() => backupUi.parseBackupJson(''), /备份|JSON/);
    assert.throws(() => backupUi.parseBackupJson('{bad'), /JSON|备份/);
    assert.throws(() => backupUi.parseBackupJson('[]'), /备份|对象|JSON/);
    assert.equal(backupUi.parseBackupJson('{"manifest":{"schemaVersion":1}}').manifest.schemaVersion, 1);

    backupUi.initBackupUI();
    backupUi.initBackupUI(); // 幂等，不应重复绑定
    assert.ok((getElement('backup-export').listeners.click || []).length === 1, '导出按钮应只绑定一次');
    assert.ok((getElement('backup-preview').listeners.click || []).length === 1, '预演按钮应只绑定一次');
    assert.ok((getElement('backup-import').listeners.click || []).length === 1, '导入按钮应只绑定一次');

    const maliciousSummary = {
      schemaVersion: 1,
      createdAt: '<img src=x onerror=alert(1)>',
      encrypted: false,
      config: {
        appCount: 2,
        rootDomain: '<script>alert(1)</script>.top',
        luckyConfigured: true,
        esaConfigured: false,
        credentialsComplete: false,
      },
      snapshots: {
        count: 1,
        names: ['snapshot-<b>x</b>.json'],
      },
      healthHistory: { exists: true, seriesCount: 3 },
      operations: { count: 2, names: ['operations.jsonl', 'operations.jsonl.<i>1</i>'] },
      changes: ['新增快照：<svg onload=alert(1)>', '应用数：1 → 2'],
    };
    const html = backupUi.renderBackupPreview(maliciousSummary);
    assert.ok(typeof html === 'string' && html.length > 0);
    assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'), 'createdAt 应被转义');
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'rootDomain 应被转义');
    assert.ok(html.includes('snapshot-&lt;b&gt;x&lt;/b&gt;.json'), '快照名应被转义');
    assert.ok(html.includes('&lt;svg onload=alert(1)&gt;'), '差异摘要应被转义');
    assert.ok(!html.includes('<img src=x'), '不得输出未转义 img');
    assert.ok(!html.includes('<script>'), '不得输出未转义 script');
    assert.ok(!html.includes('<svg onload'), '不得输出未转义 svg');
    assert.ok(!html.includes('<b>x</b>'), '不得输出未转义 b');
    assert.match(html, /2/);
    assert.match(html, /snapshot-/);
    assert.match(html, /新增快照/);
    assert.match(html, /应用数/);
    const resultEl = getElement('backup-preview-result');
    assert.equal(resultEl.hidden, false);
    assert.equal(resultEl.innerHTML, html);
  } finally {
    for (const restore of restorers.reverse()) restore();
    globalThis.fetch = prevFetch;
    fs.rmSync(feRoot, { recursive: true, force: true });
  }
});
