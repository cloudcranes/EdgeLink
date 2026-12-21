// P1 前端 main.js 回归：DOM XSS、批量修复按钮永久禁用、单条重试文案覆盖、内联开关回滚、新口令写入会话。
// 1) 复制 public/js 到临时目录并动态 import，验证模块语法与导入有效；
// 2) 对 main.js 做稳健的源码不变量断言（不依赖精确行号）。
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const JS_DIR = path.join(__dirname, '..', 'public', 'js');
const MAIN_PATH = path.join(JS_DIR, 'main.js');
const MAIN_SRC = fs.readFileSync(MAIN_PATH, 'utf8');

const tmpRoots = [];

after(() => {
  for (const dir of tmpRoots) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 从 startIndex 之后的第一个 '{' 开始做花括号配对，返回块内容与起止位置
function extractBraceBlock(source, startIndex) {
  const open = source.indexOf('{', startIndex);
  assert.notEqual(open, -1, '未找到代码块起始花括号');
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return { block: source.slice(open + 1, i), start: open, end: i };
      }
    }
  }
  assert.fail('代码块花括号未闭合');
}

// 截取两个标记之间的源码片段（用于隔离单个事件处理器 / 函数）
function sliceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `未找到起始标记：${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `未找到结束标记：${endMarker}`);
  return source.slice(start, end);
}

test('main.js 可在最小 DOM stub 下作为 ES 模块加载', async () => {
  const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-main-esm-'));
  tmpRoots.push(copyDir);
  fs.cpSync(JS_DIR, copyDir, { recursive: true });
  fs.writeFileSync(path.join(copyDir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');

  const docListeners = [];
  const memoryStorage = () => {
    const map = new Map();
    return {
      getItem: (key) => (map.has(key) ? map.get(key) : null),
      setItem: (key, value) => {
        map.set(key, String(value));
      },
      removeItem: (key) => {
        map.delete(key);
      },
      clear: () => map.clear(),
    };
  };
  const locationStub = { hash: '', href: 'http://localhost/', pathname: '/', origin: 'http://localhost' };
  const documentStub = {
    readyState: 'loading',
    hidden: false,
    documentElement: { setAttribute() {}, dataset: {} },
    body: { appendChild() {}, removeChild() {} },
    addEventListener(type, fn) {
      docListeners.push({ type, fn });
    },
    removeEventListener() {},
    getElementById() {
      return null;
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    createElement() {
      return {
        style: {},
        dataset: {},
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        addEventListener() {},
        appendChild() {},
        remove() {},
        setAttribute() {},
        removeAttribute() {},
        click() {},
        select() {},
        focus() {},
      };
    },
    createTextNode(text) {
      return { textContent: text };
    },
    execCommand() {
      return false;
    },
  };
  const windowStub = {
    lucide: undefined,
    document: documentStub,
    location: locationStub,
    isSecureContext: true,
    addEventListener() {},
    removeEventListener() {},
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    scrollTo() {},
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
  stubGlobal('sessionStorage', memoryStorage());
  stubGlobal('localStorage', memoryStorage());
  stubGlobal('location', locationStub);
  stubGlobal('navigator', { clipboard: { writeText: async () => {} } });
  stubGlobal('requestAnimationFrame', () => 0);
  stubGlobal('cancelAnimationFrame', () => {});

  let namespace = null;
  let loadError = null;
  try {
    namespace = await import(pathToFileURL(path.join(copyDir, 'main.js')).href);
  } catch (error) {
    loadError = error;
  } finally {
    for (const restore of restorers.reverse()) restore();
  }
  if (loadError) throw loadError;

  assert.ok(namespace && typeof namespace === 'object');
  assert.ok(
    docListeners.some((l) => l.type === 'DOMContentLoaded'),
    'document.readyState 为 loading 时应注册 DOMContentLoaded',
  );
  assert.equal(typeof windowStub.__perfSetRange, 'function');
});

test('进度与重试文案对 current/domain 使用 escapeHtml（security-4/frontend-9）', () => {
  assert.match(
    MAIN_SRC,
    /import\s*\{[^}]*\bescapeHtml\b[^}]*\}\s*from\s*['"]\.\/ui\.js['"]/,
    '应从 ui.js 引入 escapeHtml',
  );

  const setProgressMatch = MAIN_SRC.match(/const\s+setProgress\s*=\s*\([^)]*\)\s*=>\s*\{[\s\S]*?\r?\n\s*\};/);
  assert.ok(setProgressMatch, '应能找到 setProgress 定义');
  assert.match(setProgressMatch[0], /escapeHtml\(\s*current\s*\)/, 'setProgress 应对 current 做 escapeHtml');
  assert.doesNotMatch(setProgressMatch[0], /\$\{\s*current\s*\}/, 'setProgress 不应直接插值未转义的 current');

  const retryBanner = MAIN_SRC.match(/btn\.innerHTML\s*=\s*`[^`]*重试[^`]*`/);
  assert.ok(retryBanner, '应能找到单条重试按钮文案');
  assert.match(retryBanner[0], /escapeHtml\(\s*domain\s*\)/, '重试文案应对 domain 做 escapeHtml');
  assert.doesNotMatch(retryBanner[0], /\$\{\s*domain\s*\}/, '重试文案不应直接插值未转义的 domain');
});

test('fix-cname 分支 finally 恢复按钮可用且不覆盖 refreshSummary 文案（frontend-3）', () => {
  const region = sliceBetween(
    MAIN_SRC,
    "getElementById('pending-banner-action')",
    "getElementById('pending-failed-list')",
  );
  assert.doesNotMatch(region, /originalHtml/, 'fix-cname 分支不应保留未使用的 originalHtml');

  const finallyIndex = region.search(/\bfinally\b/);
  assert.notEqual(finallyIndex, -1, 'fix-cname 分支应有 finally');
  const { block } = extractBraceBlock(region, finallyIndex);
  assert.match(block, /await\s+refreshSummary\(\)/, 'finally 应先刷新摘要');
  assert.doesNotMatch(block, /btn\.innerHTML\s*=/, 'finally 不应覆盖 refreshSummary 生成的文案');
  const refreshIdx = block.indexOf('refreshSummary');
  const enableIdx = block.search(/btn\.disabled\s*=\s*false\b/);
  assert.ok(enableIdx >= 0, 'finally 应恢复 btn.disabled = false');
  assert.ok(refreshIdx >= 0 && refreshIdx < enableIdx, '应先 await refreshSummary() 再恢复按钮可用');
});

test('单条重试 finally 不恢复 originalHtml，只刷新摘要并恢复按钮（frontend-3）', () => {
  const region = sliceBetween(
    MAIN_SRC,
    "getElementById('pending-failed-list')",
    "querySelectorAll('.perf-range-btn')",
  );
  assert.doesNotMatch(MAIN_SRC, /originalHtml/, 'main.js 不应再保留 originalHtml 快照');

  const finallyIndex = region.search(/\bfinally\b/);
  assert.notEqual(finallyIndex, -1, '单条重试应有 finally');
  const { block } = extractBraceBlock(region, finallyIndex);
  assert.match(block, /await\s+refreshSummary\(\)/);
  assert.match(block, /\bbtn\.disabled\s*=\s*false\b/);
  assert.match(block, /createIcons\(\)/);
  assert.doesNotMatch(block, /btn\.innerHTML\s*=/, 'finally 不应再用 originalHtml 覆盖新文案');
  assert.doesNotMatch(block, /originalHtml/);
});

test('内联开关失败时回滚状态并给出可见错误提示（frontend-4）', () => {
  const region = sliceBetween(MAIN_SRC, 'input[data-app-toggle]', "getElementById('drawer-foot')");

  assert.match(region, /if\s*\(\s*previous\s*===\s*input\.checked\s*\)\s*return\s*;/);

  const tryIndex = region.search(/\btry\b/);
  const catchIndex = region.search(/\bcatch\b/);
  assert.ok(tryIndex >= 0 && catchIndex > tryIndex, '应有 try/catch');
  const tryBody = region.slice(tryIndex, catchIndex);
  assert.match(tryBody, /api\.toggleLuckyProxy\(/);
  assert.match(tryBody, /await\s+saveConfig\(false\)/);
  const luckyPos = tryBody.search(/api\.toggleLuckyProxy\(/);
  const savePos = tryBody.search(/saveConfig\(false\)/);
  assert.ok(luckyPos >= 0 && savePos > luckyPos, '应先同步 Lucky 再保存配置');

  const catchInfo = extractBraceBlock(region, catchIndex);
  const catchBlock = catchInfo.block;
  assert.match(catchBlock, /app\[field\]\s*=\s*previous/, '失败应恢复 app[field]');
  assert.match(catchBlock, /input\.checked\s*=\s*previous/, '失败应恢复 input.checked');
  assert.match(catchBlock, /showToast\([^)]*['"]err['"]\)/, '失败应通过 showToast 给出可见错误提示');
  const restoreAppPos = catchBlock.search(/app\[field\]\s*=\s*previous/);
  const rollbackSaveMatch = catchBlock.match(/await\s+saveConfig\(false\)/);
  assert.ok(rollbackSaveMatch, '已保存过时应回滚磁盘配置');
  assert.ok(
    restoreAppPos >= 0 && restoreAppPos < catchBlock.search(/saveConfig\(false\)/),
    '应先恢复内存状态再回滚落盘',
  );
  assert.match(catchBlock, /toggleLuckyProxy\([\s\S]*?previous/, '已切换过 Lucky 时应回滚 Lucky 开关');

  const finallyIndex = region.search(/\bfinally\b/);
  assert.ok(finallyIndex > catchInfo.end, 'finally 应在 catch 之后');
  const finallyBlock = extractBraceBlock(region, finallyIndex).block;
  assert.match(finallyBlock, /renderApps\(\)/, 'finally 应统一调用 renderApps()');
  assert.equal((region.match(/renderApps\(\)/g) || []).length, 1, 'renderApps() 只应在 finally 中调用一次');
});

test('regenerateToken/clearPanelToken 将口令同步写入会话并持久展示新口令（frontend-7）', () => {
  assert.match(
    MAIN_SRC,
    /import\s*\{[^}]*\bsetToken\b[^}]*\}\s*from\s*['"]\.\/api\.js['"]/,
    '应从 api.js 引入 setToken',
  );

  const regenRegion = sliceBetween(MAIN_SRC, 'async function regenerateToken()', 'async function clearPanelToken()');
  assert.match(regenRegion, /setToken\(\s*data\.token\s*\)/, '生成新口令后应写入当前会话');
  assert.match(regenRegion, /state\.config\?\.panel/, '应检查 state.config.panel 是否存在');
  assert.match(regenRegion, /state\.config\.panel\.token\s*=\s*data\.token/, '应同步更新内存中的 panel.token');
  assert.match(regenRegion, /已写入当前会话/);
  assert.match(regenRegion, /刷新页面后需重新输入/);

  const bannerCall = regenRegion.match(/showBanner\([\s\S]*?新口令[\s\S]*?\)\s*;/);
  assert.ok(bannerCall, '应展示新口令横幅');
  assert.match(bannerCall[0], /['"]ok['"]\s*,\s*\{[^}]*persistent\s*:\s*true/, '新口令横幅应 persistent 不自动消失');
  assert.match(bannerCall[0], /copy\s*:\s*data\.token/, '新口令横幅应提供复制按钮');

  const setTokenPos = regenRegion.search(/setToken\(\s*data\.token\s*\)/);
  const statusPos = regenRegion.search(/refreshPanelTokenStatus\(\)/);
  assert.ok(setTokenPos >= 0 && statusPos > setTokenPos, '写入会话后再刷新口令状态');

  const clearRegion = sliceBetween(MAIN_SRC, 'async function clearPanelToken()', 'function refreshPanelTokenStatus()');
  assert.match(clearRegion, /setToken\(\s*''\s*\)/, '关闭口令后应清空当前会话 token');
  assert.match(clearRegion, /state\.config\.panel\.token\s*=\s*''/, '关闭口令后应清空内存中的 panel.token');
  assert.match(clearRegion, /showBanner\(\s*['"]已关闭访问口令['"]\s*,\s*['"]ok['"]\s*\)/);
});
