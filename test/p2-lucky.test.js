// P2 backend-10：Lucky 鉴权失效回退（fresh token）与模块级 token 缓存。
// 不触网：global.fetch 全量 mock；临时 LUCKY_ESA_CONFIG_PATH 隔离配置；不启动 HTTP 服务器。
const { test, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lucky-esa-p2-lucky-'));
process.env.LUCKY_ESA_CONFIG_PATH = path.join(tmpDir, 'config.json');

const lucky = require('../lib/lucky');

const realFetch = global.fetch;

after(() => {
  global.fetch = realFetch;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  lucky.clearLuckyTokenCache();
});

function makeConfig(overrides = {}) {
  return {
    lucky: {
      baseUrl: 'http://lucky.test:16601',
      pathPrefix: '',
      openToken: 'stale-open-token',
      account: 'admin',
      password: 'secret',
      ...overrides,
    },
    gateway: {},
    apps: [],
  };
}

// 记录每次 fetch 调用的 path / method / OpenToken 头；handler 返回 JSON payload
function mockFetch(handler) {
  const calls = [];
  global.fetch = async (url, options = {}) => {
    const u = new URL(String(url));
    const entry = {
      path: u.pathname,
      method: (options.method || 'GET').toUpperCase(),
      token: options.headers ? options.headers.OpenToken : undefined,
      body: options.body ? JSON.parse(options.body) : undefined,
    };
    calls.push(entry);
    const payload = await handler(entry);
    return { status: 200, text: async () => JSON.stringify(payload) };
  };
  return calls;
}

test('a) openToken 失效自动回退登录，fresh token 缓存后不再重复登录', async () => {
  let loginCalls = 0;
  const calls = mockFetch(({ path: apiPath, method, token }) => {
    if (apiPath === '/api/info') {
      if (token === 'stale-open-token') return { ret: -1, msg: 'logininvalid' };
      return { ret: 0 };
    }
    if (apiPath === '/api/login' && method === 'POST') {
      loginCalls += 1;
      return { ret: 0, token: 'fresh-token-111111' };
    }
    return { ret: 1, msg: `unexpected ${method} ${apiPath}` };
  });
  try {
    const cfg = makeConfig();
    const first = await lucky.luckyLogin(cfg);
    assert.equal(first.baseUrl, 'http://lucky.test:16601');
    assert.equal(first.token, 'fresh-token-111111');
    assert.equal(loginCalls, 1);
    assert.equal(cfg.lucky.openToken, 'fresh-token-111111');

    const second = await lucky.luckyLogin(cfg);
    assert.equal(second.baseUrl, 'http://lucky.test:16601');
    assert.equal(second.token, 'fresh-token-111111');
    assert.equal(loginCalls, 1, 'fresh token 命中缓存，不应再次调用 /api/login');
    const loginRequests = calls.filter((c) => c.path === '/api/login');
    assert.equal(loginRequests.length, 1, '整个流程只应登录一次');
    const lastInfo = calls.filter((c) => c.path === '/api/info').pop();
    assert.equal(lastInfo.token, 'fresh-token-111111', '第二次应直接用缓存 token 探活');
  } finally {
    global.fetch = realFetch;
  }
});

test('b) 缓存 token 失效时删除缓存并重新登录拿到新 token', async () => {
  let loginCalls = 0;
  let phase = 1;
  const calls = mockFetch(({ path: apiPath, method, token }) => {
    if (apiPath === '/api/info') {
      if (phase === 1) {
        return token === 'stale-open-token' ? { ret: -1, msg: 'logininvalid' } : { ret: 0 };
      }
      return { ret: -1, msg: 'logininvalid' };
    }
    if (apiPath === '/api/login' && method === 'POST') {
      loginCalls += 1;
      return { ret: 0, token: phase === 1 ? 'fresh-token-111111' : 'fresh-token-222222' };
    }
    return { ret: 1, msg: `unexpected ${method} ${apiPath}` };
  });
  try {
    const cfg = makeConfig();
    const first = await lucky.luckyLogin(cfg);
    assert.equal(first.token, 'fresh-token-111111');
    assert.equal(loginCalls, 1);

    phase = 2; // 所有 token 都失效，/api/login 第二次返回新 token
    const second = await lucky.luckyLogin(cfg);
    assert.equal(second.token, 'fresh-token-222222');
    assert.equal(loginCalls, 2);
    assert.equal(cfg.lucky.openToken, 'fresh-token-222222');
    assert.equal(calls.filter((c) => c.path === '/api/login').length, 2);
  } finally {
    global.fetch = realFetch;
  }
});

test('c) luckyRequest 对鉴权失效设置 LUCKY_AUTH_INVALID，其它错误保持原消息且无该 code', async () => {
  const calls = mockFetch(({ path: apiPath }) => {
    if (apiPath === '/api/logininvalid') return { ret: -1, msg: 'logininvalid' };
    if (apiPath === '/api/open-token-error') return { ret: -1, msg: 'OpenToken error: bad token' };
    if (apiPath === '/api/boom') return { ret: 1, msg: 'boom' };
    return { ret: 0 };
  });
  try {
    await assert.rejects(
      () => lucky.luckyRequest('http://lucky.test:16601', 't', 'GET', '/api/logininvalid'),
      (err) => {
        assert.equal(err.code, 'LUCKY_AUTH_INVALID');
        assert.equal(err.message, 'Lucky Token 无效或已失效');
        return true;
      },
    );
    await assert.rejects(
      () => lucky.luckyRequest('http://lucky.test:16601', 't', 'GET', '/api/open-token-error'),
      (err) => {
        assert.equal(err.code, 'LUCKY_AUTH_INVALID');
        assert.equal(err.message, 'Lucky 接口 /api/open-token-error 失败: OpenToken error: bad token');
        return true;
      },
    );
    await assert.rejects(
      () => lucky.luckyRequest('http://lucky.test:16601', 't', 'GET', '/api/boom'),
      (err) => {
        assert.equal(err.code, undefined);
        assert.equal(err.message, 'Lucky 接口 /api/boom 失败: boom');
        return true;
      },
    );
    assert.equal(calls.length, 3);
  } finally {
    global.fetch = realFetch;
  }
});

test('d) 无 openToken 且缓存为空时仍直接走 /api/login（legacy 行为）', async () => {
  let infoCalls = 0;
  let loginCalls = 0;
  mockFetch(({ path: apiPath, method }) => {
    if (apiPath === '/api/info') {
      infoCalls += 1;
      return { ret: 0 };
    }
    if (apiPath === '/api/login' && method === 'POST') {
      loginCalls += 1;
      return { ret: 0, token: 'fresh-token-111111' };
    }
    return { ret: 1, msg: 'unexpected' };
  });
  try {
    const cfg = makeConfig({ openToken: '' });
    const r = await lucky.luckyLogin(cfg);
    assert.equal(r.token, 'fresh-token-111111');
    assert.equal(infoCalls, 0, '无 openToken 时不应先探测 /api/info');
    assert.equal(loginCalls, 1);
    assert.equal(cfg.lucky.openToken, 'fresh-token-111111');
  } finally {
    global.fetch = realFetch;
  }
});

test('fresh token 缓存 10 分钟后过期，会重新走 /api/login', async () => {
  let loginCalls = 0;
  mockFetch(({ path: apiPath, method }) => {
    if (apiPath === '/api/info') return { ret: 0 };
    if (apiPath === '/api/login' && method === 'POST') {
      loginCalls += 1;
      return { ret: 0, token: `tok-${loginCalls}` };
    }
    return { ret: 0 };
  });
  const realNow = Date.now;
  try {
    const cfg = makeConfig({ openToken: '' });
    await lucky.luckyLogin(cfg);
    await lucky.luckyLogin(cfg);
    assert.equal(loginCalls, 1, '10 分钟内应命中缓存');

    const shift = 10 * 60 * 1000 + 1;
    Date.now = () => realNow() + shift;
    const cfg2 = makeConfig({ openToken: '' });
    const r = await lucky.luckyLogin(cfg2);
    assert.equal(loginCalls, 2, '缓存过期后应重新登录');
    assert.equal(r.token, 'tok-2');
  } finally {
    Date.now = realNow;
    global.fetch = realFetch;
  }
});

test('fresh token 缓存探活超时冒泡 ETIMEDOUT，不回退登录', async () => {
  let loginCalls = 0;
  let failInfo = false;
  global.fetch = async (url) => {
    const u = new URL(String(url));
    if (u.pathname === '/api/info') {
      if (failInfo) {
        const e = new Error('The operation timed out');
        e.name = 'TimeoutError';
        throw e;
      }
      return { status: 200, text: async () => JSON.stringify({ ret: 0 }) };
    }
    if (u.pathname === '/api/login') {
      loginCalls += 1;
      return { status: 200, text: async () => JSON.stringify({ ret: 0, token: 'tok-cache' }) };
    }
    return { status: 200, text: async () => JSON.stringify({ ret: 0 }) };
  };
  try {
    const cfg = makeConfig({ openToken: '' });
    await lucky.luckyLogin(cfg);
    assert.equal(loginCalls, 1);
    failInfo = true;
    await assert.rejects(
      () => lucky.luckyLogin(cfg),
      (err) => err.code === 'ETIMEDOUT' && err.status === 504,
    );
    assert.equal(loginCalls, 1, '缓存探活超时不得回退登录');
  } finally {
    global.fetch = realFetch;
  }
});

test('luckyLogin 探活遇到非鉴权错误时原样抛出，不回退登录', async () => {
  let loginCalls = 0;
  mockFetch(({ path: apiPath, method }) => {
    if (apiPath === '/api/info') return { ret: 1, msg: 'boom' };
    if (apiPath === '/api/login' && method === 'POST') {
      loginCalls += 1;
      return { ret: 0, token: 'should-not-happen' };
    }
    return { ret: 0 };
  });
  try {
    await assert.rejects(
      () => lucky.luckyLogin(makeConfig()),
      (err) => {
        assert.equal(err.message, 'Lucky 接口 /api/info 失败: boom');
        assert.equal(err.code, undefined);
        return true;
      },
    );
    assert.equal(loginCalls, 0);
  } finally {
    global.fetch = realFetch;
  }
});
