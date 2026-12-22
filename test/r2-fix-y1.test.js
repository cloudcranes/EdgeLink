// 第二轮复核（阶段 1）前端缺陷修复测试：
// VA-1 前端：editApp 不得把 legacy externalDomain 自动回填 customDomain，仅显示只读历史字段提示；
//           迁移需由用户显式填写自定义域名触发（预览 PATCH 携带 customDomain）。
// VC-1 charts：统一 classifySample 判定，缺省 ok 的旧样本（如 status 404 / 500）在红点、可用率、
//           tooltip（直接与命中点）、aria-label、CSV 中结论一致。
// VC-2：index.html #app-prefix 移除原生 pattern（避免拦截历史带点 prefix），由 JS 规则校验，
//           未变更的历史 prefix 可提交，非法新值被 JS 拦截并显示表单内提示。
// 纯离线：复制 public/js 到临时目录按 ESM 加载，最小 DOM stub + fetch/api mock；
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `edgelink-r2fixy1-${tag}-`));
  tmpRoots.push(dir);
  fs.cpSync(JS_DIR, dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
  return dir;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function flush(n = 6) {
  for (let i = 0; i < n; i += 1) await tick();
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
    href: '',
    download: '',
    dataset: {},
    style: {},
    children: [],
    parentElement: null,
    listeners,
    classList,
    attrs,
    _reset: null,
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
    offsetWidth: 0,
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
    get: () => innerHTMLValue,
    set: (v) => {
      innerHTMLValue = String(v ?? '');
      el.children = [];
    },
  });
  Object.defineProperty(el, 'firstElementChild', {
    enumerable: true,
    get: () => (el.children.length ? el.children[0] : null),
  });
  Object.defineProperty(el, 'lastElementChild', {
    enumerable: true,
    get: () => (el.children.length ? el.children[el.children.length - 1] : null),
  });
  return el;
}

function createDomHarness() {
  const elements = new Map();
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
      return makeElement(tag);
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
      for (const fn of [...(winListeners.get(ev.type) || [])]) fn(ev);
      return true;
    },
    setTimeout() {
      return 0;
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
    getElement: getEl,
    ensure,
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
      backupIntervalSec: 86400,
    },
    backup: {
      keepCopies: 7,
      encrypt: false,
      remote: {
        enabled: false,
        type: 'webdav',
        url: '',
        username: '',
        bucket: '',
        region: '',
        endpoint: '',
        accessKeyId: '',
        accessKeySecret: '',
        pathPrefix: '',
        allowPrivateTargets: false,
      },
    },
    deploy: { autoRollback: false, verifyTimeoutSec: 60 },
    apps: [],
    features: { luckyLocationPath: false },
  };
  return { ...base, ...overrides };
}

function prepareConfig(stateNs, env, cfg) {
  stateNs.state.config = cfg;
  stateNs.fillFormFromConfig(cfg);
}

function parseHits(svg) {
  const tags = svg.match(/<circle\b[^>]*class="perf-sample-hit"[^>]*>/g) || [];
  return tags.map((tag) => {
    const attrs = {};
    for (const m of tag.matchAll(/\b(data-[a-z-]+|aria-label)="([^"]*)"/g)) {
      attrs[m[1]] = m[2];
    }
    return attrs;
  });
}

function makeHitElement(attrs) {
  const dataset = {};
  for (const [key, value] of Object.entries(attrs)) {
    if (!key.startsWith('data-')) continue;
    const camel = key
      .slice(5)
      .replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    dataset[camel] = value;
  }
  const hit = {
    dataset,
    classList: { contains: (name) => name === 'perf-sample-hit' },
    closest(selector) {
      return selector === '.perf-sample-hit' ? hit : null;
    },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
    },
    getBoundingClientRect() {
      return { left: 10, top: 20, width: 4, height: 4 };
    },
  };
  return hit;
}

// ============================================================
// VC-2 静态：无原生 pattern，保留 JS 校验与表单内提示元素
// ============================================================

test('VC-2 静态：index.html #app-prefix 移除原生 pattern，保留 title 与 JS 校验，表单含提示元素', () => {
  const html = readPublic('index.html');
  const tag = (html.match(/<input\b[^>]*\bid="app-prefix"[^>]*>/) || [''])[0];
  assert.ok(tag, 'index.html 应保留 #app-prefix 输入框');
  assert.doesNotMatch(tag, /\bpattern\s*=/, '#app-prefix 不得再使用原生 pattern（会阻止历史带点 prefix 提交）');
  const maxMatch = tag.match(/\bmaxlength="(\d+)"/);
  if (maxMatch) {
    assert.ok(Number(maxMatch[1]) >= 253, 'maxlength 若保留应放宽到域名上限 253，避免拦截历史长前缀');
  }
  assert.match(tag, /\btitle="[^"]*(单级|字母|数字|连字符)[^"]*"/, '#app-prefix 应保留中文 title 说明');
  assert.ok(html.includes('id="app-prefix-error"'), '表单内应有前缀格式错误提示元素');
  assert.ok(html.includes('id="app-legacy-hint"'), '表单内应有历史字段只读提示元素');
  const appsSrc = readPublic('js/apps.js');
  assert.match(appsSrc, /const APP_PREFIX_RE\s*=\s*\/\^\[a-z0-9\]/, 'apps.js 应保留单级前缀 JS 校验规则');
  assert.match(appsSrc, /域名前缀格式错误/, 'apps.js 应给出中文前缀格式错误提示');
  assert.match(appsSrc, /app-legacy-hint/, 'apps.js 应渲染历史字段提示');
});

// ============================================================
// VA-1 前端：不自动迁移 legacy externalDomain，显示只读提示
// ============================================================

test('VA-1 editApp：customDomain 只回填 app.customDomain，legacy 字段仅显示只读提示（textContent）', async () => {
  const env = createDomHarness();
  try {
    const dir = copyJs('va1-edit');
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const appsNs = await import(pathToFileURL(path.join(dir, 'apps.js')).href);
    const apps = [
      {
        id: 'legacy-1',
        name: 'Legacy',
        prefix: '',
        externalDomain: 'legacy.cdn.alanmaster.top',
        originDomain: 'legacy.nas.alanmaster.top',
        originHostHeader: 'legacy.cdn.alanmaster.top',
        target: 'http://192.168.1.5:8080',
        luckyEnabled: true,
        esaEnabled: false,
        webAuth: false,
      },
      {
        id: 'mixed-1',
        name: 'Mixed',
        prefix: 'blog',
        externalDomain: 'blog.example.com',
        originDomain: 'home.example.com',
        target: 'http://192.168.1.6:8080',
        luckyEnabled: true,
        esaEnabled: false,
        webAuth: false,
      },
      {
        id: 'custom-1',
        name: 'Custom',
        prefix: 'git',
        customDomain: 'git.example.com',
        externalDomain: 'old.example.com',
        target: 'http://192.168.1.7:8080',
        luckyEnabled: true,
        esaEnabled: false,
        webAuth: false,
      },
      {
        id: 'legacy-evil',
        name: 'Evil',
        prefix: '',
        externalDomain: '<img src=x onerror=alert(1)>',
        target: 'http://192.168.1.8:8080',
        luckyEnabled: true,
        esaEnabled: false,
        webAuth: false,
      },
    ];
    prepareConfig(stateNs, env, sampleConfig({ apps }));
    const hint = env.ensure('app-legacy-hint');

    appsNs.editApp('legacy-1');
    assert.equal(env.ensure('app-prefix').value, '', 'legacy 应用前缀输入保持为空');
    assert.equal(env.ensure('app-custom-domain').value, '', '不得把 legacy externalDomain 自动填进自定义域名输入框');
    assert.equal(hint.hidden, false, '存在 legacy 字段且无 customDomain 时应显示只读提示');
    assert.ok(hint.textContent.includes('externalDomain=legacy.cdn.alanmaster.top'), '提示应展示 externalDomain 原值');
    assert.ok(hint.textContent.includes('originDomain=legacy.nas.alanmaster.top'), '提示应展示 originDomain 原值');
    assert.ok(hint.textContent.includes('originHostHeader=legacy.cdn.alanmaster.top'), '提示应展示 originHostHeader 原值');
    assert.match(hint.textContent, /如需迁移.*自定义域名/, '提示应说明显式填写自定义域名后迁移');
    assert.equal(hint.innerHTML, '', '提示应通过 textContent 渲染，不拼接 innerHTML');

    appsNs.editApp('mixed-1');
    assert.equal(env.ensure('app-prefix').value, 'blog');
    assert.equal(env.ensure('app-custom-domain').value, '', '有 prefix 且无 customDomain 时也不得自动回填 externalDomain');
    assert.equal(hint.hidden, false);
    assert.ok(hint.textContent.includes('externalDomain=blog.example.com'));
    assert.ok(!hint.textContent.includes('originHostHeader='), '未设置的历史字段不应出现在提示中');

    appsNs.editApp('custom-1');
    assert.equal(env.ensure('app-prefix').value, 'git');
    assert.equal(env.ensure('app-custom-domain').value, 'git.example.com', '已有 customDomain 应原样回填');
    assert.equal(hint.hidden, true, '已有 customDomain 时不显示历史字段迁移提示');
    assert.equal(hint.textContent, '');

    appsNs.editApp('legacy-evil');
    assert.equal(env.ensure('app-custom-domain').value, '', '恶意 legacy 字段不得自动回填');
    assert.equal(hint.hidden, false);
    assert.ok(hint.textContent.includes('<img src=x onerror=alert(1)>'), '提示应把原始值作为纯文本展示');
    assert.equal(hint.innerHTML, '', '动态值不得写入 innerHTML');
  } finally {
    env.restore();
  }
});

test('VA-1 提交：未显式填 customDomain 不迁移；显式填写后 preview PATCH 携带 customDomain', async () => {
  const env = createDomHarness();
  try {
    const dir = copyJs('va1-submit');
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const appsNs = await import(pathToFileURL(path.join(dir, 'apps.js')).href);
    const apiNs = await import(pathToFileURL(path.join(dir, 'api.js')).href);
    const api = apiNs.api;
    const legacyApp = {
      id: 'legacy-1',
      name: 'Legacy',
      prefix: '',
      externalDomain: 'legacy.cdn.alanmaster.top',
      originDomain: 'legacy.nas.alanmaster.top',
      originHostHeader: 'legacy.cdn.alanmaster.top',
      target: 'http://192.168.1.5:8080',
      luckyEnabled: true,
      esaEnabled: false,
      webAuth: false,
    };
    let cfg = sampleConfig({ apps: [legacyApp] });
    prepareConfig(stateNs, env, cfg);
    const patches = [];
    api.patchApp = async (id, body, opts = {}) => {
      patches.push({ id, body: { ...body }, preview: opts.preview === true });
      if (opts.preview) {
        return { ok: true, preview: true, plan: { willDeploy: false, after: { ...legacyApp, ...body } } };
      }
      const next = { ...legacyApp, ...body };
      if (body.customDomain) {
        delete next.externalDomain;
        delete next.originDomain;
        delete next.originHostHeader;
      }
      cfg = { ...cfg, apps: [{ ...next }] };
      return { ok: true, config: cfg, logs: [] };
    };
    api.saveConfig = async () => ({ config: cfg });

    // 1) 仅改名，不填写自定义域名：预览 PATCH 不得自动带上 legacy externalDomain
    appsNs.editApp('legacy-1');
    env.ensure('app-name').value = 'Legacy 改名';
    await appsNs.addOrUpdateApp({ preventDefault() {} });
    await flush();
    assert.equal(patches.length, 2, '编辑应发送 preview + 真实 PATCH');
    assert.equal(patches[0].preview, true);
    assert.equal(patches[0].body.prefix, '');
    assert.equal(patches[0].body.customDomain, '', '未显式填写时不得自动把 externalDomain 迁移为 customDomain');
    assert.equal('externalDomain' in stateNs.state.config.apps[0], true, '未迁移时 legacy 字段应保留');

    // 2) 用户显式填写自定义域名后再次提交：预览 PATCH 携带 customDomain
    patches.length = 0;
    appsNs.editApp('legacy-1');
    assert.equal(env.ensure('app-custom-domain').value, '', '重新编辑仍不自动回填');
    env.ensure('app-name').value = 'Legacy 迁移';
    env.ensure('app-custom-domain').value = 'legacy.cdn.alanmaster.top';
    await appsNs.addOrUpdateApp({ preventDefault() {} });
    await flush();
    assert.equal(patches.length, 2);
    assert.equal(patches[0].preview, true);
    assert.equal(patches[0].body.prefix, '', '迁移时 prefix 仍保持为空');
    assert.equal(patches[0].body.customDomain, 'legacy.cdn.alanmaster.top', '显式填写后 preview PATCH 应携带 customDomain');
    assert.equal(patches[1].body.customDomain, 'legacy.cdn.alanmaster.top');
    assert.equal(stateNs.state.config.apps[0].customDomain, 'legacy.cdn.alanmaster.top');
  } finally {
    env.restore();
  }
});

// ============================================================
// VC-2 DOM：历史带点 prefix 可提交，非法新 prefix 被 JS 拦截并提示
// ============================================================

test('VC-2 提交：历史带点 prefix 仅改名可通过 JS 校验发送 preview；非法新 prefix 被拦截并显示表单内提示', async () => {
  const env = createDomHarness();
  try {
    const dir = copyJs('vc2-submit');
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const appsNs = await import(pathToFileURL(path.join(dir, 'apps.js')).href);
    const apiNs = await import(pathToFileURL(path.join(dir, 'api.js')).href);
    const api = apiNs.api;
    const app = {
      id: 'legacy-prefix',
      name: '历史前缀',
      prefix: 'legacy.cdn.alanmaster.top',
      target: 'http://192.168.1.21:8080',
      luckyEnabled: true,
      esaEnabled: false,
      webAuth: false,
    };
    let cfg = sampleConfig({ apps: [app] });
    prepareConfig(stateNs, env, cfg);
    const patches = [];
    api.patchApp = async (id, body, opts = {}) => {
      patches.push({ id, body: { ...body }, preview: opts.preview === true });
      if (opts.preview) {
        return { ok: true, preview: true, plan: { willDeploy: false, after: { ...app, ...body } } };
      }
      cfg = { ...cfg, apps: [{ ...app, ...body }] };
      return { ok: true, config: cfg, logs: [] };
    };
    api.saveConfig = async () => ({ config: cfg });
    const errorHint = env.ensure('app-prefix-error');

    // 1) 历史带点 prefix，仅改名称：不变更即跳过严格单级校验，可发送 preview PATCH
    appsNs.editApp('legacy-prefix');
    assert.equal(env.ensure('app-prefix').value, 'legacy.cdn.alanmaster.top');
    assert.equal(errorHint.hidden, true, '进入编辑时应清除旧的前缀错误提示');
    env.ensure('app-name').value = '历史前缀改名';
    await appsNs.addOrUpdateApp({ preventDefault() {} });
    await flush();
    assert.equal(patches.length, 2, '历史 prefix 未变更时应通过 JS 校验并完成 preview + 真实 PATCH');
    assert.equal(patches[0].preview, true);
    assert.equal(patches[0].body.prefix, 'legacy.cdn.alanmaster.top', '历史 prefix 原值应原样提交 preview');
    assert.equal(patches[0].body.name, '历史前缀改名');
    assert.equal(errorHint.hidden, true);

    // 2) 改为非法新前缀：被 JS 拦截，不发送 PATCH，并在表单内显示中文提示
    const before = patches.length;
    appsNs.editApp('legacy-prefix');
    env.ensure('app-prefix').value = 'docs.example.com';
    await appsNs.addOrUpdateApp({ preventDefault() {} });
    await flush();
    assert.equal(patches.length, before, '非法新前缀不得发送 preview PATCH');
    assert.equal(errorHint.hidden, false, '应在表单内显示前缀错误提示');
    assert.match(errorHint.textContent, /域名前缀格式错误/, '提示应包含中文错误说明');
    assert.match(errorHint.textContent, /单级字母、数字与连字符/, '提示应说明单级前缀规则');
    assert.ok(errorHint.textContent.includes('docs.example.com'), '提示应包含用户输入值');
    assert.equal(stateNs.state.editingId, 'legacy-prefix', '校验失败应保留编辑态');
    assert.equal(env.ensure('app-prefix').value, 'docs.example.com', '校验失败应保留用户输入');

    // 3) 重新进入编辑清空前缀错误提示
    appsNs.editApp('legacy-prefix');
    assert.equal(errorHint.hidden, true, '重新编辑应清除前缀错误提示');
    assert.equal(errorHint.textContent, '');
  } finally {
    env.restore();
  }
});

// ============================================================
// VC-1：统一分类谓词，全链路结论一致
// ============================================================

test('VC-1 charts.js：缺省 ok 的旧样本在分类、红点、可用率、tooltip、aria-label、CSV 中完全一致', async () => {
  const env = createDomHarness();
  try {
    const dir = copyJs('vc1-matrix');
    const chartsNs = await import(pathToFileURL(path.join(dir, 'charts.js')).href);
    const base = Date.UTC(2026, 11, 21, 0, 0, 0);
    assert.equal(typeof chartsNs.classifySample, 'function', '应导出统一判定 classifySample');

    const cases = [
      { sample: { t: base, latency: 20, status: 404 }, ok: true, failed: false, note: '缺省 ok + 404 应正常' },
      { sample: { t: base, latency: 20, status: 500 }, ok: false, failed: true, note: '缺省 ok + 500 应失败' },
      { sample: { t: base, latency: 20, status: 503 }, ok: false, failed: true, note: '缺省 ok + 503 应失败' },
      { sample: { t: base, latency: 20, status: 0 }, ok: false, failed: true, note: '缺省 ok + status 0 应失败' },
      { sample: { t: base, latency: 20, status: 200 }, ok: true, failed: false, note: '缺省 ok + 200 应正常' },
      { sample: { t: base, latency: 20, status: '404' }, ok: true, failed: false, note: '字符串状态 404 按数值回退' },
      { sample: { t: base, latency: 20, status: '' }, ok: false, failed: true, note: '无效状态视为失败' },
      { sample: { t: base, latency: 20, status: 404, ok: true }, ok: true, failed: false, note: '显式 ok:true 优先' },
      { sample: { t: base, latency: 20, status: 500, ok: true }, ok: true, failed: false, note: '显式 ok:true 优先于 500' },
      { sample: { t: base, latency: 20, status: 200, ok: false }, ok: false, failed: true, note: '显式 ok:false 优先于 200' },
      { sample: { t: base, latency: 20, status: 404, ok: 'weird' }, ok: true, failed: false, note: 'ok 无法解析回退 status 404' },
      { sample: { t: base, latency: 20, status: 500, ok: 'weird' }, ok: false, failed: true, note: 'ok 无法解析回退 status 500' },
      { sample: { t: base, latency: 20, status: 404, ok: 0 }, ok: false, failed: true, note: '数值 0 视为失败' },
      { sample: { t: base, latency: 20, status: 500, ok: 1 }, ok: true, failed: false, note: '数值 1 视为正常' },
    ];

    for (const c of cases) {
      const verdict = chartsNs.classifySample(c.sample);
      assert.equal(verdict.ok, c.ok, `${c.note}：classify.ok`);
      assert.equal(verdict.failed, c.failed, `${c.note}：classify.failed`);
      assert.equal(chartsNs.isOkSample(c.sample), c.ok, `${c.note}：isOkSample`);
      assert.equal(chartsNs.isFailedSample(c.sample), c.failed, `${c.note}：isFailedSample`);
      assert.equal(chartsNs.computeUptime([c.sample]), c.ok ? 1 : 0, `${c.note}：computeUptime`);

      const coords = chartsNs.sampleCoords([c.sample], 240, 28);
      assert.equal(coords[0].ok, c.ok, `${c.note}：sampleCoords.ok`);
      assert.equal(coords[0].failed, c.failed, `${c.note}：sampleCoords.failed`);

      const directTip = chartsNs.formatSampleTooltip(c.sample);
      if (c.failed) {
        assert.ok(directTip.includes('失败'), `${c.note}：直接 tooltip 应为失败`);
        assert.ok(!directTip.includes('正常'), `${c.note}：直接 tooltip 不应为正常`);
      } else {
        assert.ok(directTip.includes('正常'), `${c.note}：直接 tooltip 应为正常`);
        assert.ok(!directTip.includes('失败'), `${c.note}：直接 tooltip 不应为失败`);
      }

      const svg = chartsNs.buildSparkline([c.sample]);
      const hits = parseHits(svg);
      assert.equal(hits.length, 1, `${c.note}：应输出 1 个命中点`);
      const hit = hits[0];
      assert.equal(hit['data-ok'], String(c.ok), `${c.note}：命中点 data-ok 应一致`);
      assert.equal(hit['data-failed'], String(c.failed), `${c.note}：命中点 data-failed 应一致`);
      assert.equal(hit['aria-label'], directTip.replace(/\n/g, '；'), `${c.note}：aria-label 应与直接 tooltip 一致`);
      assert.equal((svg.match(/perf-line-fail-dot/g) || []).length, c.failed ? 1 : 0, `${c.note}：红点数量应一致`);
      assert.equal((svg.match(/perf-line-fail"/g) || []).length, 0, `${c.note}：单点不应产生失败段`);

      const csv = chartsNs.buildPerfCsv({ 'app-1:cdn': [c.sample] }, {});
      const row = csv.split('\n')[1].split(',');
      assert.equal(row[4], String(c.ok), `${c.note}：CSV ok 列应一致`);
    }

    // 混合序列可用率一致：404(缺省 ok) 正常、500(缺省 ok) 失败、200 正常、ok:false 失败 => 0.5
    const mixed = [
      { t: base, latency: 20, status: 404 },
      { t: base + 60000, latency: 20, status: 500 },
      { t: base + 120000, latency: 20, status: 200 },
      { t: base + 180000, latency: 20, status: 200, ok: false },
    ];
    assert.equal(chartsNs.computeUptime(mixed), 0.5);
  } finally {
    env.restore();
  }
});

test('VC-1 命中点路径：悬停 tooltip 与 aria-label 对缺省 ok 的 404/500 与红点及可用率一致', async () => {
  const env = createDomHarness();
  try {
    const dir = copyJs('vc1-hit');
    const chartsNs = await import(pathToFileURL(path.join(dir, 'charts.js')).href);
    const base = Date.UTC(2026, 11, 21, 0, 0, 0);
    const container = env.ensure('perf-line-chart');
    const tooltip = env.ensure('perf-tooltip');
    tooltip.hidden = true;
    const series = {
      'app-404:cdn': [
        { t: base, latency: 20, status: 404 },
        { t: base + 60000, latency: 22, status: 404 },
      ],
      'app-500:cdn': [
        { t: base, latency: 20, status: 500 },
        { t: base + 60000, latency: 0, status: 500 },
      ],
    };
    const meta = { 'app-404': { name: '404 应用' }, 'app-500': { name: '500 应用' } };
    chartsNs.renderPerfLineChart(container, series, meta, {
      mode: 'latency',
      rangeMs: 3600000,
      now: base + 120000,
    });
    const html = container.innerHTML;
    assert.ok(html.includes('data-app-id="app-404"'), '应渲染 404 应用行');
    assert.ok(html.includes('data-app-id="app-500"'), '应渲染 500 应用行');
    const rowFor = (id) => {
      const marker = `data-app-id="${id}"`;
      const pos = html.indexOf(marker);
      assert.notEqual(pos, -1, `未找到应用行：${id}`);
      const start = html.lastIndexOf('<div class="perf-line-row', pos);
      const next = html.indexOf('<div class="perf-line-row', pos + marker.length);
      return html.slice(start, next === -1 ? html.length : next);
    };
    const row404Html = rowFor('app-404');
    const row500Html = rowFor('app-500');
    assert.ok(row404Html.startsWith('<div class="perf-line-row"'), '404 行不应带 has-error');
    assert.ok(!row404Html.includes('has-error'), '缺省 ok 的 404 行不得标红');
    assert.ok(!row404Html.includes('perf-line-fail-dot'), '缺省 ok 的 404 行不得画红点');
    assert.ok(row404Html.includes('100.0%'), '缺省 ok 的 404 可用率应为 100.0%');
    assert.ok(row500Html.startsWith('<div class="perf-line-row has-error"'), '500 行应带 has-error');
    assert.ok(row500Html.includes('has-error'), '缺省 ok 的 500 行应标红');
    assert.ok(row500Html.includes('perf-line-fail-dot'), '缺省 ok 的 500 行应画红点');
    assert.ok(row500Html.includes('0.0%'), '缺省 ok 的 500 可用率应为 0.0%');

    const svg404 = chartsNs.buildSparkline(series['app-404:cdn']);
    const svg500 = chartsNs.buildSparkline(series['app-500:cdn']);
    const hits404 = parseHits(svg404);
    const hits500 = parseHits(svg500);
    assert.equal(hits404.length, 2);
    assert.equal(hits500.length, 2);
    assert.ok(hits404.every((h) => h['data-ok'] === 'true' && h['data-failed'] === 'false'));
    assert.ok(hits500.every((h) => h['data-ok'] === 'false' && h['data-failed'] === 'true'));
    assert.ok(hits404[0]['aria-label'].includes('状态：404（正常）'), '404 命中点 aria 应显示正常');
    assert.ok(!hits404[0]['aria-label'].includes('失败'));
    assert.ok(hits500[0]['aria-label'].includes('状态：500（失败）'), '500 命中点 aria 应显示失败');

    const over = (container.listeners.get('mouseover') || [])[0];
    const out = (container.listeners.get('mouseout') || [])[0];
    assert.equal(typeof over, 'function');

    const hit404 = makeHitElement(hits404[0]);
    over({ target: hit404 });
    assert.equal(tooltip.hidden, false);
    assert.ok(tooltip.innerHTML.includes('状态：404（正常）'), '404 命中点悬停 tooltip 应显示正常');
    assert.ok(!tooltip.innerHTML.includes('失败'), '404 命中点 tooltip 不得显示失败');
    out({ target: hit404, relatedTarget: null });

    const hit500 = makeHitElement(hits500[0]);
    over({ target: hit500 });
    assert.equal(tooltip.hidden, false);
    assert.ok(tooltip.innerHTML.includes('状态：500（失败）'), '500 命中点悬停 tooltip 应显示失败');
    assert.ok(!tooltip.innerHTML.includes('正常'), '500 命中点 tooltip 不得显示正常');
    out({ target: hit500, relatedTarget: null });
    assert.equal(tooltip.hidden, true);
  } finally {
    env.restore();
  }
});
