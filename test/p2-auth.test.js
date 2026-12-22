// P2 security-6：访问口令常量时间比较 + 认证失败限速 + 审计日志（离线单元测试）。
// 通过 LUCKY_ESA_CONFIG_PATH 指向临时目录，不触碰真实 data/config.json。
const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-p2-auth-'));
const CONFIG_PATH = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CONFIG_PATH;

const TOKEN = 'strong-token-0123456789abcdef';
const WRONG_TOKEN = 'wrong-panel-token-should-not-leak';

function writePanelToken(token) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify({ panel: { token } }), 'utf8');
}

// 必须在设置环境变量后再 require（lib/config 在模块加载时解析配置路径）
const { apiAuth, _resetAuthRateLimit } = require('../middleware/auth');
const { getServerLogs } = require('../lib/logs');
const AUTH_SRC = fs.readFileSync(path.join(__dirname, '..', 'middleware', 'auth.js'), 'utf8');

// 构造最小 fake req：get(name) 大小写不敏感；保留 ip / socket.remoteAddress 供限速与审计取 IP
function makeReq({
  method = 'GET',
  path: reqPath = '/api/apps',
  url = reqPath,
  headers = {},
  query = {},
  ip = '10.0.0.1',
  remoteAddress,
} = {}) {
  const normalized = {};
  for (const [key, value] of Object.entries(headers)) {
    normalized[String(key).toLowerCase()] = value;
  }
  return {
    method,
    path: reqPath,
    url,
    headers,
    query,
    get(name) {
      const key = String(name).toLowerCase();
      return Object.prototype.hasOwnProperty.call(normalized, key) ? normalized[key] : undefined;
    },
    ip,
    socket: remoteAddress === undefined ? {} : { remoteAddress },
  };
}

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: undefined,
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = value;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

function invoke(req) {
  const res = makeRes();
  let nextCalls = 0;
  apiAuth(req, res, () => {
    nextCalls += 1;
  });
  return { res, nextCalls };
}

beforeEach(() => {
  _resetAuthRateLimit();
  writePanelToken(TOKEN);
});

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('正确 X-Panel-Token 放行并调用 next', () => {
  const { res, nextCalls } = invoke(makeReq({ headers: { 'X-Panel-Token': TOKEN } }));
  assert.equal(nextCalls, 1);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body, undefined);
});

test('错误口令返回 401 且不调用 next', () => {
  const { res, nextCalls } = invoke(makeReq({ headers: { 'X-Panel-Token': WRONG_TOKEN } }));
  assert.equal(nextCalls, 0);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.ok, false);
  assert.match(res.body.error, /访问口令无效或未提供/);
  assert.ok(!JSON.stringify(res.body).includes(WRONG_TOKEN));
  assert.ok(!JSON.stringify(res.body).includes(TOKEN));
});

test('只带 query ?token= 而无请求头返回 401（防止回归）', () => {
  const req = makeReq({
    path: '/api/apps',
    url: `/api/apps?token=${encodeURIComponent(TOKEN)}`,
    query: { token: TOKEN },
  });
  const { res, nextCalls } = invoke(req);
  assert.equal(nextCalls, 0);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.ok, false);
});

test('连续 10 次错误口令后第 11 次错误口令返回 429 且带 Retry-After；正确口令仍放行', () => {
  const ip = '10.0.0.4';
  for (let i = 0; i < 10; i += 1) {
    const { res, nextCalls } = invoke(makeReq({ headers: { 'X-Panel-Token': WRONG_TOKEN }, ip }));
    assert.equal(nextCalls, 0);
    assert.equal(res.statusCode, 401, `第 ${i + 1} 次错误口令应为 401`);
  }
  const { res, nextCalls } = invoke(makeReq({ headers: { 'X-Panel-Token': WRONG_TOKEN }, ip }));
  assert.equal(nextCalls, 0);
  assert.equal(res.statusCode, 429);
  assert.equal(res.body.ok, false);
  assert.match(res.body.error, /访问口令失败次数过多，请稍后再试/);
  const retryAfter = res.headers['retry-after'];
  assert.equal(typeof retryAfter, 'string');
  assert.match(retryAfter, /^[1-9]\d*$/);
  assert.ok(Number(retryAfter) >= 1);
  // 响应体不得回显口令
  assert.ok(!JSON.stringify(res.body).includes(TOKEN));
  assert.ok(!JSON.stringify(res.body).includes(WRONG_TOKEN));
  // A5：正确口令先校验后限速，不受该 IP 失败计数阻断
  const ok = invoke(makeReq({ headers: { 'X-Panel-Token': TOKEN }, ip }));
  assert.equal(ok.nextCalls, 1);
  assert.equal(ok.res.statusCode, 200);
});

test('_resetAuthRateLimit() 清空计数后正确口令再次放行', () => {
  const ip = '10.0.0.5';
  for (let i = 0; i < 10; i += 1) {
    invoke(makeReq({ headers: { 'X-Panel-Token': WRONG_TOKEN }, ip }));
  }
  assert.equal(invoke(makeReq({ headers: { 'X-Panel-Token': WRONG_TOKEN }, ip })).res.statusCode, 429);
  _resetAuthRateLimit();
  const { res, nextCalls } = invoke(makeReq({ headers: { 'X-Panel-Token': TOKEN }, ip }));
  assert.equal(nextCalls, 1);
  assert.equal(res.statusCode, 200);
});

test('成功认证后清除该 IP 的失败记录', () => {
  const ip = '10.0.0.7';
  for (let i = 0; i < 9; i += 1) {
    assert.equal(invoke(makeReq({ headers: { 'X-Panel-Token': WRONG_TOKEN }, ip })).res.statusCode, 401);
  }
  assert.equal(invoke(makeReq({ headers: { 'X-Panel-Token': TOKEN }, ip })).nextCalls, 1);
  for (let i = 0; i < 9; i += 1) {
    assert.equal(invoke(makeReq({ headers: { 'X-Panel-Token': WRONG_TOKEN }, ip })).res.statusCode, 401);
  }
  // 若成功时未清除该 IP 记录，这里累计 18 次失败会被 429 拦截
  const afterSuccess = invoke(makeReq({ headers: { 'X-Panel-Token': TOKEN }, ip }));
  assert.equal(afterSuccess.nextCalls, 1);
  assert.equal(afterSuccess.res.statusCode, 200);
});

test('限速按 IP 隔离：某 IP 达上限不影响其他 IP', () => {
  const ipA = '10.0.1.1';
  for (let i = 0; i < 10; i += 1) {
    invoke(makeReq({ headers: { 'X-Panel-Token': WRONG_TOKEN }, ip: ipA }));
  }
  assert.equal(invoke(makeReq({ headers: { 'X-Panel-Token': WRONG_TOKEN }, ip: ipA })).res.statusCode, 429);
  const other = invoke(makeReq({ headers: { 'X-Panel-Token': TOKEN }, ip: '10.0.1.2' }));
  assert.equal(other.nextCalls, 1);
  assert.equal(other.res.statusCode, 200);
});

test('全局 60 秒失败达到 100 次后新 IP 错误口令返回 429；正确口令仍放行', () => {
  for (let i = 0; i < 100; i += 1) {
    const ip = `10.0.2.${i + 1}`;
    const { res } = invoke(makeReq({ headers: { 'X-Panel-Token': WRONG_TOKEN }, ip }));
    assert.equal(res.statusCode, 401, `第 ${i + 1} 次失败应为 401`);
  }
  // A5：全局失败阈值只限制无效凭据；正确口令先校验后限速，仍应放行
  const ok = invoke(makeReq({ headers: { 'X-Panel-Token': TOKEN }, ip: '10.0.2.250' }));
  assert.equal(ok.nextCalls, 1);
  assert.equal(ok.res.statusCode, 200);
  const { res, nextCalls } = invoke(makeReq({ headers: { 'X-Panel-Token': WRONG_TOKEN }, ip: '10.0.2.250' }));
  assert.equal(nextCalls, 0);
  assert.equal(res.statusCode, 429);
  assert.match(res.headers['retry-after'], /^[1-9]\d*$/);
});

test('未配置口令时不限速：口令为空直接放行（即使同 IP 已达失败上限）', () => {
  const ip = '10.0.3.1';
  for (let i = 0; i < 10; i += 1) {
    invoke(makeReq({ headers: { 'X-Panel-Token': WRONG_TOKEN }, ip }));
  }
  assert.equal(invoke(makeReq({ headers: { 'X-Panel-Token': WRONG_TOKEN }, ip })).res.statusCode, 429);
  writePanelToken('');
  const { res, nextCalls } = invoke(makeReq({ ip }));
  assert.equal(nextCalls, 1);
  assert.equal(res.statusCode, 200);
});

test('req.ip 缺失时回退 socket.remoteAddress 作为限速与日志 IP', () => {
  const req = makeReq({
    method: 'GET',
    path: '/api/limits',
    headers: { 'X-Panel-Token': WRONG_TOKEN },
    ip: '',
    remoteAddress: '10.0.4.9',
  });
  const { res, nextCalls } = invoke(req);
  assert.equal(nextCalls, 0);
  assert.equal(res.statusCode, 401);
  const audit = getServerLogs().find(
    (entry) =>
      entry.step === '访问口令' &&
      typeof entry.detail === 'string' &&
      entry.detail.includes('鉴权失败：IP 10.0.4.9，GET /api/limits'),
  );
  assert.ok(audit, '日志应使用 socket.remoteAddress 作为 IP');
});

test('认证失败写入审计日志且不泄露口令原文', () => {
  const ip = '10.0.0.6';
  const wrong = 'audit-wrong-token-9c1f';
  const { res } = invoke(
    makeReq({ method: 'POST', path: '/api/apps', headers: { 'X-Panel-Token': wrong }, ip }),
  );
  assert.equal(res.statusCode, 401);
  const logs = getServerLogs();
  const audit = logs.find(
    (entry) =>
      entry.step === '访问口令' &&
      typeof entry.detail === 'string' &&
      entry.detail.includes('鉴权失败') &&
      entry.detail.includes('IP ' + ip) &&
      entry.detail.includes('POST /api/apps'),
  );
  assert.ok(audit, '应存在包含“鉴权失败”和请求信息的审计日志');
  assert.equal(audit.status, 'warn');
  const logsJson = JSON.stringify(logs);
  assert.ok(!logsJson.includes(wrong), '日志不得包含错误口令原文');
  assert.ok(!logsJson.includes(TOKEN), '日志不得包含正确口令原文');
  assert.ok(!JSON.stringify(res.body).includes(wrong));
});

test('middleware/auth.js 使用常量时间比较且不含普通 === 口令比较', () => {
  assert.match(AUTH_SRC, /timingSafeEqual/);
  assert.doesNotMatch(AUTH_SRC, /provided\s*===\s*token/);
  assert.match(AUTH_SRC, /X-Panel-Token/);
  assert.doesNotMatch(AUTH_SRC, /req\.query\.token/);
});
