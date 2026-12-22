// R2 功能前端 D：G3 证书状态详情面板、G5 自定义模板管理界面（含 customDomain）、
// G6 全局命令面板与键盘可达性、G7 性能趋势交互化 / 可用率趋势 / CSV 导出。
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `edgelink-r2ffd-${tag}-`));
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
  const focusCalls = [];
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
    href: '',
    download: '',
    dataset: {},
    style: {},
    children: [],
    parentElement: null,
    listeners,
    classList,
    attrs,
    focusCalls,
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
    focus() {
      focusCalls.push(true);
    },
    select() {},
    reset() {
      if (typeof el._reset === 'function') el._reset();
    },
    scrollIntoView(opts) {
      el.scrollCalls.push(opts);
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 0, height: 0 };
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
      if (/^[a-z]+$/i.test(s) && el.tagName === s.toUpperCase()) return el;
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
    contains(target) {
      return target === el;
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

function installConfirmModal(env) {
  const modal = env.ensure('confirm-modal');
  modal.classList.add('hidden');
  const okBtn = env.ensure('confirm-ok');
  const cancelBtn = env.ensure('confirm-cancel');
  const closeBtn = env.ensure('confirm-close');
  modal._querySelector = (sel) => {
    if (sel === '[data-confirm-ok]') return okBtn;
    if (sel === '[data-confirm-cancel]') return cancelBtn;
    if (sel === '[data-confirm-close]') return closeBtn;
    return null;
  };
  return {
    modal,
    okBtn,
    cancelBtn,
    closeBtn,
    title: env.ensure('confirm-title'),
    body: env.ensure('confirm-body'),
  };
}

function dispatchDocumentKey(env, { key, ctrlKey = false, metaKey = false, target = null } = {}) {
  const ev = {
    type: 'keydown',
    key,
    ctrlKey,
    metaKey,
    shiftKey: false,
    altKey: false,
    target: target || env.document.body,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {},
  };
  env.document.dispatchEvent(ev);
  return ev;
}

function emitWindow(env, type, detail, cancelable = false) {
  const ev = new TestCustomEvent(type, { detail, cancelable });
  env.window.dispatchEvent(ev);
  return ev;
}

function makeDelegationTarget(attr, value, datasetKey) {
  const target = {
    dataset: { [datasetKey]: value },
    closest(sel) {
      return String(sel).includes(`[${attr}]`) ? target : null;
    },
  };
  return target;
}

function makeSampleHit({ t, latency = '', status = '', ok = '', failed } = {}) {
  const hit = {
    dataset: {
      t: String(t ?? ''),
      latency: String(latency ?? ''),
      status: String(status ?? ''),
      ok: String(ok ?? ''),
    },
    classList: makeClassList('perf-sample-hit'),
    getAttribute(name) {
      const camel = String(name || '')
        .replace(/^data-/, '')
        .replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      return Object.prototype.hasOwnProperty.call(this.dataset, camel) ? this.dataset[camel] : null;
    },
    closest(sel) {
      return String(sel).includes('perf-sample-hit') ? hit : null;
    },
    getBoundingClientRect() {
      return { left: 12, top: 30, width: 0, height: 0 };
    },
  };
  if (failed !== undefined) hit.dataset.failed = String(failed);
  return hit;
}

// ============================================================
// G3：证书状态详情面板
// ============================================================

test('G3 静态：index.html 证书模态与可点击指标、main.js 接线、SW 预缓存 certs-ui.js', () => {
  const html = readPublic('index.html');
  for (const id of [
    'certs-modal',
    'certs-body',
    'certs-refresh',
    'certs-close',
    'certs-status',
    'health-metric-cert-card',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html 应包含 #${id}`);
  }
  const certCard = html.match(/<div[^>]*id="health-metric-cert-card"[^>]*>/);
  assert.ok(certCard, '概览证书指标卡片应可定位');
  assert.match(certCard[0], /role="button"/, '证书指标卡片应可作为按钮点击');
  assert.match(certCard[0], /tabindex="0"/, '证书指标卡片应可键盘聚焦');
  assert.ok(html.includes('id="health-metric-cert"'), '应保留原证书指标数值节点');

  const certsSrc = readPublic('js/certs-ui.js');
  assert.match(certsSrc, /api\.fetchCertsStatus\s*\(/);
  assert.match(certsSrc, /api\.refreshCerts\s*\(/);
  assert.match(certsSrc, /escapeHtml\(/);
  assert.match(certsSrc, /edgelink:open-certs/);
  assert.match(certsSrc, /handled\s*=\s*true/);
  assert.match(certsSrc, /esa-cdn/);
  assert.match(certsSrc, /lucky-nas/);
  assert.match(certsSrc, /warnDays/);
  assert.match(certsSrc, /criticalDays/);

  const mainSrc = readPublic('js/main.js');
  assert.match(mainSrc, /import\s*\{[^}]*\binitCertsUI\b[^}]*\}\s*from\s*['"]\.\/certs-ui\.js['"]/);
  assert.match(mainSrc, /initCertsUI\s*\(/);

  const sw = readPublic('sw.js');
  assert.match(sw, /['"]\/js\/certs-ui\.js['"]/, 'PRECACHE 应包含 /js/certs-ui.js');
});

test('G3 certs-ui：渲染 esa-cdn / lucky-nas 全部字段、阈值、证书告警、转义与无数据降级', async () => {
  const env = createDomHarness();
  try {
    const dir = copyJs('g3-render');
    const certsNs = await import(pathToFileURL(path.join(dir, 'certs-ui.js')).href);
    assert.equal(typeof certsNs.renderCertsHtml, 'function');
    assert.equal(typeof certsNs.initCertsUI, 'function');
    assert.equal(typeof certsNs.openCertsModal, 'function');
    assert.equal(typeof certsNs.refreshCertsStatus, 'function');

    const status = {
      ok: true,
      checkedAt: '2026-12-21T01:02:03.000Z',
      warnDays: 20,
      criticalDays: 5,
      certs: [
        {
          kind: 'esa-cdn',
          domain: '<img src=x onerror=1>.example.test',
          matched: true,
          notAfter: '2026-12-24T00:00:00.000Z',
          daysLeft: 3,
          configured: true,
          error: '',
        },
        {
          kind: 'esa-cdn',
          domain: 'cdn-warn.example.test',
          matched: true,
          notAfter: '2027-01-02T00:00:00.000Z',
          daysLeft: 12,
          configured: true,
          error: '',
        },
        {
          kind: 'lucky-nas',
          domain: '*.nas.example.test',
          matched: true,
          notAfter: '2027-02-01T00:00:00.000Z',
          daysLeft: 40,
          configured: true,
          error: '',
        },
        {
          kind: 'lucky-nas',
          domain: 'missing.example.test',
          matched: false,
          notAfter: null,
          daysLeft: null,
          configured: false,
          error: '<b>采集失败</b>',
        },
      ],
    };
    const alerts = [
      {
        id: 'al-cert',
        kind: 'cert_expiry',
        target: 'esa-cdn:<img src=x onerror=1>.example.test',
        level: 'warn',
        status: 'active',
        title: '证书临期 <script>alert(2)</script>',
        message: '剩余 <b>3</b> 天',
        firstSeen: '2026-12-21T00:00:00.000Z',
        lastSeen: '2026-12-21T01:00:00.000Z',
      },
      {
        id: 'al-app',
        kind: 'app_failure',
        target: 'app-a',
        level: 'critical',
        status: 'active',
        title: '不应出现的应用告警',
        message: 'down',
      },
      {
        id: 'al-cert-resolved',
        kind: 'cert_expiry',
        target: 'lucky-nas:old.example.test',
        level: 'warn',
        status: 'resolved',
        title: '已恢复的旧证书记录',
        message: 'old',
      },
    ];
    const html = certsNs.renderCertsHtml(status, { alerts });

    // 两类证书均展示，且字段齐全
    assert.ok(html.includes('esa-cdn'));
    assert.ok(html.includes('lucky-nas'));
    assert.ok(html.includes('&lt;img src=x onerror=1&gt;.example.test'), '域名应转义');
    assert.ok(!html.includes('<img src=x'), '域名不得输出未转义标签');
    assert.ok(html.includes('cdn-warn.example.test'));
    assert.ok(html.includes('*.nas.example.test'));
    assert.ok(html.includes('missing.example.test'));
    assert.ok(html.includes('&lt;script&gt;alert(2)&lt;/script&gt;'), '告警标题应转义');
    assert.ok(!html.includes('<script>'), '不得输出未转义 script');
    assert.ok(html.includes('剩余 &lt;b&gt;3&lt;/b&gt; 天'), '告警消息应转义');
    assert.ok(!html.includes('剩余 <b>3</b> 天'), '告警消息不得原样输出标签');
    assert.ok(html.includes('&lt;b&gt;采集失败&lt;/b&gt;'), '错误文本应转义');
    assert.ok(!html.includes('<b>采集失败</b>'), '错误文本不得原样输出标签');
    assert.ok(html.includes('2026-12-21T01:02:03.000Z'), '应展示 checkedAt');
    assert.ok(html.includes('2026-12-24T00:00:00.000Z'), '应展示 notAfter');
    assert.ok(html.includes('3 天'));
    assert.ok(html.includes('12 天'));
    assert.ok(html.includes('40 天'));
    assert.match(html, /临期/);
    assert.match(html, /紧急/);
    assert.match(html, /有效/);
    assert.match(html, /未配置|未匹配/);
    assert.ok(html.includes('20') && html.includes('5'), '应展示 warnDays / criticalDays 阈值');
    assert.ok(html.includes('证书临期'), '应展示 cert_expiry 告警标题');
    assert.ok(!html.includes('不应出现的应用告警'), '不应展示应用失败告警');
    assert.ok(!html.includes('已恢复的旧证书记录'), '不应展示已恢复告警');

    // 无数据 / 结构异常时给出降级提示而非空白
    assert.match(certsNs.renderCertsHtml(null), /暂无|无.*证书|未获取/);
    assert.match(certsNs.renderCertsHtml({ ok: true, certs: [] }), /暂无|无.*证书|未获取/);
    assert.match(certsNs.renderCertsHtml({ ok: true }), /暂无|无.*证书|未获取/);
  } finally {
    env.restore();
  }
});

test('G3 certs-ui：打开面板、刷新禁用/重拉、失败降级、关闭与 edgelink:open-certs 事件', async () => {
  const env = createDomHarness();
  const realFetch = globalThis.fetch;
  try {
    const dir = copyJs('g3-modal');
    const certsNs = await import(pathToFileURL(path.join(dir, 'certs-ui.js')).href);
    const initialStatus = {
      ok: true,
      checkedAt: '2026-12-21T01:02:03.000Z',
      warnDays: 30,
      criticalDays: 7,
      certs: [
        {
          kind: 'esa-cdn',
          domain: '*.cdn.example.test',
          matched: true,
          notAfter: '2027-01-01T00:00:00.000Z',
          daysLeft: 11,
          configured: true,
          error: '',
        },
        {
          kind: 'lucky-nas',
          domain: '*.nas.example.test',
          matched: true,
          notAfter: '2027-06-01T00:00:00.000Z',
          daysLeft: 162,
          configured: true,
          error: '',
        },
      ],
    };
    let currentStatus = initialStatus;
    const alertsPayload = {
      ok: true,
      active: 1,
      alerts: [
        {
          id: 'al-cert',
          kind: 'cert_expiry',
          target: 'esa-cdn:*.cdn.example.test',
          level: 'warn',
          status: 'active',
          title: '证书临期：esa',
          message: '剩余 11 天',
          firstSeen: '2026-12-21T00:00:00.000Z',
          lastSeen: '2026-12-21T01:00:00.000Z',
        },
        {
          id: 'al-app',
          kind: 'app_failure',
          target: 'app-a',
          level: 'critical',
          status: 'active',
          title: '不应显示的应用告警',
          message: 'x',
        },
      ],
    };
    const calls = [];
    let mode = 'ok';
    let deferredRefresh = null;
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = (opts.method || 'GET').toUpperCase();
      calls.push({ url: u, method, body: opts.body ? JSON.parse(opts.body) : undefined });
      if (u === '/api/certs/status') {
        if (mode === 'status-fail') return jsonResponse(500, { ok: false, error: 'status <boom>' });
        return jsonResponse(200, currentStatus);
      }
      if (u === '/api/certs/refresh' && method === 'POST') {
        if (mode === 'refresh-fail') return jsonResponse(500, { ok: false, error: 'refresh <boom>' });
        if (deferredRefresh) {
          const d = deferredRefresh;
          deferredRefresh = null;
          await d.promise;
        }
        return jsonResponse(200, currentStatus);
      }
      if (u.startsWith('/api/alerts')) return jsonResponse(200, alertsPayload);
      return jsonResponse(200, { ok: true });
    };

    certsNs.initCertsUI();
    const modal = env.ensure('certs-modal');
    modal.hidden = true;
    modal.classList.add('hidden');
    const card = env.ensure('health-metric-cert-card');
    const cardClick = (card.listeners.get('click') || [])[0];
    assert.equal(typeof cardClick, 'function', '证书指标卡片应绑定 click 打开面板');

    const openPromise = cardClick({ target: card });
    await openPromise;
    await waitFor(() => env.ensure('certs-body').innerHTML.includes('.cdn.example.test'));
    assert.equal(modal.hidden, false, '点击证书卡片应打开面板');
    assert.ok(!modal.classList.contains('hidden'));
    assert.ok(calls.some((c) => c.method === 'GET' && c.url === '/api/certs/status'));
    assert.ok(calls.some((c) => c.method === 'GET' && c.url === '/api/alerts?status=active'), '应只拉取活跃告警');
    const firstBody = env.ensure('certs-body').innerHTML;
    assert.ok(firstBody.includes('*.cdn.example.test'));
    assert.ok(firstBody.includes('*.nas.example.test'));
    assert.ok(firstBody.includes('证书临期：esa'));
    assert.ok(!firstBody.includes('不应显示的应用告警'));
    assert.equal(env.ensure('certs-refresh').disabled, false);

    // 立即刷新：POST /api/certs/refresh，请求期间禁用按钮，成功后重新 GET 并重渲染
    currentStatus = {
      ...initialStatus,
      checkedAt: '2026-12-21T02:03:04.000Z',
      certs: initialStatus.certs.map((item, i) =>
        i === 0 ? { ...item, daysLeft: 10, notAfter: '2026-12-31T00:00:00.000Z' } : item,
      ),
    };
    let resolveRefresh;
    deferredRefresh = { promise: new Promise((resolve) => { resolveRefresh = resolve; }) };
    const refreshBtn = env.ensure('certs-refresh');
    const refreshClick = (refreshBtn.listeners.get('click') || [])[0];
    assert.equal(typeof refreshClick, 'function', '应立即刷新按钮绑定 click');
    const refreshPromise = refreshClick({ target: refreshBtn });
    await flush();
    assert.equal(refreshBtn.disabled, true, '刷新请求进行中应禁用按钮');
    assert.match(refreshBtn.innerHTML, /刷新中|loader-circle|disabled/, '刷新中应有加载态');
    const postIndex = calls.findIndex((c) => c.method === 'POST' && c.url === '/api/certs/refresh');
    assert.ok(postIndex >= 0, '应 POST /api/certs/refresh');
    const statusGetsBefore = calls.filter((c) => c.method === 'GET' && c.url === '/api/certs/status').length;
    assert.equal(statusGetsBefore, 1, 'POST 完成前不应提前重新 GET 状态');
    resolveRefresh();
    await refreshPromise;
    await flush();
    assert.equal(refreshBtn.disabled, false, '刷新完成后应恢复按钮');
    assert.ok(
      calls.some((c, idx) => idx > postIndex && c.method === 'GET' && c.url === '/api/certs/status'),
      '刷新成功后应重新拉取状态',
    );
    const refreshedBody = env.ensure('certs-body').innerHTML;
    assert.ok(refreshedBody.includes('10 天'), '刷新后应展示新剩余天数');
    assert.ok(refreshedBody.includes('2026-12-21T02:03:04.000Z'), '刷新后应展示新 checkedAt');

    // 刷新 POST 失败：显示转义错误与降级提示，恢复按钮
    mode = 'refresh-fail';
    await refreshClick({ target: refreshBtn });
    assert.equal(refreshBtn.disabled, false, '刷新失败后应恢复按钮可用');
    const failBody = env.ensure('certs-body').innerHTML;
    assert.ok(failBody.includes('refresh &lt;boom&gt;'), '刷新错误应转义展示');
    assert.ok(!failBody.includes('refresh <boom>'));
    assert.match(failBody, /失败|重试|暂无/);

    // 关闭按钮
    const closeClick = (env.ensure('certs-close').listeners.get('click') || [])[0];
    assert.equal(typeof closeClick, 'function');
    await closeClick({ target: env.ensure('certs-close') });
    assert.equal(modal.hidden, true, '点击关闭按钮应隐藏面板');

    // GET 失败：降级提示而非空白，按钮恢复
    mode = 'status-fail';
    await certsNs.openCertsModal();
    assert.equal(modal.hidden, false);
    const statusFailBody = env.ensure('certs-body').innerHTML;
    assert.ok(statusFailBody.includes('status &lt;boom&gt;'), '状态加载失败错误应转义');
    assert.match(statusFailBody, /失败|重试|暂无/);
    assert.equal(env.ensure('certs-refresh').disabled, false);

    // edgelink:open-certs 事件：打开面板并标记 handled
    certsNs.closeCertsModal();
    mode = 'ok';
    currentStatus = initialStatus;
    const detail = { handled: false };
    emitWindow(env, 'edgelink:open-certs', detail);
    assert.equal(detail.handled, true, 'certs-ui 应消费 edgelink:open-certs 并标记 handled');
    await waitFor(() => modal.hidden === false && env.ensure('certs-body').innerHTML.includes('.cdn.example.test'));
    assert.ok(calls.some((c) => c.method === 'GET' && c.url === '/api/certs/status'));

    // Esc 关闭
    dispatchDocumentKey(env, { key: 'Escape', target: env.document.body });
    assert.equal(modal.hidden, true, 'Esc 应关闭证书面板');

    // 卡片键盘 Enter / Space 打开
    const cardKey = (card.listeners.get('keydown') || [])[0];
    assert.equal(typeof cardKey, 'function', '证书指标卡片应支持键盘打开');
    const keyEv = { key: 'Enter', target: card, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    await cardKey(keyEv);
    assert.equal(keyEv.defaultPrevented, true, 'Enter 打开面板应阻止默认滚动/点击');
    await waitFor(() => modal.hidden === false);
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

// ============================================================
// G5：自定义模板管理界面（含 customDomain）
// ============================================================

test('G5 静态：updateTemplate API、管理模板模态结构、apps.js/main.js 接线', () => {
  const html = readPublic('index.html');
  for (const id of [
    'app-manage-templates',
    'templates-modal',
    'templates-close',
    'templates-list',
    'template-new',
    'template-editor',
    'template-editing-id',
    'template-name',
    'template-group',
    'template-lucky-enabled',
    'template-esa-enabled',
    'template-web-auth',
    'template-path-prefix',
    'template-target-hint',
    'template-custom-domain',
    'template-save',
    'template-cancel-edit',
    'template-status',
    'template-export',
    'template-import-btn',
    'template-import-file',
    'template-import-text',
    'template-import-confirm',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html 应包含 #${id}`);
  }
  assert.ok(html.includes('管理模板'), '应有「管理模板」按钮文案');
  assert.match(html, /customDomain|自定义域名/);

  const apiSrc = readPublic('js/api.js');
  assert.match(apiSrc, /export\s+function\s+updateTemplate\s*\(/);
  assert.match(apiSrc, /\/api\/apps\/templates\/\$\{encodeURIComponent\(id\)\}/);
  assert.match(apiSrc, /method:\s*'PUT'/);
  assert.match(apiSrc, /\bupdateTemplate\b/, 'api 对象应暴露 updateTemplate');

  const appsSrc = readPublic('js/apps.js');
  assert.match(appsSrc, /api\.updateTemplate\s*\(/);
  assert.match(appsSrc, /customDomain/);
  assert.match(appsSrc, /data-template-edit=/);
  assert.match(appsSrc, /data-template-delete=/);
  assert.match(appsSrc, /escapeHtml\(/);

  const mainSrc = readPublic('js/main.js');
  assert.match(mainSrc, /import\s*\{[^}]*\binitTemplatesModal\b[^}]*\}\s*from\s*['"]\.\/apps\.js['"]/);
  assert.match(mainSrc, /initTemplatesModal\s*\(/);
});

test('G5 api.js：updateTemplate PUT 编码 id、透传 customDomain，api 对象同样可用', async () => {
  const env = createDomHarness();
  const realFetch = globalThis.fetch;
  try {
    const dir = copyJs('g5-api');
    const apiNs = await import(pathToFileURL(path.join(dir, 'api.js')).href);
    assert.equal(typeof apiNs.updateTemplate, 'function');
    assert.equal(typeof apiNs.api.updateTemplate, 'function');
    const calls = [];
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      calls.push({ url: u, method: (opts.method || 'GET').toUpperCase(), body: opts.body ? JSON.parse(opts.body) : undefined });
      return jsonResponse(200, { ok: true, template: { id: 'tpl-1' } });
    };
    const payload = {
      name: '更新模板',
      group: '工具',
      luckyEnabled: true,
      esaEnabled: false,
      webAuth: true,
      pathPrefix: '/x',
      targetHint: '10.0.0.1:80',
      customDomain: 'x.example.test',
    };
    await apiNs.updateTemplate('custom/id 1', payload);
    assert.equal(calls[0].url, '/api/apps/templates/custom%2Fid%201');
    assert.equal(calls[0].method, 'PUT');
    assert.deepEqual(calls[0].body, payload);
    await apiNs.api.updateTemplate('tpl-2', { name: '另一个', customDomain: '' });
    assert.equal(calls[1].url, '/api/apps/templates/tpl-2');
    assert.equal(calls[1].method, 'PUT');
    assert.equal(calls[1].body.customDomain, '');
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

test('G5 apps.js：模板管理列表（内置只读+自定义）、编辑回填并 PUT 保存 customDomain、校验与刷新下拉', async () => {
  const env = createDomHarness();
  const realFetch = globalThis.fetch;
  try {
    const dir = copyJs('g5-modal');
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const appsNs = await import(pathToFileURL(path.join(dir, 'apps.js')).href);
    const builtin = [
      {
        id: 'builtin:panel',
        name: '面板<自反代>',
        group: '工具',
        luckyEnabled: true,
        esaEnabled: true,
        webAuth: false,
        pathPrefix: '/panel',
        targetHint: '127.0.0.1:8787',
        customDomain: '',
      },
    ];
    const custom = [
      {
        id: 'c1',
        name: '我的<模板>',
        group: '测试',
        luckyEnabled: true,
        esaEnabled: false,
        webAuth: true,
        pathPrefix: '/my',
        targetHint: '10.0.0.1:80',
        customDomain: 'my.example.test',
      },
      {
        id: 'c2',
        name: '另一个模板',
        group: '工具',
        luckyEnabled: false,
        esaEnabled: true,
        webAuth: false,
        pathPrefix: '',
        targetHint: '',
        customDomain: '',
      },
    ];
    stateNs.state.presets = { builtin, custom };
    const calls = [];
    let putMode = 'ok';
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = (opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : undefined;
      calls.push({ url: u, method, body });
      if (method === 'PUT' && u.startsWith('/api/apps/templates/')) {
        if (putMode === 'fail') return jsonResponse(400, { ok: false, error: '模板保存失败 <x>' });
        const id = decodeURIComponent(u.slice('/api/apps/templates/'.length));
        const template = { id, ...body };
        const templates = stateNs.state.presets.custom.map((t) => (String(t.id) === id ? template : t));
        return jsonResponse(200, { ok: true, template, templates });
      }
      if (method === 'GET' && u === '/api/apps/presets') {
        return jsonResponse(200, { ok: true, builtin: stateNs.state.presets.builtin, custom: stateNs.state.presets.custom });
      }
      return jsonResponse(200, { ok: true });
    };

    appsNs.initTemplatesModal();
    const modal = env.ensure('templates-modal');
    modal.hidden = true;
    modal.classList.add('hidden');
    const manageBtn = env.ensure('app-manage-templates');
    const manageClick = (manageBtn.listeners.get('click') || [])[0];
    assert.equal(typeof manageClick, 'function', '应绑定管理模板按钮');
    await manageClick({ target: manageBtn });
    assert.equal(modal.hidden, false, '点击管理模板应打开模态');
    assert.ok(!modal.classList.contains('hidden'));

    const listEl = env.ensure('templates-list');
    const listHtml = listEl.innerHTML;
    assert.match(listHtml, /data-template-section="builtin"/);
    assert.match(listHtml, /data-template-section="custom"/);
    assert.ok(listHtml.includes('面板&lt;自反代&gt;'), '内置预设名应转义');
    assert.ok(!listHtml.includes('面板<自反代>'), '不得输出未转义内置名');
    assert.ok(listHtml.includes('我的&lt;模板&gt;'), '自定义模板名应转义');
    assert.ok(!listHtml.includes('我的<模板>'), '不得输出未转义自定义名');
    assert.ok(listHtml.includes('my.example.test'), '应展示 customDomain');
    assert.match(listHtml, /data-template-edit="c1"/);
    assert.match(listHtml, /data-template-delete="c1"/);
    assert.doesNotMatch(listHtml, /data-template-edit="builtin:panel"/, '内置预设不得可编辑');
    assert.doesNotMatch(listHtml, /data-template-delete="builtin:panel"/, '内置预设不得可删除');

    const builtinStart = listHtml.indexOf('data-template-section="builtin"');
    const customStart = listHtml.indexOf('data-template-section="custom"');
    assert.ok(builtinStart >= 0 && customStart > builtinStart);
    const builtinSection = listHtml.slice(builtinStart, customStart);
    assert.doesNotMatch(builtinSection, /data-template-(edit|delete)=/, '内置预设区块不应出现编辑/删除按钮');
    assert.match(builtinSection, /只读|内置/);
    const customSection = listHtml.slice(customStart);
    assert.match(customSection, /data-template-edit="c1"/);
    assert.match(customSection, /data-template-delete="c1"/);

    // 内置预设保护：直接调用编辑/删除均拒绝
    assert.equal(appsNs.editTemplateById('builtin:panel'), false);
    assert.equal(await appsNs.deleteTemplateById('builtin:panel'), null);
    assert.match(env.ensure('toast-stack').innerHTML, /内置|只读|不可/);
    assert.equal(env.ensure('template-editor').hidden, true, '内置预设不得打开编辑器');

    // 列表委托点击编辑自定义模板：编辑器回填全部字段
    const listClick = (listEl.listeners.get('click') || [])[0];
    assert.equal(typeof listClick, 'function', '模板列表应绑定编辑/删除委托');
    const editStub = makeDelegationTarget('data-template-edit', 'c1', 'templateEdit');
    await listClick({ target: editStub });
    const editor = env.ensure('template-editor');
    assert.equal(editor.hidden, false, '点击编辑应显示编辑器');
    assert.equal(env.ensure('template-editing-id').value, 'c1');
    assert.match(env.ensure('template-editor-title').textContent, /编辑/);
    assert.equal(env.ensure('template-name').value, '我的<模板>');
    assert.equal(env.ensure('template-group').value, '测试');
    assert.equal(env.ensure('template-lucky-enabled').checked, true);
    assert.equal(env.ensure('template-esa-enabled').checked, false);
    assert.equal(env.ensure('template-web-auth').checked, true);
    assert.equal(env.ensure('template-path-prefix').value, '/my');
    assert.equal(env.ensure('template-target-hint').value, '10.0.0.1:80');
    assert.equal(env.ensure('template-custom-domain').value, 'my.example.test');

    // 修改并保存 -> PUT，字段含 customDomain 且规范化
    env.ensure('template-name').value = '更新后的模板';
    env.ensure('template-group').value = '生产';
    env.ensure('template-lucky-enabled').checked = false;
    env.ensure('template-esa-enabled').checked = true;
    env.ensure('template-web-auth').checked = false;
    env.ensure('template-path-prefix').value = '/new-path/';
    env.ensure('template-target-hint').value = ' 10.0.0.2:8080 ';
    env.ensure('template-custom-domain').value = 'NEW.Example.Test.';
    const saveBtn = env.ensure('template-save');
    const saveClick = (saveBtn.listeners.get('click') || [])[0];
    assert.equal(typeof saveClick, 'function', '应绑定保存模板按钮');
    const saved = await saveClick({ target: saveBtn });
    assert.ok(saved, '保存成功应返回模板');
    const putCall = calls.find((c) => c.method === 'PUT' && c.url === '/api/apps/templates/c1');
    assert.ok(putCall, '应 PUT /api/apps/templates/c1');
    assert.equal(putCall.body.name, '更新后的模板');
    assert.equal(putCall.body.group, '生产');
    assert.equal(putCall.body.luckyEnabled, false);
    assert.equal(putCall.body.esaEnabled, true);
    assert.equal(putCall.body.webAuth, false);
    assert.equal(putCall.body.pathPrefix, '/new-path');
    assert.equal(putCall.body.targetHint, '10.0.0.2:8080');
    assert.equal(putCall.body.customDomain, 'new.example.test');
    assert.match(env.ensure('template-status').textContent, /已保存/);
    assert.match(env.ensure('toast-stack').innerHTML, /已保存/);
    assert.ok(env.ensure('app-preset-select').innerHTML.includes('更新后的模板'), '保存后应刷新模板下拉');
    assert.ok(listEl.innerHTML.includes('new.example.test'), '保存后应刷新模板列表');
    assert.ok(!listEl.innerHTML.includes('我的&lt;模板&gt;'));

    // 非法 customDomain：阻止保存并给出可见错误
    env.ensure('template-custom-domain').value = 'bad domain <x>';
    const putCountBefore = calls.filter((c) => c.method === 'PUT').length;
    const invalidResult = await saveClick({ target: saveBtn });
    assert.equal(invalidResult, null, '非法 customDomain 不应保存');
    assert.equal(calls.filter((c) => c.method === 'PUT').length, putCountBefore, '非法域名不得发出 PUT');
    assert.match(env.ensure('template-status').textContent, /域名|格式/);
    assert.match(env.ensure('toast-stack').innerHTML, /域名|格式/);
    assert.equal(saveBtn.disabled, false, '校验失败后保存按钮应恢复可用');

    // 服务端错误：展示转义后错误，按钮恢复
    env.ensure('template-custom-domain').value = 'ok.example.test';
    putMode = 'fail';
    const failed = await saveClick({ target: saveBtn });
    assert.equal(failed, null);
    assert.match(env.ensure('template-status').textContent, /失败/);
    assert.ok(env.ensure('template-status').textContent.includes('模板保存失败 <x>') || env.ensure('toast-stack').innerHTML.includes('模板保存失败 &lt;x&gt;'));
    assert.ok(env.ensure('toast-stack').innerHTML.includes('模板保存失败 &lt;x&gt;'), '错误 toast 应转义');
    assert.equal(saveBtn.disabled, false);
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

test('G5 apps.js：新建模板 POST、保存表单携带 customDomain、删除二次确认、导入导出与下拉刷新', async () => {
  const env = createDomHarness();
  const realFetch = globalThis.fetch;
  try {
    const dir = copyJs('g5-crud');
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const appsNs = await import(pathToFileURL(path.join(dir, 'apps.js')).href);
    const builtin = [
      {
        id: 'builtin:panel',
        name: '面板自反代',
        group: '工具',
        luckyEnabled: true,
        esaEnabled: true,
        webAuth: false,
        pathPrefix: '/panel',
        targetHint: '127.0.0.1:8787',
        customDomain: '',
      },
    ];
    let serverCustom = [
      {
        id: 'c1',
        name: '我的模板',
        group: '测试',
        luckyEnabled: true,
        esaEnabled: false,
        webAuth: true,
        pathPrefix: '/my',
        targetHint: '10.0.0.1:80',
        customDomain: 'my.example.test',
      },
      {
        id: 'c2',
        name: '待删除模板',
        group: '工具',
        luckyEnabled: false,
        esaEnabled: true,
        webAuth: false,
        pathPrefix: '',
        targetHint: '',
        customDomain: '',
      },
    ];
    stateNs.state.presets = { builtin, custom: serverCustom.map((t) => ({ ...t })) };
    const calls = [];
    let seq = 0;
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = (opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : undefined;
      calls.push({ url: u, method, body });
      if (method === 'POST' && u === '/api/apps/templates') {
        const template = { id: `c-new-${++seq}`, ...body };
        serverCustom = [...serverCustom, template];
        return jsonResponse(200, { ok: true, template, templates: serverCustom.slice() });
      }
      if (method === 'DELETE' && u.startsWith('/api/apps/templates/')) {
        const id = decodeURIComponent(u.slice('/api/apps/templates/'.length));
        serverCustom = serverCustom.filter((t) => String(t.id) !== id);
        return jsonResponse(200, { ok: true, templates: serverCustom.slice() });
      }
      if (method === 'PUT' && u.startsWith('/api/apps/templates/')) {
        const id = decodeURIComponent(u.slice('/api/apps/templates/'.length));
        const template = { id, ...body };
        serverCustom = serverCustom.map((t) => (String(t.id) === id ? template : t));
        return jsonResponse(200, { ok: true, template, templates: serverCustom.slice() });
      }
      if (method === 'GET' && u === '/api/apps/presets') {
        return jsonResponse(200, { ok: true, builtin, custom: serverCustom.slice() });
      }
      return jsonResponse(200, { ok: true });
    };
    const confirm = installConfirmModal(env);
    const answerPrompt = async (value) => {
      await flush();
      assert.equal(env.ensure('confirm-modal').hidden, false, '应弹出输入框');
      const field = env.ensure('confirm-body').children.find((c) => c.tagName === 'INPUT');
      assert.ok(field, '输入弹窗应包含输入框');
      field.value = value;
      assert.equal(typeof confirm.okBtn.onclick, 'function');
      confirm.okBtn.onclick();
      await flush();
    };

    appsNs.initTemplatesModal();
    appsNs.openTemplatesModal();
    const listEl = env.ensure('templates-list');
    const selectEl = env.ensure('app-preset-select');

    // 新建自定义模板：POST /api/apps/templates，字段含 customDomain
    const newBtn = env.ensure('template-new');
    const newClick = (newBtn.listeners.get('click') || [])[0];
    assert.equal(typeof newClick, 'function', '应绑定新建模板按钮');
    newClick({ target: newBtn });
    assert.equal(env.ensure('template-editor').hidden, false);
    assert.equal(env.ensure('template-editing-id').value, '');
    assert.match(env.ensure('template-editor-title').textContent, /新建/);
    env.ensure('template-name').value = '新模板';
    env.ensure('template-group').value = '工具';
    env.ensure('template-lucky-enabled').checked = true;
    env.ensure('template-esa-enabled').checked = false;
    env.ensure('template-web-auth').checked = true;
    env.ensure('template-path-prefix').value = '/new';
    env.ensure('template-target-hint').value = '192.168.1.2:80';
    env.ensure('template-custom-domain').value = 'new.example.test';
    const saveClick = (env.ensure('template-save').listeners.get('click') || [])[0];
    assert.equal(typeof saveClick, 'function');
    const created = await saveClick({ target: env.ensure('template-save') });
    assert.ok(created && created.id, '新建应返回模板');
    const postCall = calls.find((c) => c.method === 'POST' && c.url === '/api/apps/templates');
    assert.ok(postCall, '应 POST /api/apps/templates');
    assert.equal(postCall.body.name, '新模板');
    assert.equal(postCall.body.group, '工具');
    assert.equal(postCall.body.luckyEnabled, true);
    assert.equal(postCall.body.esaEnabled, false);
    assert.equal(postCall.body.webAuth, true);
    assert.equal(postCall.body.pathPrefix, '/new');
    assert.equal(postCall.body.targetHint, '192.168.1.2:80');
    assert.equal(postCall.body.customDomain, 'new.example.test');
    assert.equal(stateNs.state.presets.custom.length, 3);
    assert.ok(selectEl.innerHTML.includes('新模板'), '新建后应刷新模板下拉');
    assert.ok(listEl.innerHTML.includes('data-template-edit="c-new-1"'), '新建后应刷新模板列表');

    // 删除：取消二次确认不删除
    const deleteStub = makeDelegationTarget('data-template-delete', 'c-new-1', 'templateDelete');
    const listClick = (listEl.listeners.get('click') || [])[0];
    assert.equal(typeof listClick, 'function');
    const delCountBefore = calls.filter((c) => c.method === 'DELETE').length;
    const cancelPromise = listClick({ target: deleteStub });
    await flush();
    assert.equal(confirm.modal.hidden, false, '删除应弹出二次确认');
    assert.match(confirm.body.textContent, /新模板/);
    assert.equal(typeof confirm.cancelBtn.onclick, 'function');
    confirm.cancelBtn.onclick();
    const cancelResult = await cancelPromise;
    assert.equal(cancelResult, null, '取消删除应返回 null');
    assert.equal(calls.filter((c) => c.method === 'DELETE').length, delCountBefore, '取消不应发 DELETE');
    assert.ok(stateNs.state.presets.custom.some((t) => t.id === 'c-new-1'), '取消后模板仍存在');
    assert.ok(selectEl.innerHTML.includes('新模板'));

    // 删除：确认后 DELETE、刷新列表与下拉
    const confirmPromise = listClick({ target: deleteStub });
    await flush();
    assert.equal(confirm.modal.hidden, false, '再次删除应重新弹出确认');
    assert.equal(typeof confirm.okBtn.onclick, 'function');
    confirm.okBtn.onclick();
    await confirmPromise;
    await flush();
    const deleteCall = calls.find((c) => c.method === 'DELETE' && c.url === '/api/apps/templates/c-new-1');
    assert.ok(deleteCall, '确认后应 DELETE /api/apps/templates/c-new-1');
    assert.ok(!stateNs.state.presets.custom.some((t) => t.id === 'c-new-1'), '删除后状态应移除');
    assert.ok(!selectEl.innerHTML.includes('新模板'), '删除后应刷新模板下拉');
    assert.ok(!listEl.innerHTML.includes('data-template-edit="c-new-1"'), '删除后应刷新模板列表');

    // 内置预设不可删除（不发请求）
    const deleteBeforeBuiltin = calls.filter((c) => c.method === 'DELETE').length;
    assert.equal(await appsNs.deleteTemplateById('builtin:panel'), null);
    assert.equal(calls.filter((c) => c.method === 'DELETE').length, deleteBeforeBuiltin);
    assert.match(env.ensure('toast-stack').innerHTML, /内置|只读|不可/);

    // 「另存为模板」：payload 必须包含 customDomain
    env.ensure('app-group').value = '表单分组';
    env.ensure('app-lucky-enabled').checked = true;
    env.ensure('app-esa-enabled').checked = true;
    env.ensure('app-web-auth').checked = false;
    env.ensure('app-path-prefix').value = '/form/';
    env.ensure('app-target').value = '192.168.1.9:9000';
    env.ensure('app-custom-domain').value = 'Form.Example.Test.';
    const formPromise = appsNs.saveTemplateFromForm();
    await answerPrompt('表单模板');
    const formSaved = await formPromise;
    assert.ok(formSaved && formSaved.id, '另存为模板应成功');
    const formPost = calls.find((c) => c.method === 'POST' && c.body && c.body.name === '表单模板');
    assert.ok(formPost, '应 POST 表单模板');
    assert.equal(formPost.body.customDomain, 'form.example.test');
    assert.equal(formPost.body.pathPrefix, '/form');
    assert.equal(formPost.body.targetHint, '192.168.1.9:9000');
    assert.equal(formPost.body.luckyEnabled, true);
    assert.equal(formPost.body.esaEnabled, true);
    assert.equal(formPost.body.webAuth, false);
    assert.ok(selectEl.innerHTML.includes('表单模板'), '另存后应刷新模板下拉');

    // 另存为模板：非法 customDomain 不提交
    env.ensure('app-custom-domain').value = 'bad domain <x>';
    const postCountBeforeInvalid = calls.filter((c) => c.method === 'POST').length;
    const badPromise = appsNs.saveTemplateFromForm();
    await answerPrompt('坏域名模板');
    const badSaved = await badPromise;
    assert.equal(badSaved, null, '非法自定义域名不应保存模板');
    assert.equal(calls.filter((c) => c.method === 'POST').length, postCountBeforeInvalid);
    assert.match(env.ensure('toast-stack').innerHTML, /域名|格式/);

    // 导出 JSON：包含 customDomain 字段并触发下载
    assert.equal(typeof appsNs.buildTemplatesExport, 'function');
    const exported = appsNs.buildTemplatesExport();
    assert.equal(exported.schema, 'edgelink-templates/v1');
    assert.ok(Array.isArray(exported.templates));
    const c1Export = exported.templates.find((t) => t.name === '我的模板');
    assert.ok(c1Export, '导出应包含自定义模板');
    assert.equal(c1Export.customDomain, 'my.example.test');
    assert.ok(exported.templates.every((t) => Object.prototype.hasOwnProperty.call(t, 'customDomain')));
    assert.equal(typeof appsNs.exportTemplatesJson, 'function');
    const downloadResult = appsNs.exportTemplatesJson();
    assert.ok(downloadResult && downloadResult.templates);
    const anchor = env.created.find((el) => el.download === 'edgelink-templates.json');
    assert.ok(anchor, '导出应创建下载链接 edgelink-templates.json');
    assert.ok(String(anchor.href).startsWith('blob:'), '下载链接应指向 Blob URL');

    // 解析导入 JSON（数组 / {templates}），拒绝非法格式
    assert.equal(typeof appsNs.parseTemplatesImportJson, 'function');
    const parsedOne = appsNs.parseTemplatesImportJson(
      JSON.stringify({
        schema: 'edgelink-templates/v1',
        templates: [
          {
            name: '导入模板A',
            group: '导入',
            luckyEnabled: true,
            esaEnabled: false,
            webAuth: true,
            pathPrefix: '/imp',
            targetHint: '10.0.0.9:80',
            customDomain: 'imp.example.test',
          },
        ],
      }),
    );
    assert.equal(parsedOne.length, 1);
    assert.equal(parsedOne[0].customDomain, 'imp.example.test');
    assert.throws(() => appsNs.parseTemplatesImportJson('not-json'), /JSON/);
    assert.throws(() => appsNs.parseTemplatesImportJson(JSON.stringify({ foo: 1 })), /模板/);

    // 导入：合法模板 POST，非法域名跳过并反馈；导入后刷新状态/下拉/列表
    assert.equal(typeof appsNs.importTemplatesFromText, 'function');
    const importText = JSON.stringify([
      {
        name: '导入模板A',
        group: '导入',
        luckyEnabled: true,
        esaEnabled: false,
        webAuth: true,
        pathPrefix: '/imp',
        targetHint: '10.0.0.9:80',
        customDomain: 'imp.example.test',
      },
      { name: '坏模板', customDomain: 'bad domain' },
    ]);
    const importResult = await appsNs.importTemplatesFromText(importText);
    assert.equal(importResult.imported, 1, '应导入 1 个合法模板');
    assert.equal(importResult.failed.length, 1, '应记录 1 个非法模板');
    const importPost = calls.find((c) => c.method === 'POST' && c.body && c.body.name === '导入模板A');
    assert.ok(importPost, '导入合法模板应 POST');
    assert.equal(importPost.body.customDomain, 'imp.example.test');
    assert.ok(stateNs.state.presets.custom.some((t) => t.name === '导入模板A'));
    assert.ok(selectEl.innerHTML.includes('导入模板A'), '导入后应刷新模板下拉');
    assert.ok(listEl.innerHTML.includes('data-template-edit='), '导入后应刷新模板列表');
    assert.match(env.ensure('toast-stack').innerHTML, /导入/);
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

// ============================================================
// G6：全局命令面板与键盘可达性
// ============================================================

test('G6 静态：命令面板容器、无依赖模块、main.js 事件/动作接线与 SW 预缓存', () => {
  const html = readPublic('index.html');
  for (const id of ['command-palette', 'command-palette-input', 'command-palette-list']) {
    assert.ok(html.includes(`id="${id}"`), `index.html 应包含 #${id}`);
  }
  const paletteSrc = readPublic('js/command-palette.js');
  assert.doesNotMatch(paletteSrc, /^\s*import\s/m, 'command-palette.js 应为无依赖模块');
  assert.doesNotMatch(paletteSrc, /\brequire\s*\(/, 'command-palette.js 不应使用 require');
  assert.match(paletteSrc, /edgelink:open-app/);
  assert.match(paletteSrc, /edgelink:diagnose-app/);
  assert.match(paletteSrc, /edgelink:command/);
  assert.match(paletteSrc, /escapeHtml|function\s+esc\s*\(/);
  assert.match(paletteSrc, /ArrowDown/);
  assert.match(paletteSrc, /ArrowUp/);
  assert.match(paletteSrc, /Escape/);

  const mainSrc = readPublic('js/main.js');
  assert.match(mainSrc, /import\s*\{[^}]*\binitCommandPalette\b[^}]*\}\s*from\s*['"]\.\/command-palette\.js['"]/);
  assert.match(mainSrc, /initCommandPalette\s*\(/);
  assert.match(mainSrc, /getApps\s*:/);
  assert.match(mainSrc, /edgelink:command/);
  assert.match(mainSrc, /window\.addEventListener\(\s*['"]edgelink:open-app['"]/);
  assert.match(mainSrc, /window\.addEventListener\(\s*['"]edgelink:diagnose-app['"]/);
  assert.match(mainSrc, /initAppCardKeyboard\s*\(/);
  assert.match(mainSrc, /app-cards/);
  for (const cmd of [
    'navigate',
    'theme',
    'deploy-plan',
    'recheck-app',
    'health-run',
    'refresh-alerts',
    'open-certs',
    'refresh-certs',
  ]) {
    assert.ok(mainSrc.includes(`'${cmd}'`), `main.js 命令处理应覆盖 ${cmd}`);
  }
  assert.match(mainSrc, /deployApps\s*\(/);
  assert.match(mainSrc, /recheckApp\s*\(/);
  assert.match(mainSrc, /runAppHealth\s*\(/);
  assert.match(mainSrc, /refreshAlerts\s*\(/);
  assert.match(mainSrc, /openCertsModal\s*\(/);
  assert.match(mainSrc, /refreshCertsStatus\s*\(/);

  const sw = readPublic('sw.js');
  assert.match(sw, /['"]\/js\/command-palette\.js['"]/, 'PRECACHE 应包含 /js/command-palette.js');
  const css = readPublic('style.css');
  assert.match(css, /\.command-palette\b/);
  assert.match(css, /\.command-palette-item\b/);
  assert.match(css, /\.app-card:focus-visible\b|\.app-card:focus\b/);
});

test('G6 command-palette：Ctrl/Cmd+K 开关、字段过滤、键盘导航、动作事件、转义与输入框豁免', async () => {
  const env = createDomHarness();
  try {
    const dir = copyJs('g6-palette');
    const paletteNs = await import(pathToFileURL(path.join(dir, 'command-palette.js')).href);
    for (const name of [
      'initCommandPalette',
      'buildPaletteItems',
      'filterPaletteItems',
      'openCommandPalette',
      'closeCommandPalette',
      'getCommandPaletteState',
    ]) {
      assert.equal(typeof paletteNs[name], 'function', `command-palette.js 应导出 ${name}`);
    }
    const apps = [
      {
        id: 'app-a',
        name: '博客主站',
        prefix: 'blog',
        customDomain: 'blog.example.test',
        target: '192.168.1.10:8080',
        group: '个人',
      },
      {
        id: 'app-b',
        name: 'Git <img src=x onerror=1>',
        prefix: 'git',
        customDomain: 'git.example.test',
        target: '192.168.1.11:3000',
        group: '工具',
      },
    ];
    paletteNs.initCommandPalette({ getApps: () => apps });
    const root = env.ensure('command-palette');
    root.hidden = true;
    root.classList.add('hidden');
    const input = env.ensure('command-palette-input');
    const list = env.ensure('command-palette-list');
    const search = env.ensure('app-search');

    // 纯过滤：按 name / prefix / customDomain / target / group 命中
    const items = paletteNs.buildPaletteItems(apps);
    assert.ok(Array.isArray(items) && items.length >= 8);
    for (const query of ['博客', 'blog', 'blog.example.test', '192.168.1.10:8080', '个人']) {
      const filtered = paletteNs.filterPaletteItems(items, query);
      assert.ok(filtered.length > 0, `查询「${query}」应有结果`);
      assert.ok(filtered.every((it) => it.appId === 'app-a'), `查询「${query}」应只命中 app-a`);
    }
    const customFiltered = paletteNs.filterPaletteItems(items, 'git.example.test');
    assert.ok(customFiltered.length > 0 && customFiltered.every((it) => it.appId === 'app-b'));
    const labels = items.map((it) => it.label).join('\n');
    for (const re of [/概览/, /主题/, /诊断/, /部署/, /重新探测/, /刷新告警/, /查看证书状态/, /立即刷新证书/]) {
      assert.match(labels, re, '命令列表应包含对应动作');
    }

    // Ctrl+K 在普通输入框中也可打开；打开后聚焦输入框并渲染转义列表
    const otherInput = env.document.createElement('input');
    const evOpen = dispatchDocumentKey(env, { key: 'k', ctrlKey: true, target: otherInput });
    assert.equal(evOpen.defaultPrevented, true, 'Ctrl+K 应阻止默认行为');
    assert.equal(root.hidden, false, 'Ctrl+K 应打开命令面板');
    assert.ok(!root.classList.contains('hidden'));
    assert.ok(input.focusCalls.length >= 1, '打开后应聚焦命令输入框');
    assert.equal(input.value, '');
    const openHtml = list.innerHTML;
    assert.match(openHtml, /command-palette-item/);
    assert.match(openHtml, /command-palette-item active/, '默认首项应为激活态');
    assert.ok(openHtml.includes('博客主站'));
    assert.ok(openHtml.includes('&lt;img src=x onerror=1&gt;'), '应用名称应 escapeHtml');
    assert.ok(!openHtml.includes('<img src=x'), '命令面板不得输出未转义 HTML');

    // 输入过滤
    input.value = 'blog.example.test';
    input.dispatchEvent({ type: 'input' });
    const filteredHtml = list.innerHTML;
    assert.ok(filteredHtml.includes('博客主站'));
    assert.ok(!filteredHtml.includes('Git'));
    assert.ok(!filteredHtml.includes('刷新告警'));

    // 再次 Ctrl+K 关闭
    const evClose = dispatchDocumentKey(env, { key: 'k', ctrlKey: true, target: input });
    assert.equal(evClose.defaultPrevented, true);
    assert.equal(root.hidden, true);
    assert.ok(root.classList.contains('hidden'));

    // Cmd+K（metaKey）打开，方向键上/下移动与首尾循环
    dispatchDocumentKey(env, { key: 'k', metaKey: true, target: env.document.body });
    assert.equal(root.hidden, false);
    let snap = paletteNs.getCommandPaletteState();
    assert.equal(snap.open, true);
    assert.equal(snap.activeIndex, 0);
    assert.ok(snap.count >= 8);
    dispatchDocumentKey(env, { key: 'ArrowDown', target: input });
    snap = paletteNs.getCommandPaletteState();
    assert.equal(snap.activeIndex, 1, 'ArrowDown 应下移选中项');
    assert.match(
      list.innerHTML,
      /command-palette-item active[^>]*data-palette-index="1"|data-palette-index="1"[^>]*command-palette-item active/,
      '活动项应有 active 样式并标记索引',
    );
    dispatchDocumentKey(env, { key: 'ArrowDown', target: input });
    assert.equal(paletteNs.getCommandPaletteState().activeIndex, 2);
    dispatchDocumentKey(env, { key: 'ArrowUp', target: input });
    assert.equal(paletteNs.getCommandPaletteState().activeIndex, 1);
    dispatchDocumentKey(env, { key: 'ArrowUp', target: input });
    assert.equal(paletteNs.getCommandPaletteState().activeIndex, 0);
    dispatchDocumentKey(env, { key: 'ArrowUp', target: input });
    assert.equal(paletteNs.getCommandPaletteState().activeIndex, snap.count - 1, '首项 ArrowUp 应循环到末项');

    // Esc 关闭
    const evEsc = dispatchDocumentKey(env, { key: 'Escape', target: input });
    assert.equal(evEsc.defaultPrevented, true);
    assert.equal(root.hidden, true);

    // 输入框豁免：非输入态 '/' 聚焦 #app-search；输入框/对话框内不拦截
    const slashBefore = search.focusCalls.length;
    const evSlashInput = dispatchDocumentKey(env, { key: '/', target: otherInput });
    assert.equal(evSlashInput.defaultPrevented, false, '输入框内 / 不应被拦截');
    assert.equal(search.focusCalls.length, slashBefore, '输入框内 / 不应跳焦点');
    const dialog = {
      tagName: 'DIV',
      getAttribute: () => null,
      closest(sel) {
        return String(sel).includes('modal') || String(sel).includes('dialog') ? dialog : null;
      },
    };
    const evSlashDialog = dispatchDocumentKey(env, { key: '/', target: dialog });
    assert.equal(evSlashDialog.defaultPrevented, false, '对话框内 / 不应被拦截');
    assert.equal(search.focusCalls.length, slashBefore, '对话框内 / 不应跳焦点');
    const evSlash = dispatchDocumentKey(env, { key: '/', target: env.document.body });
    assert.equal(evSlash.defaultPrevented, true, '非输入态 / 应处理');
    assert.ok(search.focusCalls.length > slashBefore, '非输入态 / 应聚焦 #app-search');

    // 对话框中 Ctrl+K 仍可打开；面板打开但焦点在其他输入框时不拦截箭头/Enter
    const evDialogOpen = dispatchDocumentKey(env, { key: 'k', ctrlKey: true, target: dialog });
    assert.equal(evDialogOpen.defaultPrevented, true);
    assert.equal(root.hidden, false);
    const events = [];
    for (const type of ['edgelink:open-app', 'edgelink:diagnose-app', 'edgelink:command']) {
      env.window.addEventListener(type, (ev) => events.push({ type: ev.type, detail: ev.detail }));
    }
    const otherArrow = dispatchDocumentKey(env, { key: 'ArrowDown', target: otherInput });
    assert.equal(otherArrow.defaultPrevented, false, '焦点在其他输入框时方向键不应被命令面板拦截');
    const otherEnter = dispatchDocumentKey(env, { key: 'Enter', target: otherInput });
    assert.equal(otherEnter.defaultPrevented, false, '焦点在其他输入框时 Enter 不应触发命令');
    assert.equal(events.length, 0);
    assert.equal(root.hidden, false, '未被拦截时面板应保持打开');
    dispatchDocumentKey(env, { key: 'Escape', target: otherInput });
    assert.equal(root.hidden, true);

    // 动作执行：应用/诊断派发既有事件，页面/主题/部署/重测/告警/证书派发命令事件
    const runQuery = async (query) => {
      const openEv = dispatchDocumentKey(env, { key: 'k', ctrlKey: true, target: env.document.body });
      assert.equal(openEv.defaultPrevented, true);
      assert.equal(root.hidden, false, `打开面板以执行「${query}」`);
      input.value = query;
      input.dispatchEvent({ type: 'input' });
      const start = events.length;
      const ev = dispatchDocumentKey(env, { key: 'Enter', target: input });
      assert.equal(ev.defaultPrevented, true, `执行「${query}」应阻止默认行为`);
      await flush(2);
      assert.equal(root.hidden, true, `执行「${query}」后应关闭面板`);
      return events.slice(start);
    };
    const cases = [
      { query: '打开应用 博客', type: 'edgelink:open-app', detail: { appId: 'app-a' } },
      { query: '诊断 博客', type: 'edgelink:diagnose-app', detail: { appId: 'app-a' } },
      { query: '同步 博客', type: 'edgelink:command', detail: { command: 'deploy-plan', appId: 'app-a' } },
      { query: '重新探测 博客', type: 'edgelink:command', detail: { command: 'recheck-app', appId: 'app-a' } },
      { query: '切换到 概览', type: 'edgelink:command', detail: { command: 'navigate', page: 'overview' } },
      { query: '主题 终端', type: 'edgelink:command', detail: { command: 'theme', theme: 'terminal' } },
      { query: '刷新告警', type: 'edgelink:command', detail: { command: 'refresh-alerts' } },
      { query: '查看证书状态', type: 'edgelink:command', detail: { command: 'open-certs' } },
      { query: '立即刷新证书', type: 'edgelink:command', detail: { command: 'refresh-certs' } },
      { query: '连通自检', type: 'edgelink:command', detail: { command: 'health-run' } },
      { query: '一键部署', type: 'edgelink:command', detail: { command: 'deploy-plan' } },
    ];
    for (const item of cases) {
      const got = await runQuery(item.query);
      assert.ok(got.length >= 1, `查询「${item.query}」应命中命令`);
      const match = got.find((g) => g.type === item.type);
      assert.ok(match, `查询「${item.query}」应派发 ${item.type}`);
      assert.deepEqual(match.detail, item.detail, `查询「${item.query}」事件 detail 不符`);
    }

    // 无匹配时显示空态，不报错
    dispatchDocumentKey(env, { key: 'k', ctrlKey: true, target: env.document.body });
    input.value = 'zzz-no-such-command-zzz';
    input.dispatchEvent({ type: 'input' });
    assert.match(list.innerHTML, /没有匹配|无匹配|空/);
    const evNoMatch = dispatchDocumentKey(env, { key: 'Enter', target: input });
    assert.equal(evNoMatch.defaultPrevented, true, '无匹配时 Enter 仍由面板消费');
    assert.equal(root.hidden, false, '无匹配时 Enter 不应关闭面板');
    paletteNs.closeCommandPalette();
  } finally {
    env.restore();
  }
});

test('G6 apps.js：应用卡片委托 keydown 支持 Enter/Space 打开，按钮/输入控件不误触', async () => {
  const env = createDomHarness();
  try {
    const dir = copyJs('g6-cards');
    const appsNs = await import(pathToFileURL(path.join(dir, 'apps.js')).href);
    assert.equal(typeof appsNs.initAppCardKeyboard, 'function');
    assert.equal(typeof appsNs.handleAppCardKeydown, 'function');
    const grid = env.ensure('app-cards');
    const opened = [];
    assert.equal(appsNs.initAppCardKeyboard((id) => opened.push(id)), true);
    const handler = (grid.listeners.get('keydown') || [])[0];
    assert.equal(typeof handler, 'function', '应在 #app-cards 上委托 keydown');
    assert.equal(appsNs.initAppCardKeyboard((id) => opened.push('dup:' + id)), false, '重复初始化不应重复绑定');
    assert.equal((grid.listeners.get('keydown') || []).length, 1);

    const cardTarget = (id) => {
      const target = {
        dataset: { appId: id },
        tagName: 'DIV',
        closest(sel) {
          const s = String(sel);
          if (
            s.includes('button') ||
            s.includes('input') ||
            s.includes('[data-card-action]') ||
            s.includes('.app-card-select')
          ) {
            return null;
          }
          if (s === '.app-card') return target;
          return null;
        },
      };
      return target;
    };
    const keyEvent = (key, target) => ({
      key,
      target,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    });
    const cardA = cardTarget('app-a');
    const evEnter = keyEvent('Enter', cardA);
    handler(evEnter);
    assert.equal(evEnter.defaultPrevented, true, 'Enter 打开抽屉应阻止默认行为');
    assert.deepEqual(opened, ['app-a']);
    const evSpace = keyEvent(' ', cardA);
    handler(evSpace);
    assert.equal(evSpace.defaultPrevented, true, 'Space 打开抽屉应阻止默认行为');
    assert.deepEqual(opened, ['app-a', 'app-a']);
    const evOther = keyEvent('a', cardA);
    handler(evOther);
    assert.equal(evOther.defaultPrevented, false);
    assert.deepEqual(opened, ['app-a', 'app-a']);

    // 卡片内部的按钮/复选框聚焦按 Enter/Space 不应打开抽屉
    const buttonTarget = {
      dataset: {},
      tagName: 'BUTTON',
      closest(sel) {
        const s = String(sel);
        if (s.includes('button') || s.includes('[data-card-action]')) return buttonTarget;
        if (s === '.app-card') return cardA;
        return null;
      },
    };
    const evButton = keyEvent('Enter', buttonTarget);
    handler(evButton);
    assert.equal(evButton.defaultPrevented, false);
    assert.deepEqual(opened, ['app-a', 'app-a'], '卡片内按钮按 Enter 不应打开抽屉');

    // 无效按键/非卡片目标安全忽略
    const evInvalid = keyEvent('Enter', { tagName: 'DIV', closest: () => null });
    handler(evInvalid);
    assert.equal(evInvalid.defaultPrevented, false);
    assert.deepEqual(opened, ['app-a', 'app-a']);

    const appsSrc = readPublic('js/apps.js');
    assert.match(appsSrc, /role="button"/);
    assert.match(appsSrc, /tabindex="0"/);
  } finally {
    env.restore();
  }
});

// ============================================================
// G7：性能趋势图交互化、可用率趋势与 CSV 导出
// ============================================================

test('G7 charts.js：坐标映射、首尾时间刻度、失败标记/图例、每行可用率与延迟/可用率模式', async () => {
  const env = createDomHarness();
  try {
    const dir = copyJs('g7-charts');
    const chartsNs = await import(pathToFileURL(path.join(dir, 'charts.js')).href);
    const base = Date.UTC(2026, 11, 21, 0, 0, 0);
    const points = [
      { t: base, latency: 10, status: 200, ok: true },
      { t: base + 60000, latency: 20, status: 200, ok: true },
      { t: base + 120000, latency: 0, status: 0, ok: false },
    ];

    // 样本坐标映射
    assert.equal(typeof chartsNs.sampleCoords, 'function');
    const coords = chartsNs.sampleCoords(points, 240, 28);
    assert.equal(coords.length, 3);
    assert.equal(coords[0].x, 0);
    assert.equal(coords[2].x, 240);
    assert.ok(coords[1].y < coords[0].y, '更大延迟应映射到更高位置');
    assert.ok(coords[2].y > coords[1].y, '失败/0 延迟样本应靠下');
    assert.equal(coords[0].failed, false);
    assert.equal(coords[2].failed, true);
    assert.equal(coords[0].t, base);
    assert.equal(coords[0].latency, 10);
    assert.equal(coords[0].status, 200);
    assert.equal(coords[0].ok, true);

    // buildSparkline 保持既有调用兼容，同时输出样本命中点与 tooltip 信息
    const svg = chartsNs.buildSparkline(points, { width: 240, height: 28, className: 'perf-line-svg-path' });
    assert.match(svg, /viewBox="0 0 240 28"/);
    assert.match(svg, /class="perf-line-svg-path"/);
    assert.match(svg, /perf-line-fail-seg|perf-line-fail/);
    assert.match(svg, /perf-line-fail-dot/);
    assert.match(svg, /perf-sample-hit/);
    assert.ok(svg.includes(`data-t="${base}"`));
    assert.ok(svg.includes('data-latency="10"'));
    assert.ok(svg.includes('data-status="200"'));
    assert.ok(svg.includes('data-ok="true"'));
    assert.match(svg, /时间：/);
    assert.match(svg, /延迟：10ms/);
    assert.match(svg, /正常/);
    const defaultSvg = chartsNs.buildSparkline(points);
    assert.match(defaultSvg, /viewBox="0 0 240 28"/, '默认调用仍使用 240x28');
    assert.match(chartsNs.buildSparkline([]), /<svg[^>]*><\/svg>/, '空序列应返回空 SVG');

    // 可用率口径（与后端 summarizeAppHistory 一致）
    assert.equal(typeof chartsNs.isOkSample, 'function');
    assert.equal(chartsNs.isOkSample({ ok: true }), true);
    assert.equal(chartsNs.isOkSample({ ok: false }), false);
    assert.equal(chartsNs.isOkSample({ status: 200 }), true);
    assert.equal(chartsNs.isOkSample({ status: 0 }), false);
    assert.equal(chartsNs.computeUptime([{ ok: true }, { ok: false }, { ok: true }]), 0.6667);
    assert.equal(chartsNs.computeUptime([{ status: 200 }, { status: 0 }, { ok: false }]), 0.3333);
    assert.equal(chartsNs.computeUptime([]), null);
    assert.equal(chartsNs.computeUptime(null), null);
    assert.equal(chartsNs.formatUptime(0.6667), '66.7%');
    assert.equal(chartsNs.formatUptime(1), '100.0%');
    assert.equal(chartsNs.formatUptime(null), '—');

    // 时间刻度
    const tick1h = chartsNs.formatPerfTick(base, 3600000);
    const tickLong = chartsNs.formatPerfTick(base, 24 * 3600000);
    assert.match(tick1h, /^\d{2}:\d{2}$/);
    assert.match(tickLong, /^\d{2}-\d{2} \d{2}:\d{2}$/);
    assert.notEqual(
      chartsNs.formatPerfTick(base, 3600000),
      chartsNs.formatPerfTick(base + 3600000, 3600000),
      '不同时间应生成不同刻度',
    );

    const container = env.ensure('perf-line-chart');
    env.ensure('perf-tooltip');
    const meta = { 'app-a': { name: '博客 <img src=x>' }, 'app-b': { name: 'Git 服务' } };
    const series = {
      'app-a:cdn': points,
      'app-b:cdn': [
        { t: base, latency: 30, status: 200, ok: true },
        { t: base + 60000, latency: 0, status: 502, ok: false },
      ],
      'app-a:nas': [{ t: base, latency: 99, status: 200, ok: true }],
    };
    chartsNs.renderPerfLineChart(container, series, meta, {
      mode: 'latency',
      rangeMs: 3600000,
      now: base + 120000,
    });
    const html = container.innerHTML;
    assert.equal(
      (html.match(/class="perf-line-row\b/g) || []).length,
      2,
      '只应渲染 :cdn 序列（忽略 :nas）的 2 行',
    );
    assert.ok(!html.includes('博客 <img src=x>'), '应用名应转义');
    assert.ok(html.includes('博客 &lt;img src=x&gt;'));
    assert.ok(html.includes('Git 服务'));
    assert.match(html, /data-perf-mode="latency"|mode-latency/);
    assert.match(html, /perf-legend/);
    assert.ok(html.includes('失败'), '图例应包含失败标记说明');
    assert.match(html, /perf-tick/);
    assert.ok(html.includes(tick1h), '应展示首个样本时间刻度');
    assert.ok(html.includes(chartsNs.formatPerfTick(base + 120000, 3600000)), '应展示末尾样本时间刻度');
    assert.ok(html.includes('66.7%'), 'app-a 可用率应为 66.7%');
    assert.ok(html.includes('50.0%'), 'app-b 可用率应为 50.0%');
    assert.match(html, /perf-sample-hit/);
    assert.match(html, /perf-line-fail-dot/);
    assert.match(html, /perf-line-fail/);
    assert.match(html, /perf-line-svg-path/);
    assert.ok(
      container.classList.contains('mode-latency') || container.dataset.perfMode === 'latency',
      '容器应体现延迟模式',
    );

    // 可用率模式
    chartsNs.renderPerfLineChart(container, series, meta, {
      mode: 'uptime',
      rangeMs: 7 * 24 * 3600000,
      now: base + 120000,
    });
    const upHtml = container.innerHTML;
    assert.match(upHtml, /data-perf-mode="uptime"|mode-uptime/);
    assert.ok(upHtml.includes('66.7%'));
    assert.ok(upHtml.includes('50.0%'));
    assert.match(upHtml, /perf-line-fail-dot/);
    assert.match(upHtml, /perf-legend/);
    assert.ok(upHtml.includes(chartsNs.formatPerfTick(base, 7 * 24 * 3600000)));
    assert.ok(
      container.classList.contains('mode-uptime') || container.dataset.perfMode === 'uptime',
      '容器应体现可用率模式',
    );
    assert.match(upHtml, /正常|失败/, '可用率模式末列应展示状态文本');
  } finally {
    env.restore();
  }
});

test('G7 charts.js：tooltip 悬停/移出/点按固定、转义与 CSV 导出', async () => {
  const env = createDomHarness();
  try {
    const dir = copyJs('g7-tooltip');
    const chartsNs = await import(pathToFileURL(path.join(dir, 'charts.js')).href);
    const base = Date.UTC(2026, 11, 21, 1, 2, 3);
    const tooltip = env.ensure('perf-tooltip');
    tooltip.hidden = true;
    const container = env.ensure('perf-line-chart');
    const points = [
      { t: base, latency: 10, status: 200, ok: true },
      { t: base + 60000, latency: 20, status: 200, ok: true },
      { t: base + 120000, latency: 0, status: 0, ok: false },
    ];
    chartsNs.renderPerfLineChart(
      container,
      { 'app-a:cdn': points },
      { 'app-a': { name: '应用A' } },
      { mode: 'latency', rangeMs: 3600000, now: base + 120000 },
    );
    const over = (container.listeners.get('mouseover') || [])[0];
    const out = (container.listeners.get('mouseout') || [])[0];
    const click = (container.listeners.get('click') || [])[0];
    assert.equal(typeof over, 'function', '应绑定 mouseover 显示 tooltip');
    assert.equal(typeof out, 'function', '应绑定 mouseout 隐藏 tooltip');
    assert.equal(typeof click, 'function', '应绑定 click 支持移动端点按 tooltip');

    // 悬停成功样本
    const hitSuccess = makeSampleHit({ t: base + 60000, latency: 20, status: 200, ok: true });
    over({ target: hitSuccess });
    assert.equal(tooltip.hidden, false, '悬停样本应显示 tooltip');
    const tip1 = tooltip.innerHTML;
    assert.ok(tip1.includes(chartsNs.formatLocalDateTime(base + 60000)), 'tooltip 应显示本地时间');
    assert.ok(tip1.includes('20ms'), 'tooltip 应显示延迟');
    assert.ok(tip1.includes('200'));
    assert.ok(tip1.includes('正常'));
    assert.ok(tooltip.style.left !== undefined && tooltip.style.left !== '', 'tooltip 应定位');
    out({ target: hitSuccess, relatedTarget: null });
    assert.equal(tooltip.hidden, true, '移出后应隐藏 tooltip');

    // 悬停失败样本
    const hitFail = makeSampleHit({ t: base + 120000, latency: 0, status: 0, ok: false });
    over({ target: hitFail });
    assert.equal(tooltip.hidden, false);
    const tip2 = tooltip.innerHTML;
    assert.ok(tip2.includes(chartsNs.formatLocalDateTime(base + 120000)));
    assert.ok(tip2.includes('失败'), '失败样本 tooltip 应显示失败');
    assert.ok(tip2.includes('0ms'));
    out({ target: hitFail, relatedTarget: null });
    assert.equal(tooltip.hidden, true);

    // 移动端点按：点击样本显示并固定，移出不清除；点击非样本区域关闭
    click({ target: hitFail });
    assert.equal(tooltip.hidden, false, '点按样本应显示 tooltip');
    out({ target: hitFail, relatedTarget: null });
    assert.equal(tooltip.hidden, false, '点按固定后 mouseout 不应立即隐藏');
    click({ target: {} });
    assert.equal(tooltip.hidden, true, '点击非样本区域应关闭 tooltip');

    // tooltip 动态文本转义与非法时间降级
    const evilSample = { t: base, latency: 12, status: '<b>500</b>', ok: false };
    const evilText = chartsNs.formatSampleTooltip(evilSample);
    assert.ok(evilText.includes('失败'));
    const evilHtml = chartsNs.renderSampleTooltipHtml(evilSample);
    assert.ok(evilHtml.includes('&lt;b&gt;500&lt;/b&gt;'), 'tooltip 动态文本应转义');
    assert.ok(!evilHtml.includes('<b>500</b>'), 'tooltip 不得输出未转义 HTML');
    const invalidTime = chartsNs.formatSampleTooltip({ t: 'not-a-time', latency: null, status: '' });
    assert.match(invalidTime, /—/);

    // CSV 导出：表头、ISO 时间、ok 口径、非 :cdn 过滤与字段转义
    assert.equal(typeof chartsNs.buildPerfCsv, 'function');
    assert.equal(typeof chartsNs.exportPerfCsv, 'function');
    const series = {
      'app-a:cdn': [
        { t: 1700000000000, latency: 12.5, status: 200, ok: true },
        { t: 1700000001000, status: 0, ok: false },
        { t: 1700000002000, latency: 20, status: 200 },
      ],
      'app-a:nas': [{ t: 1700000000000, latency: 5, status: 200, ok: true }],
      'app,"<x>":cdn': [{ t: 1700000003000, latency: 7, status: 0, ok: false }],
    };
    const csv = chartsNs.buildPerfCsv(series, {});
    const lines = csv.split('\n');
    assert.equal(lines[0], 't,time,appId,latencyMs,ok,status');
    assert.equal(lines.length, 5, '表头 + 3 条 app-a + 1 条转义 appId；忽略 :nas');
    assert.ok(lines.includes('1700000000000,2023-11-14T22:13:20.000Z,app-a,12.5,true,200'));
    assert.ok(lines.includes('1700000001000,2023-11-14T22:13:21.000Z,app-a,,false,0'));
    assert.ok(lines.includes('1700000002000,2023-11-14T22:13:22.000Z,app-a,20,true,200'));
    assert.ok(
      lines.includes('1700000003000,2023-11-14T22:13:23.000Z,"app,""<x>""",7,false,0'),
      'appId 含逗号/引号时应按 CSV 规则转义',
    );
    assert.ok(!csv.split('\n').some((l) => l.includes('app-a,5,true,200')), '不应导出 :nas 序列');

    const exportResult = chartsNs.exportPerfCsv(series, {}, { filename: 'perf-test.csv' });
    assert.equal(exportResult.rows, 4);
    assert.equal(exportResult.filename, 'perf-test.csv');
    assert.equal(exportResult.csv, csv);
    const anchor = env.created.find((el) => el.download === 'perf-test.csv');
    assert.ok(anchor, '导出应创建下载链接');
    assert.ok(String(anchor.href).startsWith('blob:'), '下载链接应指向 Blob URL');
    assert.equal(chartsNs.exportPerfCsv({}, {}, {}).rows, 0);
  } finally {
    env.restore();
  }
});

test('G7 静态：index.html 模式切换/导出按钮、main.js 传参与导出接线、样式类', () => {
  const html = readPublic('index.html');
  assert.ok(html.includes('id="perf-export"'), 'index.html 应包含性能导出按钮');
  assert.match(html, /data-perf-mode="latency"/);
  assert.match(html, /data-perf-mode="uptime"/);
  assert.match(html, /延迟/);
  assert.match(html, /可用率/);

  const mainSrc = readPublic('js/main.js');
  assert.match(
    mainSrc,
    /import\s*\{[^}]*\bexportPerfCsv\b[^}]*\}\s*from\s*['"]\.\/charts\.js['"]/,
    'main.js 应从 charts.js 引入 exportPerfCsv',
  );
  assert.match(mainSrc, /data-perf-mode/);
  assert.match(mainSrc, /perfMode/);
  assert.match(mainSrc, /perf-export/);
  assert.match(mainSrc, /exportPerfCsv\s*\(/);
  const perfRegion = mainSrc.slice(mainSrc.indexOf('async function refreshPerf()'));
  assert.ok(perfRegion.length > 0);
  assert.match(perfRegion, /mode:\s*perfMode/, 'refreshPerf 应传递当前图表模式');
  assert.match(perfRegion, /rangeMs:\s*perfRangeMs/, 'refreshPerf 应传递当前时间窗口');
  assert.match(perfRegion, /renderPerfLineChart\(/);
  assert.match(perfRegion, /:cdn/, 'refreshPerf 应保留 :cdn 序列过滤');

  const css = readPublic('style.css');
  for (const cls of ['.perf-tooltip', '.perf-tick', '.perf-legend', '.perf-mode-btn']) {
    assert.ok(css.includes(cls), `style.css 应包含 ${cls}`);
  }
});
