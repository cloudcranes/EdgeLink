// R2 功能前端 C：F2 自动备份与远端设置卡片、F5 Token 应用范围/限流/使用信息、
// F8 Token 作用域 metrics、F6 部署后回滚按钮与自动回滚设置。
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

const BACKUP_PASSWORD_FIELD = 'password';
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `edgelink-r2ffc-${tag}-`));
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
    scrollCalls: [],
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
    scrollIntoView(opts) {
      el.scrollCalls.push(opts);
    },
    reset() {
      if (typeof el._reset === 'function') el._reset();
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
      if (s.startsWith('button')) {
        const attrMatch = s.match(/\[([^\]]+)\]/);
        if (attrMatch) {
          const attr = attrMatch[1];
          if (Object.prototype.hasOwnProperty.call(el.attrs, attr)) return el;
        }
        if (el.tagName === 'BUTTON') return el;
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
  const created = [];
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
      const el = makeElement(tag);
      created.push(el);
      return el;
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
    timers,
    created,
    getElement: getEl,
    ensure,
    winListeners,
    docListeners,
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
      password: '',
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
        password: '',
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

// 安装确认弹窗 DOM（confirmDialog 需要 #confirm-modal 及按钮）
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

// 解析 #token-apps 中渲染的复选框，并作为 querySelectorAll('.token-app-check') 的返回值
function installTokenAppBoxes(env, checkedIds = []) {
  const container = env.ensure('token-apps');
  const checked = new Set(checkedIds.map(String));
  const boxes = [...String(container.innerHTML || '').matchAll(/<input\b[^>]*class="token-app-check"[^>]*>/g)].map((m) => {
    const tag = m[0];
    const valueMatch = tag.match(/value="([^"]*)"/);
    const value = valueMatch ? valueMatch[1] : '';
    return {
      value,
      type: 'checkbox',
      get checked() {
        return checked.has(value);
      },
      set checked(v) {
        if (v === true) checked.add(value);
        else checked.delete(value);
      },
    };
  });
  container._querySelectorAll = (sel) => (String(sel).includes('token-app-check') ? boxes : []);
  return {
    boxes,
    setChecked(ids) {
      checked.clear();
      for (const id of ids) checked.add(String(id));
    },
  };
}

// 为部署流程准备表单与内存配置
function prepareDeployConfig(stateNs, env, apps = []) {
  const cfg = sampleConfig({
    apps:
      apps.length > 0
        ? apps
        : [
            {
              id: 'app-1',
              name: '应用一',
              prefix: 'appa',
              target: 'http://192.168.1.10:8080',
              luckyEnabled: true,
              esaEnabled: false,
              webAuth: false,
            },
          ],
    deploy: { autoRollback: true, verifyTimeoutSec: 45 },
  });
  stateNs.state.config = cfg;
  stateNs.fillFormFromConfig(cfg);
  const formValues = {
    'lucky-base-url': 'http://127.0.0.1:16601',
    'lucky-path-prefix': '/master',
    'lucky-open-token': 'tok',
    'lucky-account': '',
    'esa-access-key-id': 'ak',
    'esa-access-key-secret': 'sk',
    'esa-site-id': '123',
    'esa-root-domain': 'example.test',
    'gateway-listen-ip': '::',
    'gateway-listen-port': '8443',
    'gateway-origin-scheme': 'http',
    'gateway-origin-http-port': '8000',
    'gateway-read-timeout': '30',
  };
  for (const [id, value] of Object.entries(formValues)) env.ensure(id).value = value;
  return cfg;
}

// ============================================================
// 1. 静态接线：index.html / style.css / main.js / apps.js / api.js / scheduler-ui.js
// ============================================================

test('静态接线：F2/F5/F8/F6 所需的 DOM 节点、API 端点、模块导入与关键函数存在', () => {
  const html = readPublic('index.html');
  for (const id of [
    'backup-auto-section',
    'backup-keep-copies',
    'backup-auto-encrypt',
    'backup-remote-enabled',
    'backup-remote-type',
    'backup-remote-url',
    'backup-remote-username',
    `backup-remote-${BACKUP_PASSWORD_FIELD}`,
    'backup-remote-bucket',
    'backup-remote-region',
    'backup-remote-endpoint',
    'backup-remote-access-key-id',
    'backup-remote-access-key-secret',
    'backup-remote-path-prefix',
    'backup-remote-allow-private',
    'backup-auto-run',
    'backup-test-remote',
    'backup-auto-refresh',
    'backup-auto-result',
    'backup-remote-result',
    'backup-auto-state',
    'backup-auto-list',
    'scheduler-backup-interval',
    'token-apps',
    'token-rate-limit',
    'token-scope-metrics',
    'deploy-card',
    'deploy-auto-rollback',
    'deploy-verify-timeout',
    'deploy-rollback-offer',
    'deploy-rollback-text',
    'deploy-rollback-btn',
    'deploy-rollback-status',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html 应包含 #${id}`);
  }
  // 备份远端类型选项与口令环境变量提示
  const remoteType = html.match(/<select id="backup-remote-type">([\s\S]*?)<\/select>/);
  assert.ok(remoteType, '应存在远端类型下拉');
  assert.match(remoteType[1], /<option value="webdav">/);
  assert.match(remoteType[1], /<option value="s3">/);
  assert.match(html, /EDGELINK_BACKUP_PASSPHRASE/);
  // Token 表单说明：不选=全部应用、限流、metrics 只读指标
  assert.match(html, /不选\s*=\s*全部应用|不勾选任何应用.*全部应用|不选[^<]*全部应用/);
  assert.match(html, /限流/);
  assert.match(html, /metrics（只读指标/);
  assert.match(html, /指标端点/);
  // 自动回滚设置与回滚按钮文案
  assert.match(html, /自动回滚/);
  assert.match(html, /回滚此次部署/);

  const css = readPublic('style.css');
  for (const cls of ['.deploy-rollback-offer', '.backup-auto-list', '.token-apps-list', '.token-usage']) {
    assert.ok(css.includes(cls), `style.css 应包含 ${cls}`);
  }

  const mainSrc = readPublic('js/main.js');
  assert.match(mainSrc, /import\s*\{[^}]*\binitBackupUI\b[^}]*\}\s*from\s*['"]\.\/backup-ui\.js['"]/);
  assert.match(mainSrc, /import\s*\{[^}]*\brefreshAutoBackup\b[^}]*\}\s*from\s*['"]\.\/backup-ui\.js['"]/);
  assert.match(mainSrc, /target\s*===\s*['"]settings['"][\s\S]{0,400}refreshAutoBackup\s*\(/);

  const apiSrc = readPublic('js/api.js');
  for (const endpoint of [
    '/api/backup/auto',
    '/api/backup/auto/run',
    '/api/backup/auto/test-remote',
    '/api/deploy/rollback',
  ]) {
    assert.ok(apiSrc.includes(endpoint), `api.js 应包含端点 ${endpoint}`);
  }
  assert.match(apiSrc, /export function fetchBackupAuto\s*\(/);
  assert.match(apiSrc, /export function runBackupAuto\s*\(/);
  assert.match(apiSrc, /export function testBackupRemote\s*\(/);
  assert.match(apiSrc, /export function rollbackDeploy\s*\(/);

  const schedulerSrc = readPublic('js/scheduler-ui.js');
  assert.match(schedulerSrc, /backupIntervalSec/);
  assert.match(schedulerSrc, /scheduler-backup-interval/);

  const stateSrc = readPublic('js/state.js');
  const gatherBlock = stateSrc.match(/export\s+function\s+gatherConfig\s*\(\s*\)\s*\{[\s\S]*?\n\}/);
  assert.ok(gatherBlock, '应找到 gatherConfig');
  assert.match(gatherBlock[0], /\bbackup\s*:/, 'gatherConfig 应包含 backup 字段');
  assert.match(gatherBlock[0], /\bdeploy\s*:/, 'gatherConfig 应包含 deploy 字段');
  assert.match(stateSrc, /renderBackupSettings|fillFormFromConfig[\s\S]{0,600}backup/);

  const appsSrc = readPublic('js/apps.js');
  assert.match(appsSrc, /api\.rollbackDeploy\s*\(/);
  assert.match(appsSrc, /confirmDialog\(\{[\s\S]{0,300}回滚[\s\S]{0,200}danger:\s*true|confirmDialog\(\{[\s\S]{0,300}danger:\s*true[\s\S]{0,300}回滚/);
  assert.match(appsSrc, /rolledBack/);
  assert.match(appsSrc, /snapshotFile/);
  assert.match(appsSrc, /自动回滚/);
  const batchRegion = sliceBetween(appsSrc, 'export async function batchDeploySelected(', 'export async function batchExportSelected(');
  assert.match(batchRegion, /snapshotFile|rollback|Rollback/, '批量同步应同样支持下发布回滚提示');
  const diagnoseRegion = sliceBetween(appsSrc, 'export async function handleDiagnoseAction(', 'export function setVisibleAppsSelection');
  assert.match(diagnoseRegion, /snapshotFile|rollback|Rollback/, '诊断修复部署应同样支持回滚提示');

  // SW 预缓存覆盖全部 public/js 模块（无新增模块也不得遗漏）
  const sw = readPublic('sw.js');
  const precacheMatch = sw.match(/const\s+PRECACHE\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(precacheMatch, '应定义 PRECACHE');
  const precache = [...precacheMatch[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]);
  for (const f of fs.readdirSync(JS_DIR).filter((name) => name.endsWith('.js'))) {
    assert.ok(precache.includes(`/js/${f}`), `PRECACHE 应包含 /js/${f}`);
  }
});

// ============================================================
// 2. F2 backup-ui：自动备份列表/状态渲染与转义
// ============================================================

test('F2 backup-ui：renderBackupAutoList/State 渲染文件名/大小/时间/状态/错误并转义', async () => {
  const env = createDomHarness();
  try {
    const dir = copyJs('f2-render');
    const backupUi = await import(pathToFileURL(path.join(dir, 'backup-ui.js')).href);
    assert.equal(typeof backupUi.renderBackupAutoList, 'function');
    assert.equal(typeof backupUi.renderBackupAutoState, 'function');
    assert.equal(typeof backupUi.renderBackupSettings, 'function');
    assert.equal(typeof backupUi.gatherBackupConfig, 'function');
    assert.equal(typeof backupUi.refreshAutoBackup, 'function');
    assert.equal(typeof backupUi.runAutoBackup, 'function');
    assert.equal(typeof backupUi.testRemoteBackup, 'function');

    const html = backupUi.renderBackupAutoList([
      { file: 'auto-<img src=x onerror=alert(1)>.tar.gz', size: 1536, mtime: '2026-06-01T00:00:00.000Z' },
      { file: 'auto-2.zip', size: 1048576, mtime: '2026-06-02T12:30:00.000Z' },
    ]);
    assert.ok(html.includes('auto-&lt;img src=x onerror=alert(1)&gt;.tar.gz'), '文件名必须 escapeHtml');
    assert.ok(!html.includes('<img src=x'), '不得输出未转义标签');
    assert.match(html, /1\.5\s*KB|1536/, '应展示可读大小');
    assert.match(html, /1\s*MB|1048576/, '应展示 MB 大小');
    assert.ok(html.includes('2026-06-01T00:00:00.000Z'), '时间应保留 ISO 信息');
    assert.ok(html.includes('2026-06-02T12:30:00.000Z'));
    assert.match(backupUi.renderBackupAutoList([]), /暂无/, '空列表提示');
    assert.match(backupUi.renderBackupAutoList(null), /暂无/);

    const stateHtml = backupUi.renderBackupAutoState({
      lastRunAt: '2026-06-01T01:02:03.000Z',
      lastStatus: 'error',
      error: '<script>alert(2)</script>',
    });
    assert.ok(stateHtml.includes('2026-06-01T01:02:03.000Z'), '应包含最近运行时间 ISO');
    assert.match(stateHtml, /error|失败/);
    assert.ok(stateHtml.includes('&lt;script&gt;alert(2)&lt;/script&gt;'), '错误文本必须转义');
    assert.ok(!stateHtml.includes('<script>'));
    assert.match(backupUi.renderBackupAutoState(null), /暂无/);
    const okState = backupUi.renderBackupAutoState({ lastRunAt: '2026-06-02T00:00:00.000Z', lastStatus: 'ok', error: '' });
    assert.match(okState, /ok|成功/);
    assert.ok(!okState.includes('错误：'));
  } finally {
    env.restore();
  }
});

// ============================================================
// 3. F2 backup-ui：设置字段回显（MASK）/收集、列表刷新、立即备份与测试远端
// ============================================================

test('F2 backup-ui：设置回填与 gather 保留 MASK，远端字段完整', async () => {
  const env = createDomHarness();
  try {
    const dir = copyJs('f2-settings');
    const backupUi = await import(pathToFileURL(path.join(dir, 'backup-ui.js')).href);
    const serverBackup = {
      keepCopies: 12,
      encrypt: true,
      remote: {
        enabled: true,
        type: 's3',
        url: 'https://dav.example.test/backups',
        username: 'dav-user',
        password: MASK,
        bucket: 'edge-bucket',
        region: 'us-east-1',
        endpoint: 'https://s3.example.test',
        accessKeyId: 'AKID-EXAMPLE',
        accessKeySecret: MASK,
        pathPrefix: 'edge/backups',
        allowPrivateTargets: true,
      },
    };
    backupUi.renderBackupSettings({ backup: serverBackup });
    assert.equal(String(env.ensure('backup-keep-copies').value), '12');
    assert.equal(env.ensure('backup-auto-encrypt').checked, true);
    assert.equal(env.ensure('backup-remote-enabled').checked, true);
    assert.equal(env.ensure('backup-remote-type').value, 's3');
    assert.equal(env.ensure('backup-remote-url').value, 'https://dav.example.test/backups');
    assert.equal(env.ensure('backup-remote-username').value, 'dav-user');
    assert.equal(env.ensure(`backup-remote-${BACKUP_PASSWORD_FIELD}`).value, MASK, '密码掩码应回显');
    assert.equal(env.ensure('backup-remote-bucket').value, 'edge-bucket');
    assert.equal(env.ensure('backup-remote-region').value, 'us-east-1');
    assert.equal(env.ensure('backup-remote-endpoint').value, 'https://s3.example.test');
    assert.equal(env.ensure('backup-remote-access-key-id').value, 'AKID-EXAMPLE');
    assert.equal(env.ensure('backup-remote-access-key-secret').value, MASK, 'AccessKey Secret 掩码应回显');
    assert.equal(env.ensure('backup-remote-path-prefix').value, 'edge/backups');
    assert.equal(env.ensure('backup-remote-allow-private').checked, true);

    const gatheredInitial = backupUi.gatherBackupConfig(serverBackup);
    assert.equal(gatheredInitial.keepCopies, 12);
    assert.equal(gatheredInitial.encrypt, true);
    assert.equal(gatheredInitial.remote.enabled, true);
    assert.equal(gatheredInitial.remote.type, 's3');
    assert.equal(gatheredInitial.remote.url, 'https://dav.example.test/backups');
    assert.equal(gatheredInitial.remote.username, 'dav-user');
    assert.equal(gatheredInitial.remote[BACKUP_PASSWORD_FIELD], MASK, 'MASK 应原样回传');
    assert.equal(gatheredInitial.remote.bucket, 'edge-bucket');
    assert.equal(gatheredInitial.remote.region, 'us-east-1');
    assert.equal(gatheredInitial.remote.endpoint, 'https://s3.example.test');
    assert.equal(gatheredInitial.remote.accessKeyId, 'AKID-EXAMPLE');
    assert.equal(gatheredInitial.remote.accessKeySecret, MASK);
    assert.equal(gatheredInitial.remote.pathPrefix, 'edge/backups');
    assert.equal(gatheredInitial.remote.allowPrivateTargets, true);

    // 修改表单后收集新值
    env.ensure('backup-keep-copies').value = '5';
    env.ensure('backup-auto-encrypt').checked = false;
    env.ensure('backup-remote-enabled').checked = false;
    env.ensure('backup-remote-type').value = 'webdav';
    env.ensure('backup-remote-url').value = ' https://new.example.test/dav ';
    env.ensure('backup-remote-username').value = ' new-user ';
    env.ensure(`backup-remote-${BACKUP_PASSWORD_FIELD}`).value = 'plain-pass';
    env.ensure('backup-remote-bucket').value = 'new-bucket';
    env.ensure('backup-remote-region').value = 'eu-west-1';
    env.ensure('backup-remote-endpoint').value = 'https://new-s3.example.test';
    env.ensure('backup-remote-access-key-id').value = 'NEW-AK';
    env.ensure('backup-remote-access-key-secret').value = 'new-sk';
    env.ensure('backup-remote-path-prefix').value = 'new/prefix';
    env.ensure('backup-remote-allow-private').checked = false;
    const gatheredChanged = backupUi.gatherBackupConfig(serverBackup);
    assert.equal(gatheredChanged.keepCopies, 5);
    assert.equal(gatheredChanged.encrypt, false);
    assert.equal(gatheredChanged.remote.enabled, false);
    assert.equal(gatheredChanged.remote.type, 'webdav');
    assert.equal(gatheredChanged.remote.url, 'https://new.example.test/dav');
    assert.equal(gatheredChanged.remote.username, 'new-user');
    assert.equal(gatheredChanged.remote[BACKUP_PASSWORD_FIELD], 'plain-pass');
    assert.equal(gatheredChanged.remote.bucket, 'new-bucket');
    assert.equal(gatheredChanged.remote.region, 'eu-west-1');
    assert.equal(gatheredChanged.remote.endpoint, 'https://new-s3.example.test');
    assert.equal(gatheredChanged.remote.accessKeyId, 'NEW-AK');
    assert.equal(gatheredChanged.remote.accessKeySecret, 'new-sk');
    assert.equal(gatheredChanged.remote.pathPrefix, 'new/prefix');
    assert.equal(gatheredChanged.remote.allowPrivateTargets, false);

    // 缺省配置回填默认值（保留份数 7、webdav、不加密、不启用远端）
    backupUi.renderBackupSettings({});
    assert.equal(String(env.ensure('backup-keep-copies').value), '7');
    assert.equal(env.ensure('backup-auto-encrypt').checked, false);
    assert.equal(env.ensure('backup-remote-enabled').checked, false);
    assert.equal(env.ensure('backup-remote-type').value, 'webdav');
    assert.equal(env.ensure('backup-remote-allow-private').checked, false);
  } finally {
    env.restore();
  }
});

test('F2 backup-ui：refreshAutoBackup 拉取列表与状态；立即备份/测试远端加载禁用、防重复并显示结果或错误', async () => {
  const env = createDomHarness();
  const realFetch = globalThis.fetch;
  const calls = [];
  let getMode = 'ok';
  let runMode = 'ok';
  let remoteMode = 'ok';
  let runDeferred = null;
  let remoteDeferred = null;
  try {
    const dir = copyJs('f2-actions');
    const backupUi = await import(pathToFileURL(path.join(dir, 'backup-ui.js')).href);
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      calls.push({ url: u, method, body: opts.body ? JSON.parse(opts.body) : undefined });
      if (u === '/api/backup/auto' && method === 'GET') {
        if (getMode === 'fail') return jsonResponse(500, { ok: false, error: 'read <fail>' });
        return jsonResponse(200, {
          ok: true,
          backups: [
            { file: 'auto-20260601.tar.gz', size: 2048, mtime: '2026-06-01T00:00:00.000Z' },
            { file: '<b>evil</b>.zip', size: 10, mtime: '2026-06-02T00:00:00.000Z' },
          ],
          state: { lastRunAt: '2026-06-01T00:00:00.000Z', lastStatus: 'ok', error: '' },
        });
      }
      if (u === '/api/backup/auto/run' && method === 'POST') {
        if (runMode === 'fail') return jsonResponse(500, { ok: false, error: 'disk <full>' });
        if (runDeferred) {
          const d = runDeferred;
          runDeferred = null;
          await d.promise;
        }
        return jsonResponse(200, { ok: true, message: '自动备份完成', backup: { file: 'auto-new.tar.gz' } });
      }
      if (u === '/api/backup/auto/test-remote' && method === 'POST') {
        if (remoteMode === 'fail') return jsonResponse(500, { ok: false, error: 'remote <refused>' });
        if (remoteDeferred) {
          const d = remoteDeferred;
          remoteDeferred = null;
          await d.promise;
        }
        return jsonResponse(200, { ok: true, message: '远端连接成功' });
      }
      return jsonResponse(200, { ok: true });
    };

    // 刷新列表与状态
    const refreshed = await backupUi.refreshAutoBackup();
    assert.ok(refreshed && refreshed.ok === true);
    assert.ok(calls.some((c) => c.method === 'GET' && c.url === '/api/backup/auto'));
    const listEl = env.ensure('backup-auto-list');
    const stateEl = env.ensure('backup-auto-state');
    assert.ok(listEl.innerHTML.includes('auto-20260601.tar.gz'));
    assert.ok(listEl.innerHTML.includes('&lt;b&gt;evil&lt;/b&gt;.zip'), '列表文件名必须转义');
    assert.ok(!listEl.innerHTML.includes('<b>evil</b>'));
    assert.ok(stateEl.innerHTML.includes('2026-06-01T00:00:00.000Z') || stateEl.textContent.includes('2026-06-01T00:00:00.000Z'));
    assert.match(stateEl.innerHTML + stateEl.textContent, /ok|成功/);

    // initBackupUI 绑定按钮但不主动拉取（避免打断既有备份流程测试）
    const beforeInitCalls = calls.length;
    backupUi.initBackupUI();
    assert.equal(calls.length, beforeInitCalls, 'initBackupUI 不应自动请求 /api/backup/auto');
    const runBtn = env.ensure('backup-auto-run');
    runBtn.innerHTML = '<i data-lucide="database-backup"></i><span>立即备份</span>';
    const remoteBtn = env.ensure('backup-test-remote');
    remoteBtn.innerHTML = '<i data-lucide="plug-flask"></i><span>测试远端</span>';
    const runHandler = (runBtn.listeners.get('click') || [])[0];
    const remoteHandler = (remoteBtn.listeners.get('click') || [])[0];
    assert.equal(typeof runHandler, 'function', '应绑定立即备份按钮');
    assert.equal(typeof remoteHandler, 'function', '应绑定测试远端按钮');
    const resultEl = env.ensure('backup-auto-result');
    const remoteResultEl = env.ensure('backup-remote-result');

    // 立即备份：进行中禁用 + 二次点击忽略，完成后恢复并展示结果并刷新列表
    let resolveRun;
    runDeferred = { promise: new Promise((resolve) => { resolveRun = resolve; }) };
    const runP1 = runHandler({ target: runBtn });
    const runP2 = runHandler({ target: runBtn });
    await flush();
    assert.equal(runBtn.disabled, true, '备份进行中应禁用按钮');
    assert.match(runBtn.innerHTML, /备份中|loader-circle/);
    assert.equal(calls.filter((c) => c.url === '/api/backup/auto/run').length, 1, '进行中不得重复提交');
    resolveRun();
    await runP1;
    await runP2;
    await flush();
    assert.equal(runBtn.disabled, false, '完成后按钮应恢复可用');
    assert.match(runBtn.innerHTML, /立即备份/);
    assert.match(resultEl.textContent, /自动备份完成/);
    assert.ok(calls.some((c) => c.method === 'POST' && c.url === '/api/backup/auto/run'));
    assert.ok(calls.filter((c) => c.url === '/api/backup/auto' && c.method === 'GET').length >= 2, '备份后应刷新列表');

    // 立即备份失败：错误可见、按钮恢复
    runMode = 'fail';
    await runHandler({ target: runBtn });
    await flush();
    assert.equal(runBtn.disabled, false);
    assert.ok(resultEl.textContent.includes('disk <full>'), '失败结果应包含服务端错误');
    assert.match(resultEl.textContent, /失败/);

    // 测试远端：加载禁用、成功结果、失败结果
    let resolveRemote;
    remoteDeferred = { promise: new Promise((resolve) => { resolveRemote = resolve; }) };
    const remoteP1 = remoteHandler({ target: remoteBtn });
    const remoteP2 = remoteHandler({ target: remoteBtn });
    await flush();
    assert.equal(remoteBtn.disabled, true, '测试远端进行中应禁用按钮');
    assert.match(remoteBtn.innerHTML, /测试中|loader-circle/);
    assert.equal(calls.filter((c) => c.url === '/api/backup/auto/test-remote').length, 1, '进行中不得重复提交');
    resolveRemote();
    await remoteP1;
    await remoteP2;
    await flush();
    assert.equal(remoteBtn.disabled, false);
    assert.match(remoteBtn.innerHTML, /测试远端/);
    assert.match(remoteResultEl.textContent, /远端连接成功/);
    assert.ok(calls.some((c) => c.method === 'POST' && c.url === '/api/backup/auto/test-remote'));

    remoteMode = 'fail';
    await remoteHandler({ target: remoteBtn });
    await flush();
    assert.equal(remoteBtn.disabled, false);
    assert.match(remoteResultEl.textContent, /失败/);
    assert.ok(remoteResultEl.textContent.includes('remote <refused>'));

    // 刷新失败：列表/状态显示转义后的错误
    getMode = 'fail';
    await backupUi.refreshAutoBackup();
    assert.ok(listEl.innerHTML.includes('read &lt;fail&gt;') || stateEl.textContent.includes('read <fail>'));
    assert.ok(!listEl.innerHTML.includes('read <fail>'));
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

// ============================================================
// 4. F2/F6 state/settings：fillFormFromConfig 回填 + gatherConfig 收集 backup/deploy
// ============================================================

test('F2/F6 state：fillFormFromConfig 回填备份与部署字段，gatherConfig 收集 backup/deploy/scheduler 并保持 MASK', async () => {
  const env = createDomHarness();
  const realFetch = globalThis.fetch;
  try {
    const dir = copyJs('f2-state');
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const settingsNs = await import(pathToFileURL(path.join(dir, 'settings.js')).href);
    const schedulerNs = await import(pathToFileURL(path.join(dir, 'scheduler-ui.js')).href);

    const cfg = sampleConfig({
      scheduler: {
        enabled: true,
        healthIntervalSec: 180,
        auditIntervalSec: 900,
        certIntervalSec: 86400,
        autoHeal: false,
        autoHealCooldownSec: 600,
        maxHealPerRun: 3,
        backupIntervalSec: 7200,
      },
      backup: {
        keepCopies: 9,
        encrypt: true,
        remote: {
          enabled: true,
          type: 's3',
          url: 'https://s3.example.test',
          username: 'backup-user',
          password: MASK,
          bucket: 'bucket-a',
          region: 'ap-east-1',
          endpoint: 'https://s3.example.test',
          accessKeyId: 'AKID-1',
          accessKeySecret: MASK,
          pathPrefix: 'edge/',
          allowPrivateTargets: true,
        },
      },
      deploy: { autoRollback: true, verifyTimeoutSec: 90 },
    });
    stateNs.state.config = cfg;
    stateNs.fillFormFromConfig(cfg);
    assert.equal(env.ensure('scheduler-backup-interval').value, '7200');
    assert.equal(String(env.ensure('backup-keep-copies').value), '9');
    assert.equal(env.ensure('backup-auto-encrypt').checked, true);
    assert.equal(env.ensure('backup-remote-enabled').checked, true);
    assert.equal(env.ensure('backup-remote-type').value, 's3');
    assert.equal(env.ensure(`backup-remote-${BACKUP_PASSWORD_FIELD}`).value, MASK);
    assert.equal(env.ensure('backup-remote-access-key-secret').value, MASK);
    assert.equal(env.ensure('deploy-auto-rollback').checked, true);
    assert.equal(String(env.ensure('deploy-verify-timeout').value), '90');

    // 修改表单字段后 gatherConfig 应收集最新值
    env.ensure('scheduler-backup-interval').value = '3600';
    env.ensure('backup-keep-copies').value = '15';
    env.ensure('backup-auto-encrypt').checked = false;
    env.ensure('backup-remote-enabled').checked = false;
    env.ensure('backup-remote-type').value = 'webdav';
    env.ensure('backup-remote-url').value = 'https://dav.example.test';
    env.ensure('backup-remote-username').value = 'u2';
    env.ensure(`backup-remote-${BACKUP_PASSWORD_FIELD}`).value = 'new-pass';
    env.ensure('backup-remote-bucket').value = 'b2';
    env.ensure('backup-remote-region').value = 'r2';
    env.ensure('backup-remote-endpoint').value = 'https://ep2.example.test';
    env.ensure('backup-remote-access-key-id').value = 'ak2';
    env.ensure('backup-remote-access-key-secret').value = 'sk2';
    env.ensure('backup-remote-path-prefix').value = 'p2/';
    env.ensure('backup-remote-allow-private').checked = false;
    env.ensure('deploy-auto-rollback').checked = false;
    env.ensure('deploy-verify-timeout').value = '30';

    const gathered = stateNs.gatherConfig();
    assert.equal(gathered.scheduler.backupIntervalSec, 3600, 'gatherConfig 应收集 scheduler.backupIntervalSec');
    assert.equal(gathered.backup.keepCopies, 15);
    assert.equal(gathered.backup.encrypt, false);
    assert.equal(gathered.backup.remote.enabled, false);
    assert.equal(gathered.backup.remote.type, 'webdav');
    assert.equal(gathered.backup.remote.url, 'https://dav.example.test');
    assert.equal(gathered.backup.remote.username, 'u2');
    assert.equal(gathered.backup.remote[BACKUP_PASSWORD_FIELD], 'new-pass');
    assert.equal(gathered.backup.remote.bucket, 'b2');
    assert.equal(gathered.backup.remote.region, 'r2');
    assert.equal(gathered.backup.remote.endpoint, 'https://ep2.example.test');
    assert.equal(gathered.backup.remote.accessKeyId, 'ak2');
    assert.equal(gathered.backup.remote.accessKeySecret, 'sk2');
    assert.equal(gathered.backup.remote.pathPrefix, 'p2/');
    assert.equal(gathered.backup.remote.allowPrivateTargets, false);
    assert.equal(gathered.deploy.autoRollback, false);
    assert.equal(gathered.deploy.verifyTimeoutSec, 30);

    // 缺省 config 时回填默认值并收集默认值
    stateNs.state.config = sampleConfig({ backup: undefined, deploy: undefined, scheduler: undefined });
    stateNs.fillFormFromConfig(stateNs.state.config);
    assert.equal(String(env.ensure('backup-keep-copies').value), '7');
    assert.equal(env.ensure('backup-remote-type').value, 'webdav');
    assert.equal(env.ensure('deploy-auto-rollback').checked, false);
    assert.equal(String(env.ensure('deploy-verify-timeout').value), '60');
    assert.equal(env.ensure('scheduler-backup-interval').value, '86400');
    const defaults = stateNs.gatherConfig();
    assert.equal(defaults.backup.keepCopies, 7);
    assert.equal(defaults.backup.encrypt, false);
    assert.equal(defaults.backup.remote.enabled, false);
    assert.equal(defaults.backup.remote.type, 'webdav');
    assert.equal(defaults.backup.remote.allowPrivateTargets, false);
    assert.equal(defaults.deploy.autoRollback, false);
    assert.equal(defaults.deploy.verifyTimeoutSec, 60);
    assert.equal(defaults.scheduler.backupIntervalSec, 86400);

    // saveConfig 后用服务端返回的 MASK 回填备份表单
    stateNs.state.config = sampleConfig({
      backup: {
        ...cfg.backup,
        remote: { ...cfg.backup.remote, [BACKUP_PASSWORD_FIELD]: 'plain-pass', accessKeySecret: 'plain-sk' },
      },
    });
    stateNs.fillFormFromConfig(stateNs.state.config);
    env.ensure(`backup-remote-${BACKUP_PASSWORD_FIELD}`).value = 'plain-pass';
    env.ensure('backup-remote-access-key-secret').value = 'plain-sk';
    const serverConfig = {
      ...stateNs.state.config,
      backups: undefined,
      backup: {
        keepCopies: 9,
        encrypt: true,
        remote: {
          enabled: true,
          type: 's3',
          url: 'https://s3.example.test',
          username: 'backup-user',
          password: MASK,
          bucket: 'bucket-a',
          region: 'ap-east-1',
          endpoint: 'https://s3.example.test',
          accessKeyId: 'AKID-1',
          accessKeySecret: MASK,
          pathPrefix: 'edge/',
          allowPrivateTargets: true,
        },
      },
      deploy: { autoRollback: true, verifyTimeoutSec: 120 },
    };
    globalThis.fetch = async (url, opts = {}) => {
      const method = String(opts.method || 'GET').toUpperCase();
      if (method === 'POST') return jsonResponse(200, { ok: true, config: serverConfig });
      return jsonResponse(200, { ok: true, config: serverConfig });
    };
    await stateNs.saveConfig();
    assert.equal(env.ensure(`backup-remote-${BACKUP_PASSWORD_FIELD}`).value, MASK, '保存响应中的密码掩码应回填');
    assert.equal(env.ensure('backup-remote-access-key-secret').value, MASK, '保存响应中的 AccessKeySecret 掩码应回填');
    assert.equal(String(env.ensure('deploy-verify-timeout').value), '120', '保存响应中的部署设置应回填');

    // settings.js 直接导出部署设置 render/gather
    assert.equal(typeof settingsNs.renderDeploySettings, 'function');
    assert.equal(typeof settingsNs.gatherDeployConfig, 'function');
    env.ensure('deploy-auto-rollback').checked = false;
    env.ensure('deploy-verify-timeout').value = '75';
    const deployGathered = settingsNs.gatherDeployConfig({ autoRollback: true, verifyTimeoutSec: 60 });
    assert.deepEqual(deployGathered, { autoRollback: false, verifyTimeoutSec: 75 });
    // scheduler-ui 直接 render/gather
    schedulerNs.renderScheduler({ scheduler: { backupIntervalSec: 1800 } });
    assert.equal(env.ensure('scheduler-backup-interval').value, '1800');
    env.ensure('scheduler-backup-interval').value = '600';
    assert.equal(schedulerNs.gatherScheduler({ backupIntervalSec: 1800 }).backupIntervalSec, 600);
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

// ============================================================
// 5. F2 scheduler-ui：保存巡检设置 PATCH 携带 backupIntervalSec
// ============================================================

test('F2 scheduler-ui：保存巡检设置时 PATCH /api/scheduler/config 携带 backupIntervalSec', async () => {
  const env = createDomHarness();
  const realFetch = globalThis.fetch;
  const calls = [];
  try {
    const dir = copyJs('f2-scheduler');
    const schedulerNs = await import(pathToFileURL(path.join(dir, 'scheduler-ui.js')).href);
    const patched = {
      enabled: true,
      healthIntervalSec: 120,
      auditIntervalSec: 900,
      certIntervalSec: 86400,
      autoHeal: false,
      autoHealCooldownSec: 600,
      maxHealPerRun: 3,
      backupIntervalSec: 5400,
    };
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      calls.push({ url: u, method, body: opts.body ? JSON.parse(opts.body) : undefined });
      if (u.includes('/api/scheduler/config') && method === 'PATCH') {
        return jsonResponse(200, { ok: true, scheduler: patched, state: { running: true, tasks: {} } });
      }
      if (u.includes('/api/scheduler/state')) {
        return jsonResponse(200, { ok: true, state: { running: true, tasks: {} } });
      }
      return jsonResponse(200, { ok: true });
    };
    env.ensure('scheduler-enabled').checked = true;
    env.ensure('scheduler-health-interval').value = '120';
    env.ensure('scheduler-audit-interval').value = '900';
    env.ensure('scheduler-autoheal').checked = false;
    env.ensure('scheduler-autoheal-cooldown').value = '600';
    env.ensure('scheduler-autoheal-max').value = '3';
    env.ensure('scheduler-backup-interval').value = '5400';
    schedulerNs.initSchedulerUI();
    const saveBtn = env.ensure('scheduler-save');
    const handler = (saveBtn.listeners.get('click') || [])[0];
    assert.equal(typeof handler, 'function');
    await handler({ target: saveBtn });
    await flush();
    const patchCall = calls.find((c) => c.method === 'PATCH' && c.url === '/api/scheduler/config');
    assert.ok(patchCall, '应调用 PATCH /api/scheduler/config');
    assert.equal(patchCall.body.backupIntervalSec, 5400, 'PATCH 请求体应包含 backupIntervalSec');
    assert.equal(patchCall.body.healthIntervalSec, 120);
    assert.equal(env.ensure('scheduler-backup-interval').value, '5400');
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

// ============================================================
// 6. F5/F8 tokens-ui：应用范围选项/提交、限流校验、metrics 作用域、列表 usage 展示与转义
// ============================================================

test('F5/F8 tokens-ui：应用多选选项来自 state.config.apps 且转义，选中项与限流纳入创建请求', async () => {
  const env = createDomHarness();
  const realFetch = globalThis.fetch;
  const calls = [];
  try {
    const dir = copyJs('f5-tokens');
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const tokensUi = await import(pathToFileURL(path.join(dir, 'tokens-ui.js')).href);
    stateNs.state.config = sampleConfig({
      apps: [
        { id: 'app-a', name: '博客 <img src=x>', prefix: 'blog' },
        { id: 'app-b', name: 'Git 服务', prefix: 'git' },
        { id: 'app-c', prefix: 'only-prefix' },
      ],
    });
    let tokens = [];
    let createdBody = null;
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : undefined;
      calls.push({ url: u, method, body });
      if (u.includes('/api/panel/tokens') && method === 'GET') {
        return jsonResponse(200, { ok: true, tokens });
      }
      if (u.includes('/api/panel/tokens') && method === 'POST') {
        createdBody = body;
        return jsonResponse(200, {
          ok: true,
          token: 'plain-once-metrics',
          record: {
            id: 't-new',
            label: body.label,
            prefix: 'plainonc',
            scopes: body.scopes,
            appIds: body.appIds,
            rateLimitPerMin: body.rateLimitPerMin,
            createdAt: '2026-06-01T00:00:00.000Z',
            expiresAt: null,
            revokedAt: null,
          },
        });
      }
      return jsonResponse(200, { ok: true });
    };

    // 应用多选选项：来自当前配置，名称转义，并明确空选=全部应用
    tokensUi.initTokensUI();
    await waitFor(() => env.ensure('token-apps').innerHTML.includes('Git 服务'));
    const appsHtml = env.ensure('token-apps').innerHTML;
    assert.ok(appsHtml.includes('value="app-a"'));
    assert.ok(appsHtml.includes('value="app-b"'));
    assert.ok(appsHtml.includes('value="app-c"'));
    assert.ok(appsHtml.includes('博客 &lt;img src=x&gt;'), '应用名必须 escapeHtml');
    assert.ok(!appsHtml.includes('<img src=x'), '不得输出未转义标签');
    assert.ok(appsHtml.includes('only-prefix'), '无名称应用应回退 prefix');
    assert.match(appsHtml, /全部应用|不选/, '应用多选区域应说明不选=全部应用');

    const { boxes, setChecked } = installTokenAppBoxes(env, ['app-a', 'app-b']);
    assert.equal(boxes.length, 3);

    // 创建表单：label + read + metrics 作用域 + 应用多选 + 限流
    env.ensure('token-label').value = '监控脚本';
    env.ensure('token-expires-days').value = '';
    env.ensure('token-scope-read').checked = true;
    env.ensure('token-scope-ops').checked = false;
    env.ensure('token-scope-admin').checked = false;
    env.ensure('token-scope-metrics').checked = true;
    env.ensure('token-rate-limit').value = '45';
    const createBtn = env.ensure('token-create');
    createBtn.innerHTML = '<i data-lucide="key-round"></i><span>创建 Token</span>';
    const createHandler = (createBtn.listeners.get('click') || [])[0];
    assert.equal(typeof createHandler, 'function');
    await createHandler({ target: createBtn });
    await flush();
    assert.ok(createdBody, '应提交创建请求');
    assert.equal(createdBody.label, '监控脚本');
    assert.deepEqual(createdBody.scopes, ['read', 'metrics']);
    assert.deepEqual(createdBody.appIds, ['app-a', 'app-b']);
    assert.equal(createdBody.rateLimitPerMin, 45);
    assert.equal(env.ensure('token-created').hidden, false);
    assert.ok(env.ensure('token-created').innerHTML.includes('plain-once-metrics'), '明文仍只展示一次');
    assert.ok(env.ensure('token-created').innerHTML.includes('metrics'), '创建成功说明应包含 metrics');
    assert.match(env.ensure('token-created').innerHTML, /指标端点|指标只读|指标/, '应说明 metrics 作用域仅指标端点');
    // 表单清空：限流与勾选应用清空
    assert.equal(String(env.ensure('token-rate-limit').value), '');
    assert.equal(env.ensure('token-scope-metrics').checked, false);
    assert.equal(boxes.every((b) => b.checked === false), true, '创建后应清空应用勾选');

    // 不选应用 + 限流留空：appIds=[]、rateLimitPerMin=0、仅 metrics 作用域仍可创建
    createdBody = null;
    setChecked([]);
    env.ensure('token-label').value = '仅指标';
    env.ensure('token-scope-metrics').checked = true;
    env.ensure('token-rate-limit').value = '';
    await createHandler({ target: createBtn });
    await flush();
    assert.ok(createdBody);
    assert.deepEqual(createdBody.scopes, ['metrics']);
    assert.deepEqual(createdBody.appIds, []);
    assert.equal(createdBody.rateLimitPerMin, 0);

    // 限流校验：超出 0-600 或非整数不得提交
    const postCountBefore = calls.filter((c) => c.method === 'POST').length;
    for (const bad of ['601', '-1', 'abc', '1.5']) {
      createdBody = null;
      env.ensure('token-label').value = '非法限流';
      env.ensure('token-scope-read').checked = true;
      env.ensure('token-scope-metrics').checked = false;
      env.ensure('token-rate-limit').value = bad;
      await createHandler({ target: createBtn });
      await flush();
      assert.equal(createdBody, null, `限流 ${bad} 不得提交`);
    }
    assert.equal(calls.filter((c) => c.method === 'POST').length, postCountBefore, '非法限流不应发送 POST');
    const toastHtml = env
      .ensure('toast-stack')
      .children.map((child) => (child && child.innerHTML) || '')
      .join('');
    assert.match(toastHtml, /限流|0~600|0-600/);

    // Token 列表渲染：作用域/应用范围/限流/最近使用（本地时间/IP/路径/次数）与转义
    tokensUi.renderTokens([
      {
        id: 't1',
        label: '监控<script>alert(1)</script>',
        prefix: 'abcd1234',
        scopes: ['read', 'metrics'],
        appIds: ['app-a', 'app-c'],
        rateLimitPerMin: 30,
        createdAt: '2026-01-01T00:00:00.000Z',
        expiresAt: null,
        revokedAt: null,
        lastUsedAt: '2026-06-01T00:00:00.000Z',
        usage: { lastIp: '<img src=x onerror=1>', count: 5, lastPath: '/api/apps/<x>' },
      },
      {
        id: 't2',
        label: '全应用令牌',
        prefix: 'efgh5678',
        scopes: ['admin'],
        appIds: [],
        rateLimitPerMin: 0,
        createdAt: '2026-01-02T00:00:00.000Z',
        expiresAt: '2027-01-02T00:00:00.000Z',
        revokedAt: null,
        lastUsedAt: null,
        usage: null,
      },
    ]);
    const listHtml = env.ensure('tokens-list').innerHTML;
    assert.ok(!listHtml.includes('<script>alert(1)</script>'), 'label 必须转义');
    assert.ok(listHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(listHtml.includes('应用范围'), '应显示应用范围字段');
    assert.ok(listHtml.includes('博客 &lt;img src=x&gt;'), '应用名应转义展示');
    assert.ok(listHtml.includes('only-prefix'), '无名称应用回退 prefix');
    assert.ok(listHtml.includes('全部应用'), '空 appIds 显示全部应用');
    assert.match(listHtml, /30\s*次\/分钟/, '应显示限流值');
    assert.match(listHtml, /限流[^<]*不限/, '0 限流显示不限');
    assert.ok(listHtml.includes('只读'), 'read 作用域标签');
    assert.ok(listHtml.includes('指标'), 'metrics 作用域标签');
    assert.ok(listHtml.includes('管理'), 'admin 作用域标签');
    assert.ok(listHtml.includes('2026-06-01T00:00:00.000Z'), '最近使用保留 ISO datetime 信息');
    const expectedLocal = new Date('2026-06-01T00:00:00.000Z').toLocaleString('zh-CN', { hour12: false });
    assert.ok(listHtml.includes(expectedLocal), '最近使用时间应按本地格式展示');
    assert.ok(listHtml.includes('&lt;img src=x onerror=1&gt;'), 'usage.lastIp 必须转义');
    assert.ok(!listHtml.includes('<img src=x onerror=1>'));
    assert.ok(listHtml.includes('/api/apps/&lt;x&gt;'), 'usage.lastPath 必须转义');
    assert.match(listHtml, /次数[^<]*5|5\s*次/);
    assert.ok(listHtml.includes('从未使用'), '无最近使用记录显示从未使用');
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

test('F8 tokens-ui：SCOPE_LABELS 含 metrics 且创建脚本不静态依赖 state.js', () => {
  const src = readPublic('js/tokens-ui.js');
  assert.match(src, /metrics\s*:/, '应包含 metrics 作用域');
  assert.match(src, /指标端点/, '应说明 metrics 仅可访问指标端点');
  assert.match(src, /import\s*\(\s*['"]\.\/state\.js['"]\s*\)/, '应通过动态 import 读取应用列表');
  assert.doesNotMatch(src, /from\s*['"]\.\/state\.js['"]/, '不得静态 import state.js');
  assert.doesNotMatch(src, /import\s*\{[^}]*\bstate\b[^}]*\}\s*from/, '不得静态引入 state');
  const html = readPublic('index.html');
  assert.match(html, /<input id="token-scope-metrics" type="checkbox" \/>/);
  assert.match(html, /metrics（只读指标/);
});

// ============================================================
// 7. F6 api.js：rollbackDeploy / 备份自动端点
// ============================================================

test('F6/F2 api.js：rollbackDeploy 与备份自动端点请求方法、路径与请求体正确', async () => {
  const env = createDomHarness();
  const realFetch = globalThis.fetch;
  const calls = [];
  try {
    const dir = copyJs('f6-api');
    const apiNs = await import(pathToFileURL(path.join(dir, 'api.js')).href);
    const { api } = apiNs;
    globalThis.fetch = async (url, opts = {}) => {
      const record = {
        url: String(url),
        method: String(opts.method || 'GET').toUpperCase(),
        body: opts.body && typeof opts.body === 'string' ? JSON.parse(opts.body) : undefined,
      };
      calls.push(record);
      if (record.url === '/api/deploy/rollback') {
        return jsonResponse(200, { ok: true, backup: 'snapshot-bak.json', deployed: { items: [] }, logs: [] });
      }
      if (record.url === '/api/backup/auto') {
        return jsonResponse(200, { ok: true, backups: [], state: {} });
      }
      return jsonResponse(200, { ok: true });
    };

    assert.equal(typeof api.rollbackDeploy, 'function');
    assert.equal(typeof api.fetchBackupAuto, 'function');
    assert.equal(typeof api.runBackupAuto, 'function');
    assert.equal(typeof api.testBackupRemote, 'function');

    const rollback = await api.rollbackDeploy('snapshot-20260601.json');
    assert.equal(rollback.ok, true);
    const rbCall = calls.at(-1);
    assert.equal(rbCall.method, 'POST');
    assert.equal(rbCall.url, '/api/deploy/rollback');
    assert.deepEqual(rbCall.body, { snapshotFile: 'snapshot-20260601.json' });

    await api.rollbackDeploy();
    assert.equal(calls.at(-1).method, 'POST');
    assert.equal(calls.at(-1).url, '/api/deploy/rollback');
    assert.equal('snapshotFile' in (calls.at(-1).body || {}), false, '未传快照时不携带 snapshotFile');

    await api.fetchBackupAuto();
    assert.equal(calls.at(-1).method, 'GET');
    assert.equal(calls.at(-1).url, '/api/backup/auto');

    await api.runBackupAuto();
    assert.equal(calls.at(-1).method, 'POST');
    assert.equal(calls.at(-1).url, '/api/backup/auto/run');

    await api.testBackupRemote();
    assert.equal(calls.at(-1).method, 'POST');
    assert.equal(calls.at(-1).url, '/api/backup/auto/test-remote');

    // 失败响应应抛出服务端错误
    globalThis.fetch = async () => jsonResponse(400, { ok: false, error: '快照不存在 <x>' });
    await assert.rejects(() => api.rollbackDeploy('missing.json'), /快照不存在 <x>/);
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

// ============================================================
// 8. F6 apps.js：部署响应快照 → 已部署 + 回滚按钮，二次确认/加载/结果/错误，自动回滚提示
// ============================================================

test('F6 apps.js：部署含 snapshotFile 时提示已部署并提供回滚按钮；确认 danger、加载禁用、结果与错误、自动回滚提示', async () => {
  const env = createDomHarness();
  const confirmUi = installConfirmModal(env);
  const realFetch = globalThis.fetch;
  const calls = [];
  let deployResponse = null;
  let rollbackResponse = null;
  let rollbackConfig = null;
  let rollbackDeferred = null;
  let summaryCalls = 0;
  let deployMode = 'snapshot';
  try {
    const dir = copyJs('f6-deploy');
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const appsNs = await import(pathToFileURL(path.join(dir, 'apps.js')).href);
    prepareDeployConfig(stateNs, env);

    // 预演接口返回 500：deployApps 回退为直接部署（避免打开预演模态）
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : undefined;
      calls.push({ url: u, method, body });
      if (u.includes('/api/deploy/rollback') && method === 'POST') {
        if (rollbackDeferred) {
          const d = rollbackDeferred;
          rollbackDeferred = null;
          await d.promise;
        }
        return jsonResponse(200, rollbackResponse || {
          ok: true,
          backup: 'snapshot-bak.json',
          deployed: { items: [] },
          logs: [{ status: 'ok', detail: '回滚完成' }],
          config: rollbackConfig || stateNs.state.config,
        });
      }
      if (method === 'GET' && u.includes('/api/config')) {
        return jsonResponse(200, { ok: true, config: stateNs.state.config });
      }
      if (u === '/api/deploy/plan' && method === 'POST') {
        return jsonResponse(500, { ok: false, error: '预演不可用' });
      }
      if (u === '/api/deploy' && method === 'POST') {
        if (deployMode === 'rolledBack') {
          return jsonResponse(200, {
            ok: true,
            status: 'failed',
            config: stateNs.state.config,
            logs: [{ status: 'error', detail: '部署后验证失败' }],
            snapshotFile: 'snap-auto.json',
            rolledBack: true,
            rollback: { ok: true, logs: [{ status: 'ok', detail: '自动恢复完成' }], backup: 'auto-bak.json' },
          });
        }
        if (deployMode === 'plain') {
          return jsonResponse(200, {
            ok: true,
            status: 'ok',
            config: stateNs.state.config,
            logs: [{ status: 'ok', detail: '同步完成' }],
          });
        }
        return jsonResponse(200, deployResponse);
      }
      if (u.includes('/api/summary')) {
        summaryCalls += 1;
        return jsonResponse(200, {
          ok: true,
          summary: { lucky: { ok: true }, esaPanelDomains: 0, esaCdnCertificate: false, luckyNasCertificate: false, luckyDdnsNasTask: false },
        });
      }
      if (u.includes('/api/diagnostics/esa-cname')) return jsonResponse(200, { ok: true, items: [] });
      if (u.includes('/api/logs')) return jsonResponse(200, { ok: true, logs: [] });
      if (u.includes('/api/health/history')) return jsonResponse(200, { ok: true, series: {} });
      if (u.includes('/api/apps/health')) return jsonResponse(200, { ok: true, results: [], statuses: [] });
      return jsonResponse(200, { ok: true });
    };

    deployResponse = {
      ok: true,
      status: 'ok',
      config: stateNs.state.config,
      logs: [{ status: 'ok', detail: '同步完成' }],
      snapshotFile: 'snapshot-deploy-20260601.json',
    };

    // 1) 首次部署：提示已部署 + 提供回滚按钮
    await appsNs.deployApps();
    await flush();
    const bannerEl = env.ensure('deploy-result');
    assert.match(bannerEl.textContent, /已部署/, '部署完成含 snapshotFile 时应提示已部署');
    assert.ok(bannerEl.textContent.includes('snapshot-deploy-20260601.json'), '提示应包含部署前快照名');
    const offer = env.ensure('deploy-rollback-offer');
    const rollbackBtn = env.ensure('deploy-rollback-btn');
    const rollbackText = env.ensure('deploy-rollback-text');
    const rollbackStatus = env.ensure('deploy-rollback-status');
    assert.equal(offer.hidden, false, '应显示回滚操作条');
    assert.ok(rollbackText.textContent.includes('snapshot-deploy-20260601.json'));
    assert.equal(rollbackBtn.disabled, false);
    const rollbackHandler = (rollbackBtn.listeners.get('click') || [])[0];
    assert.equal(typeof rollbackHandler, 'function', '回滚按钮应绑定点击事件');

    // 2) 取消二次确认：不调用回滚接口
    const pCancel = rollbackHandler({ target: rollbackBtn });
    await waitFor(() => confirmUi.modal.classList.contains('hidden') === false);
    assert.match(confirmUi.body.textContent, /回滚/);
    assert.ok(confirmUi.body.textContent.includes('snapshot-deploy-20260601.json'), '确认框应显示快照名');
    assert.equal(confirmUi.okBtn.classList.contains('btn-danger'), true, '回滚确认应使用 danger 样式');
    assert.equal(calls.some((c) => c.url === '/api/deploy/rollback'), false, '确认前不得调用回滚接口');
    confirmUi.cancelBtn.onclick();
    await pCancel;
    await flush();
    assert.equal(calls.some((c) => c.url === '/api/deploy/rollback'), false, '取消后不得调用回滚接口');
    assert.equal(rollbackBtn.disabled, false, '取消后按钮仍可用');
    assert.equal(offer.hidden, false);

    // 3) 确认回滚：加载禁用、调用 api.rollbackDeploy(snapshotFile)、显示结果并刷新本地配置
    rollbackConfig = {
      ...sampleConfig(),
      lucky: { ...sampleConfig().lucky, account: 'rolled-account' },
      apps: [
        {
          id: 'app-1',
          name: '回滚后应用',
          prefix: 'appa',
          target: 'http://192.168.1.10:8080',
          luckyEnabled: true,
          esaEnabled: false,
          webAuth: false,
        },
      ],
    };
    let resolveRollback;
    rollbackDeferred = { promise: new Promise((resolve) => { resolveRollback = resolve; }) };
    const summaryBeforeRollback = summaryCalls;
    const pRollback = rollbackHandler({ target: rollbackBtn });
    await waitFor(() => confirmUi.modal.classList.contains('hidden') === false);
    confirmUi.okBtn.onclick();
    await waitFor(() => calls.some((c) => c.url === '/api/deploy/rollback'));
    assert.equal(rollbackBtn.disabled, true, '回滚请求期间应禁用按钮');
    assert.match(rollbackStatus.textContent + rollbackBtn.innerHTML, /回滚中|正在回滚|loader-circle/);
    const rbCall = calls.find((c) => c.url === '/api/deploy/rollback');
    assert.equal(rbCall.method, 'POST');
    assert.deepEqual(rbCall.body, { snapshotFile: 'snapshot-deploy-20260601.json' });
    resolveRollback();
    await pRollback;
    await flush();
    assert.match(rollbackStatus.textContent + bannerEl.textContent, /回滚完成|已回滚|回滚成功/);
    assert.ok(rollbackStatus.textContent.includes('snapshot-bak.json') || bannerEl.textContent.includes('snapshot-bak.json'));
    assert.ok(bannerEl.textContent.includes('回滚'), '横幅应提示回滚结果');
    assert.equal(rollbackBtn.disabled, true, '回滚完成后按钮不应重复触发（或保持完成态）');
    assert.equal(stateNs.state.config, rollbackConfig, '回滚成功后应以响应 config 刷新 state.config');
    assert.equal(env.ensure('lucky-account').value, 'rolled-account', '回滚成功后表单应回填回滚后的配置');
    assert.match(env.ensure('app-cards').innerHTML, /回滚后应用/, '回滚成功后应用卡片应刷新');
    await waitFor(() => summaryCalls > summaryBeforeRollback);
    assert.ok(summaryCalls > summaryBeforeRollback, '回滚成功后应刷新摘要');
    assert.equal(calls.some((c) => c.method === 'GET' && c.url.includes('/api/config')), false, '响应含 config 时不应再额外加载配置');

    // 4) 回滚失败：显示错误并恢复按钮
    deployMode = 'plain';
    rollbackResponse = null;
    await appsNs.deployApps();
    await flush();
    // 为失败场景重新触发一次带 snapshotFile 的部署
    deployMode = 'snapshot';
    rollbackResponse = null;
    await appsNs.deployApps();
    await flush();
    assert.equal(offer.hidden, false);
    assert.equal(rollbackBtn.disabled, false);
    rollbackDeferred = null;
    const failHandler = (rollbackBtn.listeners.get('click') || [])[0];
    rollbackResponse = { ok: false, error: '回滚失败 <boom>' };
    // api 对 ok:false 会抛错；通过 HTTP 400 走失败分支
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts = {}) => {
      if (String(url).includes('/api/deploy/rollback')) {
        return jsonResponse(400, { ok: false, error: '回滚失败 <boom>' });
      }
      return originalFetch(url, opts);
    };
    const pFail = failHandler({ target: rollbackBtn });
    await waitFor(() => confirmUi.modal.classList.contains('hidden') === false);
    confirmUi.okBtn.onclick();
    await pFail;
    await flush();
    globalThis.fetch = originalFetch;
    assert.match(rollbackStatus.textContent, /失败/);
    assert.ok(rollbackStatus.textContent.includes('回滚失败 <boom>'));
    assert.equal(rollbackBtn.disabled, false, '失败后按钮应恢复可用');
    assert.match(rollbackBtn.innerHTML, /回滚此次部署/);

    // 5) 自动回滚响应：明确提示已自动回滚及结果，不再提供手动回滚按钮
    deployMode = 'rolledBack';
    await appsNs.deployApps();
    await flush();
    assert.match(bannerEl.textContent, /自动回滚/, 'rolledBack 应提示已自动回滚');
    assert.ok(bannerEl.textContent.includes('auto-bak.json'), '应展示自动回滚备份');
    assert.ok(bannerEl.textContent.includes('自动恢复完成') || bannerEl.textContent.includes('回滚成功'));
    assert.equal(offer.hidden, true, '已自动回滚时不应再提供手动回滚');
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

test('F6 apps.js：部署预演清单展示当前自动回滚状态（开关与验证超时）', async () => {
  const env = createDomHarness();
  try {
    const dir = copyJs('f6-plan');
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const appsNs = await import(pathToFileURL(path.join(dir, 'apps.js')).href);
    const cfg = sampleConfig({ deploy: { autoRollback: true, verifyTimeoutSec: 45 } });
    stateNs.state.config = cfg;
    const render = appsNs.renderDeployPlanHtml || null;
    // 兼容未导出：从 apps.js 源码静态确认内部渲染包含自动回滚状态
    if (typeof render === 'function') {
      const html = render({ blockingErrors: [], warnings: [], lucky: {}, esa: {}, ddns: {} });
      assert.match(html, /自动回滚/);
      assert.match(html, /已开启|开启/);
      assert.match(html, /45/);
    } else {
      const appsSrc = readPublic('js/apps.js');
      const planRegion = sliceBetween(appsSrc, 'function renderDeployPlanHtml(', 'function showDeployPlan(');
      assert.match(planRegion, /自动回滚/);
      assert.match(planRegion, /autoRollback/);
      assert.match(planRegion, /verifyTimeoutSec/);
    }
  } finally {
    env.restore();
  }
});
