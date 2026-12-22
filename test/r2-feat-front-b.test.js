// R2 功能前端 B：G1 告警中心可操作化、F3 告警设置（维护窗口/重复提醒/升级）、
// F4 审计外送设置与发送测试、F7 通知渠道扩展与投递历史。
// 纯离线测试：复制 public/js 到临时目录按 ESM 加载，最小 DOM stub + fetch mock；
// 不启动服务、不触网、不读写仓库 data/。
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
const JS_DIR = path.join(PUBLIC, 'js');
const tmpRoots = [];

const AUDIT_SECRET_FIELD = 'hmacSecret';
const SMTP_PASSWORD_FIELD = 'password';
const MASK = '********';

after(() => {
  for (const dir of tmpRoots) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // 临时目录清理失败不影响结论
    }
  }
});

function readPublic(rel) {
  return fs.readFileSync(path.join(PUBLIC, rel), 'utf8').replace(/\r\n/g, '\n');
}

function copyJs(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `edgelink-r2ffb-${tag}-`));
  tmpRoots.push(dir);
  fs.cpSync(JS_DIR, dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
  return dir;
}

function jsonResponse(status, data) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => data,
    text: async () => JSON.stringify(data),
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function flush(n = 6) {
  for (let i = 0; i < n; i += 1) await tick();
}
async function waitFor(predicate, timeoutMs = 3000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor 超时');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

class TestCustomEvent {
  constructor(type, opts = {}) {
    this.type = type;
    this.detail = opts.detail;
    this.cancelable = opts.cancelable === true;
    this.defaultPrevented = false;
    this.bubbles = opts.bubbles === true;
  }
  preventDefault() {
    if (this.cancelable) this.defaultPrevented = true;
  }
  stopPropagation() {}
}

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
    setFromString(value) {
      set.clear();
      String(value || '')
        .split(/\s+/)
        .filter(Boolean)
        .forEach((n) => set.add(n));
    },
    toString: () => Array.from(set).join(' '),
  };
}

function makeElement(tag = 'div', id = '') {
  const listeners = new Map();
  const classList = makeClassList();
  const attrs = {};
  let textContentValue = '';
  let innerHTMLValue = '';
  const el = {
    nodeType: 1,
    tagName: String(tag).toUpperCase(),
    id,
    value: '',
    checked: false,
    indeterminate: false,
    hidden: false,
    disabled: false,
    title: '',
    placeholder: '',
    type: '',
    dataset: {},
    style: {},
    children: [],
    parentElement: null,
    listeners,
    classList,
    attrs,
    scrollCalls: [],
    _querySelector: null,
    _querySelectorAll: null,
    _reset: null,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      listeners.set(type, (listeners.get(type) || []).filter((f) => f !== fn));
    },
    dispatchEvent(event = {}) {
      const ev = { target: el, currentTarget: el, preventDefault() {}, stopPropagation() {}, ...event };
      if (ev.type === 'click' && typeof el.onclick === 'function') el.onclick(ev);
      for (const fn of [...(listeners.get(ev.type) || [])]) fn(ev);
      return true;
    },
    dispatch(type, event = {}) {
      for (const fn of [...(listeners.get(type) || [])]) fn({ type, target: el, currentTarget: el, ...event });
    },
    click() {
      el.dispatchEvent({ type: 'click' });
    },
    appendChild(child) {
      if (child && typeof child === 'object') child.parentElement = el;
      el.children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = el.children.indexOf(child);
      if (idx >= 0) el.children.splice(idx, 1);
      if (child && typeof child === 'object') child.parentElement = null;
      return child;
    },
    remove() {
      if (el.parentElement) el.parentElement.removeChild(el);
    },
    setAttribute(key, value) {
      attrs[key] = String(value);
    },
    getAttribute(key) {
      return Object.prototype.hasOwnProperty.call(attrs, key) ? attrs[key] : null;
    },
    removeAttribute(key) {
      delete attrs[key];
    },
    focus() {},
    select() {},
    reset() {
      if (typeof el._reset === 'function') el._reset();
    },
    scrollIntoView(opts) {
      el.scrollCalls.push(opts);
    },
    closest(selector) {
      const s = String(selector || '').trim();
      if (s.startsWith('[') && s.endsWith(']')) {
        const attr = s.slice(1, -1);
        if (Object.prototype.hasOwnProperty.call(el.attrs, attr)) return el;
        if (attr.startsWith('data-')) {
          const camel = attr
            .slice(5)
            .replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          if (Object.prototype.hasOwnProperty.call(el.dataset, camel)) return el;
        }
      }
      if (s.startsWith('.')) {
        const cls = s.slice(1);
        if (classList.contains(cls)) return el;
      }
      return null;
    },
    querySelector(selector) {
      if (typeof el._querySelector === 'function') return el._querySelector(selector);
      return null;
    },
    querySelectorAll(selector) {
      if (typeof el._querySelectorAll === 'function') return el._querySelectorAll(selector);
      return [];
    },
    scrollTop: 0,
    scrollHeight: 0,
    offsetHeight: 0,
  };
  Object.defineProperty(el, 'className', {
    enumerable: true,
    get: () => classList.toString(),
    set: (v) => classList.setFromString(v),
  });
  Object.defineProperty(el, 'textContent', {
    enumerable: true,
    get: () => (el.children.length ? el.children.map((c) => c.textContent ?? '').join('') : textContentValue),
    set: (v) => {
      textContentValue = String(v ?? '');
      el.children = [];
    },
  });
  Object.defineProperty(el, 'innerHTML', {
    enumerable: true,
    get: () =>
      el.children.length
        ? el.children
            .map((c) => (typeof c.innerHTML === 'string' && c.innerHTML ? c.innerHTML : c.textContent ?? ''))
            .join('')
        : innerHTMLValue,
    set: (v) => {
      innerHTMLValue = String(v ?? '');
      el.children = [];
    },
  });
  Object.defineProperty(el, 'firstElementChild', {
    enumerable: true,
    get: () => el.children[0] || null,
  });
  return el;
}

function createDomHarness() {
  const elements = new Map();
  const created = [];
  const docListeners = new Map();
  const winListeners = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeElement('div', id));
    return elements.get(id);
  };
  const ensure = (id) => getEl(id);
  const body = makeElement('body', 'body');
  const documentStub = {
    readyState: 'complete',
    hidden: false,
    documentElement: makeElement('html', 'html'),
    body,
    _querySelector: null,
    _querySelectorAll: null,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      docListeners.set(type, (docListeners.get(type) || []).filter((f) => f !== fn));
    },
    dispatchEvent(event) {
      const ev = event || {};
      if (typeof ev.preventDefault !== 'function') {
        ev.preventDefault = () => {
          ev.defaultPrevented = true;
        };
      }
      if (typeof ev.stopPropagation !== 'function') ev.stopPropagation = () => {};
      ev.target = ev.target || documentStub;
      for (const fn of [...(docListeners.get(ev.type) || [])]) fn(ev);
      return true;
    },
    getElementById: (id) => getEl(id),
    querySelector(selector) {
      if (typeof documentStub._querySelector === 'function') return documentStub._querySelector(selector);
      return null;
    },
    querySelectorAll(selector) {
      if (typeof documentStub._querySelectorAll === 'function') return documentStub._querySelectorAll(selector);
      return [];
    },
    createElement(tag) {
      const el = makeElement(tag);
      created.push(el);
      return el;
    },
    createTextNode(text) {
      return { nodeType: 3, textContent: String(text ?? ''), parentNode: null, remove() {} };
    },
    execCommand: () => true,
  };
  const locationStub = {
    hash: '',
    href: 'http://localhost/',
    pathname: '/',
    origin: 'http://localhost',
    reload() {},
  };
  const windowStub = {
    lucide: { createIcons() {} },
    document: documentStub,
    location: locationStub,
    isSecureContext: false,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      winListeners.set(type, (winListeners.get(type) || []).filter((f) => f !== fn));
    },
    dispatchEvent(event) {
      const ev = event || {};
      if (!ev.target) ev.target = windowStub;
      for (const fn of [...(winListeners.get(ev.type) || [])]) fn(ev);
      return ev.defaultPrevented !== true;
    },
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    scrollTo() {},
    open() {},
    confirm: () => true,
    prompt: () => null,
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
  const restorers = [];
  const stubGlobal = (name, value) => {
    const prev = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    restorers.push(() => {
      if (prev) Object.defineProperty(globalThis, name, prev);
      else delete globalThis[name];
    });
  };
  stubGlobal('CustomEvent', TestCustomEvent);
  stubGlobal('window', windowStub);
  stubGlobal('document', documentStub);
  stubGlobal('sessionStorage', storage());
  stubGlobal('localStorage', storage());
  stubGlobal('location', locationStub);
  stubGlobal('navigator', { clipboard: { writeText: async () => {} } });
  stubGlobal('requestAnimationFrame', (fn) => {
    if (typeof fn === 'function') fn();
    return 0;
  });
  stubGlobal('cancelAnimationFrame', () => {});
  return {
    document: documentStub,
    window: windowStub,
    location: locationStub,
    created,
    getElement: getEl,
    ensure,
    winListeners,
    docListeners,
    restore() {
      for (const restore of restorers.reverse()) restore();
    },
  };
}

function sampleConfig(overrides = {}) {
  const base = {
    lucky: {
      baseUrl: 'http://127.0.0.1:16601',
      pathPrefix: '',
      openToken: 'tok',
      account: '',
      password: '',
      basicAuth: { enabled: false, users: [] },
      ddnsTasks: { ipv6: 'T_IPV6', esa: 'T_ESA', other: '' },
    },
    esa: {
      accessKeyId: 'ak',
      accessKeySecret: 'sk',
      siteName: 'example.test',
      siteId: '123',
      rootDomain: 'example.test',
    },
    gateway: {
      listenIp: '::',
      listenPort: 8443,
      originScheme: 'http',
      originHttpPort: 8000,
      enableTls: false,
      originVerify: false,
      originReadTimeout: 30,
    },
    panel: { token: '', theme: 'brutal-sun', tokens: [] },
    notifications: { enabled: false, cooldownSec: 300, allowPrivateTargets: false, channels: [] },
    certs: { warnDays: 30, criticalDays: 7 },
    alerts: { enabled: true, failThreshold: 2 },
    scheduler: {
      enabled: true,
      healthIntervalSec: 120,
      auditIntervalSec: 900,
      certIntervalSec: 86400,
      autoHeal: false,
      autoHealCooldownSec: 600,
      maxHealPerRun: 3,
    },
    apps: [],
    features: { luckyLocationPath: false },
  };
  return { ...base, ...overrides };
}

function makeWindowRowStub({ id, label, start, end, kinds = [], notifyCritical = false, enabled = true }) {
  const fields = {
    '.alert-mw-label': { value: label },
    '.alert-mw-start': { value: start },
    '.alert-mw-end': { value: end },
    '.alert-mw-notify-critical': { checked: notifyCritical },
    '.alert-mw-enabled': { checked: enabled },
  };
  const kindBoxes = kinds.map((k) => ({ value: k.value, checked: k.checked === true }));
  return {
    dataset: { mwId: id },
    getAttribute: (name) => (name === 'data-mw-id' ? id : null),
    querySelector: (sel) => fields[sel] || null,
    querySelectorAll: (sel) => (String(sel).includes('alert-mw-kind') ? kindBoxes : []),
  };
}

// ============================================================
// G1：告警中心渲染、映射、筛选、全部确认与事件解耦
// ============================================================

test('G1 alerts.js：app_failure/cert_expiry 操作按钮、应用名映射、时间与静默标记、全部转义', async () => {
  const env = createDomHarness();
  const realFetch = globalThis.fetch;
  const calls = [];
  try {
    const dir = copyJs('g1-render');
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const alertsNs = await import(pathToFileURL(path.join(dir, 'alerts.js')).href);
    stateNs.state.config = {
      apps: [
        { id: 'app-a', name: '博客<主站>', prefix: 'blog' },
        { id: 'app-b', name: 'Git 服务', prefix: 'git' },
      ],
    };
    const payload = {
      ok: true,
      active: 3,
      alerts: [
        {
          id: 'al-app1',
          kind: 'app_failure',
          target: 'app-a',
          level: 'critical',
          status: 'active',
          title: '应用不可用 <img src=x onerror=alert(1)>',
          message: '连接失败 <script>alert(1)</script>',
          firstSeen: '2026-06-01T01:02:03.000Z',
          lastSeen: '2026-06-01T04:05:06.000Z',
          ackedAt: null,
          resolvedAt: null,
          silenced: true,
        },
        {
          id: 'al-app2',
          kind: 'app_failure',
          target: 'app-b',
          level: 'warn',
          status: 'active',
          title: '应用不可用 2',
          message: 'pending',
          firstSeen: '2026-06-01T02:00:00.000Z',
          lastSeen: '2026-06-01T02:00:00.000Z',
          ackedAt: '2026-06-01T05:06:07.000Z',
          resolvedAt: null,
        },
        {
          id: 'al-cert',
          kind: 'cert_expiry',
          target: 'esa-cdn:*.cdn.example.test',
          level: 'warn',
          status: 'active',
          title: '证书临期 <b>x</b>',
          message: '剩余 5 天',
          firstSeen: '2026-06-01T03:00:00.000Z',
          lastSeen: '2026-06-01T03:30:00.000Z',
          ackedAt: null,
          resolvedAt: null,
        },
      ],
    };
    globalThis.fetch = async (url, opts = {}) => {
      calls.push({ url: String(url), method: (opts.method || 'GET').toUpperCase() });
      if (String(url).includes('/api/alerts')) return jsonResponse(200, payload);
      return jsonResponse(200, { ok: true });
    };

    const listEl = env.ensure('alerts-list');
    const bell = env.ensure('alert-bell-count');
    const ackAll = env.ensure('alerts-ack-all');
    await alertsNs.refreshAlerts();

    assert.equal(calls[0].url, '/api/alerts?status=all');
    assert.equal(bell.textContent, '3');
    assert.equal(bell.hidden, false);
    const html = listEl.innerHTML;

    // app_failure：查看应用 + 诊断按钮，应用名来自 state.config.apps
    assert.match(html, /data-open-app="app-a"/);
    assert.match(html, /data-diagnose-alert-app="app-a"/);
    assert.match(html, /data-open-app="app-b"/);
    assert.ok(html.includes('博客&lt;主站&gt;'), '应用名应来自配置并转义');
    assert.ok(html.includes('Git 服务'));

    // cert_expiry：查看证书按钮
    assert.match(html, /data-open-certs/);

    // 时间与静默标记
    assert.ok(html.includes('首次'));
    assert.ok(html.includes('最近'));
    assert.ok(html.includes('已确认'));
    assert.ok(html.includes('静默'));
    assert.match(html, /alert-silenced/);
    assert.ok(html.includes('2026-06-01T05:06:07.000Z'), 'ackedAt 时间应可用完整值查看');

    // 转义
    assert.ok(!html.includes('<img src=x'), '标题中的标签必须转义');
    assert.ok(!html.includes('<script>'), '消息中的脚本必须转义');
    assert.ok(!html.includes('<b>x</b>'), '标题中的 b 标签必须转义');
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));

    // 有 active 未确认告警时「全部确认」可用
    assert.equal(ackAll.disabled, false);

    // 切换到 resolved 且无活跃告警：URL 带 status，按钮禁用，筛选态同步
    globalThis.fetch = async (url) => {
      calls.push({ url: String(url), method: 'GET' });
      return jsonResponse(200, { ok: true, alerts: [], active: 0 });
    };
    await alertsNs.refreshAlerts('resolved');
    assert.equal(calls[calls.length - 1].url, '/api/alerts?status=resolved');
    assert.equal(ackAll.disabled, true, '无 active 未确认告警时全部确认应禁用');
    assert.ok(env.ensure('alerts-filter-resolved').classList.contains('active'));
    assert.ok(!env.ensure('alerts-filter-all').classList.contains('active'));
    assert.ok(listEl.innerHTML.includes('暂无告警'));
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

test('G1 alerts.js：分段筛选点击触发 status 查询，全部确认防重复、刷新与失败提示', async () => {
  const env = createDomHarness();
  const realFetch = globalThis.fetch;
  try {
    const dir = copyJs('g1-actions');
    const alertsNs = await import(pathToFileURL(path.join(dir, 'alerts.js')).href);
    alertsNs.initAlertsUI();

    const calls = [];
    let postDeferred = null;
    let postMode = 'ok';
    let currentPayload = {
      ok: true,
      active: 1,
      alerts: [
        {
          id: 'al-1',
          kind: 'app_failure',
          target: 'app-a',
          level: 'critical',
          status: 'active',
          title: '应用不可用',
          message: 'down',
          firstSeen: '2026-06-01T00:00:00.000Z',
          lastSeen: '2026-06-01T00:00:00.000Z',
          ackedAt: null,
        },
      ],
    };
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = (opts.method || 'GET').toUpperCase();
      calls.push({ url: u, method });
      if (u.includes('/api/alerts/ack-all') && method === 'POST') {
        if (postMode === 'fail') {
          return jsonResponse(500, { ok: false, error: 'ack failed <x>' });
        }
        if (postDeferred) {
          const deferred = postDeferred;
          postDeferred = null;
          await deferred.promise;
        }
        return jsonResponse(200, { ok: true, acked: 1 });
      }
      if (u.includes('/api/alerts')) return jsonResponse(200, currentPayload);
      return jsonResponse(200, { ok: true });
    };

    await alertsNs.refreshAlerts();
    const ackAll = env.ensure('alerts-ack-all');
    const listEl = env.ensure('alerts-list');
    const filterEl = env.ensure('alerts-filter');
    assert.equal(ackAll.disabled, false);

    // 分段筛选：点击「活跃」请求 ?status=active 并更新激活态
    const activeBtn = {
      dataset: { alertStatus: 'active' },
      closest: (sel) => (String(sel).includes('data-alert-status') ? activeBtn : null),
    };
    const filterHandler = (filterEl.listeners.get('click') || [])[0];
    assert.equal(typeof filterHandler, 'function', '应绑定筛选委托 click');
    await filterHandler({ target: activeBtn });
    assert.ok(calls.some((c) => c.url === '/api/alerts?status=active'), '应请求 status=active');
    assert.ok(env.ensure('alerts-filter-active').classList.contains('active'));
    assert.ok(!env.ensure('alerts-filter-all').classList.contains('active'));

    // 全部确认：防重复点击，请求期间禁用，成功后刷新列表
    const ackHandler = (ackAll.listeners.get('click') || [])[0];
    assert.equal(typeof ackHandler, 'function', '应绑定全部确认 click');
    let resolvePost;
    postDeferred = { promise: new Promise((resolve) => { resolvePost = resolve; }) };
    currentPayload = { ok: true, active: 1, alerts: currentPayload.alerts };
    const pending1 = ackHandler({ target: ackAll });
    const pending2 = ackHandler({ target: ackAll });
    await flush();
    assert.equal(calls.filter((c) => c.url.includes('/api/alerts/ack-all')).length, 1, '进行中不得重复提交');
    assert.equal(ackAll.disabled, true, '请求进行中应禁用全部确认');
    // 响应后刷新列表：变为无告警
    currentPayload = { ok: true, active: 0, alerts: [] };
    resolvePost();
    await pending1;
    await pending2;
    await flush();
    assert.ok(calls.some((c) => c.url === '/api/alerts/ack-all' && c.method === 'POST'));
    assert.ok(listEl.innerHTML.includes('暂无告警'), '确认后应刷新列表');
    assert.equal(ackAll.disabled, true, '确认完成后无活跃告警仍禁用');
    assert.match(env.ensure('toast-stack').innerHTML, /已确认|确认/);

    // 无 active 未确认告警时点击：不发请求并提示
    const postCountBefore = calls.filter((c) => c.url.includes('/api/alerts/ack-all')).length;
    await ackHandler({ target: ackAll });
    assert.equal(
      calls.filter((c) => c.url.includes('/api/alerts/ack-all')).length,
      postCountBefore,
      '禁用态点击不应提交',
    );
    assert.match(env.ensure('toast-stack').innerHTML, /没有需要确认|无.*告警/);

    // 失败路径：显示错误并恢复可用
    currentPayload = {
      ok: true,
      active: 1,
      alerts: [
        {
          id: 'al-2',
          kind: 'app_failure',
          target: 'app-a',
          level: 'critical',
          status: 'active',
          title: '应用不可用',
          message: 'down',
          firstSeen: '2026-06-01T00:00:00.000Z',
          lastSeen: '2026-06-01T00:00:00.000Z',
          ackedAt: null,
        },
      ],
    };
    await alertsNs.refreshAlerts('active');
    postMode = 'fail';
    const postCountBeforeFail = calls.filter((c) => c.url.includes('/api/alerts/ack-all')).length;
    await ackHandler({ target: ackAll });
    assert.equal(
      calls.filter((c) => c.url.includes('/api/alerts/ack-all')).length,
      postCountBeforeFail + 1,
    );
    assert.equal(ackAll.disabled, false, '失败后应恢复按钮可用');
    const toastHtml = env.ensure('toast-stack').innerHTML;
    assert.match(toastHtml, /全部确认失败/);
    assert.ok(toastHtml.includes('ack failed &lt;x&gt;'), '错误文本应转义');
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

test('G1 alerts.js：查看应用/诊断/查看证书通过自定义事件解耦，证书无监听时兜底滚动到概览证书区', async () => {
  const env = createDomHarness();
  const realFetch = globalThis.fetch;
  try {
    const dir = copyJs('g1-events');
    const alertsNs = await import(pathToFileURL(path.join(dir, 'alerts.js')).href);
    alertsNs.initAlertsUI();
    const modal = env.ensure('alerts-modal');
    modal.hidden = false;
    const listEl = env.ensure('alerts-list');
    const clickHandler = (listEl.listeners.get('click') || [])[0];
    assert.equal(typeof clickHandler, 'function');

    const events = [];
    env.window.addEventListener('edgelink:open-app', (ev) => events.push({ type: ev.type, detail: ev.detail }));
    env.window.addEventListener('edgelink:diagnose-app', (ev) => events.push({ type: ev.type, detail: ev.detail }));
    env.window.addEventListener('edgelink:open-certs', (ev) => {
      events.push({ type: ev.type, detail: ev.detail || {} });
    });

    // 查看应用：关闭弹窗、切到应用页、派发 open-app
    const openBtn = {
      dataset: { openApp: 'app-a' },
      closest: (sel) => (String(sel).includes('data-open-app') ? openBtn : null),
    };
    await clickHandler({ target: openBtn });
    assert.equal(modal.hidden, true, '查看应用应关闭告警弹窗');
    assert.equal(env.location.hash, '#/apps', '应切到应用页');
    assert.ok(events.some((e) => e.type === 'edgelink:open-app' && e.detail.appId === 'app-a'));

    // 诊断：关闭弹窗、切到应用页、派发 diagnose-app
    modal.hidden = false;
    env.location.hash = '';
    const diagBtn = {
      dataset: { diagnoseAlertApp: 'app-b' },
      closest: (sel) => (String(sel).includes('data-diagnose-alert-app') ? diagBtn : null),
    };
    await clickHandler({ target: diagBtn });
    assert.equal(modal.hidden, true);
    assert.equal(env.location.hash, '#/apps');
    assert.ok(events.some((e) => e.type === 'edgelink:diagnose-app' && e.detail.appId === 'app-b'));

    // 查看证书：无监听器处理时兜底切到概览并滚动到证书指标区
    modal.hidden = false;
    env.location.hash = '#/logs';
    const certEl = env.ensure('health-metric-cert');
    const certBtn = {
      dataset: { openCerts: '1' },
      closest: (sel) => (String(sel).includes('data-open-certs') ? certBtn : null),
    };
    await clickHandler({ target: certBtn });
    assert.equal(modal.hidden, true);
    assert.equal(env.location.hash, '#/overview');
    assert.equal(certEl.scrollCalls.length, 1, '无证书面板时应滚动到概览证书区');
    assert.ok(events.some((e) => e.type === 'edgelink:open-certs'));

    // 有监听器标记 handled=true：不再走兜底
    modal.hidden = false;
    env.location.hash = '#/settings';
    env.window.addEventListener('edgelink:open-certs', (ev) => {
      if (ev.detail) ev.detail.handled = true;
    });
    await clickHandler({ target: certBtn });
    assert.equal(env.location.hash, '#/settings', '已被处理时不应兜底跳转');
    assert.equal(certEl.scrollCalls.length, 1, '已被处理时不应兜底滚动');

    // main.js 监听并复用既有抽屉/诊断函数
    const mainSrc = readPublic('js/main.js');
    assert.match(mainSrc, /window\.addEventListener\(\s*['"]edgelink:open-app['"]/);
    assert.match(mainSrc, /window\.addEventListener\(\s*['"]edgelink:diagnose-app['"]/);
    assert.match(mainSrc, /openAppDetailModal\(/);
    assert.match(mainSrc, /runAppDiagnose\(/);
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

// ============================================================
// F3：告警设置（重复提醒 / 升级 / 维护窗口）
// ============================================================

test('F3 settings.js：index.html 告警设置控件、datetime-local 与 ISO 双向转换', async () => {
  const html = readPublic('index.html');
  for (const id of [
    'alerts-renotify-min',
    'alerts-max-reminders',
    'alerts-escalate-after-min',
    'alert-maintenance-windows',
    'alert-maintenance-add',
    'alerts-settings-save',
    'alerts-settings-status',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html 应包含 #${id}`);
  }
  assert.match(html, /维护窗口/);
  assert.match(html, /重复提醒/);
  assert.match(html, /升级/);

  const env = createDomHarness();
  try {
    const dir = copyJs('f3-convert');
    const settingsNs = await import(pathToFileURL(path.join(dir, 'settings.js')).href);
    assert.equal(typeof settingsNs.initAlertSettingsUI, 'function');
    assert.equal(typeof settingsNs.saveAlertSettings, 'function');
    assert.equal(typeof settingsNs.loadAlertSettings, 'function');
    assert.equal(typeof settingsNs.isoToDatetimeLocal, 'function');
    assert.equal(typeof settingsNs.datetimeLocalToIso, 'function');

    const local = '2026-06-01T09:30';
    const iso = new Date(local).toISOString();
    assert.equal(settingsNs.datetimeLocalToIso(local), iso, 'datetime-local 应按本地时间转为 ISO');
    assert.equal(settingsNs.isoToDatetimeLocal(iso), local, 'ISO 应转为本地 datetime-local');
    assert.equal(settingsNs.datetimeLocalToIso(''), '');
    assert.equal(settingsNs.isoToDatetimeLocal(''), '');
    assert.equal(settingsNs.datetimeLocalToIso('not-a-time'), '');
    assert.equal(settingsNs.isoToDatetimeLocal('not-a-time'), '');

    const settingsSrc = readPublic('js/settings.js');
    assert.match(settingsSrc, /type="datetime-local"/);
    assert.match(settingsSrc, /\/api\/alerts\/settings|api\.(fetch|save)AlertSettings/);
  } finally {
    env.restore();
  }
});

test('F3 settings.js：加载回填维护窗口、增删行、保存走 PUT 且成功/失败有可见反馈', async () => {
  const env = createDomHarness();
  const realFetch = globalThis.fetch;
  try {
    const dir = copyJs('f3-settings');
    const settingsNs = await import(pathToFileURL(path.join(dir, 'settings.js')).href);
    const calls = [];
    let putDeferred = null;
    let putMode = 'ok';
    const serverWindow = {
      id: 'mw-1',
      label: '夜间维护',
      start: new Date('2026-06-01T10:00').toISOString(),
      end: new Date('2026-06-01T12:00').toISOString(),
      kinds: ['app_failure'],
      appIds: ['app-a'],
      notifyCritical: true,
      enabled: true,
    };
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = (opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      calls.push({ url: u, method, body });
      if (method === 'GET' && u.includes('/api/alerts/settings')) {
        return jsonResponse(200, {
          ok: true,
          settings: {
            renotifyMin: 15,
            maxReminders: 4,
            escalateAfterMin: 45,
            maintenanceWindows: [serverWindow],
          },
        });
      }
      if (method === 'PUT' && u.includes('/api/alerts/settings')) {
        if (putMode === 'fail') return jsonResponse(500, { ok: false, error: 'invalid window <x>' });
        if (putDeferred) {
          const d = putDeferred;
          putDeferred = null;
          await d.promise;
        }
        return jsonResponse(200, { ok: true, settings: body });
      }
      return jsonResponse(200, { ok: true });
    };

    settingsNs.initAlertSettingsUI();
    await waitFor(() => env.ensure('alerts-renotify-min').value === '15');
    assert.ok(calls.some((c) => c.method === 'GET' && c.url === '/api/alerts/settings'));
    assert.equal(env.ensure('alerts-renotify-min').value, '15');
    assert.equal(env.ensure('alerts-max-reminders').value, '4');
    assert.equal(env.ensure('alerts-escalate-after-min').value, '45');

    const container = env.ensure('alert-maintenance-windows');
    assert.ok(container.innerHTML.includes('夜间维护'));
    assert.ok(container.innerHTML.includes(settingsNs.isoToDatetimeLocal(serverWindow.start)));
    assert.ok(container.innerHTML.includes(settingsNs.isoToDatetimeLocal(serverWindow.end)));
    assert.match(container.innerHTML, /value="app_failure"[^>]*checked|checked[^>]*value="app_failure"/);
    assert.match(container.innerHTML, /data-remove-mw="mw-1"/);

    // 添加一行：保留已有模型并追加空行
    const addBtn = env.ensure('alert-maintenance-add');
    const addHandler = (addBtn.listeners.get('click') || [])[0];
    assert.equal(typeof addHandler, 'function', '应绑定添加维护窗口按钮');
    addHandler({ target: addBtn });
    assert.equal((container.innerHTML.match(/class="alert-mw-row"/g) || []).length, 2, '添加后应有两行');

    // 删除 mw-1：剩余新行
    const removeBtn = {
      dataset: { removeMw: 'mw-1' },
      closest: (sel) => (String(sel).includes('data-remove-mw') ? removeBtn : null),
    };
    const containerClick = (container.listeners.get('click') || [])[0];
    assert.equal(typeof containerClick, 'function', '应绑定删除维护窗口委托');
    containerClick({ target: removeBtn });
    assert.ok(!container.innerHTML.includes('夜间维护'), '删除后不再包含被删窗口');
    assert.equal((container.innerHTML.match(/class="alert-mw-row"/g) || []).length, 1);

    // 通过 DOM 行收集修改后的值并保存（PUT）
    const editedStart = '2026-06-02T08:15';
    const editedEnd = '2026-06-02T09:45';
    const rowStub = makeWindowRowStub({
      id: 'mw-1',
      label: '升级演练',
      start: editedStart,
      end: editedEnd,
      kinds: [
        { value: 'app_failure', checked: false },
        { value: 'cert_expiry', checked: true },
      ],
      notifyCritical: false,
      enabled: false,
    });
    container._querySelectorAll = (sel) => (String(sel).includes('.alert-mw-row') ? [rowStub] : []);
    env.ensure('alerts-renotify-min').value = '20';
    env.ensure('alerts-max-reminders').value = '2';
    env.ensure('alerts-escalate-after-min').value = '90';

    const saveBtn = env.ensure('alerts-settings-save');
    const saveHandler = (saveBtn.listeners.get('click') || [])[0];
    assert.equal(typeof saveHandler, 'function', '应绑定保存告警设置按钮');
    let resolvePut;
    putDeferred = { promise: new Promise((resolve) => { resolvePut = resolve; }) };
    const savePromise = saveHandler({ target: saveBtn });
    await flush();
    assert.equal(saveBtn.disabled, true, '保存进行中应禁用按钮');
    resolvePut();
    await savePromise;
    await flush();
    assert.equal(saveBtn.disabled, false, '保存完成后恢复按钮');
    const putCall = calls.find((c) => c.method === 'PUT' && c.url === '/api/alerts/settings');
    assert.ok(putCall, '应调用 PUT /api/alerts/settings');
    assert.equal(putCall.body.renotifyMin, 20);
    assert.equal(putCall.body.maxReminders, 2);
    assert.equal(putCall.body.escalateAfterMin, 90);
    assert.equal(putCall.body.maintenanceWindows.length, 1);
    const savedWindow = putCall.body.maintenanceWindows[0];
    assert.equal(savedWindow.id, 'mw-1');
    assert.equal(savedWindow.label, '升级演练');
    assert.equal(savedWindow.start, new Date(editedStart).toISOString());
    assert.equal(savedWindow.end, new Date(editedEnd).toISOString());
    assert.deepEqual(savedWindow.kinds, ['cert_expiry']);
    assert.deepEqual(savedWindow.appIds, ['app-a'], '未在表单展示的 appIds 应原样保留');
    assert.equal(savedWindow.notifyCritical, false);
    assert.equal(savedWindow.enabled, false);

    const status = env.ensure('alerts-settings-status');
    assert.match(status.textContent, /已保存/);
    assert.match(env.ensure('toast-stack').innerHTML, /告警设置已保存|已保存/);

    // 保存失败：可见错误反馈且按钮恢复
    putMode = 'fail';
    await saveHandler({ target: saveBtn });
    assert.match(status.textContent, /保存失败/);
    assert.ok(status.textContent.includes('invalid window <x>'));
    assert.equal(saveBtn.disabled, false);
    assert.ok(env.ensure('toast-stack').innerHTML.includes('invalid window &lt;x&gt;'), '失败提示应转义');
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

// ============================================================
// F4：审计外送设置、gatherConfig 收集、掩码回填与发送测试
// ============================================================

test('F4 state/settings：审计区块节点、gatherConfig 收集 audit、fill 回填 MASK、保存后回填掩码', async () => {
  const html = readPublic('index.html');
  for (const id of [
    'audit-card',
    'audit-enabled',
    'audit-allow-private',
    'audit-sink-type',
    'audit-sink-url',
    'audit-sink-host',
    'audit-sink-port',
    'audit-sink-protocol',
    'audit-sink-secret',
    'audit-test',
    'audit-test-result',
    'audit-failures',
    'audit-failures-refresh',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html 应包含 #${id}`);
  }
  assert.match(html, /审计外送/);
  assert.match(html, /<option value="webhook">/);
  assert.match(html, /<option value="syslog">/);
  assert.match(html, /<option value="udp">/);
  assert.match(html, /<option value="tcp">/);

  const stateSrc = readPublic('js/state.js');
  const gatherBlock = stateSrc.match(/export\s+function\s+gatherConfig\s*\(\s*\)\s*\{[\s\S]*?\n\}/);
  assert.ok(gatherBlock, '应找到 gatherConfig');
  assert.match(gatherBlock[0], /\baudit\s*:/, 'gatherConfig 应包含 audit 字段');
  assert.match(stateSrc, /audit-sink-/);
  assert.match(stateSrc, new RegExp(AUDIT_SECRET_FIELD.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  const env = createDomHarness();
  const realFetch = globalThis.fetch;
  try {
    const dir = copyJs('f4-state');
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const cfg = sampleConfig({
      audit: {
        enabled: true,
        allowPrivateTargets: true,
        sink: {
          type: 'syslog',
          url: 'https://hook.example/audit',
          [AUDIT_SECRET_FIELD]: MASK,
          host: 'log.example.test',
          port: 5514,
          protocol: 'tcp',
        },
      },
    });
    stateNs.state.config = cfg;
    stateNs.fillFormFromConfig(cfg);

    assert.equal(env.ensure('audit-enabled').checked, true);
    assert.equal(env.ensure('audit-allow-private').checked, true);
    assert.equal(env.ensure('audit-sink-type').value, 'syslog');
    assert.equal(env.ensure('audit-sink-url').value, 'https://hook.example/audit');
    assert.equal(env.ensure('audit-sink-host').value, 'log.example.test');
    assert.equal(String(env.ensure('audit-sink-port').value), '5514');
    assert.equal(env.ensure('audit-sink-protocol').value, 'tcp');
    assert.equal(env.ensure('audit-sink-secret').value, MASK, '掩码应回填到密钥输入框');
    assert.equal(env.ensure('audit-sink-syslog-fields').hidden, false);
    assert.equal(env.ensure('audit-sink-webhook-fields').hidden, true);

    // 修改表单后 gatherConfig 收集 audit
    env.ensure('audit-enabled').checked = false;
    env.ensure('audit-allow-private').checked = false;
    env.ensure('audit-sink-type').value = 'webhook';
    env.ensure('audit-sink-url').value = 'https://new.example/audit';
    env.ensure('audit-sink-secret').value = 'plain-secret';
    env.ensure('audit-sink-host').value = 'log2.example.test';
    env.ensure('audit-sink-port').value = '5515';
    env.ensure('audit-sink-protocol').value = 'udp';
    const gathered = stateNs.gatherConfig();
    assert.equal(gathered.audit.enabled, false);
    assert.equal(gathered.audit.allowPrivateTargets, false);
    assert.equal(gathered.audit.sink.type, 'webhook');
    assert.equal(gathered.audit.sink.url, 'https://new.example/audit');
    assert.equal(gathered.audit.sink.host, 'log2.example.test');
    assert.equal(gathered.audit.sink.port, 5515);
    assert.equal(gathered.audit.sink.protocol, 'udp');
    assert.equal(gathered.audit.sink[AUDIT_SECRET_FIELD], 'plain-secret');

    // 保存后服务端返回 MASK：应回填到输入框并写入 state.config.audit
    const serverConfig = {
      ...cfg,
      audit: {
        enabled: false,
        allowPrivateTargets: false,
        sink: {
          type: 'webhook',
          url: 'https://new.example/audit',
          [AUDIT_SECRET_FIELD]: MASK,
          host: 'log2.example.test',
          port: 5515,
          protocol: 'udp',
        },
      },
    };
    globalThis.fetch = async (url, opts = {}) => {
      const method = (opts.method || 'GET').toUpperCase();
      if (method === 'POST') return jsonResponse(200, { ok: true, config: serverConfig });
      return jsonResponse(200, { ok: true, config: serverConfig });
    };
    await stateNs.saveConfig();
    assert.equal(env.ensure('audit-sink-secret').value, MASK, '保存响应中的掩码应回填输入框');
    assert.equal(stateNs.state.config.audit.sink[AUDIT_SECRET_FIELD], MASK);
    assert.equal(env.ensure('audit-sink-type').value, 'webhook');
    assert.equal(env.ensure('audit-sink-webhook-fields').hidden, false);
    assert.equal(env.ensure('audit-sink-syslog-fields').hidden, true);
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

test('F4 settings.js：type 切换显隐、发送测试禁用与反馈、失败转义、鉴权失败列表渲染', async () => {
  const env = createDomHarness();
  const realFetch = globalThis.fetch;
  try {
    const dir = copyJs('f4-ui');
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const settingsNs = await import(pathToFileURL(path.join(dir, 'settings.js')).href);
    assert.equal(typeof settingsNs.initAuditUI, 'function');
    assert.equal(typeof settingsNs.runAuditTest, 'function');
    assert.equal(typeof settingsNs.refreshAuditFailures, 'function');

    stateNs.state.config = sampleConfig({
      audit: {
        enabled: true,
        allowPrivateTargets: false,
        sink: {
          type: 'webhook',
          url: 'https://hook.example/audit',
          [AUDIT_SECRET_FIELD]: MASK,
          host: '',
          port: 514,
          protocol: 'udp',
        },
      },
    });
    stateNs.fillFormFromConfig(stateNs.state.config);

    const calls = [];
    let testDeferred = null;
    let testMode = 'ok';
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = (opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      calls.push({ url: u, method, body });
      if (u.includes('/api/audit/test') && method === 'POST') {
        if (testMode === 'fail') return jsonResponse(500, { ok: false, error: 'sink rejected <x>' });
        if (testDeferred) {
          const d = testDeferred;
          testDeferred = null;
          await d.promise;
        }
        return jsonResponse(200, { ok: true, message: '外送测试成功' });
      }
      if (u.includes('/api/audit/failures')) {
        if (testMode === 'failures-error') throw new Error('network <down>');
        if (testMode === 'failures-empty') return jsonResponse(200, { ok: true, failures: [] });
        return jsonResponse(200, {
          ok: true,
          failures: [
            {
              time: '2026-06-01T00:00:00.000Z',
              ip: '203.0.113.5',
              method: 'POST',
              path: '/api/apps?x=<b>1</b>',
              reason: '<script>alert(1)</script>',
            },
          ],
        });
      }
      return jsonResponse(200, { ok: true });
    };

    settingsNs.initAuditUI();
    const typeEl = env.ensure('audit-sink-type');
    const changeHandler = (typeEl.listeners.get('change') || [])[0];
    assert.equal(typeof changeHandler, 'function', '应绑定外送类型切换');
    typeEl.value = 'syslog';
    changeHandler({ target: typeEl });
    assert.equal(env.ensure('audit-sink-webhook-fields').hidden, true);
    assert.equal(env.ensure('audit-sink-syslog-fields').hidden, false);
    typeEl.value = 'webhook';
    changeHandler({ target: typeEl });
    assert.equal(env.ensure('audit-sink-webhook-fields').hidden, false);
    assert.equal(env.ensure('audit-sink-syslog-fields').hidden, true);

    // 发送测试：加载禁用、请求体带 audit 配置、成功反馈
    const testBtn = env.ensure('audit-test');
    const testHandler = (testBtn.listeners.get('click') || [])[0];
    assert.equal(typeof testHandler, 'function', '应绑定发送测试按钮');
    let resolveTest;
    testDeferred = { promise: new Promise((resolve) => { resolveTest = resolve; }) };
    const p1 = testHandler({ target: testBtn });
    const p2 = testHandler({ target: testBtn });
    await flush();
    assert.equal(testBtn.disabled, true, '发送测试期间应禁用按钮');
    assert.equal(calls.filter((c) => c.url.includes('/api/audit/test')).length, 1, '进行中不得重复发送');
    resolveTest();
    await p1;
    await p2;
    await flush();
    assert.equal(testBtn.disabled, false);
    const testCall = calls.find((c) => c.method === 'POST' && c.url === '/api/audit/test');
    assert.ok(testCall, '应 POST /api/audit/test');
    assert.ok(testCall.body.config && testCall.body.config.audit, '测试请求应携带当前 audit 配置');
    assert.match(env.ensure('audit-test-result').textContent, /成功/);
    assert.match(env.ensure('toast-stack').innerHTML, /外送测试成功/);

    // 失败：错误可见且转义
    testMode = 'fail';
    await testHandler({ target: testBtn });
    assert.equal(testBtn.disabled, false);
    const resultText = env.ensure('audit-test-result').textContent;
    assert.match(resultText, /失败/);
    assert.ok(resultText.includes('sink rejected <x>'));
    const toastHtml = env.ensure('toast-stack').innerHTML;
    assert.ok(toastHtml.includes('sink rejected &lt;x&gt;'), '错误 toast 应转义');
    assert.ok(!toastHtml.includes('<x>'));

    // 鉴权失败记录列表：真实五字段（time/ip/method/path/reason）、转义、空态、错误态
    await settingsNs.refreshAuditFailures();
    assert.ok(calls.some((c) => c.method === 'GET' && c.url === '/api/audit/failures'));
    const failuresBox = env.ensure('audit-failures');
    const expectedFailureTime = new Date('2026-06-01T00:00:00.000Z').toLocaleString('zh-CN', { hour12: false });
    assert.ok(failuresBox.innerHTML.includes(expectedFailureTime), '应渲染本地化时间');
    assert.ok(failuresBox.innerHTML.includes('203.0.113.5'), '应渲染 ip');
    assert.ok(failuresBox.innerHTML.includes('POST'), '应渲染 method');
    assert.ok(failuresBox.innerHTML.includes('/api/apps?x=&lt;b&gt;1&lt;/b&gt;'), 'path 必须转义渲染');
    assert.ok(failuresBox.innerHTML.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'reason 脚本注入必须转义');
    assert.ok(!failuresBox.innerHTML.includes('<script>'), '失败原因文本必须转义');
    assert.ok(!failuresBox.innerHTML.includes('<b>1</b>'), '失败路径必须转义');

    testMode = 'failures-empty';
    await settingsNs.refreshAuditFailures();
    assert.match(failuresBox.innerHTML, /暂无鉴权失败记录/);

    testMode = 'failures-error';
    await settingsNs.refreshAuditFailures();
    assert.match(failuresBox.innerHTML, /鉴权失败记录加载失败/);
    assert.ok(failuresBox.innerHTML.includes('network &lt;down&gt;'));

    const mainSrc = readPublic('js/main.js');
    assert.match(mainSrc, /import\s*\{[^}]*\binitAuditUI\b[^}]*\}\s*from\s*['"]\.\/settings\.js['"]/);
    assert.match(mainSrc, /initAuditUI\s*\(/);
    assert.match(mainSrc, /refreshAuditFailures\s*\(/);
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

// ============================================================
// F7：通知渠道扩展表单、MASK 与投递历史
// ============================================================

test('F7 notify-ui：index.html 四类新渠道与字段，动态表单收集与校验', async () => {
  const html = readPublic('index.html');
  const selectMatch = html.match(/<select id="notify-channel-type">([\s\S]*?)<\/select>/);
  assert.ok(selectMatch, '应存在渠道类型下拉');
  for (const type of ['smtp', 'wecom', 'dingtalk', 'feishu']) {
    assert.match(selectMatch[1], new RegExp(`<option value="${type}"`), `渠道类型应包含 ${type}`);
  }
  for (const id of [
    'notify-smtp-fields',
    'notify-secret-field',
    'notify-legacy-fields',
    'notify-url-field',
    'notify-channel-host',
    'notify-channel-port',
    'notify-channel-secure',
    'notify-channel-user',
    'notify-channel-pass',
    'notify-channel-from',
    'notify-channel-to',
    'notify-channel-secret',
    'notify-history',
    'notify-history-refresh',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html 应包含 #${id}`);
  }
  assert.match(html, /type="password"/);

  const env = createDomHarness();
  const realFetch = globalThis.fetch;
  try {
    const dir = copyJs('f7-notify');
    const notifyUi = await import(pathToFileURL(path.join(dir, 'notify-ui.js')).href);
    const eventBoxes = ['app_down', 'app_up', 'deploy_failed', 'deploy_partial', 'cert_expiring', 'audit_issue', 'ddns_error'].map(
      (value) => {
        const box = makeElement('input');
        box.value = value;
        box.checked = false;
        return box;
      },
    );
    env.document._querySelectorAll = (sel) => (sel === '.notify-event' ? eventBoxes : []);

    // 既有配置中的新渠道与 MASK 原样保留
    notifyUi.renderNotifications({
      notifications: {
        enabled: true,
        cooldownSec: 300,
        allowPrivateTargets: false,
        channels: [
          {
            id: 'ch-smtp',
            type: 'smtp',
            name: '邮件',
            host: 'smtp.example.test',
            port: 465,
            secure: true,
            user: 'user@example.test',
            [SMTP_PASSWORD_FIELD]: MASK,
            from: 'from@example.test',
            to: 'to@example.test',
            events: ['app_down'],
            enabled: true,
          },
          {
            id: 'ch-ding',
            type: 'dingtalk',
            name: '钉钉群',
            url: 'https://oapi.dingtalk.com/robot/send?access_token=abc',
            secret: MASK,
            events: [],
            enabled: true,
          },
        ],
      },
    });
    const list = env.ensure('notify-channels');
    assert.ok(list.innerHTML.includes('SMTP'));
    assert.ok(list.innerHTML.includes('钉钉'));
    assert.ok(list.innerHTML.includes(MASK), '渠道列表按 MASK 展示凭据');
    const gatheredExisting = notifyUi.gatherNotifications();
    assert.equal(gatheredExisting.channels[0][SMTP_PASSWORD_FIELD], MASK, 'gather 应保留 SMTP 密码 MASK');
    assert.equal(gatheredExisting.channels[1].secret, MASK, 'gather 应保留 secret MASK');
    assert.equal(gatheredExisting.channels[0].host, 'smtp.example.test');
    assert.equal(gatheredExisting.channels[0].port, 465);
    assert.equal(gatheredExisting.channels[0].secure, true);

    // 初始化并检查动态显隐
    notifyUi.initNotifyUI();
    const typeEl = env.ensure('notify-channel-type');
    const typeChange = (typeEl.listeners.get('change') || [])[0];
    assert.equal(typeof typeChange, 'function', '应绑定渠道类型 change');
    const checkVisibility = (type, expected) => {
      typeEl.value = type;
      typeChange({ target: typeEl });
      assert.equal(env.ensure('notify-url-field').hidden, expected.url, `${type} url 显隐`);
      assert.equal(env.ensure('notify-legacy-fields').hidden, expected.legacy, `${type} legacy 显隐`);
      assert.equal(env.ensure('notify-smtp-fields').hidden, expected.smtp, `${type} smtp 显隐`);
      assert.equal(env.ensure('notify-secret-field').hidden, expected.secret, `${type} secret 显隐`);
    };
    checkVisibility('smtp', { url: true, legacy: true, smtp: false, secret: true });
    checkVisibility('wecom', { url: false, legacy: true, smtp: true, secret: true });
    checkVisibility('dingtalk', { url: false, legacy: true, smtp: true, secret: false });
    checkVisibility('feishu', { url: false, legacy: true, smtp: true, secret: false });
    checkVisibility('webhook', { url: false, legacy: false, smtp: true, secret: true });

    // 添加 SMTP 渠道
    const addHandler = (env.ensure('notify-channel-add').listeners.get('click') || [])[0];
    assert.equal(typeof addHandler, 'function');
    const fill = (values) => {
      const ids = [
        'notify-channel-name',
        'notify-channel-url',
        'notify-channel-token',
        'notify-channel-chatid',
        'notify-channel-host',
        'notify-channel-port',
        'notify-channel-user',
        'notify-channel-pass',
        'notify-channel-from',
        'notify-channel-to',
        'notify-channel-secret',
      ];
      for (const id of ids) env.ensure(id).value = values[id] || '';
      env.ensure('notify-channel-secure').checked = values.secure === true;
    };
    eventBoxes.forEach((b) => { b.checked = false; });
    typeEl.value = 'smtp';
    fill({
      'notify-channel-name': '公司邮件',
      'notify-channel-host': 'smtp.example.test',
      'notify-channel-port': '465',
      'notify-channel-user': 'alert@example.test',
      'notify-channel-pass': 'smtp-pass',
      'notify-channel-from': 'alert@example.test',
      'notify-channel-to': 'ops@example.test',
      secure: true,
    });
    eventBoxes.find((b) => b.value === 'cert_expiring').checked = true;
    addHandler({ target: env.ensure('notify-channel-add') });
    let channels = notifyUi.gatherNotifications().channels;
    let added = channels[channels.length - 1];
    assert.equal(added.type, 'smtp');
    assert.equal(added.name, '公司邮件');
    assert.equal(added.host, 'smtp.example.test');
    assert.equal(added.port, 465);
    assert.equal(added.secure, true);
    assert.equal(added.user, 'alert@example.test');
    assert.equal(added[SMTP_PASSWORD_FIELD], 'smtp-pass');
    assert.equal(added.from, 'alert@example.test');
    assert.equal(added.to, 'ops@example.test');
    assert.deepEqual(added.events, ['cert_expiring']);
    assert.equal(added.enabled, true);
    assert.equal(env.ensure('notify-channel-host').value, '', '添加后清空 SMTP 字段');
    assert.equal(env.ensure('notify-channel-pass').value, '', '添加后清空密码');
    assert.equal(typeEl.value, 'webhook', '添加后类型重置');

    // SMTP 缺 host 不应添加并提示
    const beforeInvalid = notifyUi.gatherNotifications().channels.length;
    typeEl.value = 'smtp';
    fill({ 'notify-channel-name': '缺主机', 'notify-channel-from': 'a@x', 'notify-channel-to': 'b@y' });
    addHandler({ target: env.ensure('notify-channel-add') });
    assert.equal(notifyUi.gatherNotifications().channels.length, beforeInvalid);
    assert.match(env.ensure('toast-stack').innerHTML, /SMTP|主机|host/);

    // 企业微信：仅 webhook url
    typeEl.value = 'wecom';
    fill({ 'notify-channel-name': '企微机器人', 'notify-channel-url': 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc' });
    addHandler({ target: env.ensure('notify-channel-add') });
    channels = notifyUi.gatherNotifications().channels;
    added = channels[channels.length - 1];
    assert.equal(added.type, 'wecom');
    assert.equal(added.url, 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc');
    assert.equal(added[SMTP_PASSWORD_FIELD], undefined);

    // 钉钉：url + secret
    typeEl.value = 'dingtalk';
    fill({
      'notify-channel-name': '钉钉告警',
      'notify-channel-url': 'https://oapi.dingtalk.com/robot/send?access_token=abc',
      'notify-channel-secret': 'ding-sign',
    });
    addHandler({ target: env.ensure('notify-channel-add') });
    channels = notifyUi.gatherNotifications().channels;
    added = channels[channels.length - 1];
    assert.equal(added.type, 'dingtalk');
    assert.equal(added.url, 'https://oapi.dingtalk.com/robot/send?access_token=abc');
    assert.equal(added.secret, 'ding-sign');

    // 飞书：url + secret
    typeEl.value = 'feishu';
    fill({
      'notify-channel-name': '飞书告警',
      'notify-channel-url': 'https://open.feishu.cn/open-apis/bot/v2/hook/abc',
      'notify-channel-secret': 'feishu-sign',
    });
    addHandler({ target: env.ensure('notify-channel-add') });
    channels = notifyUi.gatherNotifications().channels;
    added = channels[channels.length - 1];
    assert.equal(added.type, 'feishu');
    assert.equal(added.url, 'https://open.feishu.cn/open-apis/bot/v2/hook/abc');
    assert.equal(added.secret, 'feishu-sign');

    // 新渠道缺 url 不应添加并提示
    const beforeMissingUrl = notifyUi.gatherNotifications().channels.length;
    typeEl.value = 'feishu';
    fill({ 'notify-channel-name': '飞书缺地址' });
    addHandler({ target: env.ensure('notify-channel-add') });
    assert.equal(notifyUi.gatherNotifications().channels.length, beforeMissingUrl);
    assert.match(env.ensure('toast-stack').innerHTML, /URL|地址|url/i);

    // 保存后 config-changed：服务端返回 MASK 时应更新渠道并保留 MASK
    env.document.dispatchEvent(
      new CustomEvent('config-changed', {
        detail: {
          config: {
            notifications: {
              channels: notifyUi.gatherNotifications().channels.map((c) =>
                c.type === 'smtp' ? { ...c, [SMTP_PASSWORD_FIELD]: MASK } : c,
              ),
            },
          },
        },
      }),
    );
    const masked = notifyUi.gatherNotifications().channels.find((c) => c.type === 'smtp');
    assert.equal(masked[SMTP_PASSWORD_FIELD], MASK, '保存后返回的掩码应回写到渠道状态');
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

test('F7 notify-ui：投递历史渲染转义、空态/错误态、刷新按钮与 main.js 接线', async () => {
  const html = readPublic('index.html');
  assert.ok(html.includes('id="notify-history"'));
  assert.ok(html.includes('id="notify-history-refresh"'));
  const notifySrc = readPublic('js/notify-ui.js');
  assert.match(notifySrc, /\/api\/notify\/history|fetchNotifyHistory/);

  const env = createDomHarness();
  const realFetch = globalThis.fetch;
  try {
    const dir = copyJs('f7-history');
    const notifyUi = await import(pathToFileURL(path.join(dir, 'notify-ui.js')).href);
    assert.equal(typeof notifyUi.refreshNotifyHistory, 'function');
    assert.equal(typeof notifyUi.renderNotifyHistory, 'function');

    // pure render：转义所有动态文本
    const maliciousHistory = [
      {
        time: '2026-06-01T00:00:00.000Z',
        event: 'app_down',
        channelId: '<img src=x onerror=alert(1)>',
        channelType: 'smtp',
        ok: true,
        error: '',
      },
      {
        time: '2026-06-01T01:00:00.000Z',
        event: 'deploy_failed',
        channelId: 'ch-2',
        channelType: 'dingtalk',
        ok: false,
        error: '<script>alert(2)</script>',
      },
    ];
    const rendered = notifyUi.renderNotifyHistory(maliciousHistory);
    assert.ok(rendered.includes('&lt;img src=x onerror=alert(1)&gt;'));
    assert.ok(rendered.includes('&lt;script&gt;alert(2)&lt;/script&gt;'));
    assert.ok(!rendered.includes('<img src=x'));
    assert.ok(!rendered.includes('<script>'));
    assert.match(rendered, /成功/);
    assert.match(rendered, /失败/);
    assert.match(notifyUi.renderNotifyHistory([]), /暂无/);
    assert.match(notifyUi.renderNotifyHistory(null), /暂无/);

    // fetch 刷新：URL 带 limit、渲染、错误态转义
    const calls = [];
    let mode = 'ok';
    globalThis.fetch = async (url, opts = {}) => {
      calls.push({ url: String(url), method: (opts.method || 'GET').toUpperCase() });
      if (String(url).includes('/api/notify/history')) {
        if (mode === 'fail') throw new Error('history <boom>');
        if (mode === 'empty') return jsonResponse(200, { ok: true, history: [] });
        return jsonResponse(200, { ok: true, history: maliciousHistory });
      }
      return jsonResponse(200, { ok: true });
    };
    notifyUi.initNotifyUI();
    assert.equal(calls.length, 0, 'initNotifyUI 不应自动拉取历史（避免打断既有调用与测试）');
    const refreshBtn = env.ensure('notify-history-refresh');
    const refreshHandler = (refreshBtn.listeners.get('click') || [])[0];
    assert.equal(typeof refreshHandler, 'function', '应绑定投递历史刷新按钮');
    await refreshHandler({ target: refreshBtn });
    assert.ok(calls.some((c) => c.method === 'GET' && c.url.startsWith('/api/notify/history?limit=')));
    const box = env.ensure('notify-history');
    assert.ok(box.innerHTML.includes('&lt;script&gt;alert(2)&lt;/script&gt;'));
    assert.ok(!box.innerHTML.includes('<script>'), '历史错误文本必须转义');

    mode = 'empty';
    await notifyUi.refreshNotifyHistory(5);
    assert.ok(calls.some((c) => c.url === '/api/notify/history?limit=5'));
    assert.match(box.innerHTML, /暂无/);

    mode = 'fail';
    await notifyUi.refreshNotifyHistory();
    assert.match(box.innerHTML, /加载失败/);
    assert.ok(box.innerHTML.includes('history &lt;boom&gt;'));

    const mainSrc = readPublic('js/main.js');
    assert.match(mainSrc, /import\s*\{[^}]*\brefreshNotifyHistory\b[^}]*\}\s*from\s*['"]\.\/notify-ui\.js['"]/);
    assert.match(mainSrc, /refreshNotifyHistory\s*\(/);
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

// ============================================================
// 公共：API 端点、SW 预缓存与 main 接线
// ============================================================

test('api.js 端点与 main.js 告警设置/审计/事件接线、SW 预缓存覆盖全部模块', () => {
  const apiSrc = readPublic('js/api.js');
  for (const endpoint of [
    '/api/alerts/ack-all',
    '/api/alerts/settings',
    '/api/audit/test',
    '/api/audit/failures',
    '/api/notify/history',
  ]) {
    assert.ok(apiSrc.includes(endpoint), `api.js 应包含端点 ${endpoint}`);
  }
  assert.match(apiSrc, /ackAllAlerts\s*:/);
  assert.match(apiSrc, /fetchAlertSettings\s*:/);
  assert.match(apiSrc, /saveAlertSettings\s*:/);
  assert.match(apiSrc, /testAudit\s*:/);
  assert.match(apiSrc, /fetchAuditFailures\s*:/);
  assert.match(apiSrc, /fetchNotifyHistory\s*:/);

  const mainSrc = readPublic('js/main.js');
  assert.match(mainSrc, /import\s*\{[^}]*\binitAlertSettingsUI\b[^}]*\}\s*from\s*['"]\.\/settings\.js['"]/);
  assert.match(mainSrc, /initAlertSettingsUI\s*\(/);
  assert.match(mainSrc, /initAuditUI\s*\(/);
  assert.match(mainSrc, /window\.addEventListener\(\s*['"]edgelink:open-app['"]/);
  assert.match(mainSrc, /window\.addEventListener\(\s*['"]edgelink:diagnose-app['"]/);

  const sw = readPublic('sw.js');
  const precacheMatch = sw.match(/const\s+PRECACHE\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(precacheMatch, 'sw.js 应定义 PRECACHE');
  const precache = [...precacheMatch[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]);
  for (const f of fs.readdirSync(JS_DIR).filter((name) => name.endsWith('.js'))) {
    assert.ok(precache.includes(`/js/${f}`), `PRECACHE 应包含 /js/${f}`);
  }
  const html = readPublic('index.html');
  assert.match(html, /<script\s+type="module"\s+src="\/js\/main\.js"[^>]*><\/script>/);
  assert.ok(html.includes('id="alerts-filter"'));
  assert.ok(html.includes('id="alerts-ack-all"'));
});
