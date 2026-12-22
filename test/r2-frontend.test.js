// 第二轮前端审查修复回归（D1-D11 + B7 前端部分）。
// 纯离线：复制 public/js 到临时目录按 ESM 加载，最小 DOM stub + fetch mock；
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `edgelink-r2fe-${tag}-`));
  tmpRoots.push(dir);
  fs.cpSync(JS_DIR, dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
  return dir;
}

function sliceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `未找到起始标记：${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `未找到结束标记：${endMarker}`);
  return source.slice(start, end);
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
async function waitFor(predicate, timeoutMs = 2500) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor 超时');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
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
    _reset: null,
    _closest: null,
    _querySelector: null,
    _querySelectorAll: null,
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
    closest(selector) {
      if (typeof el._closest === 'function') return el._closest(selector);
      return null;
    },
    matches(selector) {
      const s = String(selector || '').trim();
      if (!s) return false;
      if (s.startsWith('#')) return el.id === s.slice(1);
      if (/^\.[A-Za-z0-9_-]+$/.test(s)) return classList.contains(s.slice(1));
      const attr = s.match(/^\[([A-Za-z0-9_-]+)\]$/);
      if (attr) return Object.prototype.hasOwnProperty.call(el.attrs, attr[1]);
      return false;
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
    set: (v) => {
      for (const n of String(v || '').split(/\s+/).filter(Boolean)) classList.add(n);
    },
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
    get: () => innerHTMLValue,
    set: (v) => {
      innerHTMLValue = String(v ?? '');
      el.children = [];
    },
  });
  return el;
}

function createDomHarness({ readyState = 'complete', nullIds = [] } = {}) {
  const elements = new Map();
  const docListeners = new Map();
  const winListeners = new Map();
  const getEl = (id) => {
    if (nullIds.includes(id)) return null;
    if (!elements.has(id)) elements.set(id, makeElement('div', id));
    return elements.get(id);
  };
  const ensure = (id) => {
    if (!elements.has(id)) elements.set(id, makeElement('div', id));
    return elements.get(id);
  };
  const body = makeElement('body', 'body');
  const documentStub = {
    readyState,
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
      if (typeof ev.preventDefault !== 'function') ev.preventDefault = () => { ev.defaultPrevented = true; };
      if (typeof ev.stopPropagation !== 'function') ev.stopPropagation = () => {};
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
      return makeElement(tag);
    },
    createTextNode(text) {
      return { nodeType: 3, textContent: String(text ?? ''), parentNode: null, remove() {} };
    },
    execCommand: () => true,
  };
  let reloads = 0;
  const locationStub = {
    hash: '',
    href: 'http://localhost/',
    pathname: '/',
    origin: 'http://localhost',
    reload() {
      reloads += 1;
    },
  };
  const timers = [];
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
      for (const fn of [...(winListeners.get(ev.type) || [])]) fn(ev);
      return true;
    },
    setTimeout(fn, ms) {
      timers.push({ fn, ms });
      return timers.length;
    },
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
  if (typeof globalThis.CustomEvent !== 'function') {
    stubGlobal(
      'CustomEvent',
      class CustomEvent {
        constructor(type, opts = {}) {
          this.type = type;
          this.detail = opts.detail;
        }
      },
    );
  }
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
    timers,
    getElement: getEl,
    ensure,
    dispatchWindow(type, event = {}) {
      for (const fn of [...(winListeners.get(type) || [])]) fn({ preventDefault() {}, ...event });
    },
    get reloads() {
      return reloads;
    },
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
      'password': '',
      basicAuth: { enabled: false, users: [] },
      publicIPv6: '',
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

async function bootMain({ config = sampleConfig(), failLoadOnce = false } = {}) {
  const env = createDomHarness({ readyState: 'loading' });
  env.ensure('config-load-error').hidden = true;
  const settingsFields = [env.ensure('lucky-base-url')];
  env.document._querySelectorAll = (sel) => {
    if (String(sel).includes('#page-settings input')) return settingsFields;
    return [];
  };
  const calls = [];
  let firstLoad = true;
  let currentConfig = config;
  let savedConfig = config;
  let failSave = false;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    const method = String(opts.method || 'GET').toUpperCase();
    const body = opts.body && typeof opts.body === 'string' ? JSON.parse(opts.body) : {};
    calls.push({ url: u, method, body });
    if (u.includes('/api/config/export')) return jsonResponse(200, { ok: true });
    if (u.includes('/api/config') && method === 'GET') {
      if (failLoadOnce && firstLoad) {
        firstLoad = false;
        return jsonResponse(500, { ok: false, error: '模拟加载失败' });
      }
      return jsonResponse(200, { ok: true, config: currentConfig });
    }
    if (u.includes('/api/config') && method === 'POST') {
      if (failSave) return jsonResponse(500, { ok: false, error: '模拟保存失败' });
      savedConfig = { ...currentConfig, ...(body.config || {}) };
      currentConfig = savedConfig;
      return jsonResponse(200, { ok: true, config: savedConfig });
    }
    if (u.includes('/api/apps/presets')) return jsonResponse(200, { ok: true, builtin: [], custom: [] });
    if (u.includes('/api/summary')) {
      return jsonResponse(200, {
        ok: true,
        summary: {
          lucky: { ok: true },
          esaPanelDomains: 0,
          esaCdnCertificate: false,
          luckyNasSsl: false,
          luckyDdnsNasTask: false,
        },
      });
    }
    if (u.includes('/api/diagnostics/esa-cname')) return jsonResponse(200, { ok: true, items: [] });
    if (u.includes('/api/lucky/rules')) return jsonResponse(200, { ok: true, rules: [] });
    if (u.includes('/api/esa/rules')) return jsonResponse(200, { ok: true, rules: [], domains: [] });
    if (u.includes('/api/lucky/ddns/tasks')) return jsonResponse(200, { ok: true, tasks: [] });
    if (u.includes('/api/logs/stream')) return { status: 503, ok: false, body: null };
    if (u.includes('/api/logs')) return jsonResponse(200, { ok: true, logs: [] });
    if (u.includes('/api/health/history')) return jsonResponse(200, { ok: true, series: {} });
    if (u.includes('/api/apps/health')) return jsonResponse(200, { ok: true, results: [], statuses: [] });
    if (u.includes('/api/panel/tokens')) return jsonResponse(200, { ok: true, tokens: [] });
    if (u.includes('/api/snapshots')) return jsonResponse(200, { ok: true, snapshots: [] });
    if (u.includes('/api/scheduler/state')) return jsonResponse(200, { ok: true, state: { running: false, tasks: {} } });
    if (u.includes('/api/alerts')) return jsonResponse(200, { ok: true, alerts: [] });
    if (u.includes('/api/app/precheck')) return jsonResponse(200, { ok: true, precheck: { esaSsl: { ok: true } } });
    if (u.includes('/api/status')) {
      return jsonResponse(200, {
        ok: true,
        status: { lucky: { configured: false }, esa: { configured: false }, gateway: { listening: false } },
      });
    }
    return jsonResponse(200, { ok: true });
  };
  const dir = copyJs('main-boot');
  const load = (name) => import(pathToFileURL(path.join(dir, name)).href);
  const stateNs = await load('state.js');
  const mainNs = await load('main.js');
  let bootError = null;
  try {
    env.document.dispatchEvent({ type: 'DOMContentLoaded' });
  } catch (error) {
    bootError = error;
  }
  if (bootError) throw bootError;
  await flush();
  return {
    env,
    calls,
    stateNs,
    mainNs,
    settingsFields,
    getConfig: () => currentConfig,
    setFailSave(v) {
      failSave = v;
    },
  };
}

// ============================================================
// D1：配置加载失败守卫、失败横幅与重试
// ============================================================

test('D1 state.js：configLoaded 标志与 gatherConfig 未加载守卫', async () => {
  const src = readPublic('js/state.js');
  assert.match(src, /configLoaded/);
  assert.match(src, /export\s+function\s+gatherConfig\s*\(\s*\)\s*\{[\s\S]{0,400}throw\s+new\s+Error/);
  assert.doesNotMatch(
    src.match(/export\s+function\s+gatherConfig\s*\(\s*\)\s*\{[\s\S]*?\n\}/)?.[0] || '',
    /apps:\s*state\.config\?\.apps\s*\|\|\s*\[\]/,
    'gatherConfig 不得用 state.config?.apps || [] 兜底',
  );

  const env = createDomHarness();
  try {
    const dir = copyJs('d1-state');
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const apiNs = await import(pathToFileURL(path.join(dir, 'api.js')).href);
    stateNs.state.config = null;
    assert.equal(stateNs.state.configLoaded, false);
    assert.throws(() => stateNs.gatherConfig(), /尚未加载|配置/);

    stateNs.state.config = { apps: [], esa: { rootDomain: 'example.test' } };
    assert.equal(stateNs.state.configLoaded, true);
    stateNs.state.configLoaded = false;
    assert.throws(() => stateNs.gatherConfig(), /尚未加载|配置/, 'configLoaded=false 时仍应拒绝');

    apiNs.api.loadConfig = async () => ({ config: sampleConfig() });
    await stateNs.loadConfig();
    assert.equal(stateNs.state.configLoaded, true, 'loadConfig 成功后应置 configLoaded=true');
    assert.ok(stateNs.state.config);
  } finally {
    env.restore();
  }
});

test('D1 main.js：加载失败禁用保存/添加/部署并显示重试横幅，点击重试可恢复', async () => {
  const html = readPublic('index.html');
  assert.match(html, /id="config-load-error"/);
  assert.match(html, /id="config-retry-load"/);
  assert.match(html, /重试加载/);
  const mainSrc = readPublic('js/main.js');
  assert.match(mainSrc, /configLoaded/);
  assert.match(mainSrc, /save-config[\s\S]{0,200}disabled|disabled[\s\S]{0,200}save-config/);
  assert.match(mainSrc, /add-app-submit/);
  assert.match(mainSrc, /deploy-all/);
  assert.match(mainSrc, /config-retry-load/);

  const boot = await bootMain({ failLoadOnce: true });
  const realFetch = globalThis.fetch;
  try {
    await waitFor(() => boot.env.getElement('config-load-error').hidden === false);
    assert.equal(boot.stateNs.state.configLoaded, false);
    assert.equal(boot.env.getElement('save-config').disabled, true);
    assert.equal(boot.env.getElement('add-app-submit').disabled, true);
    assert.equal(boot.env.getElement('deploy-all').disabled, true);
    assert.match(boot.env.getElement('config-load-error-text').textContent, /加载失败|重试/);

    const retryBtn = boot.env.getElement('config-retry-load');
    for (const fn of retryBtn.listeners.get('click') || []) await fn({ preventDefault() {} });
    await waitFor(() => boot.stateNs.state.configLoaded === true);
    assert.equal(boot.env.getElement('config-load-error').hidden, true);
    assert.equal(boot.env.getElement('save-config').disabled, false);
    assert.equal(boot.env.getElement('add-app-submit').disabled, false);
    assert.equal(boot.env.getElement('deploy-all').disabled, false);
    await flush(20);
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    globalThis.fetch = realFetch;
    boot.env.restore();
  }
});

// ============================================================
// D2：搜索防抖与 refreshSummary 脱离 renderApps
// ============================================================

test('D2 apps.js renderApps 不触发 refreshSummary；搜索 input 使用 150-250ms 防抖', () => {
  const appsSrc = readPublic('js/apps.js');
  const renderBlock = sliceBetween(appsSrc, 'export function renderApps()', 'const DEFAULT_TARGET_PLACEHOLDER');
  assert.doesNotMatch(renderBlock, /refreshSummary/, 'renderApps 内不得调用 refreshSummary');
  const mainSrc = readPublic('js/main.js');
  const searchRegion = sliceBetween(
    mainSrc,
    "getElementById('app-search')",
    "getElementById('app-group-filter')",
  );
  assert.doesNotMatch(searchRegion, /addEventListener\(\s*['"]input['"]\s*,\s*renderApps\s*\)/);
  assert.match(searchRegion, /handleAppSearchInput|debounce/i);

  const fnMatch = mainSrc.match(/function\s+handleAppSearchInput\s*\(\s*\)\s*\{[\s\S]*?\n\}/);
  assert.ok(fnMatch, '应有搜索防抖处理函数 handleAppSearchInput');
  const fnBody = fnMatch[0];
  assert.match(fnBody, /clearTimeout/);
  const delayMatch = fnBody.match(/setTimeout\s*\([^,]+,\s*(\d+)\s*\)/);
  assert.ok(delayMatch, '防抖应使用 setTimeout');
  const ms = Number(delayMatch[1]);
  assert.ok(ms >= 150 && ms <= 250, `防抖延迟应在 150-250ms，实际 ${ms}`);
  assert.match(fnBody, /renderApps\(\)/);

  assert.match(
    mainSrc,
    /addEventListener\(\s*['"]config-changed['"][\s\S]{0,200}refreshSummary/,
    'config-changed 应触发 refreshSummary',
  );
  assert.match(
    mainSrc,
    /action\s*===\s*['"]retest['"][\s\S]{0,600}refreshSummary/,
    '卡片重测成功后应刷新摘要',
  );
});

// ============================================================
// D3：保存失败可见错误、保留输入并回滚
// ============================================================

test('D3 main.js：保存失败显示可见错误与“保存失败”状态', async () => {
  const mainSrc = readPublic('js/main.js');
  const saveRegion = sliceBetween(
    mainSrc,
    "getElementById('save-config')",
    "getElementById('export-config')",
  );
  assert.match(saveRegion, /setSaveState\(\s*['"]保存失败['"]\s*,\s*false\s*\)/);
  assert.match(saveRegion, /showToast\(|showBanner\(/);
  assert.match(saveRegion, /catch/);

  const boot = await bootMain();
  const realFetch = globalThis.fetch;
  try {
    await waitFor(() => boot.stateNs.state.configLoaded === true);
    boot.setFailSave(true);
    const btn = boot.env.getElement('save-config');
    for (const fn of btn.listeners.get('click') || []) await fn({ preventDefault() {} });
    await waitFor(() => boot.env.getElement('save-state').textContent === '保存失败');
    assert.match(boot.env.getElement('deploy-result').textContent, /保存失败/);
    await flush(20);
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    globalThis.fetch = realFetch;
    boot.env.restore();
  }
});

test('D3 apps.js：addOrUpdateApp 保存失败保留输入、不 reset 并回滚内存 apps', async () => {
  const env = createDomHarness();
  const realFetch = globalThis.fetch;
  try {
    const dir = copyJs('d3-add');
    const appsNs = await import(pathToFileURL(path.join(dir, 'apps.js')).href);
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const apiNs = await import(pathToFileURL(path.join(dir, 'api.js')).href);
    const { api } = apiNs;
    const originalSave = api.saveConfig;
    let resetCount = 0;
    const form = env.ensure('app-form');
    form._reset = () => {
      resetCount += 1;
      for (const id of ['app-name', 'app-prefix', 'app-target', 'app-group']) env.ensure(id).value = '';
    };
    stateNs.state.config = { ...sampleConfig(), apps: [] };
    env.ensure('app-name').value = '相册';
    env.ensure('app-prefix').value = 'photos';
    env.ensure('app-target').value = 'http://192.168.1.10:8080';
    env.ensure('app-group').value = '家庭';
    env.ensure('app-lucky-enabled').checked = true;
    env.ensure('app-esa-enabled').checked = false;
    env.ensure('app-web-auth').checked = false;
    api.saveConfig = async () => {
      throw new Error('磁盘写入失败');
    };
    await appsNs.addOrUpdateApp({ preventDefault() {} });
    assert.equal(resetCount, 0, '保存失败不得 reset 表单');
    assert.equal(stateNs.state.config.apps.length, 0, '失败应回滚 state.config.apps');
    assert.equal(env.ensure('app-prefix').value, 'photos', '失败应保留用户输入');
    assert.equal(env.ensure('app-name').value, '相册');
    assert.equal(env.ensure('save-state').textContent, '保存失败');
    assert.match(env.ensure('deploy-result').textContent, /保存失败|磁盘写入失败/);
    assert.ok((env.ensure('toast-stack').children || []).length > 0, '失败应有可见 toast');
    api.saveConfig = originalSave;
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

test('D3 apps.js：addOrUpdateApp 先 await saveConfig 成功后才 reset 并清 editingId', () => {
  const appsSrc = readPublic('js/apps.js');
  const region = sliceBetween(appsSrc, 'export async function addOrUpdateApp(', 'export function editApp(');
  const saveIdx = region.indexOf('await saveConfig(false)');
  assert.ok(saveIdx > 0, '应 await saveConfig(false)');
  const resetMatches = [...region.matchAll(/['"]app-form['"]\)\s*\.reset\(\)/g)];
  assert.ok(resetMatches.length > 0);
  // 新增分支的 reset 必须在保存成功之后
  const addBranch = region.slice(region.lastIndexOf('// add', saveIdx) >= 0 ? region.lastIndexOf('// add', saveIdx) : 0);
  const addReset = [...addBranch.matchAll(/['"]app-form['"]\)\s*\.reset\(\)/g)];
  assert.ok(addReset.length > 0, '新增分支应有 reset');
  assert.ok(addReset[0].index > addBranch.indexOf('await saveConfig(false)'), '新增分支 reset 应在 saveConfig 之后');
});

// ============================================================
// D4：scheduler 单独保存不得清除其它字段的未保存标记
// ============================================================

test('D4 main.js：修改其它字段后 scheduler-saved 仍保持未保存与 beforeunload', async () => {
  const boot = await bootMain();
  const realFetch = globalThis.fetch;
  try {
    await waitFor(() => boot.stateNs.state.configLoaded === true);
    await flush();
    const config = boot.stateNs.state.config;
    const luckyInput = boot.env.getElement('lucky-base-url');
    assert.equal(luckyInput.value, config.lucky.baseUrl);
    // 先改其它字段触发未保存
    luckyInput.value = 'http://127.0.0.1:16602';
    luckyInput.dispatchEvent({ type: 'input', target: luckyInput });
    assert.equal(boot.env.getElement('save-state').textContent, '未保存');

    // 模拟 scheduler-ui 保存成功事件
    const scheduler = { ...config.scheduler, healthIntervalSec: 120 };
    boot.env.document.dispatchEvent(new CustomEvent('scheduler-saved', { detail: { scheduler } }));
    assert.equal(boot.env.getElement('save-state').textContent, '未保存', '其它字段仍脏时应保持未保存');
    let prevented = false;
    let returnValue = '';
    boot.env.dispatchWindow('beforeunload', {
      preventDefault() {
        prevented = true;
      },
      set returnValue(v) {
        returnValue = v;
      },
      get returnValue() {
        return returnValue;
      },
    });
    assert.equal(prevented, true, '仍脏时 beforeunload 应阻止离开');

    // 恢复其它字段后仅 scheduler 保存：无差异才清脏
    luckyInput.value = config.lucky.baseUrl;
    luckyInput.dispatchEvent({ type: 'input', target: luckyInput });
    boot.env.document.dispatchEvent(new CustomEvent('scheduler-saved', { detail: { scheduler } }));
    assert.equal(boot.env.getElement('save-state').textContent, '已保存', '无其它差异时应清脏');
    let prevented2 = false;
    boot.env.dispatchWindow('beforeunload', {
      preventDefault() {
        prevented2 = true;
      },
    });
    assert.equal(prevented2, false, '清脏后 beforeunload 不应阻止');
    await flush(20);
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    globalThis.fetch = realFetch;
    boot.env.restore();
  }
});

// ============================================================
// D5：BasicAuth 动态用户行脏标记
// ============================================================

test('D5 BasicAuth：动态增删行派发 edgelink-dirty，事件委托监听 input/change', () => {
  const settingsSrc = readPublic('js/settings.js');
  assert.match(settingsSrc, /edgelink-dirty/);
  assert.match(settingsSrc, /CustomEvent/);
  const addRegion = sliceBetween(settingsSrc, 'addBtn.addEventListener', 'list.addEventListener');
  assert.match(addRegion, /appendChild/);
  assert.match(addRegion, /dispatchEvent|markSettingsDirty|edgelink-dirty/);
  const removeRegion = sliceBetween(settingsSrc, 'list.addEventListener', 'export function renderBasicAuth');
  assert.match(removeRegion, /\.remove\(\)/);
  assert.match(removeRegion, /dispatchEvent|markSettingsDirty|edgelink-dirty/);

  const mainSrc = readPublic('js/main.js');
  const region = sliceBetween(mainSrc, 'basic-auth-users', 'beforeunload');
  assert.match(region, /addEventListener\(\s*['"]input['"]/);
  assert.match(region, /addEventListener\(\s*['"]change['"]/);
  assert.match(region, /markDirty/);
});

// ============================================================
// D6：deriveSiteRoot 优先 config.esa.rootDomain
// ============================================================

test('D6 existing.js：deriveSiteRoot 优先 rootDomain 并小写，缺失才反推且不用 siteName', async () => {
  const src = readPublic('js/existing.js');
  const fn = sliceBetween(src, 'function deriveSiteRoot()', 'function renderLuckyRules');
  assert.match(fn, /rootDomain/);
  assert.doesNotMatch(fn, /siteName/, 'deriveSiteRoot 不得用 siteName 兜底');
  assert.ok(fn.indexOf('rootDomain') < fn.indexOf('.cdn.'), '优先读取 rootDomain，再反推 .cdn. 域名');

  const env = createDomHarness();
  const realFetch = globalThis.fetch;
  try {
    const dir = copyJs('d6-existing');
    const existingNs = await import(pathToFileURL(path.join(dir, 'existing.js')).href);
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const body = env.ensure('existing-rules-body');

    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/api/lucky/rules')) {
        return jsonResponse(200, {
          ok: true,
          rules: [
            {
              key: 'k1',
              managed: false,
              name: '手写',
              domains: ['app.nas.Example.TEST'],
              locations: ['http://192.168.1.2:8080'],
              enabled: true,
            },
          ],
        });
      }
      if (u.includes('/api/esa/rules')) {
        return jsonResponse(200, {
          ok: true,
          rules: [],
          domains: [{ id: '1', name: 'legacy.cdn.other.top', value: 'legacy.nas.other.top' }],
        });
      }
      return jsonResponse(200, { ok: true });
    };

    // 1) config.esa.rootDomain 优先（小写规范化），即便 esaDomains 有其它 .cdn. 域名
    stateNs.state.config = { ...sampleConfig(), esa: { ...sampleConfig().esa, rootDomain: 'Example.TEST' } };
    await existingNs.loadExistingRules();
    assert.equal(existingNs.deriveSiteRoot(), 'example.test');
    assert.match(body.innerHTML, /app\.cdn\.example\.test/, '应使用 rootDomain 生成加速域名');
    assert.doesNotMatch(body.innerHTML, /app\.cdn\.other\.top/);

    // 2) rootDomain 缺失：从已有 .cdn. 域名反推（规则域匹配反推的 other.top）
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/api/lucky/rules')) {
        return jsonResponse(200, {
          ok: true,
          rules: [
            {
              key: 'k-other',
              managed: false,
              name: '反推',
              domains: ['app.nas.other.top'],
              locations: ['http://192.168.1.2:8080'],
              enabled: true,
            },
          ],
        });
      }
      if (u.includes('/api/esa/rules')) {
        return jsonResponse(200, {
          ok: true,
          rules: [],
          domains: [{ id: '1', name: 'legacy.cdn.other.top', value: 'legacy.nas.other.top' }],
        });
      }
      return jsonResponse(200, { ok: true });
    };
    stateNs.state.config = { ...sampleConfig(), esa: { ...sampleConfig().esa, rootDomain: '', siteName: 'wrong.top' } };
    await existingNs.loadExistingRules();
    assert.equal(existingNs.deriveSiteRoot(), 'other.top');
    assert.match(body.innerHTML, /app\.cdn\.other\.top/);
    assert.doesNotMatch(body.innerHTML, /wrong\.top/);

    // 3) rootDomain 与 .cdn. 域名都缺失：不得回退 siteName
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/api/lucky/rules')) {
        return jsonResponse(200, {
          ok: true,
          rules: [
            {
              key: 'k2',
              managed: false,
              name: '手写2',
              domains: ['app.nas.Example.TEST'],
              locations: ['http://192.168.1.2:8080'],
              enabled: true,
            },
          ],
        });
      }
      if (u.includes('/api/esa/rules')) return jsonResponse(200, { ok: true, rules: [], domains: [] });
      return jsonResponse(200, { ok: true });
    };
    stateNs.state.config = { ...sampleConfig(), esa: { ...sampleConfig().esa, rootDomain: '', siteName: 'wrong.top' } };
    await existingNs.loadExistingRules();
    assert.equal(existingNs.deriveSiteRoot(), '');
    assert.doesNotMatch(body.innerHTML, /wrong\.top/, '不得用 siteName 兜底');
    assert.doesNotMatch(body.innerHTML, /app\.cdn\.example\.test/, '无根域时不得自动推导加速域名');
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

// ============================================================
// D7：手写规则 ESA 开通改为弹窗，合格规则保持自动推导；批量复用同一判定
// ============================================================

test('D7 existing.js：仅 {单级prefix}.nas.{root} 自动推导，手写规则走模态并有基本校验', async () => {
  const env = createDomHarness();
  const realFetch = globalThis.fetch;
  try {
    const dir = copyJs('d7-existing');
    const existingNs = await import(pathToFileURL(path.join(dir, 'existing.js')).href);
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    stateNs.state.config = { ...sampleConfig(), esa: { ...sampleConfig().esa, rootDomain: 'example.test' } };
    const body = env.ensure('existing-rules-body');
    const rules = [
      { key: 'ok', managed: false, name: '合格', domains: ['app.nas.example.test'], locations: ['http://192.168.1.2:8080'], enabled: true },
      { key: 'wild', managed: false, name: '通配', domains: ['*.nas.example.test'], locations: ['http://192.168.1.2:8080'], enabled: true },
      { key: 'ext', managed: false, name: '外部', domains: ['home.example.org'], locations: ['http://192.168.1.2:8080'], enabled: true },
      { key: 'deep', managed: false, name: '多级', domains: ['a.b.nas.example.test'], locations: ['http://192.168.1.2:8080'], enabled: true },
    ];
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/api/lucky/rules')) return jsonResponse(200, { ok: true, rules });
      if (u.includes('/api/esa/rules')) return jsonResponse(200, { ok: true, rules: [], domains: [] });
      return jsonResponse(200, { ok: true });
    };
    await existingNs.loadExistingRules();
    const html = body.innerHTML;
    const buttonOf = (key) => {
      const re = new RegExp(`<button[^>]*data-existing-action="enable-esa"[^>]*data-key="${key}"[^>]*>[\\s\\S]*?</button>`);
      const m = html.match(re);
      assert.ok(m, `未找到规则 ${key} 的开通按钮`);
      return m[0];
    };
    const okBtn = buttonOf('ok');
    assert.doesNotMatch(okBtn.slice(0, okBtn.indexOf('>')), /\bdisabled\b/, '合格规则应可点击');
    assert.match(okBtn, /data-accel="app\.cdn\.example\.test"/);
    assert.match(okBtn, /data-manual="0"/);

    for (const key of ['wild', 'ext', 'deep']) {
      const btn = buttonOf(key);
      assert.doesNotMatch(btn.slice(0, btn.indexOf('>')), /\bdisabled\b/, `${key} 手写规则应可点击（弹窗填写）`);
      assert.match(btn, /data-manual="1"/);
      assert.match(btn, /开通 ESA/);
    }

    assert.equal(typeof existingNs.validateManualEsaInputs, 'function', '应导出手动输入校验函数');
    const root = 'example.test';
    assert.equal(existingNs.validateManualEsaInputs('', 'app.nas.example.test', root).ok, false);
    assert.equal(existingNs.validateManualEsaInputs('*.cdn.example.test', 'app.nas.example.test', root).ok, false);
    assert.equal(existingNs.validateManualEsaInputs('a.b.cdn.example.test', 'app.nas.example.test', root).ok, false);
    assert.equal(existingNs.validateManualEsaInputs('app.cdn.other.top', 'app.nas.example.test', root).ok, false);
    assert.equal(existingNs.validateManualEsaInputs('app.cdn.example.test', '', root).ok, false);
    assert.equal(existingNs.validateManualEsaInputs('app.cdn.example.test', 'bad host!', root).ok, false);
    assert.equal(existingNs.validateManualEsaInputs('app.cdn.example.test', 'app.nas.example.test', root).ok, true);
    assert.equal(existingNs.validateManualEsaInputs('manual.cdn.example.test', 'external.example.org', root).ok, true);

    // 批量开通复用同一判定：enableAllEsa 只选合格规则
    const batchFn = sliceBetween(readPublic('js/existing.js'), 'export async function enableAllEsa()', '/* ---------- 详情弹窗');
    assert.match(batchFn, /deriveEsaTarget|isAutoEsaEligible|eligible/);
    assert.doesNotMatch(batchFn, /allowedNames/);

    const mainSrc = readPublic('js/main.js');
    assert.match(mainSrc, /requestEnableEsaForRule\(/, 'main.js 应通过统一入口处理开通 ESA');
    assert.match(mainSrc, /data-existing-detail-action[\s\S]{0,400}requestEnableEsaForRule|existingDetailAction[\s\S]{0,1200}requestEnableEsaForRule/);
    const html2 = readPublic('index.html');
    assert.match(html2, /id="esa-enable-modal"/);
    assert.match(html2, /id="esa-enable-modal-body"/);
    const existingSrc = readPublic('js/existing.js');
    assert.match(existingSrc, /openEsaEnableModal/);
    assert.match(existingSrc, /validateManualEsaInputs/);
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

// ============================================================
// D8：Token 吊销确认与创建防重复
// ============================================================

test('D8 tokens-ui：吊销前 confirmDialog(danger) 展示令牌信息；创建期间禁用并防重复', async () => {
  const src = readPublic('js/tokens-ui.js');
  assert.match(src, /import\s*\{[^}]*\bconfirmDialog\b[^}]*\}\s*from\s*['"]\.\/ui\.js['"]/);
  const revokeRegion = sliceBetween(src, 'async function revokeToken', 'export function initTokensUI');
  assert.match(revokeRegion, /confirmDialog\(/);
  assert.match(revokeRegion, /danger:\s*true/);
  assert.match(revokeRegion, /label|name/);
  assert.match(revokeRegion, /scopes|formatScopes/);
  assert.match(revokeRegion, /prefix/);
  assert.ok(revokeRegion.indexOf('confirmDialog') < revokeRegion.indexOf('api.deleteToken'), '确认后才调用 deleteToken');

  const createRegion = sliceBetween(src, 'async function createTokenFromForm', 'async function revokeToken');
  assert.match(createRegion, /inFlight|InFlight|creating/i);
  assert.match(createRegion, /disabled\s*=\s*true|setCreateLoading|setCreateInFlight/);
  assert.match(createRegion, /finally/);

  // 动态：吊销确认双击/取消/确认
  const env = createDomHarness();
  env.ensure('confirm-modal').classList.add('hidden');
  env.ensure('confirm-title');
  env.document._querySelector = (sel) => null;
  const modal = env.ensure('confirm-modal');
  const okBtn = env.ensure('confirm-ok');
  const cancelBtn = env.ensure('confirm-cancel');
  const closeBtn = env.ensure('confirm-close');
  modal._querySelector = (sel) => {
    if (sel === '[data-confirm-ok]') return okBtn;
    if (sel === '[data-confirm-cancel]') return cancelBtn;
    if (sel === '[data-confirm-close]') return closeBtn;
    return null;
  };
  const realFetch = globalThis.fetch;
  const calls = [];
  try {
    const dir = copyJs('d8-tokens');
    const tokensUi = await import(pathToFileURL(path.join(dir, 'tokens-ui.js')).href);
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      calls.push({ url: u, method });
      if (u.includes('/api/panel/tokens') && method === 'GET') {
        return jsonResponse(200, {
          ok: true,
          tokens: [{ id: 't1', label: '监控脚本', prefix: 'abcd1234', scopes: ['read', 'ops'], revokedAt: null }],
        });
      }
      if (u.includes('/api/panel/tokens') && method === 'POST') {
        return jsonResponse(200, { ok: true, token: 'plain-once', record: { id: 't2', label: '新令牌', scopes: ['read'] } });
      }
      if (u.includes('/api/panel/tokens/') && method === 'DELETE') return jsonResponse(200, { ok: true });
      return jsonResponse(200, { ok: true });
    };
    tokensUi.renderTokens([
      { id: 't1', label: '监控脚本', prefix: 'abcd1234', scopes: ['read', 'ops'], revokedAt: null },
    ]);
    tokensUi.initTokensUI();
    const list = env.ensure('tokens-list');
    const clickHandler = list.listeners.get('click')[0];
    const revokeTarget = {
      dataset: { tokenRevoke: 't1' },
      closest: (sel) => (String(sel).includes('data-token-revoke') ? revokeTarget : null),
    };
    clickHandler({ target: revokeTarget });
    await waitFor(() => env.ensure('confirm-modal').classList.contains('hidden') === false);
    assert.equal(env.ensure('confirm-body').textContent.includes('监控脚本'), true);
    assert.equal(env.ensure('confirm-body').textContent.includes('abcd1234'), true);
    assert.equal(env.ensure('confirm-body').textContent.includes('只读'), true);
    assert.equal(okBtn.classList.contains('btn-danger'), true);
    assert.equal(calls.some((c) => c.method === 'DELETE'), false);
    cancelBtn.onclick();
    await flush();
    assert.equal(calls.some((c) => c.method === 'DELETE'), false, '取消吊销不得调用 DELETE');

    clickHandler({ target: revokeTarget });
    await waitFor(() => env.ensure('confirm-modal').classList.contains('hidden') === false);
    okBtn.onclick();
    await waitFor(() => calls.some((c) => c.method === 'DELETE'));

    // 创建防重复：POST 延迟期间按钮禁用并显示加载态，二次点击被忽略
    const createBtn = env.ensure('token-create');
    createBtn.innerHTML = '<i data-lucide="key-round"></i><span>创建 Token</span>';
    env.ensure('token-label').value = '新令牌';
    env.ensure('token-scope-read').checked = true;
    let releasePost = null;
    const postGate = new Promise((resolve) => {
      releasePost = resolve;
    });
    let postCount = 0;
    const baseFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      calls.push({ url: u, method });
      if (u.includes('/api/panel/tokens') && method === 'POST') {
        postCount += 1;
        await postGate;
        return jsonResponse(200, { ok: true, token: 'plain-once', record: { id: 't2', label: '新令牌', scopes: ['read'] } });
      }
      return baseFetch(url, opts);
    };
    const createHandler = () => tokensUi.initTokensUI();
    createHandler();
    const createClick = createBtn.listeners.get('click') || [];
    assert.ok(createClick.length > 0);
    for (const fn of createClick) fn({ preventDefault() {} });
    assert.equal(createBtn.disabled, true, '请求期间应禁用创建按钮');
    assert.match(createBtn.innerHTML, /创建中|loader-circle/);
    for (const fn of createClick) fn({ preventDefault() {} });
    releasePost();
    await waitFor(() => createBtn.disabled === false);
    assert.equal(postCount, 1, '请求期间二次点击应被 in-flight 守卫忽略');
    assert.match(createBtn.innerHTML, /创建 Token/);
    assert.equal(env.ensure('token-created').hidden, false);
    assert.match(env.ensure('token-created').innerHTML, /plain-once/);
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

// ============================================================
// D9：DDNS 展示全部任务并标注映射；设置页新增 ddnsTasks
// ============================================================

test('D9 ddns.js：移除 taskName 白名单，全部任务按 TaskKey 标注映射状态', async () => {
  const ddnsSrc = readPublic('js/ddns.js');
  assert.doesNotMatch(ddnsSrc, /allowedNames/, '不得再按 taskName 白名单过滤');
  assert.doesNotMatch(ddnsSrc, /已隐藏/);
  assert.match(ddnsSrc, /ddnsTasks/);
  assert.match(ddnsSrc, /已映射/);
  assert.match(ddnsSrc, /未映射/);

  const env = createDomHarness();
  const realFetch = globalThis.fetch;
  try {
    const dir = copyJs('d9-ddns');
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const ddnsNs = await import(pathToFileURL(path.join(dir, 'ddns.js')).href);
    stateNs.state.config = {
      ...sampleConfig(),
      lucky: { ...sampleConfig().lucky, ddnsTasks: { ipv6: 'T_IPV6', esa: 'T_ESA', other: '' } },
    };
    const tasks = [
      { taskKey: 'T_IPV6', taskName: 'IPv6', taskType: 'aliyun', dnsProvider: 'alidns', enable: true, records: [{ key: 'r1', subDomain: 'nas', domainName: 'example.test', type: 'AAAA', content: '::1' }] },
      { taskKey: 'T_ESA', taskName: 'ESA-CNAME', taskType: 'aliyun', dnsProvider: 'alidns', enable: true, records: [{ key: 'r2', subDomain: 'app.cdn', domainName: 'example.test', type: 'CNAME', content: 'app.nas.example.test' }] },
      { taskKey: 'T_OTHER', taskName: 'Backup', taskType: 'aliyun', dnsProvider: 'alidns', enable: true, records: [] },
    ];
    globalThis.fetch = async (url) => {
      if (String(url).includes('/api/lucky/ddns/tasks')) return jsonResponse(200, { ok: true, tasks });
      return jsonResponse(200, { ok: true });
    };
    await ddnsNs.refreshDdns();
    const html = env.ensure('ddns-tasks').innerHTML;
    for (const name of ['IPv6', 'ESA-CNAME', 'Backup']) {
      assert.ok(html.includes(name), `应展示全部任务：${name}`);
    }
    assert.match(html, /已映射[^<]*ipv6/);
    assert.match(html, /已映射[^<]*esa/);
    assert.match(html, /未映射/);
    assert.equal(html.includes('已隐藏'), false);
    const options = env.ensure('lucky-ddns-task-options').innerHTML;
    assert.ok(options.includes('T_IPV6') && options.includes('T_ESA') && options.includes('T_OTHER'));

    // 空态不再引用不存在的设置项
    globalThis.fetch = async () => jsonResponse(200, { ok: true, tasks: [] });
    await ddnsNs.refreshDdns();
    assert.match(env.ensure('ddns-tasks').innerHTML, /暂无 Lucky DDNS 任务/);
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

test('D9 settings/state/index：Lucky 区新增 ddnsTasks 映射并随 gatherConfig 提交', async () => {
  const html = readPublic('index.html');
  for (const id of ['lucky-ddns-task-ipv6', 'lucky-ddns-task-esa', 'lucky-ddns-task-other', 'lucky-ddns-task-options']) {
    assert.ok(html.includes(`id="${id}"`), `index.html 应包含 #${id}`);
  }
  assert.match(html, /DDNS 任务映射/);
  const luckyCardStart = html.indexOf('Lucky</h2>');
  const ddnsMapPos = html.indexOf('lucky-ddns-task-ipv6');
  const esaCardStart = html.indexOf('阿里云 ESA');
  assert.ok(luckyCardStart > -1 && ddnsMapPos > luckyCardStart && ddnsMapPos < esaCardStart, 'DDNS 任务映射应位于 Lucky 设置分区');

  const stateSrc = readPublic('js/state.js');
  const gatherBlock = stateSrc.match(/export\s+function\s+gatherConfig\s*\(\s*\)\s*\{[\s\S]*?\n\}/);
  assert.ok(gatherBlock);
  assert.match(gatherBlock[0], /ddnsTasks\s*:/, 'gatherConfig 应写入 lucky.ddnsTasks');
  assert.match(stateSrc, /lucky-ddns-task-/);
  const fillRegion = sliceBetween(stateSrc, 'export function fillFormFromConfig', 'export function renderSiteSelect');
  assert.match(fillRegion, /ddnsTasks|lucky-ddns-task-/);

  const env = createDomHarness();
  try {
    const dir = copyJs('d9-state');
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const cfg = sampleConfig();
    stateNs.state.config = cfg;
    stateNs.fillFormFromConfig(cfg);
    assert.equal(env.ensure('lucky-ddns-task-ipv6').value, 'T_IPV6');
    assert.equal(env.ensure('lucky-ddns-task-esa').value, 'T_ESA');
    assert.equal(env.ensure('lucky-ddns-task-other').value, '');
    env.ensure('lucky-ddns-task-other').value = 'T_TXT';
    const gathered = stateNs.gatherConfig();
    assert.deepEqual(gathered.lucky.ddnsTasks, { ipv6: 'T_IPV6', esa: 'T_ESA', other: 'T_TXT' });
  } finally {
    env.restore();
  }
});

// ============================================================
// D10：编辑应用先 PATCH 预览，再执行 PATCH，成功后才保存其它设置
// ============================================================

test('D10 apps.js：编辑应用预览基于磁盘旧值、PATCH 先于 saveConfig，展示清理项并保留失败输入', async () => {
  const env = createDomHarness();
  const realFetch = globalThis.fetch;
  try {
    const dir = copyJs('d10-edit');
    const appsNs = await import(pathToFileURL(path.join(dir, 'apps.js')).href);
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const apiNs = await import(pathToFileURL(path.join(dir, 'api.js')).href);
    const { api } = apiNs;

    const confirmModal = env.ensure('confirm-modal');
    confirmModal.classList.add('hidden');
    const okBtn = env.ensure('confirm-ok');
    const cancelBtn = env.ensure('confirm-cancel');
    const closeBtn = env.ensure('confirm-close');
    confirmModal._querySelector = (sel) => {
      if (sel === '[data-confirm-ok]') return okBtn;
      if (sel === '[data-confirm-cancel]') return cancelBtn;
      if (sel === '[data-confirm-close]') return closeBtn;
      return null;
    };

    const events = [];
    let previewStatePrefix = null;
    let confirmMessage = '';
    let patchMode = 'ok';
    const app = {
      id: 'edit-1',
      name: '旧名',
      prefix: 'old',
      target: 'http://192.168.1.20',
      group: '旧组',
      luckyEnabled: true,
      esaEnabled: true,
      webAuth: false,
      customDomain: '',
      pathPrefix: '',
    };
    stateNs.state.config = { ...sampleConfig(), apps: [app] };
    stateNs.state.editingId = 'edit-1';
    const form = env.ensure('app-form');
    form._reset = () => {
      events.push('reset');
      for (const id of ['app-name', 'app-prefix', 'app-target', 'app-group']) env.ensure(id).value = '';
    };
    env.ensure('app-name').value = '新名';
    env.ensure('app-prefix').value = 'new';
    env.ensure('app-target').value = 'http://192.168.1.21';
    env.ensure('app-group').value = '新组';
    env.ensure('app-lucky-enabled').checked = true;
    env.ensure('app-esa-enabled').checked = true;
    env.ensure('app-web-auth').checked = false;
    env.ensure('app-custom-domain').value = '';
    env.ensure('app-path-prefix').value = '';

    const originalPatch = api.patchApp;
    const originalSave = api.saveConfig;
    api.patchApp = async (id, body, opts = {}) => {
      if (opts.preview) {
        events.push('preview-patch');
        previewStatePrefix = stateNs.state.config.apps[0].prefix;
        return {
          ok: true,
          preview: true,
          plan: {
            willDeploy: true,
            oldHost: 'old.cdn.example.test',
            newHost: 'new.cdn.example.test',
            willDeleteOldCdn: true,
            willDeleteOldEsaDomain: 'old.cdn.example.test',
            willDeleteOldDdnsCname: true,
            willDeleteOldDdnsAaaa: true,
            willDeleteOldDdnsTargets: [
              { sub: 'old.cdn', type: 'CNAME' },
              { sub: 'old.nas', type: 'AAAA' },
            ],
            after: { ...app, ...body },
          },
        };
      }
      events.push('real-patch');
      if (patchMode === 'fail') throw new Error('服务端 PATCH 失败');
      return { ok: true, app: { ...app, ...body }, logs: [{ step: '同步', status: 'ok', detail: 'ok' }] };
    };
    api.saveConfig = async (config) => {
      events.push('save-config');
      return { config: { ...stateNs.state.config, ...config } };
    };

    const runEdit = async (action) => {
      confirmModal.classList.add('hidden');
      const pending = appsNs.addOrUpdateApp({ preventDefault() {} });
      await waitFor(() => !confirmModal.classList.contains('hidden'));
      const message = env.ensure('confirm-body').textContent;
      if (action === 'ok') okBtn.onclick();
      else cancelBtn.onclick();
      await pending;
      return message;
    };

    // 取消确认：不得执行真实 PATCH / saveConfig，保留输入与旧状态
    confirmMessage = await runEdit('cancel');
    assert.deepEqual(events, ['preview-patch']);
    assert.match(confirmMessage, /old\.cdn\.example\.test|将删除旧 ESA/);
    assert.equal(previewStatePrefix, 'old', '预览时 state.config 仍是磁盘旧值');
    assert.equal(stateNs.state.config.apps[0].prefix, 'old', '取消后内存仍为旧值');
    assert.equal(env.ensure('app-prefix').value, 'new', '取消后保留用户输入');
    assert.equal(stateNs.state.editingId, 'edit-1');

    // 确认并成功：预览 -> confirm -> PATCH -> saveConfig；预览展示清理项
    events.length = 0;
    env.ensure('app-prefix').value = 'new';
    confirmMessage = await runEdit('ok');
    assert.deepEqual(events.slice(0, 3), ['preview-patch', 'real-patch', 'save-config']);
    assert.match(confirmMessage, /old\.cdn\.example\.test|将删除旧 ESA/);
    assert.match(confirmMessage, /DDNS/);
    assert.equal(events.includes('reset'), true);
    assert.equal(stateNs.state.editingId, null);
    assert.equal(stateNs.state.config.apps[0].prefix, 'new');

    // PATCH 失败：保留输入、旧状态与 editingId，并可见报错
    events.length = 0;
    stateNs.state.config = { ...sampleConfig(), apps: [{ ...app }] };
    stateNs.state.editingId = 'edit-1';
    env.ensure('app-name').value = '失败名';
    env.ensure('app-prefix').value = 'failprefix';
    env.ensure('app-target').value = 'http://192.168.1.22';
    env.ensure('app-group').value = '失败组';
    env.ensure('app-lucky-enabled').checked = true;
    env.ensure('app-esa-enabled').checked = true;
    env.ensure('app-web-auth').checked = false;
    patchMode = 'fail';
    confirmModal.classList.add('hidden');
    const failPending = appsNs.addOrUpdateApp({ preventDefault() {} });
    await waitFor(() => !confirmModal.classList.contains('hidden'));
    okBtn.onclick();
    await failPending.catch(() => {});
    assert.equal(stateNs.state.config.apps[0].prefix, 'old', 'PATCH 失败应保留旧状态');
    assert.equal(env.ensure('app-prefix').value, 'failprefix', 'PATCH 失败应保留用户输入');
    assert.equal(stateNs.state.editingId, 'edit-1');
    assert.match(env.ensure('deploy-result').textContent, /失败|服务端 PATCH 失败/);

    api.patchApp = originalPatch;
    api.saveConfig = originalSave;
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

// ============================================================
// D11：Service Worker JS/CSS network-first + 更新监听
// ============================================================

test('D11 sw.js：JS/CSS 改为 network-first（失败回退缓存），版本 bump 且保留静态缓存', () => {
  const sw = readPublic('sw.js');
  assert.match(sw, /const\s+VERSION\s*=\s*['"]edgelink-v2['"]/, '版本应 bump 到 edgelink-v2');
  assert.match(sw, /networkFirst/i);
  assert.match(sw, /staleWhileRevalidate|stale-while-revalidate/i, '非 JS/CSS 静态资源仍保留缓存策略');
  assert.match(sw, /\.js|\.css|javascript|stylesheet/i);
  const fetchRegion = sliceBetween(sw, "addEventListener('fetch'", 'async function networkFirst');
  assert.match(fetchRegion, /networkFirstAsset|networkFirstStatic|networkFirst\(/);
  assert.match(fetchRegion, /\.test\(|endsWith\(.*\.js|js.*css/i);
  const assetFn = sw.match(/async function (networkFirstAsset|networkFirstStatic)\([\s\S]*?\n\}/);
  assert.ok(assetFn, '应有 JS/CSS network-first 实现');
  assert.match(assetFn[0], /fetch\(/);
  assert.match(assetFn[0], /caches\.match\(/);
  assert.match(assetFn[0], /cache\.put\(|\.put\(/);
  assert.match(sw, /addEventListener\(\s*['"]install['"]/);
  assert.match(sw, /addEventListener\(\s*['"]activate['"]/);
  assert.match(sw, /addAll\(\s*PRECACHE\s*\)/);

  const mainSrc = readPublic('js/main.js');
  assert.match(mainSrc, /updatefound/, '应监听 SW updatefound');
  assert.match(mainSrc, /controllerchange/, '应监听 SW controllerchange');
  assert.match(mainSrc, /serviceWorker\.controller/);
  assert.match(mainSrc, /location\.reload|reload\(\)/);
  assert.match(mainSrc, /swReloading|reloading|updateApplied|hadController/);
  assert.match(mainSrc, /register\(\s*['"]\/sw\.js['"]\s*\)\.then|serviceWorker\.register\(\s*['"]\/sw\.js['"]\s*\)/);
});

// ============================================================
// B7：单应用预检按实际前端主机集合判断；批量/诊断继续用 blockingErrors
// ============================================================

test('B7 前端：单应用预检不再仅因无 prefix 跳过；frontHostsFor 与后端口径一致', async () => {
  const stateSrc = readPublic('js/state.js');
  assert.match(stateSrc, /export\s+function\s+frontHostsFor\s*\(/);
  const appsSrc = readPublic('js/apps.js');
  const deployRegion = sliceBetween(appsSrc, 'export async function deployApps(', 'function planItemLine');
  assert.doesNotMatch(deployRegion, /if\s*\(\s*!a\.prefix\s*\|\|\s*a\.esaEnabled\s*===\s*false\s*\)\s*continue/, '不得仅因缺 prefix 跳过预检');
  assert.match(deployRegion, /frontHostsFor\(/, '预检应按实际前端主机集合');
  assert.match(deployRegion, /frontHosts[^;]*\.length\s*===\s*0|frontHosts\.length\s*===\s*0|frontHosts\.length\s*>\s*0/);
  assert.match(deployRegion, /api\.appPrecheck\(/);
  assert.match(deployRegion, /blockingErrors|esaSsl/);
  assert.match(appsSrc, /blockingErrors/, '部署预演继续使用 blockingErrors');
  assert.match(appsSrc, /okBtn\.disabled\s*=\s*blockingErrors\.length\s*>\s*0/);
  const batchRegion = sliceBetween(appsSrc, 'export async function batchDeploySelected(', 'export async function batchExportSelected(');
  assert.match(batchRegion, /api\.deployPlan\(/);
  assert.match(batchRegion, /showDeployPlan\(/);
  const diagnoseRegion = sliceBetween(appsSrc, 'export async function handleDiagnoseAction(', 'export function setVisibleAppsSelection');
  assert.match(diagnoseRegion, /api\.deployPlan\(/);
  assert.match(diagnoseRegion, /showDeployPlan\(/);

  const env = createDomHarness();
  try {
    const dir = copyJs('b7-state');
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    assert.deepEqual(
      stateNs.frontHostsFor({ customDomain: 'Git.Example.COM', prefix: 'git' }, 'example.test'),
      ['git.example.com'],
      'customDomain 优先于默认 cdn 域名，与后端 frontHostsOf 去重口径一致',
    );
    assert.deepEqual(
      stateNs.frontHostsFor({ customDomain: 'Git.Example.COM', externalDomain: 'legacy.example.org', prefix: 'git' }, 'example.test'),
      ['git.example.com'],
    );
    assert.deepEqual(
      stateNs.frontHostsFor({ prefix: 'git' }, 'Example.TEST'),
      ['git.cdn.example.test'],
    );
    assert.deepEqual(
      stateNs.frontHostsFor({ customDomain: 'app.cdn.example.test', prefix: 'app' }, 'example.test'),
      ['app.cdn.example.test'],
    );
    assert.deepEqual(
      stateNs.frontHostsFor({ externalDomain: 'Legacy.Example.ORG' }, 'example.test'),
      ['legacy.example.org'],
    );
  } finally {
    env.restore();
  }
});
