// 第二轮对抗审查前端修复（阶段 1，应用区）：
// FE-1 手动回滚成功后刷新本地配置（响应含 config / 缺失回退 loadConfig / 500 也重新加载）；
// FE-3 部署预检按 appId 查询，不把 legacy/customDomain 完整域名当 prefix；
// FE-4/FE-5 编辑 legacy 应用时前缀只填 app.prefix、customDomain 仅回填已有值并显示只读历史提示，
//          提交做单级前缀校验（显式填写自定义域名后才触发后端 PATCH 迁移 legacy 字段）。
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `edgelink-r2fixf1-${tag}-`));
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

function prepareConfig(stateNs, env, cfg) {
  stateNs.state.config = cfg;
  stateNs.fillFormFromConfig(cfg);
}

function summaryPayload() {
  return {
    ok: true,
    summary: {
      lucky: { ok: true },
      esaPanelDomains: 0,
      esaCdnCertificate: false,
      luckyNasCertificate: false,
      luckyDdnsNasTask: false,
    },
  };
}

// ============================================================
// 0. 静态接线与前端提示
// ============================================================

test('FE-4/FE-5 静态：index.html #app-prefix 移除原生 pattern（避免拦截历史前缀），保留 title 与 JS 校验', () => {
  const html = readPublic('index.html');
  const tag = (html.match(/<input\b[^>]*\bid="app-prefix"[^>]*>/) || [''])[0];
  assert.ok(tag, 'index.html 应保留 #app-prefix 输入框');
  assert.doesNotMatch(tag, /\bpattern\s*=/, '#app-prefix 不得再使用原生 pattern（真实浏览器会拦截历史带点/超长 prefix）');
  const maxMatch = tag.match(/\bmaxlength="(\d+)"/);
  if (maxMatch) {
    assert.ok(Number(maxMatch[1]) >= 253, 'maxlength 若保留应放宽到域名上限 253，避免拦截历史长前缀');
  }
  assert.match(tag, /\btitle="[^"]*(单级|字母|数字|连字符)[^"]*"/, '#app-prefix title 应说明单级前缀规则');
  const afterTag = html.slice(html.indexOf(tag) + tag.length, html.indexOf(tag) + tag.length + 400);
  assert.match(afterTag, /单级|仅允许|不能填写完整域名/, '应在前缀输入框附近给出中文说明');
  assert.ok(html.includes('id="app-prefix-error"'), '表单内应有前缀错误提示元素');
  assert.ok(html.includes('id="app-legacy-hint"'), '表单内应有历史字段只读提示元素');
  const appsSrc = readPublic('js/apps.js');
  assert.match(appsSrc, /const APP_PREFIX_RE\s*=\s*\/\^\[a-z0-9\]/, 'apps.js 应保留单级前缀 JS 校验规则');
  assert.match(appsSrc, /APP_PREFIX_RE\.test\(prefix\)/, '提交时应执行 JS 单级前缀校验');
  assert.match(appsSrc, /域名前缀格式错误/, 'JS 校验应给出中文提示');
});

test('FE-1/FE-3/FE-4/FE-5 静态： apps.js/api.js 接线符合修复要点', () => {
  const appsSrc = readPublic('js/apps.js');
  const apiSrc = readPublic('js/api.js');
  // FE-1：回滚成功使用 config / 回退 loadConfig，catch 也 loadConfig
  const rollbackRegion = sliceBetween(appsSrc, 'async function handleRollbackClick()', 'function handleDeployRollbackOutcome(');
  assert.match(rollbackRegion, /data\.config/);
  assert.match(rollbackRegion, /setConfig\(\s*data\.config\s*\)/);
  assert.match(rollbackRegion, /fillFormFromConfig\(\s*data\.config\s*\)/);
  assert.match(rollbackRegion, /loadConfig\(\)/);
  assert.match(rollbackRegion, /renderApps\(\)/);
  assert.match(rollbackRegion, /refreshSummary\(\)/);
  const catchRegion = rollbackRegion.slice(rollbackRegion.indexOf('} catch (error)'));
  assert.match(catchRegion, /loadConfig\(\)\s*\.catch\s*\(/, '回滚 catch 分支应重新加载配置');
  // FE-3：api 支持 appId，预检循环使用 appId 且不再以完整主机名作 prefix 查询
  assert.match(apiSrc, /appPrecheck:\s*\(/);
  assert.match(apiSrc, /appId/);
  const deployRegion = sliceBetween(appsSrc, 'export async function deployApps(', 'function planItemLine');
  assert.match(deployRegion, /api\.appPrecheck\(/);
  assert.match(deployRegion, /a\.id/);
  assert.doesNotMatch(deployRegion, /precheckKey\s*=\s*a\.prefix\s*\|\|\s*frontHosts\[0\]/, '不得再用完整主机名兜底 prefix');
  // FE-4/FE-5：editApp 只回填 app.prefix 与已有 customDomain；legacy 字段仅显示只读提示，不自动迁移
  const editRegion = sliceBetween(appsSrc, 'export function editApp(', 'export async function deleteApp(');
  assert.match(editRegion, /['"]app-prefix['"]\)\s*\.value\s*=\s*app\.prefix\s*\|\|\s*['"]{2}/);
  assert.doesNotMatch(editRegion, /app\.prefix\s*\|\|\s*app\.externalDomain/, 'editApp 不得把 legacy externalDomain 填进 #app-prefix');
  assert.doesNotMatch(editRegion, /app\.customDomain\s*\|\|\s*app\.externalDomain/, 'editApp 不得自动把 legacy externalDomain 回填 customDomain');
  assert.match(editRegion, /app\.customDomain\s*\|\|\s*['"]{2}/, 'editApp 的 customDomain 仅回填已有值');
  assert.match(editRegion, /renderLegacyFieldHint\(app\)/, 'editApp 应渲染历史字段只读提示');
  assert.match(appsSrc, /['"]app-legacy-hint['"]/, '应有固定 id 的历史字段提示元素');
  const addRegion = sliceBetween(appsSrc, 'export async function addOrUpdateApp(', 'export function editApp(');
  assert.doesNotMatch(addRegion, /delete\s+updatedApp\.externalDomain/, '不得只改临时 updatedApp 删除 legacy 字段');
  assert.match(addRegion, /域名前缀格式错误/, '提交前应给出中文单级前缀提示');
});

// ============================================================
// 1. FE-1：手动回滚后刷新本地配置
// ============================================================

test('FE-1：回滚成功响应带 config 时更新 state.config、表单、应用卡片并刷新摘要', async () => {
  const env = createDomHarness();
  installConfirmModal(env);
  try {
    const dir = copyJs('fe1-config');
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const appsNs = await import(pathToFileURL(path.join(dir, 'apps.js')).href);
    const apiNs = await import(pathToFileURL(path.join(dir, 'api.js')).href);
    const api = apiNs.api;
    const oldApp = { id: 'app-1', name: '旧应用', prefix: 'old', target: 'http://192.168.1.10:8080', luckyEnabled: true, esaEnabled: false, webAuth: false };
    const cfg = sampleConfig({ apps: [oldApp], deploy: { autoRollback: true, verifyTimeoutSec: 45 } });
    prepareConfig(stateNs, env, cfg);
    const rolledConfig = sampleConfig({
      apps: [{ ...oldApp, name: '回滚后应用', prefix: 'rolled' }],
      lucky: { ...cfg.lucky, account: 'rolled-account' },
      esa: { ...cfg.esa, rootDomain: 'rolled.test' },
    });
    let rollbackData = {
      ok: true,
      backup: 'snap-bak.json',
      logs: [{ status: 'ok', detail: '回滚完成' }],
      config: rolledConfig,
    };
    const calls = { summary: 0, load: 0 };
    api.appPrecheck = async () => ({ ok: true, precheck: { esaSsl: { ok: true } } });
    api.deployPlan = async () => ({ ok: true, plan: null });
    api.deploy = async () => ({
      ok: true,
      status: 'ok',
      config: cfg,
      logs: [{ status: 'ok', detail: '同步完成' }],
      snapshotFile: 'snap-deploy-1.json',
    });
    api.fetchSummary = async () => {
      calls.summary += 1;
      return summaryPayload();
    };
    api.fetchEsaCnameDiagnostics = async () => ({ ok: true, items: [] });
    api.rollbackDeploy = async () => rollbackData;
    api.loadConfig = async () => {
      calls.load += 1;
      return { config: rolledConfig };
    };

    await appsNs.deployApps();
    await flush();
    const btn = env.ensure('deploy-rollback-btn');
    assert.equal(env.ensure('deploy-rollback-offer').hidden, false);
    const handler = (btn.listeners.get('click') || [])[0];
    assert.equal(typeof handler, 'function');
    const firstSummaryCount = calls.summary;
    const pending = handler({ target: btn });
    await waitFor(() => env.ensure('confirm-modal').classList.contains('hidden') === false);
    env.ensure('confirm-ok').onclick();
    await pending;
    await flush();

    assert.equal(stateNs.state.config, rolledConfig, '回滚成功后 state.config 应更新为响应 config');
    assert.equal(stateNs.state.config.apps[0].name, '回滚后应用');
    assert.equal(env.ensure('lucky-account').value, 'rolled-account', '表单应回填回滚后的配置');
    assert.equal(env.ensure('esa-root-domain').value, 'rolled.test');
    assert.match(env.ensure('app-cards').innerHTML, /回滚后应用/, '应用卡片应重新渲染为回滚后配置');
    assert.equal(calls.load, 0, '响应已含 config 时不需要再请求 loadConfig');
    assert.ok(calls.summary > firstSummaryCount, '回滚成功后应刷新摘要');
    assert.match(env.ensure('deploy-rollback-status').textContent, /已回滚|回滚完成/);
  } finally {
    env.restore();
  }
});

test('FE-1：回滚成功响应缺 config 时回退 loadConfig 同步本地状态', async () => {
  const env = createDomHarness();
  installConfirmModal(env);
  try {
    const dir = copyJs('fe1-fallback');
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const appsNs = await import(pathToFileURL(path.join(dir, 'apps.js')).href);
    const apiNs = await import(pathToFileURL(path.join(dir, 'api.js')).href);
    const api = apiNs.api;
    const oldApp = { id: 'app-1', name: '旧应用', prefix: 'old', target: 'http://192.168.1.10:8080', luckyEnabled: true, esaEnabled: false, webAuth: false };
    const cfg = sampleConfig({ apps: [oldApp] });
    prepareConfig(stateNs, env, cfg);
    const reloaded = sampleConfig({
      apps: [{ ...oldApp, name: '重新加载应用' }],
      esa: { ...cfg.esa, rootDomain: 'reloaded.test' },
    });
    const calls = { load: 0 };
    api.appPrecheck = async () => ({ ok: true, precheck: { esaSsl: { ok: true } } });
    api.deployPlan = async () => ({ ok: true, plan: null });
    api.deploy = async () => ({
      ok: true,
      status: 'ok',
      config: cfg,
      logs: [],
      snapshotFile: 'snap-deploy-2.json',
    });
    api.fetchSummary = async () => summaryPayload();
    api.fetchEsaCnameDiagnostics = async () => ({ ok: true, items: [] });
    api.rollbackDeploy = async () => ({
      ok: true,
      backup: 'snap-bak.json',
      logs: [{ status: 'ok', detail: '回滚完成' }],
    });
    api.loadConfig = async () => {
      calls.load += 1;
      return { config: reloaded };
    };

    await appsNs.deployApps();
    await flush();
    const btn = env.ensure('deploy-rollback-btn');
    const handler = (btn.listeners.get('click') || [])[0];
    const pending = handler({ target: btn });
    await waitFor(() => env.ensure('confirm-modal').classList.contains('hidden') === false);
    env.ensure('confirm-ok').onclick();
    await pending;
    await flush();

    assert.equal(calls.load, 1, '响应缺 config 时应回退调用 loadConfig');
    assert.equal(stateNs.state.config, reloaded, 'loadConfig 结果应写入 state.config');
    assert.equal(env.ensure('esa-root-domain').value, 'reloaded.test');
    assert.match(env.ensure('app-cards').innerHTML, /重新加载应用/);
  } finally {
    env.restore();
  }
});

test('FE-1：回滚接口 500（可能已恢复配置）时也重新加载本地配置并保留错误提示', async () => {
  const env = createDomHarness();
  installConfirmModal(env);
  try {
    const dir = copyJs('fe1-500');
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const appsNs = await import(pathToFileURL(path.join(dir, 'apps.js')).href);
    const apiNs = await import(pathToFileURL(path.join(dir, 'api.js')).href);
    const api = apiNs.api;
    const oldApp = { id: 'app-1', name: '旧应用', prefix: 'old', target: 'http://192.168.1.10:8080', luckyEnabled: true, esaEnabled: false, webAuth: false };
    const cfg = sampleConfig({ apps: [oldApp] });
    prepareConfig(stateNs, env, cfg);
    const restored = sampleConfig({
      apps: [{ ...oldApp, name: '500已恢复应用' }],
      lucky: { ...cfg.lucky, account: 'restored-account' },
    });
    const calls = { load: 0 };
    api.appPrecheck = async () => ({ ok: true, precheck: { esaSsl: { ok: true } } });
    api.deployPlan = async () => ({ ok: true, plan: null });
    api.deploy = async () => ({
      ok: true,
      status: 'ok',
      config: cfg,
      logs: [],
      snapshotFile: 'snap-deploy-3.json',
    });
    api.fetchSummary = async () => summaryPayload();
    api.fetchEsaCnameDiagnostics = async () => ({ ok: true, items: [] });
    api.rollbackDeploy = async () => {
      const error = new Error('配置已恢复但重新同步失败');
      error.status = 500;
      error.data = { ok: false, restored: true, error: error.message, config: restored };
      throw error;
    };
    api.loadConfig = async () => {
      calls.load += 1;
      return { config: restored };
    };

    await appsNs.deployApps();
    await flush();
    const btn = env.ensure('deploy-rollback-btn');
    const handler = (btn.listeners.get('click') || [])[0];
    const pending = handler({ target: btn });
    await waitFor(() => env.ensure('confirm-modal').classList.contains('hidden') === false);
    env.ensure('confirm-ok').onclick();
    await pending;
    await flush();

    assert.equal(calls.load, 1, '500 失败分支也应调用 loadConfig 同步可能已恢复的配置');
    assert.equal(stateNs.state.config, restored, '500 后应刷新本地配置');
    assert.equal(env.ensure('lucky-account').value, 'restored-account');
    assert.match(env.ensure('app-cards').innerHTML, /500已恢复应用/);
    assert.match(env.ensure('deploy-rollback-status').textContent, /回滚失败/);
    assert.match(env.ensure('deploy-rollback-status').textContent, /配置已恢复但重新同步失败/);
    assert.equal(btn.disabled, false, '失败后回滚按钮应保持可用');
  } finally {
    env.restore();
  }
});

// ============================================================
// 2. FE-3：api.appPrecheck 支持 appId + 预检循环传 appId
// ============================================================

test('FE-3 api.js：appPrecheck 支持旧 prefix 调用、appId 参数与对象参数', async () => {
  const env = createDomHarness();
  const realFetch = globalThis.fetch;
  const urls = [];
  try {
    const dir = copyJs('fe3-api');
    const { api } = await import(pathToFileURL(path.join(dir, 'api.js')).href);
    globalThis.fetch = async (url) => {
      urls.push(String(url));
      return jsonResponse(200, { ok: true, precheck: { esaSsl: { ok: true } } });
    };
    const parse = (raw) => new URL(raw, 'http://localhost');
    await api.appPrecheck('blog');
    let u = parse(urls.at(-1));
    assert.equal(u.pathname, '/api/app/precheck');
    assert.equal(u.searchParams.get('prefix'), 'blog');
    assert.equal(u.searchParams.has('appId'), false, '旧调用不得携带 appId');

    await api.appPrecheck('', 'app-legacy');
    u = parse(urls.at(-1));
    assert.equal(u.searchParams.get('appId'), 'app-legacy');
    assert.equal(u.searchParams.has('prefix'), false, '空前缀不应出现在 query');

    await api.appPrecheck('blog', 'app-blog');
    u = parse(urls.at(-1));
    assert.equal(u.searchParams.get('appId'), 'app-blog');
    assert.equal(u.searchParams.get('prefix'), 'blog');

    await api.appPrecheck({ appId: 'app-obj', prefix: 'docs' });
    u = parse(urls.at(-1));
    assert.equal(u.searchParams.get('appId'), 'app-obj');
    assert.equal(u.searchParams.get('prefix'), 'docs');
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

test('FE-3 deployApps：预检按应用 id 查询（附带单级 prefix），不把 legacy/customDomain 完整域名当 prefix', async () => {
  const env = createDomHarness();
  const realFetch = globalThis.fetch;
  try {
    const dir = copyJs('fe3-deploy');
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const appsNs = await import(pathToFileURL(path.join(dir, 'apps.js')).href);
    const apiNs = await import(pathToFileURL(path.join(dir, 'api.js')).href);
    const api = apiNs.api;
    const apps = [
      { id: 'legacy-1', name: 'Legacy', prefix: '', externalDomain: 'legacy.cdn.alanmaster.top', target: 'http://192.168.1.5:8080', luckyEnabled: true, esaEnabled: true, webAuth: false },
      { id: 'custom-1', name: 'Custom', prefix: '', customDomain: 'custom.example.com', target: 'http://192.168.1.6:8080', luckyEnabled: true, esaEnabled: true, webAuth: false },
      { id: 'blog-1', name: 'Blog', prefix: 'blog', target: 'http://192.168.1.7:8080', luckyEnabled: true, esaEnabled: true, webAuth: false },
      { id: '', name: 'NoIdLegacy', prefix: '', externalDomain: 'noid.cdn.alanmaster.top', target: 'http://192.168.1.8:8080', luckyEnabled: true, esaEnabled: true, webAuth: false },
    ];
    const cfg = sampleConfig({ apps, esa: { ...sampleConfig().esa, rootDomain: 'alanmaster.top' } });
    prepareConfig(stateNs, env, cfg);
    const precheckUrls = [];
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.includes('/api/app/precheck')) {
        precheckUrls.push(u);
        return jsonResponse(200, { ok: true, precheck: { esaSsl: { ok: true } } });
      }
      return jsonResponse(200, { ok: true });
    };
    api.deployPlan = async () => ({ ok: true, plan: null });
    api.deploy = async () => ({ ok: true, status: 'ok', config: cfg, logs: [] });
    api.fetchSummary = async () => summaryPayload();
    api.fetchEsaCnameDiagnostics = async () => ({ ok: true, items: [] });

    await appsNs.deployApps();
    await flush();

    const parsed = precheckUrls.map((raw) => new URL(raw, 'http://localhost'));
    const byId = (id) => parsed.find((u) => u.searchParams.get('appId') === id);
    const legacy = byId('legacy-1');
    assert.ok(legacy, 'legacy 应用应按 appId 查询预检');
    assert.equal(legacy.searchParams.has('prefix'), false, '无 prefix 应用不得传 prefix（更不能传完整主机名）');
    const custom = byId('custom-1');
    assert.ok(custom, '仅 customDomain 应用应按 appId 查询预检');
    assert.equal(custom.searchParams.has('prefix'), false);
    const blog = byId('blog-1');
    assert.ok(blog, '有 prefix 应用也应带 appId 查询');
    assert.equal(blog.searchParams.get('prefix'), 'blog');
    for (const raw of precheckUrls) {
      assert.equal(raw.includes('legacy.cdn.alanmaster.top'), false, '预检请求不得把 legacy 完整域名当 prefix');
      assert.equal(raw.includes('custom.example.com'), false, '预检请求不得把 customDomain 当 prefix');
      assert.equal(raw.includes('noid.cdn.alanmaster.top'), false, '无 id 且无单级 prefix 的 legacy 主机名不得作为 prefix 查询');
    }
    assert.equal(parsed.some((u) => !u.searchParams.get('appId') && u.searchParams.get('prefix') === 'noid'), false);
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

// ============================================================
// 3. FE-4 / FE-5：编辑 legacy 应用的前缀与自定义域名迁移
// ============================================================

test('FE-4/FE-5 editApp：legacy 应用前缀输入为空、不自动回填 externalDomain，显示只读历史字段提示', async () => {
  const env = createDomHarness();
  try {
    const dir = copyJs('fe4-edit');
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const appsNs = await import(pathToFileURL(path.join(dir, 'apps.js')).href);
    const apps = [
      { id: 'legacy-1', name: 'Legacy', prefix: '', externalDomain: 'legacy.cdn.alanmaster.top', originDomain: 'legacy.nas.alanmaster.top', originHostHeader: 'legacy.cdn.alanmaster.top', target: 'http://192.168.1.5:8080', luckyEnabled: true, esaEnabled: false, webAuth: false },
      { id: 'mixed-1', name: 'Mixed', prefix: 'blog', externalDomain: 'blog.example.com', originDomain: 'home.example.com', target: 'http://192.168.1.6:8080', luckyEnabled: true, esaEnabled: false, webAuth: false },
      { id: 'custom-1', name: 'Custom', prefix: 'git', customDomain: 'git.example.com', externalDomain: 'old.example.com', target: 'http://192.168.1.7:8080', luckyEnabled: true, esaEnabled: false, webAuth: false },
    ];
    prepareConfig(stateNs, env, sampleConfig({ apps }));
    const hint = env.ensure('app-legacy-hint');

    appsNs.editApp('legacy-1');
    assert.equal(env.ensure('app-prefix').value, '', '无 prefix legacy 应用前缀输入必须为空，不得填 externalDomain');
    assert.equal(env.ensure('app-custom-domain').value, '', '不得把 legacy externalDomain 自动回填到自定义域名输入框');
    assert.equal(hint.hidden, false, '无 customDomain 的 legacy 应用应显示历史字段只读提示');
    assert.ok(hint.textContent.includes('externalDomain=legacy.cdn.alanmaster.top'), '提示应展示 externalDomain 原值');
    assert.ok(hint.textContent.includes('originDomain=legacy.nas.alanmaster.top'), '提示应展示 originDomain 原值');
    assert.ok(hint.textContent.includes('originHostHeader=legacy.cdn.alanmaster.top'), '提示应展示 originHostHeader 原值');
    assert.equal(stateNs.state.editingId, 'legacy-1');

    appsNs.editApp('mixed-1');
    assert.equal(env.ensure('app-prefix').value, 'blog');
    assert.equal(env.ensure('app-custom-domain').value, '', '已有 prefix 时也不得自动回填 legacy externalDomain');
    assert.equal(hint.hidden, false, '仍存在 legacy 字段且无 customDomain 时应显示提示');
    assert.ok(hint.textContent.includes('externalDomain=blog.example.com'));

    appsNs.editApp('custom-1');
    assert.equal(env.ensure('app-prefix').value, 'git');
    assert.equal(env.ensure('app-custom-domain').value, 'git.example.com', '已有 customDomain 原样回填');
    assert.equal(hint.hidden, true, '已有 customDomain 时不显示历史字段迁移提示');
  } finally {
    env.restore();
  }
});

function patchLegacyResponse(cfg, app, body) {
  const migrated = {
    ...app,
    ...body,
    customDomain: body.customDomain || app.customDomain || '',
  };
  delete migrated.externalDomain;
  delete migrated.originDomain;
  delete migrated.originHostHeader;
  return {
    ...cfg,
    apps: cfg.apps.map((item) => (item.id === app.id ? migrated : item)),
  };
}

test('FE-5：编辑无 prefix 的 legacy 应用不自动迁移；显式填写 customDomain 后提交前缀为空、preview PATCH 携带 customDomain', async () => {
  const env = createDomHarness();
  installConfirmModal(env);
  try {
    const dir = copyJs('fe5-legacy-submit');
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const appsNs = await import(pathToFileURL(path.join(dir, 'apps.js')).href);
    const apiNs = await import(pathToFileURL(path.join(dir, 'api.js')).href);
    const api = apiNs.api;
    const legacyApp = { id: 'legacy-1', name: 'Legacy', prefix: '', externalDomain: 'legacy.cdn.alanmaster.top', originDomain: 'legacy.nas.alanmaster.top', originHostHeader: 'legacy.cdn.alanmaster.top', target: 'http://192.168.1.5:8080', luckyEnabled: true, esaEnabled: false, webAuth: false };
    const cfg = sampleConfig({ apps: [legacyApp] });
    prepareConfig(stateNs, env, cfg);
    const patches = [];
    let savedConfig = null;
    api.patchApp = async (id, body, opts = {}) => {
      patches.push({ id, body: { ...body }, preview: opts.preview === true });
      if (opts.preview) {
        return {
          ok: true,
          preview: true,
          plan: { willDeploy: false, after: { ...legacyApp, ...body } },
        };
      }
      const next = patchLegacyResponse(cfg, legacyApp, body);
      return { ok: true, config: next, logs: [] };
    };
    api.saveConfig = async (config) => {
      savedConfig = config;
      return { config: stateNs.state.config || config };
    };

    appsNs.editApp('legacy-1');
    assert.equal(env.ensure('app-prefix').value, '', 'legacy 应用前缀输入应为空');
    assert.equal(env.ensure('app-custom-domain').value, '', '未填写前不得自动回填 legacy externalDomain');
    const hint = env.ensure('app-legacy-hint');
    assert.equal(hint.hidden, false, '应显示历史字段提示');
    assert.ok(hint.textContent.includes('externalDomain=legacy.cdn.alanmaster.top'));
    env.ensure('app-name').value = 'Legacy 改名';
    env.ensure('app-custom-domain').value = 'legacy.cdn.alanmaster.top';
    await appsNs.addOrUpdateApp({ preventDefault() {} });
    await flush();

    assert.equal(patches.length, 2, '应先预览 PATCH 再真实 PATCH');
    assert.equal(patches[0].preview, true);
    assert.equal(patches[1].preview, false);
    for (const p of patches) {
      assert.equal(p.id, 'legacy-1');
      assert.equal(p.body.prefix, '', '编辑 legacy 应用提交的 prefix 应为空');
      assert.notEqual(p.body.prefix, 'legacy.cdn.alanmaster.top', '提交的 prefix 不得是完整域名');
      assert.equal(p.body.customDomain, 'legacy.cdn.alanmaster.top', '显式填写后 preview PATCH 应携带 customDomain');
      assert.equal(p.body.name, 'Legacy 改名');
    }
    assert.ok(savedConfig, '更新后应继续保存其它设置');
    assert.equal(savedConfig.apps[0].id, 'legacy-1');
    assert.equal(stateNs.state.config.apps[0].customDomain, 'legacy.cdn.alanmaster.top');
    assert.equal('externalDomain' in stateNs.state.config.apps[0], false, '应依赖后端返回的真实 config 移除 legacy 字段');
    assert.equal(stateNs.state.editingId, null);
  } finally {
    env.restore();
  }
});

test('FE-4/FE-5：已有 prefix 的 legacy 应用显式填写 customDomain 后保存，prefix 保持单级并迁移', async () => {
  const env = createDomHarness();
  installConfirmModal(env);
  try {
    const dir = copyJs('fe4-mixed-submit');
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const appsNs = await import(pathToFileURL(path.join(dir, 'apps.js')).href);
    const apiNs = await import(pathToFileURL(path.join(dir, 'api.js')).href);
    const api = apiNs.api;
    const app = { id: 'mixed-1', name: 'Mixed', prefix: 'blog', externalDomain: 'blog.example.com', originDomain: 'home.example.com', originHostHeader: 'blog.example.com', target: 'http://192.168.1.6:8080', luckyEnabled: true, esaEnabled: false, webAuth: false };
    const cfg = sampleConfig({ apps: [app] });
    prepareConfig(stateNs, env, cfg);
    const patches = [];
    let savedConfig = null;
    api.patchApp = async (id, body, opts = {}) => {
      patches.push({ id, body: { ...body }, preview: opts.preview === true });
      if (opts.preview) return { ok: true, preview: true, plan: { willDeploy: false, after: { ...app, ...body } } };
      return { ok: true, config: patchLegacyResponse(cfg, app, body), logs: [] };
    };
    api.saveConfig = async (config) => {
      savedConfig = config;
      return { config: stateNs.state.config || config };
    };

    appsNs.editApp('mixed-1');
    assert.equal(env.ensure('app-prefix').value, 'blog');
    assert.equal(env.ensure('app-custom-domain').value, '', '未填写前不得自动回填 legacy externalDomain');
    assert.equal(env.ensure('app-legacy-hint').hidden, false, '无 customDomain 的 legacy 混合应用应显示历史字段提示');
    env.ensure('app-name').value = 'Mixed 改名';
    env.ensure('app-custom-domain').value = 'blog.example.com';
    await appsNs.addOrUpdateApp({ preventDefault() {} });
    await flush();

    assert.equal(patches.length, 2);
    for (const p of patches) {
      assert.equal(p.body.prefix, 'blog', '前缀未改时保持单级原值');
      assert.equal(p.body.customDomain, 'blog.example.com');
    }
    assert.ok(savedConfig);
    assert.equal(stateNs.state.config.apps[0].prefix, 'blog');
    assert.equal(stateNs.state.config.apps[0].customDomain, 'blog.example.com');
    assert.equal('externalDomain' in stateNs.state.config.apps[0], false);
  } finally {
    env.restore();
  }
});

test('FE-5：提交前校验单级前缀并给出中文提示，非法值不调用 precheck/PATCH；未改变可提交；合法单级可通过', async () => {
  const env = createDomHarness();
  installConfirmModal(env);
  try {
    const dir = copyJs('fe5-prefix-validate');
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const appsNs = await import(pathToFileURL(path.join(dir, 'apps.js')).href);
    const apiNs = await import(pathToFileURL(path.join(dir, 'api.js')).href);
    const api = apiNs.api;
    const app = { id: 'app-1', name: '应用', prefix: 'old', target: 'http://192.168.1.20:8080', luckyEnabled: true, esaEnabled: false, webAuth: false };
    const cfg = sampleConfig({ apps: [app] });
    prepareConfig(stateNs, env, cfg);
    const patches = [];
    api.patchApp = async (id, body, opts = {}) => {
      patches.push({ id, body: { ...body }, preview: opts.preview === true });
      if (opts.preview) return { ok: true, preview: true, plan: { willDeploy: false, after: { ...app, ...body } } };
      return { ok: true, config: { ...cfg, apps: [{ ...app, ...body }] }, logs: [] };
    };
    api.saveConfig = async (config) => ({ config: { ...cfg, apps: stateNs.state.config.apps } });

    const toastText = () => (env.ensure('toast-stack').children || []).map((c) => c.innerHTML).join(' ');
    const logText = () => env.ensure('logs').textContent;

    // 1) 完整域名作为前缀：拒绝并提示，不得发往后端
    appsNs.editApp('app-1');
    env.ensure('app-name').value = '应用';
    env.ensure('app-prefix').value = 'docs.example.com';
    await appsNs.addOrUpdateApp({ preventDefault() {} });
    assert.equal(patches.length, 0, '非法前缀不得调用 PATCH 预览');
    const hintText = `${toastText()} ${logText()}`;
    assert.match(hintText, /域名前缀格式错误/, '应给出中文前缀格式提示');
    assert.match(hintText, /单级字母、数字与连字符/);
    assert.equal(env.ensure('app-prefix').value, 'docs.example.com', '校验失败应保留用户输入');
    assert.equal(stateNs.state.editingId, 'app-1', '校验失败应保留编辑态');

    // 2) 非法字符：拒绝
    env.ensure('app-prefix').value = 'bad_prefix';
    await appsNs.addOrUpdateApp({ preventDefault() {} });
    assert.equal(patches.length, 0, '含下划线前缀不得发往后端');

    // 3) 合法单级前缀：通过
    env.ensure('app-prefix').value = 'docs-2';
    await appsNs.addOrUpdateApp({ preventDefault() {} });
    await flush();
    assert.equal(patches.length, 2, '合法单级前缀应完成预览与真实 PATCH');
    assert.equal(patches[0].body.prefix, 'docs-2');
    assert.equal(patches[1].body.prefix, 'docs-2');

    // 4) 前缀未改变（即使历史 prefix 值带点，例如 legacy 数据）：跳过严格校验可提交
    patches.length = 0;
    const legacyPrefixApp = { id: 'legacy-prefix', name: '历史前缀', prefix: 'legacy.cdn.alanmaster.top', target: 'http://192.168.1.21:8080', luckyEnabled: true, esaEnabled: false, webAuth: false };
    stateNs.state.config = sampleConfig({ apps: [legacyPrefixApp] });
    stateNs.fillFormFromConfig(stateNs.state.config);
    appsNs.editApp('legacy-prefix');
    assert.equal(env.ensure('app-prefix').value, 'legacy.cdn.alanmaster.top');
    env.ensure('app-name').value = '历史前缀改名';
    await appsNs.addOrUpdateApp({ preventDefault() {} });
    await flush();
    assert.equal(patches.length, 2, '前缀未改变时应跳过严格校验允许提交');
    assert.equal(patches[0].body.prefix, 'legacy.cdn.alanmaster.top');
    assert.equal(patches[0].body.name, '历史前缀改名');
  } finally {
    env.restore();
  }
});
