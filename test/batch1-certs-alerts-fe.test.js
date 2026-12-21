// feature-ux-2 证书指标与告警中心前端回归（离线 ESM + 最小 DOM stub）。
// 覆盖：summary.js 证书指标按 certs.worstDaysLeft 展示、无 certs 时回退齐备/缺失、铃铛计数；
//       alerts.js refreshAlerts 渲染转义/ack 按钮/空态/铃铛，initAlertsUI 打开弹窗与确认操作。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..');
const JS_DIR = path.join(ROOT, 'public', 'js');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-batch1-certs-fe-'));
const jsDstDir = path.join(tmpDir, 'js');

let summaryNs;
let alertsNs;
let stateNs;
let domEnv;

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
      String(v)
        .split(/\s+/)
        .filter(Boolean)
        .forEach((n) => set.add(n));
    },
    toString: () => Array.from(set).join(' '),
  };
}

function createElementStub(id) {
  const classList = makeClassList();
  const listeners = {};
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
    parentElement: { classList: makeClassList() },
    classList,
    listeners,
    addEventListener(type, fn) {
      if (!listeners[type]) listeners[type] = [];
      listeners[type].push(fn);
    },
    removeEventListener() {},
    dispatch(type, event = {}) {
      for (const fn of listeners[type] || []) fn(event);
    },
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
    readyState: 'loading',
    hidden: false,
    documentElement: { setAttribute() {}, dataset: {} },
    body: { classList: makeClassList(), appendChild() {}, removeChild() {} },
    addEventListener() {},
    removeEventListener() {},
    getElementById: (id) => getElement(id),
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => createElementStub('created'),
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
  stubGlobal('requestAnimationFrame', (fn) => {
    if (typeof fn === 'function') fn();
    return 0;
  });
  stubGlobal('cancelAnimationFrame', () => {});
  return {
    document: documentStub,
    getElement,
    modal: getElement('alerts-modal'),
    restore() {
      for (const restore of restorers.reverse()) restore();
    },
  };
}

function jsonResponse(status, data) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => data,
    text: async () => JSON.stringify(data),
  };
}

const realFetch = global.fetch;

function setupFetch(summaryPayload, alertsPayload) {
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    calls.push({ url: u, method: (opts.method || 'GET').toUpperCase() });
    if (u.includes('/api/summary')) {
      return jsonResponse(200, { ok: true, summary: summaryPayload });
    }
    if (u.includes('/api/diagnostics/esa-cname')) {
      return jsonResponse(200, { ok: true, items: [] });
    }
    if (u.includes('/api/alerts') && u.includes('/ack')) {
      return jsonResponse(200, { ok: true, alert: { id: 'al-1', status: 'active', ackedAt: new Date().toISOString() } });
    }
    if (u.includes('/api/alerts')) {
      return jsonResponse(200, alertsPayload || { ok: true, alerts: [], active: 0 });
    }
    return jsonResponse(200, { ok: true });
  };
  return calls;
}

const NOW_ISO = '2026-06-01T00:00:00.000Z';

before(async () => {
  domEnv = installDomStubs();
  fs.cpSync(JS_DIR, jsDstDir, { recursive: true });
  fs.writeFileSync(path.join(jsDstDir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
  const load = (name) => import(pathToFileURL(path.join(jsDstDir, name)).href);
  summaryNs = await load('summary.js');
  alertsNs = await load('alerts.js');
  stateNs = await load('state.js');
});

after(() => {
  globalThis.fetch = realFetch;
  if (domEnv) domEnv.restore();
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // 清理失败忽略
  }
});

test('summary.js：certs.worstDaysLeft 优先显示“N 天”，alerts.active 更新铃铛；旧结构回退齐备/缺失', async () => {
  stateNs.state.config = { esa: { rootDomain: 'alanmaster.top' }, apps: [] };
  const certEl = domEnv.getElement('health-metric-cert');
  const bellEl = domEnv.getElement('alert-bell-count');

  setupFetch({
    esaPanelDomains: 2,
    lucky: { ok: true, error: '' },
    esaCdnCertificate: true,
    luckyNasSsl: true,
    luckyDdnsNasTask: true,
    certs: { worstDaysLeft: 5, level: 'warn', esaCdnDaysLeft: 5, luckyNasDaysLeft: 40 },
    alerts: { active: 2 },
  });
  await summaryNs.refreshSummary();
  assert.equal(certEl.textContent, '5 天');
  assert.equal(certEl.classList.contains('warn'), true);
  assert.equal(certEl.classList.contains('ok'), false);
  assert.match(certEl.title, /最近到期剩余 5 天/);
  assert.match(certEl.title, /✓ ESA\(\*\.cdn\)/);
  assert.equal(bellEl.textContent, '2');
  assert.equal(bellEl.hidden, false);

  // critical 级别：danger 且铃铛 0 隐藏
  setupFetch({
    esaPanelDomains: 2,
    lucky: { ok: true, error: '' },
    esaCdnCertificate: true,
    luckyNasSsl: true,
    luckyDdnsNasTask: true,
    certs: { worstDaysLeft: 3, level: 'critical', esaCdnDaysLeft: 3, luckyNasDaysLeft: 40 },
    alerts: { active: 0 },
  });
  await summaryNs.refreshSummary();
  assert.equal(certEl.textContent, '3 天');
  assert.equal(certEl.classList.contains('danger'), true);
  assert.equal(bellEl.hidden, true);

  // 旧后端无 certs/alerts 字段：保留原齐备逻辑，不报错
  setupFetch({
    esaPanelDomains: 2,
    lucky: { ok: true, error: '' },
    esaCdnCertificate: true,
    luckyNasSsl: true,
    luckyDdnsNasTask: true,
  });
  await summaryNs.refreshSummary();
  assert.equal(certEl.textContent, '齐备');
  assert.equal(certEl.classList.contains('ok'), true);
  assert.doesNotMatch(certEl.title, /最近到期剩余/);
  assert.equal(bellEl.hidden, true);
});

test('alerts.js：refreshAlerts 渲染转义文本、active 未确认才显示 ack 按钮、空态与铃铛计数', async () => {
  const listEl = domEnv.getElement('alerts-list');
  const bellCount = domEnv.getElement('alert-bell-count');
  const alertsPayload = {
    ok: true,
    active: 1,
    alerts: [
      {
        id: 'al-1',
        kind: 'cert_expiry',
        target: 'esa-cdn:*.cdn.alanmaster.top',
        level: 'warn',
        status: 'active',
        title: '证书临期：*.cdn.alanmaster.top',
        message: '<script>alert(1)</script>',
        firstSeen: NOW_ISO,
        lastSeen: NOW_ISO,
        lastNotifiedAt: null,
        ackedAt: null,
        resolvedAt: null,
      },
      {
        id: 'al-2',
        kind: 'app_failure',
        target: 'app1',
        level: 'critical',
        status: 'resolved',
        title: '应用不可用 <b>x</b>',
        message: '已恢复',
        firstSeen: NOW_ISO,
        lastSeen: NOW_ISO,
        lastNotifiedAt: null,
        ackedAt: null,
        resolvedAt: NOW_ISO,
      },
      {
        id: 'al-3',
        kind: 'app_failure',
        target: 'app2',
        level: 'critical',
        status: 'active',
        title: '已确认告警',
        message: '正在处理',
        firstSeen: NOW_ISO,
        lastSeen: NOW_ISO,
        lastNotifiedAt: null,
        ackedAt: NOW_ISO,
        resolvedAt: null,
      },
    ],
  };
  setupFetch({}, alertsPayload);
  await alertsNs.refreshAlerts();

  assert.equal(bellCount.textContent, '1');
  assert.equal(bellCount.hidden, false);
  assert.ok(listEl.innerHTML.includes('证书临期'));
  assert.ok(listEl.innerHTML.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), '消息应 HTML 转义');
  assert.equal(listEl.innerHTML.includes('<script>alert(1)</script>'), false, '不得注入原始 script');
  assert.ok(listEl.innerHTML.includes('&lt;b&gt;x&lt;/b&gt;'), '标题应 HTML 转义');
  assert.match(listEl.innerHTML, /data-ack-alert="al-1"/, 'active 且未确认应显示 ack 按钮');
  assert.doesNotMatch(listEl.innerHTML, /data-ack-alert="al-2"/, 'resolved 不显示 ack 按钮');
  assert.doesNotMatch(listEl.innerHTML, /data-ack-alert="al-3"/, '已确认的 active 不显示 ack 按钮');
  assert.ok(listEl.innerHTML.includes('active') || listEl.innerHTML.includes('活跃'));

  // 空态 + 铃铛隐藏
  setupFetch({}, { ok: true, active: 0, alerts: [] });
  await alertsNs.refreshAlerts();
  assert.ok(listEl.innerHTML.includes('暂无告警'));
  assert.equal(bellCount.hidden, true);

  // 请求失败不抛出
  globalThis.fetch = async () => {
    throw new Error('network down');
  };
  await alertsNs.refreshAlerts();
  assert.ok(listEl.innerHTML.length > 0);
});

test('alerts.js：initAlertsUI 打开/关闭弹窗、委托 ack 后重绘', async () => {
  const bell = domEnv.getElement('alert-bell');
  const modal = domEnv.getElement('alerts-modal');
  const closeBtn = domEnv.getElement('alerts-close');
  const listEl = domEnv.getElement('alerts-list');
  modal.hidden = true;
  alertsNs.initAlertsUI();

  const calls = setupFetch(
    {},
    {
      ok: true,
      active: 1,
      alerts: [
        {
          id: 'al-1',
          kind: 'cert_expiry',
          target: 'esa-cdn:*.cdn.alanmaster.top',
          level: 'warn',
          status: 'active',
          title: '证书临期',
          message: 'm',
          firstSeen: NOW_ISO,
          lastSeen: NOW_ISO,
          lastNotifiedAt: null,
          ackedAt: null,
          resolvedAt: null,
        },
      ],
    },
  );

  // 点击铃铛：异步拉取并打开弹窗
  bell.dispatch('click', {});
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(modal.hidden, false, '点击铃铛应打开告警弹窗');
  assert.ok(calls.some((c) => c.url.includes('/api/alerts')));

  // 关闭按钮
  closeBtn.dispatch('click', {});
  assert.equal(modal.hidden, true, '关闭按钮应隐藏弹窗');

  // 打开后委托点击 ack 按钮
  bell.dispatch('click', {});
  await new Promise((resolve) => setTimeout(resolve, 20));
  await alertsNs.refreshAlerts();
  const ackButton = {
    dataset: { ackAlert: 'al-1' },
    closest: () => null,
  };
  const handler = (listEl.listeners.click || [])[0];
  assert.equal(typeof handler, 'function', '应绑定列表委托 click');
  await handler({ target: ackButton });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(calls.some((c) => c.method === 'POST' && c.url.includes('/api/alerts/al-1/ack')), '应调用确认接口');
});
