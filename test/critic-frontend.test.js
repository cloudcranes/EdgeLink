// 补漏项（critic）前端行为回归：
// 1) existing.js openExistingLuckyModal：导入按钮条件取反——手动规则（managed=false）可导入，
//    面板托管规则（managed=true）禁用并改标；
// 2) summary.js refreshSummary：Lucky 指标由 /api/summary 的 lucky:{ok,error} 驱动（OK/异常/—），
//    CDN 指标显示 ESA 加速域名数量而非“可达”。
// 离线：复制 public/js 到临时目录按 ESM 加载，最小 DOM stub，不触网。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const JS_DIR = path.join(__dirname, '..', 'public', 'js');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-critic-fe-'));
const jsDstDir = path.join(tmpDir, 'js');

let existing;
let summary;
let stateNs;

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
      String(v).split(/\s+/).filter(Boolean).forEach((n) => set.add(n));
    },
    toString: () => Array.from(set).join(' '),
  };
}

function createElementStub(id) {
  const classList = makeClassList();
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
    offsetHeight: 0,
    offsetWidth: 0,
    parentElement: { classList: makeClassList() },
    classList,
    addEventListener() {},
    removeEventListener() {},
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

let domEnv = null;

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
    createElement: (tag) => createElementStub(tag),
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
  const windowStub = {
    lucide: { createIcons() {} },
    document: documentStub,
    location: { hash: '', href: 'http://localhost/', pathname: '/', origin: 'http://localhost' },
    isSecureContext: true,
    addEventListener() {},
    removeEventListener() {},
    setTimeout: () => 0,
    clearTimeout() {},
    open() {},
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
  stubGlobal('location', windowStub.location);
  stubGlobal('navigator', { clipboard: { writeText: async () => {} } });
  stubGlobal('requestAnimationFrame', (fn) => {
    if (typeof fn === 'function') fn();
    return 0;
  });
  stubGlobal('cancelAnimationFrame', () => {});
  return {
    document: documentStub,
    getElement,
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

function importButtonHtml(html, key) {
  // 取出指定 data-key 的导入按钮（含内部标签）
  const re = new RegExp(`<button[^>]*data-existing-detail-action="import"[^>]*data-key="${key}"[^>]*>[\\s\\S]*?</button>`);
  const m = String(html).match(re);
  assert.ok(m, `未找到 data-key="${key}" 的导入按钮：${html}`);
  return m[0];
}

function openTag(buttonHtml) {
  return buttonHtml.slice(0, buttonHtml.indexOf('>') + 1);
}

before(async () => {
  domEnv = installDomStubs();
  fs.cpSync(JS_DIR, jsDstDir, { recursive: true });
  fs.writeFileSync(path.join(jsDstDir, 'package.json'), JSON.stringify({ type: 'module' }));
  const load = (name) => import(pathToFileURL(path.join(jsDstDir, name)).href);
  existing = await load('existing.js');
  summary = await load('summary.js');
  stateNs = await load('state.js');
});

after(() => {
  if (domEnv) domEnv.restore();
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // 清理临时目录失败不影响测试结果
  }
});

function installRulesFetch(rules) {
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/api/lucky/rules')) {
      return jsonResponse(200, { ok: true, rules });
    }
    if (u.includes('/api/esa/rules')) {
      return jsonResponse(200, { ok: true, rules: [], domains: [] });
    }
    return jsonResponse(200, { ok: true });
  };
}

test('existing.js openExistingLuckyModal：手动规则（managed=false）导入按钮可用，托管规则（managed=true）禁用并改标', async () => {
  const rules = [
    {
      key: 'manual-key',
      managed: false,
      name: '手动反代',
      domains: ['manual.nas.alanmaster.top'],
      locations: ['http://192.168.1.50:8080'],
      enabled: true,
      ruleKey: 'rk-manual',
      listenPort: 8443,
    },
    {
      key: 'auto-key',
      managed: true,
      name: '面板应用',
      domains: ['auto.nas.alanmaster.top'],
      locations: ['http://192.168.1.51:8080'],
      enabled: true,
      ruleKey: 'rk-auto',
      listenPort: 8443,
    },
  ];
  installRulesFetch(rules);
  await existing.loadExistingRules();

  existing.openExistingLuckyModal('manual-key');
  const manualBtn = importButtonHtml(domEnv.getElement('drawer-foot').innerHTML, 'manual-key');
  assert.doesNotMatch(openTag(manualBtn), /\bdisabled\b/, '手动规则应可点击导入（不得 disabled）');
  assert.match(manualBtn, /导入为面板应用/);
  assert.doesNotMatch(manualBtn, /手动规则不支持导入/, '手动规则不应再提示不支持导入');

  existing.openExistingLuckyModal('auto-key');
  const managedBtn = importButtonHtml(domEnv.getElement('drawer-foot').innerHTML, 'auto-key');
  assert.match(openTag(managedBtn), /\bdisabled\b/, '面板托管的规则不应允许重复导入（应 disabled）');
  assert.match(managedBtn, /已由面板管理/);
  assert.doesNotMatch(managedBtn, /导入为面板应用/);
});

function setupSummaryFetch(summaryPayload) {
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/api/summary')) {
      return jsonResponse(200, { ok: true, summary: summaryPayload });
    }
    if (u.includes('/api/diagnostics/esa-cname')) {
      return jsonResponse(200, { ok: true, items: [] });
    }
    return jsonResponse(200, { ok: true });
  };
}

test('summary.js refreshSummary：Lucky 指标按 s.lucky.ok/error 显示 OK/异常/—，并清理旧 title', async () => {
  stateNs.state.config = { esa: { rootDomain: 'alanmaster.top' }, apps: [] };
  const luckyEl = domEnv.getElement('health-metric-lucky');
  const cdnEl = domEnv.getElement('health-metric-cdn');

  // 异常：error 文案进 title
  setupSummaryFetch({
    esaPanelDomains: 3,
    lucky: { ok: false, error: 'Lucky Token 无效或已失效' },
    esaCdnCertificate: false,
    luckyNasSsl: false,
    luckyDdnsNasTask: false,
  });
  await summary.refreshSummary();
  assert.equal(luckyEl.textContent, '异常');
  assert.equal(luckyEl.classList.contains('danger'), true);
  assert.match(luckyEl.title, /Lucky Token 无效或已失效/);
  assert.equal(cdnEl.textContent, '3 个');
  assert.equal(cdnEl.classList.contains('ok'), true);

  // 正常：OK，旧 title 必须清空
  setupSummaryFetch({
    esaPanelDomains: 3,
    lucky: { ok: true, error: '' },
    esaCdnCertificate: true,
    luckyNasSsl: true,
    luckyDdnsNasTask: true,
  });
  await summary.refreshSummary();
  assert.equal(luckyEl.textContent, 'OK');
  assert.equal(luckyEl.classList.contains('ok'), true);
  assert.equal(luckyEl.classList.contains('danger'), false);
  assert.doesNotMatch(luckyEl.title, /Lucky Token 无效或已失效/, '恢复 OK 后不应残留上次的错误 title');

  // 未配置/旧后端未返回 lucky 字段：— muted
  setupSummaryFetch({ esaPanelDomains: 0, esaCdnCertificate: false, luckyNasSsl: false, luckyDdnsNasTask: false });
  await summary.refreshSummary();
  assert.equal(luckyEl.textContent, '—');
  assert.equal(luckyEl.classList.contains('muted'), true);
  assert.equal(cdnEl.textContent, '—');
});
