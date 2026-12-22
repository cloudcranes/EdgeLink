// 批次 5 前端对抗式审查回归（finding 32-45）：
// 纯离线测试：复制 public/js 到临时目录按 ESM 加载 + 最小 DOM stub；静态断言读取源码。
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
      // 清理失败忽略
    }
  }
});

function readRepo(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
}

function readPublic(rel) {
  return fs.readFileSync(path.join(PUBLIC, rel), 'utf8').replace(/\r\n/g, '\n');
}

function copyJs(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `edgelink-b5fe-${tag}-`));
  tmpRoots.push(dir);
  fs.cpSync(JS_DIR, dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
  return dir;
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

function makeElement(tag = 'div', id = '') {
  const listeners = {};
  const classList = makeClassList();
  const el = {
    tagName: String(tag).toUpperCase(),
    id,
    value: '',
    checked: false,
    hidden: false,
    disabled: false,
    title: '',
    placeholder: '',
    type: '',
    dataset: {},
    style: {},
    children: [],
    parentElement: null,
    offsetHeight: 0,
    scrollTop: 0,
    scrollHeight: 0,
    classList,
    listeners,
    _textContent: '',
    _innerHTML: '',
    _querySelector: null,
    _querySelectorAll: null,
    addEventListener(type, fn) {
      if (!listeners[type]) listeners[type] = [];
      listeners[type].push(fn);
    },
    removeEventListener(type, fn) {
      listeners[type] = (listeners[type] || []).filter((f) => f !== fn);
    },
    dispatch(type, event = {}) {
      for (const fn of [...(listeners[type] || [])]) fn(event);
    },
    querySelector(sel) {
      if (el._querySelector) {
        const found = el._querySelector(sel);
        if (found !== undefined) return found;
      }
      return null;
    },
    querySelectorAll(sel) {
      if (el._querySelectorAll) {
        const found = el._querySelectorAll(sel);
        if (found !== undefined) return found;
      }
      return [];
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
      el[key] = value;
    },
    removeAttribute(key) {
      delete el[key];
    },
    focus() {},
    select() {},
    click() {
      el.dispatch('click', { target: el, currentTarget: el });
    },
    reset() {},
    closest() {
      return null;
    },
  };
  Object.defineProperty(el, 'className', {
    get: () => classList.toString(),
    set: (v) => classList.setFromString(v),
    enumerable: true,
    configurable: true,
  });
  Object.defineProperty(el, 'textContent', {
    get: () => (el.children.length ? el.children.map((c) => c.textContent ?? '').join('') : el._textContent),
    set: (v) => {
      el._textContent = String(v ?? '');
      el.children = [];
    },
    enumerable: true,
    configurable: true,
  });
  Object.defineProperty(el, 'innerHTML', {
    get: () => el._innerHTML,
    set: (v) => {
      el._innerHTML = String(v ?? '');
      el.children = [];
    },
    enumerable: true,
    configurable: true,
  });
  return el;
}

function installDom({ readyState = 'complete', autoCreate = true, nullIds = [] } = {}) {
  const elements = new Map();
  const created = [];
  const docListeners = {};
  const getEl = (id) => {
    if (nullIds.includes(id)) return null;
    if (!elements.has(id)) {
      if (!autoCreate) return null;
      elements.set(id, makeElement('div', id));
    }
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
    listeners: docListeners,
    addEventListener(type, fn) {
      if (!docListeners[type]) docListeners[type] = [];
      docListeners[type].push(fn);
    },
    removeEventListener(type, fn) {
      docListeners[type] = (docListeners[type] || []).filter((f) => f !== fn);
    },
    dispatchEvent(event) {
      const ev = event || {};
      for (const fn of [...(docListeners[ev.type] || [])]) fn(ev);
      return true;
    },
    getElementById: (id) => getEl(id),
    querySelector: (sel) => (documentStub._querySelector ? documentStub._querySelector(sel) : null),
    querySelectorAll: (sel) => (documentStub._querySelectorAll ? documentStub._querySelectorAll(sel) : []),
    createElement: (tag) => {
      const el = makeElement(tag, '');
      created.push(el);
      return el;
    },
    createTextNode: (text) => ({
      nodeType: 3,
      textContent: String(text ?? ''),
      parentElement: null,
      remove() {},
    }),
    execCommand: () => false,
    _querySelector: null,
    _querySelectorAll: null,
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
  let reloads = 0;
  const timers = [];
  const locationStub = {
    hash: '',
    href: 'http://localhost/',
    pathname: '/',
    origin: 'http://localhost',
    reload() {
      reloads += 1;
    },
  };
  const windowStub = {
    lucide: { createIcons() {} },
    document: documentStub,
    location: locationStub,
    isSecureContext: true,
    addEventListener() {},
    removeEventListener() {},
    setTimeout(fn, ms) {
      timers.push({ fn, ms, from: 'window' });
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
  stubGlobal('requestAnimationFrame', (fn) => {
    if (typeof fn === 'function') fn();
    return 0;
  });
  stubGlobal('cancelAnimationFrame', () => {});
  return {
    document: documentStub,
    window: windowStub,
    location: locationStub,
    body,
    created,
    timers,
    get reloads() {
      return reloads;
    },
    getElement: getEl,
    ensure,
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

function sliceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `未找到起始标记：${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `未找到结束标记：${endMarker}`);
  return source.slice(start, end);
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function flush(n = 4) {
  for (let i = 0; i < n; i += 1) await tick();
}

async function waitFor(predicate, timeoutMs = 1500) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor 超时');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// [32] 取消加密备份口令/切换文件后旧 pendingImport 必须清空，导入按钮禁用、旧预览隐藏
test('[32] backup-ui：口令取消或切换文件会清空旧 pendingImport、禁用导入并隐藏旧预览', async () => {
  const env = installDom({ nullIds: ['confirm-modal'] });
  const dir = copyJs('backup-pending');
  const realFetch = globalThis.fetch;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const calls = [];
  try {
    globalThis.setTimeout = () => 0;
    globalThis.clearTimeout = () => {};
    globalThis.fetch = async (url, opts = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : {};
      calls.push({ url: String(url), body });
      if (body.dryRun) {
        return jsonResponse(200, { ok: true, dryRun: true, summary: { schemaVersion: 1, config: { appCount: 1 } } });
      }
      return jsonResponse(200, { ok: true, message: 'done' });
    };
    const backupUi = await import(pathToFileURL(path.join(dir, 'backup-ui.js')).href);
    backupUi.initBackupUI();
    const el = env.getElement;
    const previewBtn = el('backup-preview');
    const importBtn = el('backup-import');
    const paste = el('backup-paste');
    const resultEl = el('backup-preview-result');
    const previewHandler = previewBtn.listeners.click[0];
    const importHandler = importBtn.listeners.click[0];

    // 先成功预演明文备份 A
    paste.value = JSON.stringify({ manifest: { schemaVersion: 1 } });
    await previewHandler();
    await flush();
    assert.equal(importBtn.disabled, false, '预演成功后应启用导入');
    assert.equal(resultEl.hidden, false, '预演成功后应展示摘要');

    // 切换为加密备份 B，口令框取消：必须清空旧 pendingImport / 禁用导入 / 隐藏旧预览
    paste.value = JSON.stringify({ manifest: { schemaVersion: 1, encrypted: true } });
    env.window.prompt = () => null;
    await previewHandler();
    await flush();
    assert.equal(importBtn.disabled, true, '取消加密口令后导入按钮应禁用');
    assert.equal(resultEl.hidden, true, '取消加密口令后应隐藏旧预览');
    await importHandler();
    await flush();
    assert.equal(calls.length, 1, '未重新预演前点击导入不得提交旧备份');

    // 再次预演明文 A 成功，再通过文件选择切到加密文件 B 并取消口令
    paste.value = JSON.stringify({ manifest: { schemaVersion: 1 } });
    await previewHandler();
    await flush();
    assert.equal(importBtn.disabled, false);
    const fileInput = el('backup-import-file');
    fileInput.files = [{ text: async () => JSON.stringify({ manifest: { schemaVersion: 1, encrypted: true } }) }];
    await el('backup-import-file').listeners.change[0]({ target: fileInput });
    await flush();
    assert.equal(importBtn.disabled, true, '选择加密文件后取消口令应禁用导入');
    assert.equal(resultEl.hidden, true, '选择加密文件后取消口令应隐藏旧预览');
    await importHandler();
    await flush();
    assert.equal(calls.length, 2, '选择新文件取消口令后不得提交旧备份');
  } finally {
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    env.restore();
  }
});

// [33] 面板访问状态计入有效 API Token，关闭确认提示剩余 Token
test('[33] main.js：口令状态/关闭确认计入未吊销未过期的 API Token', async () => {
  const mainSrc = readPublic('js/main.js');
  const clearRegion = sliceBetween(mainSrc, 'async function clearPanelToken()', 'function refreshPanelTokenStatus()');
  assert.match(clearRegion, /API Token/, '关闭口令确认框应提示仍有 API Token 生效');
  assert.match(clearRegion, /admin/, '应提示改用 admin 作用域 API Token 访问');
  assert.match(clearRegion, /局域网任何人可访问面板/, '无有效 Token 时才提示局域网可访问');
  const statusRegion = sliceBetween(mainSrc, 'function refreshPanelTokenStatus()', 'async function exportConfig()');
  assert.match(statusRegion, /panelAuthStatusText|countActiveApiTokens|activeApiTokenCount/, '状态应依据口令与有效 Token 计算');
  assert.match(mainSrc, /已开启（API Token 生效）/, '存在有效 Token 时应显示 API Token 生效');
  assert.match(mainSrc, /已开启（口令）/, '存在面板口令时应显示口令开启');

  const env = installDom({ readyState: 'loading', autoCreate: false });
  const dir = copyJs('main-token');
  try {
    const ns = await import(pathToFileURL(path.join(dir, 'main.js')).href);
    assert.equal(typeof ns.countActiveApiTokens, 'function', 'main.js 应导出 countActiveApiTokens 便于复用');
    assert.equal(typeof ns.panelAuthStatusText, 'function', 'main.js 应导出 panelAuthStatusText');
    const valid = { id: 't1', hash: 'h', salt: 's', revokedAt: null, expiresAt: null };
    const revoked = { id: 't2', hash: 'h', salt: 's', revokedAt: '2026-01-01T00:00:00.000Z', expiresAt: null };
    const expired = { id: 't3', hash: 'h', salt: 's', revokedAt: null, expiresAt: '2000-01-01T00:00:00.000Z' };
    const future = { id: 't4', hash: 'h', salt: 's', revokedAt: null, expiresAt: '2999-01-01T00:00:00.000Z' };
    const incomplete = { id: 't5', hash: '', salt: '', revokedAt: null, expiresAt: null };
    assert.equal(ns.countActiveApiTokens({ tokens: [valid, revoked, expired, future, incomplete] }), 2);
    assert.equal(ns.countActiveApiTokens(null), 0);
    assert.equal(ns.panelAuthStatusText({ token: '' }), '未开启');
    assert.equal(ns.panelAuthStatusText({ token: '', tokens: [revoked, expired] }), '未开启');
    assert.equal(ns.panelAuthStatusText({ token: '', tokens: [valid] }), '已开启（API Token 生效）');
    assert.equal(ns.panelAuthStatusText({ token: '{{SECRET_x}}', tokens: [valid] }), '已开启（口令）');
  } finally {
    env.restore();
  }
});

// [34][36] api.js：错误保留 status/data；长操作使用更长超时且超时文案提示可能仍在服务端进行
test('[34][36] api.js：request 抛错携带 status/data，部署/恢复重新同步使用更长超时', async () => {
  const env = installDom();
  const dir = copyJs('api');
  const realFetch = globalThis.fetch;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  try {
    const { api } = await import(pathToFileURL(path.join(dir, 'api.js')).href);

    // 500 响应体保留在 error.status / error.data
    globalThis.fetch = async () =>
      jsonResponse(500, {
        ok: false,
        error: '重新同步失败：app-b',
        backup: 'b1',
        requiresSync: true,
        restored: { redeployed: false },
        config: { esa: { rootDomain: 'restored.top' } },
        logs: [{ step: '重新同步', status: 'error', detail: 'boom' }],
      });
    let caught = null;
    try {
      await api.importBackup({ manifest: { schemaVersion: 1 } }, { confirm: true, redeploy: true });
    } catch (error) {
      caught = error;
    }
    assert.ok(caught, '非 2xx 应抛错');
    assert.equal(caught.status, 500, 'error.status 应为 HTTP 状态码');
    assert.equal(caught.data && caught.data.restored && caught.data.restored.redeployed, false, 'error.data 应保留响应体');
    assert.equal(caught.data.config.esa.rootDomain, 'restored.top');
    assert.ok(Array.isArray(caught.data.logs) && caught.data.logs.length === 1);

    // 各操作请求超时：长操作应显著高于默认 60s
    const delays = [];
    globalThis.setTimeout = (fn, ms) => {
      delays.push(ms);
      return 0;
    };
    globalThis.clearTimeout = () => {};
    globalThis.fetch = async () => jsonResponse(200, { ok: true });
    await api.deploy({}, null, null, {});
    assert.equal(delays.at(-1), 300000, 'deploy 应使用 300000ms 超时');
    await api.importBackup({ manifest: { schemaVersion: 1 } }, { dryRun: true });
    assert.equal(delays.at(-1), 60000, 'dryRun 预演保持默认 60s');
    await api.importBackup({ manifest: { schemaVersion: 1 } }, { confirm: true });
    assert.equal(delays.at(-1), 300000, '确认导入应使用 300000ms 超时');
    await api.importBackup({ manifest: { schemaVersion: 1 } }, { confirm: true, redeploy: true });
    assert.equal(delays.at(-1), 300000, '导入并重新同步应使用 300000ms 超时');
    await api.restoreSnapshot('snapshot-x.json', {});
    assert.equal(delays.at(-1), 60000, '普通快照恢复保持默认 60s');
    await api.restoreSnapshot('snapshot-x.json', { redeploy: true });
    assert.equal(delays.at(-1), 300000, '快照恢复并重新同步应使用 300000ms 超时');

    // 超时错误文案提示操作可能仍在服务端进行
    globalThis.setTimeout = (fn) => {
      fn();
      return 0;
    };
    globalThis.fetch = async (url, opts = {}) => {
      const err = new Error('aborted');
      err.name = opts.signal && opts.signal.aborted ? 'AbortError' : 'Other';
      throw err;
    };
    await assert.rejects(
      api.deploy({}, null, null, {}),
      (error) => /可能仍在服务端进行|请稍后刷新/.test(error.message),
      '长操作超时文案应说明操作可能仍在服务端进行',
    );
  } finally {
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    env.restore();
  }
});

// [34][44] backup-ui：500 本地已恢复但重新同步失败、200 partial 部分失败都不能当完全成功
test('[34][44] backup-ui：500 已恢复但同步失败与 200 partial 均展示失败并加载恢复后配置', async () => {
  const env = installDom({ nullIds: ['confirm-modal'] });
  const dir = copyJs('backup-partial');
  const realFetch = globalThis.fetch;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const calls = [];
  const delays = [];
  const restoredEvents = [];
  let mode = 'dry';
  try {
    globalThis.setTimeout = (fn, ms) => {
      delays.push(ms);
      return 0;
    };
    globalThis.clearTimeout = () => {};
    env.document.addEventListener('config-restored', (event) => restoredEvents.push(event.detail));
    env.window.confirm = () => true;
    globalThis.fetch = async (url, opts = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : {};
      calls.push({ url: String(url), body });
      if (body.dryRun) {
        return jsonResponse(200, { ok: true, dryRun: true, summary: { schemaVersion: 1 } });
      }
      if (mode === 'error500') {
        return jsonResponse(500, {
          ok: false,
          error: '重新同步失败：app-b',
          backup: 'b1',
          requiresSync: true,
          restored: { redeployed: false },
          config: { esa: { rootDomain: 'restored500.top' }, apps: [] },
          logs: [{ step: '重新同步', status: 'error', detail: 'boom' }],
        });
      }
      if (mode === 'partial') {
        return jsonResponse(200, {
          ok: true,
          backup: 'b2',
          restored: {
            redeployed: true,
            deployed: {
              items: [
                { appId: 'app-a', status: 'ok' },
                { appId: 'app-b', status: 'failed', error: 'ESA 同步失败' },
              ],
              logs: [],
            },
          },
          config: { esa: { rootDomain: 'restored200.top' }, apps: [] },
          message: '已导入备份并重新同步到 Lucky/ESA',
        });
      }
      return jsonResponse(200, { ok: true, message: 'done' });
    };
    const backupUi = await import(pathToFileURL(path.join(dir, 'backup-ui.js')).href);
    backupUi.initBackupUI();
    const el = env.getElement;
    const previewHandler = el('backup-preview').listeners.click[0];
    const importHandler = el('backup-import').listeners.click[0];
    const bannerText = () => el('deploy-result').textContent;
    const logText = () => el('logs').children.map((c) => c.textContent).join('\n');

    // 1) 500：本地已恢复但重新同步失败
    el('backup-paste').value = JSON.stringify({ manifest: { schemaVersion: 1 } });
    await previewHandler();
    await flush();
    mode = 'error500';
    await importHandler();
    await flush();
    assert.match(bannerText(), /本地已恢复/, '500 应明确提示本地已恢复');
    assert.match(bannerText(), /重新同步失败/, '500 应明确提示重新同步失败');
    assert.equal(restoredEvents.length, 1, '500 应派发 config-restored 更新页面配置');
    assert.equal(restoredEvents[0].config.esa.rootDomain, 'restored500.top');
    assert.match(logText(), /boom/, '应记录重新同步错误日志');
    assert.equal(el('backup-import').disabled, true, '本地已恢复后不得重复导入');
    assert.equal(env.reloads, 0, '失败场景不应自动刷新掩盖错误');
    assert.equal(delays.includes(1500), false, '失败场景不应安排自动 reload');
    const callsAfter500 = calls.length;
    await importHandler();
    await flush();
    assert.equal(calls.length, callsAfter500, '再次点击导入不得重复提交');

    // 2) 200 partial：部分应用重新同步失败
    el('backup-paste').value = JSON.stringify({ manifest: { schemaVersion: 1 } });
    await previewHandler();
    await flush();
    mode = 'partial';
    await importHandler();
    await flush();
    assert.match(bannerText(), /部分失败|重新同步失败|异常/, 'partial 不得展示纯成功横幅');
    assert.match(logText(), /app-b/, '应记录失败应用');
    assert.match(logText(), /ESA 同步失败/, '应记录失败原因');
    assert.equal(restoredEvents.length, 2, 'partial 也应派发 config-restored');
    assert.equal(restoredEvents[1].config.esa.rootDomain, 'restored200.top');
    assert.equal(el('backup-import').disabled, true, 'partial 后不得重复导入');
    assert.equal(env.reloads, 0, 'partial 场景不应自动刷新掩盖失败项');
    assert.equal(delays.includes(1500), false, 'partial 场景不应安排自动 reload');
  } finally {
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    env.restore();
  }
});

// [35] 主保存包含 scheduler；scheduler 单独保存后同步 state.config.scheduler 并清除未保存标记
test('[35] scheduler：gatherScheduler 导出、主保存携带 scheduler、保存后同步状态并清脏标记', async () => {
  const stateSrc = readPublic('js/state.js');
  const schedulerSrc = readPublic('js/scheduler-ui.js');
  const mainSrc = readPublic('js/main.js');
  assert.match(stateSrc, /import\s*\{[^}]*\bgatherScheduler\b[^}]*\}\s*from\s*['"]\.\/scheduler-ui\.js['"]/, 'state.js 应引入 gatherScheduler');
  const gatherRegion = stateSrc.match(/function gatherConfig\(\)\s*\{[\s\S]*?\n\}/);
  assert.ok(gatherRegion);
  assert.match(gatherRegion[0], /\bscheduler\s*:/, 'gatherConfig 应包含 scheduler 字段');
  assert.match(schedulerSrc, /export function gatherScheduler\s*\(/, 'scheduler-ui 应导出 gatherScheduler');
  assert.match(schedulerSrc, /scheduler-saved/, 'scheduler 保存成功后应通知主流程');
  assert.match(mainSrc, /addEventListener\(\s*['"]scheduler-saved['"]/, 'main.js 应监听 scheduler-saved');
  assert.match(mainSrc, /state\.config\.scheduler\s*=/, 'main.js 应同步 state.config.scheduler');

  // scheduler-ui gatherScheduler：读取表单 + 保留 base 的 certIntervalSec
  const strictEnv = installDom({ autoCreate: false });
  const dir1 = copyJs('scheduler-ui');
  try {
    strictEnv.ensure('scheduler-enabled').checked = true;
    strictEnv.ensure('scheduler-health-interval').value = '300';
    strictEnv.ensure('scheduler-audit-interval').value = '1200';
    strictEnv.ensure('scheduler-autoheal').checked = true;
    strictEnv.ensure('scheduler-autoheal-cooldown').value = '900';
    strictEnv.ensure('scheduler-autoheal-max').value = '5';
    const schedUi = await import(pathToFileURL(path.join(dir1, 'scheduler-ui.js')).href);
    assert.equal(typeof schedUi.gatherScheduler, 'function');
    const gathered = schedUi.gatherScheduler({ certIntervalSec: 1234, healthIntervalSec: 120 });
    assert.equal(gathered.enabled, true);
    assert.equal(gathered.healthIntervalSec, 300);
    assert.equal(gathered.auditIntervalSec, 1200);
    assert.equal(gathered.autoHeal, true);
    assert.equal(gathered.autoHealCooldownSec, 900);
    assert.equal(gathered.maxHealPerRun, 5);
    assert.equal(gathered.certIntervalSec, 1234, 'gatherScheduler 应保留表单未覆盖的 certIntervalSec');
  } finally {
    strictEnv.restore();
  }

  // 无表单元素时回退到 base 值
  const strictEnv2 = installDom({ autoCreate: false });
  const dir2 = copyJs('scheduler-fallback');
  try {
    const schedUi = await import(pathToFileURL(path.join(dir2, 'scheduler-ui.js')).href);
    const fallback = schedUi.gatherScheduler({
      enabled: true,
      healthIntervalSec: 180,
      auditIntervalSec: 600,
      autoHeal: true,
      autoHealCooldownSec: 45,
      maxHealPerRun: 2,
    });
    assert.equal(fallback.enabled, true);
    assert.equal(fallback.healthIntervalSec, 180);
    assert.equal(fallback.auditIntervalSec, 600);
    assert.equal(fallback.autoHeal, true);
    assert.equal(fallback.autoHealCooldownSec, 45);
    assert.equal(fallback.maxHealPerRun, 2);
  } finally {
    strictEnv2.restore();
  }

  // state.gatherConfig 输出 scheduler
  const env3 = installDom();
  const dir3 = copyJs('state-gather');
  try {
    env3.ensure('scheduler-enabled').checked = true;
    env3.ensure('scheduler-health-interval').value = '300';
    env3.ensure('scheduler-audit-interval').value = '900';
    env3.ensure('scheduler-autoheal').checked = false;
    env3.ensure('scheduler-autoheal-cooldown').value = '600';
    env3.ensure('scheduler-autoheal-max').value = '3';
    const stateNs = await import(pathToFileURL(path.join(dir3, 'state.js')).href);
    stateNs.state.config = {
      esa: { rootDomain: 'example.test' },
      scheduler: { certIntervalSec: 4321 },
    };
    const cfg = stateNs.gatherConfig();
    assert.ok(cfg.scheduler && typeof cfg.scheduler === 'object', 'gatherConfig 应输出 scheduler');
    assert.equal(cfg.scheduler.healthIntervalSec, 300);
    assert.equal(cfg.scheduler.auditIntervalSec, 900);
    assert.equal(cfg.scheduler.certIntervalSec, 4321);
  } finally {
    env3.restore();
  }
});

// [38] notify-ui：未保存渠道禁用测试并提示；添加/删除标记未保存；保存后恢复可测
test('[38] notify-ui：未保存渠道禁用测试并提示，添加/删除触发未保存事件', async () => {
  const env = installDom();
  const dir = copyJs('notify-ui');
  const realFetch = globalThis.fetch;
  const fetchCalls = [];
  try {
    const eventBoxes = ['app_down', 'app_up', 'deploy_failed', 'deploy_partial', 'cert_expiring', 'audit_issue', 'ddns_error'].map(
      (value) => {
        const box = env.document.createElement('input');
        box.value = value;
        box.checked = false;
        return box;
      },
    );
    env.document._querySelectorAll = (sel) => (sel === '.notify-event' ? eventBoxes : []);
    globalThis.fetch = async (url, opts = {}) => {
      fetchCalls.push({ url: String(url), method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : {} });
      return jsonResponse(200, { ok: true, results: [{ channelId: 'ch-new', ok: true }] });
    };
    let dirtyEvents = 0;
    env.document.addEventListener('edgelink-dirty', () => {
      dirtyEvents += 1;
    });

    const notifyUi = await import(pathToFileURL(path.join(dir, 'notify-ui.js')).href);
    notifyUi.renderNotifications({
      notifications: {
        enabled: true,
        cooldownSec: 600,
        allowPrivateTargets: false,
        channels: [
          {
            id: 'ch-a',
            type: 'webhook',
            name: '钩子A',
            url: 'http://203.0.113.70/hook',
            token: 'mask',
            chatId: '',
            events: ['app_down'],
            enabled: true,
          },
        ],
      },
    });
    notifyUi.initNotifyUI();
    const list = env.getElement('notify-channels');
    const savedBtn = list.innerHTML.match(/<button[^>]*data-notify-test="ch-a"[^>]*>/);
    assert.ok(savedBtn, '已保存渠道应渲染测试按钮');
    assert.doesNotMatch(savedBtn[0], /disabled/, '已保存渠道测试按钮不应禁用');

    // 添加未保存渠道
    env.getElement('notify-channel-type').value = 'bark';
    env.getElement('notify-channel-name').value = 'Bark 新渠道';
    env.getElement('notify-channel-url').value = '';
    env.getElement('notify-channel-token').value = 'bark-key';
    env.getElement('notify-channel-chatid').value = '';
    eventBoxes.find((b) => b.value === 'app_down').checked = true;
    env.getElement('notify-channel-add').listeners.click[0]();
    assert.equal(dirtyEvents, 1, '添加渠道应标记未保存');
    const added = notifyUi.gatherNotifications().channels.find((c) => c.name === 'Bark 新渠道');
    assert.ok(added, '应添加渠道');
    const addedBtnMatch = list.innerHTML.match(new RegExp(`<button[^>]*data-notify-test="${added.id}"[^>]*>`));
    assert.ok(addedBtnMatch, '未保存渠道应渲染测试按钮节点');
    assert.match(addedBtnMatch[0], /disabled/, '未保存渠道测试按钮应禁用');

    // 点击未保存渠道测试：不应发起请求，提示先保存
    const clickHandler = list.listeners.click[0];
    const testBtn = { dataset: { notifyTest: added.id }, closest: (sel) => (String(sel).includes('data-notify-test') ? { dataset: { notifyTest: added.id } } : null) };
    await clickHandler({ target: testBtn });
    await flush();
    assert.equal(fetchCalls.length, 0, '未保存渠道不应调用测试接口');
    const toasts = env.getElement('toast-stack').children;
    assert.ok(toasts.length > 0);
    assert.match(String(toasts[toasts.length - 1].innerHTML), /请先保存配置后再测试/);

    // 保存后（config-changed 带 detail.config）恢复可测
    env.document.dispatchEvent(
      new CustomEvent('config-changed', {
        detail: {
          config: {
            notifications: {
              channels: [...notifyUi.gatherNotifications().channels],
            },
          },
        },
      }),
    );
    const savedAddedBtn = list.innerHTML.match(new RegExp(`<button[^>]*data-notify-test="${added.id}"[^>]*>`));
    assert.ok(savedAddedBtn);
    assert.doesNotMatch(savedAddedBtn[0], /disabled/, '保存后新渠道测试按钮应启用');

    // 删除已保存渠道应标记未保存
    const removeBtn = { dataset: { notifyRemove: 'ch-a' }, closest: (sel) => (String(sel).includes('data-notify-remove') ? { dataset: { notifyRemove: 'ch-a' } } : null) };
    await clickHandler({ target: removeBtn });
    assert.equal(dirtyEvents, 2, '删除渠道应标记未保存');
    assert.ok(!list.innerHTML.includes('钩子A'), '删除后列表应移除渠道');
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

// [39] 部署进行中保护覆盖 deployApps/batchDeploySelected；showDeployPlan 覆盖旧弹窗结算旧 Promise
test('[39] apps.js：部署进行中同步加锁覆盖所有入口，预演弹窗覆盖旧弹窗会结算旧 Promise', async () => {
  // 1) 进行中保护：预演未返回时重复触发全部被拒绝，finally 由持有者释放
  const env = installDom({ nullIds: ['deploy-plan-modal'] });
  const dir = copyJs('apps-deploy-guard');
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => jsonResponse(200, { ok: true, summary: { lucky: {} }, items: [] });
    const apps = await import(pathToFileURL(path.join(dir, 'apps.js')).href);
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const apiNs = await import(pathToFileURL(path.join(dir, 'api.js')).href);
    const { api } = apiNs;
    const originals = {};
    const patch = (obj, name, fn) => {
      originals[name] = obj[name];
      obj[name] = fn;
    };
    try {
      stateNs.state.config = {
        apps: [
          { id: 'app-1', name: 'A', prefix: 'appa', target: 'http://192.168.1.10:8080', luckyEnabled: true, esaEnabled: true },
          { id: 'app-2', name: 'B', prefix: 'appb', target: 'http://192.168.1.11:8080', luckyEnabled: true, esaEnabled: true },
        ],
        lucky: { baseUrl: 'http://127.0.0.1:16601', openToken: 'tok', basicAuth: { enabled: false, users: [] } },
        esa: { rootDomain: 'example.test' },
        gateway: { listenIp: '::', listenPort: 8443, originScheme: 'http', originHttpPort: 8000, enableTls: false, originVerify: false, originReadTimeout: 30 },
        notifications: { enabled: false, cooldownSec: 300, allowPrivateTargets: false, channels: [] },
        certs: { warnDays: 30, criticalDays: 7 },
        alerts: { enabled: true, failThreshold: 2 },
        scheduler: { enabled: true, healthIntervalSec: 120, auditIntervalSec: 900, certIntervalSec: 86400, autoHeal: false, autoHealCooldownSec: 600, maxHealPerRun: 3 },
      };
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
      const planCalls = [];
      let firstPending = true;
      let resolveFirstPlan = null;
      const deployCalls = [];
      patch(api, 'appPrecheck', async () => ({ ok: true, precheck: { esaSsl: { ok: true } } }));
      patch(api, 'deployPlan', async (body) => {
        planCalls.push(body);
        if (firstPending) {
          firstPending = false;
          return new Promise((resolve) => {
            resolveFirstPlan = resolve;
          });
        }
        return { ok: true, plan: { planHash: 'h-later', blockingErrors: ['模拟阻塞'], warnings: [], lucky: {}, esa: {}, ddns: {} } };
      });
      patch(api, 'deploy', async (...args) => {
        deployCalls.push(args);
        return { ok: true, config: stateNs.state.config, logs: [{ status: 'ok', detail: 'done' }] };
      });
      patch(api, 'fetchSummary', async () => ({ summary: { lucky: {} } }));
      patch(api, 'fetchEsaCnameDiagnostics', async () => ({ items: [] }));

      const first = apps.deployApps();
      await waitFor(() => planCalls.length === 1);
      assert.equal(env.getElement('deploy-all').disabled, true, '部署开始后应禁用部署入口');
      const second = await apps.deployApps('app-1');
      assert.equal(second, null, '单应用部署在已有部署进行中时应被拒绝');
      assert.equal(planCalls.length, 1, '被拒绝的单应用部署不得调用预演');
      apps.setAppSelected('app-1', true);
      const third = await apps.batchDeploySelected();
      assert.equal(third, null, '批量同步在已有部署进行中时应被拒绝');
      assert.equal(planCalls.length, 1, '被拒绝的批量同步不得调用预演');

      resolveFirstPlan({ ok: true, plan: { planHash: 'h1', blockingErrors: ['模拟阻塞'], warnings: [], lucky: {}, esa: {}, ddns: {} } });
      await first;
      assert.equal(deployCalls.length, 0, '阻塞计划不应执行部署');
      assert.equal(env.getElement('deploy-all').disabled, false, 'finally 应由持有者释放 loading');

      // 释放后可再次触发
      await apps.deployApps();
      assert.equal(planCalls.length, 2, '前一次结束后应允许再次部署');
    } finally {
      for (const [name, fn] of Object.entries(originals)) {
        if (fn !== undefined) api[name] = fn;
      }
    }
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }

  // 2) showDeployPlan 覆盖旧弹窗：旧 Promise 必须 resolve(false)，不得泄漏
  const env2 = installDom({ nullIds: ['confirm-modal'] });
  const dir2 = copyJs('apps-deploy-plan');
  const realFetch2 = globalThis.fetch;
  try {
    globalThis.fetch = async () => jsonResponse(200, { ok: true, summary: { lucky: {} }, items: [] });
    const apps = await import(pathToFileURL(path.join(dir2, 'apps.js')).href);
    const stateNs = await import(pathToFileURL(path.join(dir2, 'state.js')).href);
    const apiNs = await import(pathToFileURL(path.join(dir2, 'api.js')).href);
    const { api } = apiNs;
    const originals = {};
    const patch = (obj, name, fn) => {
      originals[name] = obj[name];
      obj[name] = fn;
    };
    const modal = env2.ensure('deploy-plan-modal');
    const body = env2.ensure('deploy-plan-body');
    const okBtn = env2.ensure('plan-ok');
    const cancelBtn = env2.ensure('plan-cancel');
    const closeBtn = env2.ensure('plan-close');
    modal._querySelector = (sel) => {
      if (sel === '[data-deploy-plan-ok]') return okBtn;
      if (sel === '[data-deploy-plan-cancel]') return cancelBtn;
      if (sel === '[data-close-deploy-plan]') return closeBtn;
      return null;
    };
    env2.window.confirm = () => true;
    try {
      const baseConfig = {
        apps: [{ id: 'app-1', name: 'A', prefix: 'appa', target: 'http://192.168.1.10:8080', luckyEnabled: true, esaEnabled: true }],
        lucky: { baseUrl: 'http://127.0.0.1:16601', pathPrefix: '/master', openToken: 'tok', account: '', basicAuth: { enabled: false, users: [] } },
        esa: { accessKeyId: 'ak', accessKeySecret: 'sk', siteId: '123', siteName: '', rootDomain: 'example.test' },
        gateway: { listenIp: '::', listenPort: 8443, originScheme: 'http', originHttpPort: 8000, enableTls: false, originVerify: false, originReadTimeout: 30 },
        notifications: { enabled: false, cooldownSec: 300, allowPrivateTargets: false, channels: [] },
        certs: { warnDays: 30, criticalDays: 7 },
        alerts: { enabled: true, failThreshold: 2 },
        scheduler: { enabled: true, healthIntervalSec: 120, auditIntervalSec: 900, certIntervalSec: 86400, autoHeal: false, autoHealCooldownSec: 600, maxHealPerRun: 3 },
        panel: {},
      };
      stateNs.state.config = baseConfig;
      const formValues = {
        'lucky-base-url': 'http://127.0.0.1:16601',
        'lucky-path-prefix': '/master',
        'lucky-open-token': 'tok',
        'esa-access-key-id': 'ak',
        'esa-access-key-secret': 'sk',
        'esa-site-id': '123',
        'esa-root-domain': 'example.test',
        'gateway-listen-ip': '::',
        'gateway-listen-port': '8443',
        'gateway-origin-scheme': 'http',
        'gateway-origin-http-port': '8000',
      };
      for (const [id, value] of Object.entries(formValues)) env2.ensure(id).value = value;
      const deployCalls = [];
      patch(api, 'deployPlan', async () => ({ ok: true, plan: { planHash: 'h-plan', blockingErrors: [], warnings: [], lucky: {}, esa: {}, ddns: {} } }));
      patch(api, 'deploy', async (config, appId, parts, opts) => {
        deployCalls.push({ appId, opts });
        return { ok: true, config: baseConfig, logs: [{ status: 'ok', detail: '完成' }] };
      });
      patch(api, 'diagnoseApp', async (id) => ({ ok: true, appId: id, ready: true, steps: [] }));
      patch(api, 'fetchSummary', async () => ({ summary: { lucky: {} } }));
      patch(api, 'fetchEsaCnameDiagnostics', async () => ({ items: [] }));

      const p1 = apps.handleDiagnoseAction('deploy', 'app-1');
      const p2 = apps.handleDiagnoseAction('deploy', 'app-1');
      const p1Result = await Promise.race([
        p1,
        new Promise((resolve) => setTimeout(() => resolve('TIMEOUT'), 300)),
      ]);
      assert.equal(p1Result, false, '被新预演弹窗覆盖的旧 Promise 应 resolve(false)，不得永久挂起');
      okBtn.onclick();
      const p2Result = await p2;
      assert.equal(p2Result, true, '新预演确认后应执行部署');
      assert.equal(deployCalls.length, 1, '只应执行一次部署');
    } finally {
      for (const [name, fn] of Object.entries(originals)) {
        if (fn !== undefined) api[name] = fn;
      }
    }
  } finally {
    globalThis.fetch = realFetch2;
    env2.restore();
  }
});

// [40] confirmDialog 使用 textContent，调用方不得预先 escapeHtml
test('[40] apps.js：同步/批量删除确认框不再对文本二次 escapeHtml', () => {
  const src = readPublic('js/apps.js');
  const addRegion = sliceBetween(src, 'export async function addOrUpdateApp(', 'export function editApp(');
  assert.doesNotMatch(addRegion, /escapeHtml\(\s*plan\.after\?\.(name|prefix|target|customDomain|pathPrefix)/, '同步确认框不应二次转义 plan.after 字段');
  assert.match(addRegion, /应用：\$\{plan\.after\?\.name \|\| prefix\}/, '同步确认框应保留原始文本');
  const batchRegion = sliceBetween(src, 'export async function batchDeleteSelected(', 'export async function applyBatchPatch(');
  assert.doesNotMatch(batchRegion, /escapeHtml\(\s*(item\.name|item\.prefix|effects\.join|summary\.count|\(summary\.prefixes|\(summary\.esaDomains|\(summary\.ddnsRecords)/, '批量删除确认框不应二次转义');
  assert.match(batchRegion, /- \$\{item\.name \|\| item\.appId \|\| ''\}/, '批量删除预览应保留原始文本');
});

// [41] 分组筛选统一 trim 应用 group
test('[41] apps.js：带首尾空白的 group 可被分组筛选命中', async () => {
  const env = installDom();
  const dir = copyJs('apps-group');
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => jsonResponse(200, { ok: true, summary: { lucky: {} }, items: [] });
    const apps = await import(pathToFileURL(path.join(dir, 'apps.js')).href);
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    stateNs.state.config = {
      apps: [
        { id: 'app-1', name: '工具应用', prefix: 'tool', target: 'http://192.168.1.10:8080', group: ' 工具 ', luckyEnabled: true, esaEnabled: true, status: 'live' },
        { id: 'app-2', name: '影音应用', prefix: 'media', target: 'http://192.168.1.11:8080', group: '影音', luckyEnabled: true, esaEnabled: true, status: 'live' },
      ],
      lucky: {},
      esa: { rootDomain: 'example.test' },
      gateway: { listenIp: '::', listenPort: 8443, originScheme: 'http' },
      notifications: { enabled: false, channels: [] },
    };
    env.getElement('app-group-filter').value = '工具';
    apps.renderApps();
    const html = env.getElement('app-cards').innerHTML;
    assert.ok(html.includes('工具应用'), '选择“工具”应命中 group 为 " 工具 " 的应用');
    assert.equal(html.includes('影音应用'), false, '不应展示其他分组应用');
    const optionHtml = env.getElement('app-group-filter').innerHTML;
    assert.ok(optionHtml.includes('value="工具"'), '分组下拉选项应 trim');
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

// [42] 诊断修复完成后不得把 A 应用诊断结果写入已切换到 B 的抽屉；过期响应丢弃
test('[42] apps.js：诊断结果仅回填到当前抽屉应用并丢弃过期响应', async () => {
  const env = installDom();
  const dir = copyJs('apps-diagnose');
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => jsonResponse(200, { ok: true, summary: { lucky: {} }, items: [] });
    const apps = await import(pathToFileURL(path.join(dir, 'apps.js')).href);
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const apiNs = await import(pathToFileURL(path.join(dir, 'api.js')).href);
    const { api } = apiNs;
    const originals = {};
    const patch = (obj, name, fn) => {
      originals[name] = obj[name];
      obj[name] = fn;
    };
    try {
      stateNs.state.config = {
        apps: [
          { id: 'app-a', name: 'A', prefix: 'appa', target: 'http://192.168.1.10:8080', luckyEnabled: true, esaEnabled: true, status: 'live' },
          { id: 'app-b', name: 'B', prefix: 'appb', target: 'http://192.168.1.11:8080', luckyEnabled: true, esaEnabled: true, status: 'live' },
        ],
        lucky: {},
        esa: { rootDomain: 'example.test' },
        gateway: { listenIp: '::', listenPort: 8443, originScheme: 'http' },
      };
      patch(api, 'appHistory', async () => ({ window: '24h', samples: 0, uptime: null, failures: [] }));
      patch(api, 'fetchSummary', async () => ({ summary: { lucky: {} } }));
      patch(api, 'fetchEsaCnameDiagnostics', async () => ({ items: [] }));

      // 1) A 抽屉发起诊断，等待期间切到 B，A 的响应不得写入抽屉
      const diagA = deferred();
      patch(api, 'diagnoseApp', async () => diagA.promise);
      apps.openAppDetailModal('app-a');
      const pA = apps.runAppDiagnose('app-a');
      apps.openAppDetailModal('app-b');
      diagA.resolve({
        ok: true,
        appId: 'app-a',
        ready: false,
        steps: [{ key: 'lucky', label: 'A 步骤', status: 'fail', detail: 'A 详情', fixable: true, fixAction: 'deploy' }],
      });
      await pA;
      await flush();
      const box = env.getElement('drawer-diagnose-result');
      assert.equal(box.innerHTML.includes('A 步骤'), false, '切换到 B 后不得渲染 A 的诊断步骤');
      assert.equal(box.innerHTML.includes('data-app-id="app-a"'), false, '不得把 A 的修复按钮写入 B 抽屉');

      // 2) 同一应用并发诊断：后发先至时，先发的过期响应不得覆盖
      apps.openAppDetailModal('app-a');
      const first = deferred();
      const second = deferred();
      let call = 0;
      patch(api, 'diagnoseApp', async () => {
        call += 1;
        return call === 1 ? first.promise : second.promise;
      });
      const p1 = apps.runAppDiagnose('app-a');
      const p2 = apps.runAppDiagnose('app-a');
      second.resolve({
        ok: true,
        appId: 'app-a',
        ready: true,
        steps: [{ key: 'creds', label: '第二次结果', status: 'ok', detail: 'ok', fixable: false }],
      });
      await p2;
      first.resolve({
        ok: true,
        appId: 'app-a',
        ready: false,
        steps: [{ key: 'lucky', label: '第一次结果', status: 'fail', detail: '旧', fixable: false }],
      });
      await p1;
      await flush();
      assert.ok(box.innerHTML.includes('第二次结果'), '应保留最新诊断结果');
      assert.equal(box.innerHTML.includes('第一次结果'), false, '过期诊断响应不得覆盖最新结果');
    } finally {
      for (const [name, fn] of Object.entries(originals)) {
        if (fn !== undefined) api[name] = fn;
      }
    }
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

// [43] history.js 与 index.html 覆盖后端全部 oplog action
test('[43] history/index.html：后端全部 oplog action 均有中文标签与筛选项', async () => {
  const files = [
    ...fs.readdirSync(path.join(ROOT, 'lib')).filter((f) => f.endsWith('.js')).map((f) => path.join(ROOT, 'lib', f)),
    ...fs.readdirSync(path.join(ROOT, 'routes')).filter((f) => f.endsWith('.js')).map((f) => path.join(ROOT, 'routes', f)),
  ];
  const actions = new Set(['deploy']);
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    const re = /appendOperation\(\{[\s\S]{0,260}?\baction:\s*'([a-z_]+)'/g;
    let match;
    while ((match = re.exec(src))) actions.add(match[1]);
  }
  for (const required of [
    'app_import',
    'app_batch_patch',
    'app_batch_delete',
    'template_save',
    'template_delete',
    'token_create',
    'token_revoke',
    'auto_heal',
  ]) {
    assert.ok(actions.has(required), `后端应包含 action ${required}`);
  }
  const dir = copyJs('history');
  const env = installDom({ autoCreate: false });
  try {
    const historyNs = await import(pathToFileURL(path.join(dir, 'history.js')).href);
    const labels = historyNs.ACTION_LABELS;
    for (const action of actions) {
      assert.ok(labels[action] && String(labels[action]).trim().length > 0, `ACTION_LABELS 缺少 ${action}`);
      assert.notEqual(labels[action], action, `${action} 应有中文标签`);
    }
    const html = readPublic('index.html');
    const selectMatch = html.match(/<select id="op-history-action"[\s\S]*?<\/select>/);
    assert.ok(selectMatch, '应存在 #op-history-action 筛选下拉');
    const optionValues = new Set([...selectMatch[0].matchAll(/<option value="([^"]+)"/g)].map((m) => m[1]));
    for (const action of actions) {
      assert.ok(optionValues.has(action), `#op-history-action 缺少筛选项 ${action}`);
    }
  } finally {
    env.restore();
  }
});

// [44] maintenance.js 快照恢复：部分失败与 500 已恢复但同步失败不掩盖
test('[44] maintenance.js：快照恢复部分失败/500 提示失败并加载恢复后配置', async () => {
  const env = installDom();
  const dir = copyJs('maintenance');
  const realFetch = globalThis.fetch;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const delays = [];
  const restoredEvents = [];
  try {
    globalThis.setTimeout = (fn, ms) => {
      delays.push(ms);
      return 0;
    };
    globalThis.clearTimeout = () => {};
    env.document.addEventListener('config-restored', (event) => restoredEvents.push(event.detail));
    globalThis.fetch = async () => jsonResponse(200, { ok: true });
    const maintenance = await import(pathToFileURL(path.join(dir, 'maintenance.js')).href);
    const apiNs = await import(pathToFileURL(path.join(dir, 'api.js')).href);
    const { api } = apiNs;
    const originalRestore = api.restoreSnapshot;
    // 为差异预览模态提供交互驱动（F1：restoreSnapshot 先加载 diff，再弹共享差异模态）
    const confirmChecked = async (checked) => {
      for (let i = 0; i < 200; i += 1) {
        if (
          typeof env.ensure('diff-modal-ok').onclick === 'function' &&
          env.created.some((el) => el.type === 'checkbox')
        ) {
          break;
        }
        await new Promise((resolve) => setImmediate(resolve));
      }
      const checkboxes = env.created.filter((el) => el.type === 'checkbox');
      const checkbox = checkboxes[checkboxes.length - 1];
      assert.ok(checkbox, '应创建重新同步 checkbox');
      assert.equal(typeof env.ensure('diff-modal-ok').onclick, 'function', '应打开差异预览模态');
      checkbox.checked = checked;
      env.ensure('diff-modal-ok').onclick();
    };
    const bannerText = () => env.getElement('deploy-result').textContent;
    const logText = () => env.getElement('logs').children.map((c) => c.textContent).join('\n');
    try {
      // 1) 200 partial：勾选重新同步但部分应用失败
      api.restoreSnapshot = async () => ({
        ok: true,
        redeploy: true,
        config: { esa: { rootDomain: 'snap200.top' }, apps: [] },
        deployed: {
          items: [
            { appId: 'app-a', status: 'ok' },
            { appId: 'app-b', status: 'failed', error: 'ESA 失败' },
          ],
          logs: [],
        },
        message: '已恢复快照 snapshot-x.json；已重新同步到 Lucky/ESA',
      });
      const p1 = maintenance.restoreSnapshot('snapshot-x.json');
      await confirmChecked(true);
      await p1;
      await flush();
      assert.match(bannerText(), /部分失败|重新同步失败|异常/, 'partial 不得只展示成功横幅');
      assert.match(logText(), /app-b/, '应记录失败应用');
      assert.match(logText(), /ESA 失败/, '应记录失败原因');
      assert.equal(restoredEvents.length, 1, 'partial 应派发 config-restored');
      assert.equal(restoredEvents[0].config.esa.rootDomain, 'snap200.top');
      assert.equal(env.reloads, 0, 'partial 不应自动刷新掩盖失败');
      assert.equal(delays.includes(1500), false, 'partial 不应安排自动 reload');

      // 2) 500：本地已恢复但重新同步失败（无 restored 字段，仅 config/requiresSync/logs）
      api.restoreSnapshot = async () => {
        const error = new Error('重新同步失败：app-b');
        error.status = 500;
        error.data = {
          ok: false,
          error: '重新同步失败：app-b',
          backup: 'snapshot-bak.json',
          requiresSync: true,
          config: { esa: { rootDomain: 'snap500.top' }, apps: [] },
          logs: [{ step: '重新同步', status: 'error', detail: 'boom500' }],
        };
        throw error;
      };
      const p2 = maintenance.restoreSnapshot('snapshot-x.json');
      await confirmChecked(true);
      await p2;
      await flush();
      assert.match(bannerText(), /本地已恢复/, '500 应明确提示本地已恢复');
      assert.match(bannerText(), /重新同步失败/, '500 应明确提示重新同步失败');
      assert.equal(restoredEvents.length, 2, '500 应派发 config-restored');
      assert.equal(restoredEvents[1].config.esa.rootDomain, 'snap500.top');
      assert.match(logText(), /boom500|重新同步失败/, '应记录失败日志');
      assert.equal(env.reloads, 0, '500 失败场景不应自动刷新');
      assert.equal(delays.includes(1500), false, '500 不应安排自动 reload');
    } finally {
      api.restoreSnapshot = originalRestore;
    }
  } finally {
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    env.restore();
  }
});

// [45] 导入配置后通过 setConfig 刷新预设/模板并清除未保存标记
test('[45] main.js：导入配置后通过 setConfig 刷新预设缓存并重置未保存标记', () => {
  const src = readPublic('js/main.js');
  const importRegion = sliceBetween(src, 'async function importConfigFromFile(', 'function navigate(');
  assert.match(importRegion, /setConfig\(\s*data\.config\s*\)/, '导入配置后应调用 setConfig 触发 config-changed');
  assert.doesNotMatch(importRegion, /state\.config\s*=\s*data\.config/, '不应直接覆盖 state.config 绕过 config-changed');
  assert.match(
    src,
    /import\s*\{[^}]*\bsetConfig\b[^}]*\}\s*from\s*['"]\.\/state\.js['"]/,
    'main.js 应从 state.js 引入 setConfig',
  );
  assert.match(src, /addEventListener\(\s*['"]config-changed['"]\s*,\s*loadPresets\s*\)/, 'config-changed 应刷新预设缓存');
  assert.match(src, /addEventListener\(\s*['"]config-restored['"]/, 'main.js 应监听 config-restored 更新恢复后的配置');
});
