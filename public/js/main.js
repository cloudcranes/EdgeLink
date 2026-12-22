import { api, getToken, setToken } from './api.js';
import { normalizeDiff, showDiffModal } from './diff-ui.js';
import { addOrUpdateApp, applyBatchPatch, applyPreset, batchDeleteSelected, batchDeploySelected, batchExportSelected, batchRecheckSelected, clearHiddenSelectedApps, closeAppDetailModal, closeDrawer, closeImportModal, closeQrModal, confirmImportApp, deleteApp, deployApps, editApp, exportAppFile, findPreset, handleDiagnoseAction, initAppCardKeyboard, initTemplatesModal, loadAppHistory, loadPresets, openAppDetailModal, openDrawer, openImportModal, recheckApp, refreshImportPreview, renderApps, runAppDiagnose, runAppHealth, saveTemplateFromForm, setAppSelected, setVisibleAppsSelection, showQrModal, syncBatchPatchValueOptions, toggleGroupCollapsed } from './apps.js';
import { exportPerfCsv, renderPerfLineChart } from './charts.js';
import { initCertsUI, openCertsModal, refreshCertsStatus } from './certs-ui.js';
import { initCommandPalette } from './command-palette.js';
import { applyAppStatuses, fillFormFromConfig, formMatchesConfig, gatherConfig, loadConfig, renderSiteSelect, saveConfig, setConfig, state } from './state.js';
import { refreshStatus } from './status.js';
import { appendLog, clearLogs, confirmDialog, copyText, escapeHtml, openDomain, refreshIcons, setSaveState, showBanner, showToast } from './ui.js';
import { importLuckyRule, enableAllEsa, editEsaRecord, deleteEsaRecord, loadExistingRules, renderExistingRules, requestEnableEsaForRule } from './existing.js';
import { refreshQuickStart } from './quickstart.js';
import { refreshSummary } from './summary.js';
import { bindDdnsDeleteHandler, refreshDdns } from './ddns.js';
import { closeEsaEnableModal, closeExistingEsaModal, closeExistingLuckyModal, openExistingEsaModal, openExistingLuckyModal } from './existing.js';
import { bindMaintenance, fixAudit, refreshSnapshots, runAudit, runPortPrecheck } from './maintenance.js';
import { initAlertSettingsUI, initAuditUI, initBasicAuth, refreshAuditFailures, renderBasicAuth } from './settings.js';
import { initNotifyUI, refreshNotifyHistory } from './notify-ui.js';
import { initSchedulerUI } from './scheduler-ui.js';
import { initTokensUI } from './tokens-ui.js';
import { initBackupUI, refreshAutoBackup } from './backup-ui.js';
import { initAlertsUI, refreshAlerts } from './alerts.js';
import { exportHistoryFile, loadMoreHistory, refreshHistory, syncHistoryAppOptions } from './history.js';

// 与 server.js 中 PROXY_KEY_PREFIX + managedProxyKey 对齐：lucky-esa-<appId>
const PROXY_KEY_PREFIX = 'lucky-esa-';
const managedProxyKey = (id) => `${PROXY_KEY_PREFIX}${id}`;

let dirty = false;

const THEME_KEY = 'lucky-esa-theme';
const VALID_THEMES = ['neon', 'aurora', 'brutal-sun', 'brutal-ocean', 'brutal-berry', 'terminal'];

function applyTheme(theme) {
  if (!VALID_THEMES.includes(theme)) theme = 'brutal-sun';
  document.documentElement.setAttribute('data-theme', theme);
  const icon = document.querySelector('#theme-toggle i, #theme-toggle svg[data-lucide]');
  if (icon) {
    // 用调色板标识多主题切换入口（refreshIcons 后原 <i> 已被替换为 <svg>，需重新查询）
    icon.setAttribute('data-lucide', 'palette');
    window.lucide?.createIcons();
  }
  document.querySelectorAll('.theme-option').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.theme === theme);
    if (btn.dataset.theme === theme) btn.setAttribute('aria-checked', 'true');
    else btn.removeAttribute('aria-checked');
  });
}

// 应用主题并持久化到本地与服务端（主题菜单与命令面板共用）
async function persistTheme(theme) {
  if (!VALID_THEMES.includes(theme)) return;
  applyTheme(theme);
  const menu = document.getElementById('theme-menu');
  if (menu) menu.classList.remove('open');
  const toggle = document.getElementById('theme-toggle');
  if (toggle) toggle.setAttribute('aria-expanded', 'false');
  localStorage.setItem(THEME_KEY, theme);
  try {
    await api.patchPanelTheme(theme);
  } catch (error) {
    appendLog('主题切换', 'error', `持久化失败：${error.message}`);
  }
}

function initTheme() {
  // 优先 localStorage（瞬时加载），随后由 loadConfig 用服务端值覆盖
  const saved = localStorage.getItem(THEME_KEY);
  if (saved && VALID_THEMES.includes(saved)) {
    applyTheme(saved);
  }
  const toggle = document.getElementById('theme-toggle');
  const menu = document.getElementById('theme-menu');
  if (toggle && menu) {
    toggle.addEventListener('click', (event) => {
      event.stopPropagation();
      const open = menu.classList.toggle('open');
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    menu.querySelectorAll('.theme-option').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const theme = btn.dataset.theme;
        if (!VALID_THEMES.includes(theme)) return;
        await persistTheme(theme);
      });
    });
    // 点击外部/ Esc 关闭
    document.addEventListener('click', (event) => {
      if (!menu.contains(event.target) && event.target !== toggle) {
        menu.classList.remove('open');
        toggle.setAttribute('aria-expanded', 'false');
      }
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && menu.classList.contains('open')) {
        menu.classList.remove('open');
        toggle.setAttribute('aria-expanded', 'false');
        toggle.focus();
      }
    });
  }
}

function markDirty() {
  if (!dirty) {
    dirty = true;
    setSaveState('未保存', false);
  }
}

function setConfigLoadErrorState(message) {
  const banner = document.getElementById('config-load-error');
  const text = document.getElementById('config-load-error-text');
  if (text) {
    text.textContent = `配置加载失败：${message || '无法读取服务端配置'}。为避免覆盖现有配置，保存、添加和部署已暂时禁用。`;
  }
  if (banner) banner.hidden = false;
  for (const id of ['save-config', 'add-app-submit', 'deploy-all']) {
    const el = document.getElementById(id);
    if (el) el.disabled = true;
  }
  const retry = document.getElementById('config-retry-load');
  if (retry) retry.disabled = false;
}

function clearConfigLoadErrorState() {
  const banner = document.getElementById('config-load-error');
  if (banner) banner.hidden = true;
  for (const id of ['save-config', 'add-app-submit', 'deploy-all']) {
    const el = document.getElementById(id);
    if (el) el.disabled = false;
  }
}

async function retryLoadConfig() {
  const btn = document.getElementById('config-retry-load');
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<i data-lucide="loader-circle"></i><span>加载中…</span>';
    refreshIcons();
  }
  try {
    await loadConfig();
    if (!state.configLoaded) {
      throw new Error('配置尚未加载');
    }
    clearConfigLoadErrorState();
    const serverTheme = state.config?.panel?.theme;
    if (serverTheme && VALID_THEMES.includes(serverTheme)) {
      applyTheme(serverTheme);
      localStorage.setItem(THEME_KEY, serverTheme);
    }
    renderBasicAuth(state.config);
    renderApps();
    refreshQuickStart();
    refreshSummary();
    refreshDdns();
    loadExistingRules();
    refreshStatus();
    refreshAlerts();
    refreshSnapshots();
    refreshPerf();
    appendLog('加载配置', 'ok', '配置已重新加载');
  } catch (error) {
    appendLog('加载配置', 'error', error.message);
    setConfigLoadErrorState(error.message);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = '<i data-lucide="refresh-cw"></i><span>重试加载</span>';
      refreshIcons();
    }
  }
}

let appSearchTimer = null;
function handleAppSearchInput() {
  if (appSearchTimer) window.clearTimeout(appSearchTimer);
  appSearchTimer = window.setTimeout(() => {
    appSearchTimer = null;
    renderApps();
  }, 200);
}

async function testLucky() {
  appendLog('Lucky 连接', 'ok', '正在验证');
  try {
    await api.testLucky(gatherConfig());
    appendLog('Lucky 连接', 'ok', '连接成功');
    showBanner('Lucky 连接成功', 'ok');
  } catch (error) {
    appendLog('Lucky 连接', 'error', error.message);
    showBanner(error.message, 'err');
  }
}

async function loadSites() {
  appendLog('ESA 站点', 'ok', '正在拉取站点列表');
  try {
    const data = await api.loadSites(gatherConfig());
    state.sites = data.sites || [];
    renderSiteSelect();
    appendLog('ESA 站点', 'ok', `找到 ${state.sites.length} 个站点`);
  } catch (error) {
    appendLog('ESA 站点', 'error', error.message);
    showBanner(error.message, 'err');
  }
}

async function regenerateToken() {
  if (!(await confirmDialog({ title: '生成新口令', message: '生成新口令？旧口令将立即失效，当前页面需用新口令重新访问。', okLabel: '生成' }))) {
    return;
  }
  try {
    const data = await api.regenerateToken();
    setToken(data.token);
    if (state.config?.panel) {
      state.config.panel.token = data.token;
    }
    showBanner('新口令：' + data.token + '（已写入当前会话，请立即复制保存；刷新页面后需重新输入）', 'ok', { persistent: true, copy: data.token });
    refreshPanelTokenStatus();
  } catch (error) {
    showBanner(error.message, 'err');
  }
}

// 统计仍生效的 API Token：未吊销、未过期且 hash/salt 完整（与 middleware/auth.js 判定一致）
export function countActiveApiTokens(panel) {
  const tokens = Array.isArray(panel?.tokens) ? panel.tokens : [];
  const now = Date.now();
  return tokens.filter((record) => {
    if (!record || typeof record !== 'object') return false;
    if (record.revokedAt) return false;
    if (record.expiresAt) {
      const expiresMs = Date.parse(record.expiresAt);
      if (Number.isFinite(expiresMs) && expiresMs < now) return false;
    }
    return (
      typeof record.hash === 'string' &&
      record.hash.length > 0 &&
      typeof record.salt === 'string' &&
      record.salt.length > 0
    );
  }).length;
}

// 面板实际鉴权状态：面板口令或有效 API Token 任一存在都会强制认证
export function panelAuthStatusText(panel) {
  if (panel?.token) return '已开启（口令）';
  if (countActiveApiTokens(panel) > 0) return '已开启（API Token 生效）';
  return '未开启';
}

async function clearPanelToken() {
  const activeTokens = countActiveApiTokens(state.config?.panel);
  const message =
    activeTokens > 0
      ? `关闭访问口令？关闭后仍有 ${activeTokens} 个 API Token 生效，当前会话将失效，需改用 admin 作用域 API Token 访问（或先吊销全部 Token）。`
      : '关闭访问口令？之后局域网任何人可访问面板。';
  if (!(await confirmDialog({ title: '关闭访问口令', message, okLabel: '关闭', danger: true }))) {
    return;
  }
  try {
    await api.clearToken();
    setToken('');
    if (state.config?.panel) {
      state.config.panel.token = '';
    }
    showBanner('已关闭访问口令', 'ok');
    refreshPanelTokenStatus();
  } catch (error) {
    showBanner(error.message, 'err');
  }
}

function refreshPanelTokenStatus() {
  const status = document.getElementById('panel-token-status');
  if (!status) {
    return;
  }
  status.value = panelAuthStatusText(state.config?.panel);
}

async function exportConfig() {
  appendLog('导出配置', 'ok', '正在导出…');
  try {
    const data = await api.exportConfig();
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `edgelink-config-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    appendLog('导出配置', 'ok', '配置已下载（含凭据，请妥善保存）');
    showBanner('配置已导出', 'ok');
  } catch (error) {
    appendLog('导出配置', 'error', error.message);
    showBanner(error.message, 'err');
  }
}

export async function importConfigFromFile(file) {
  if (!file) {
    return;
  }
  let parsed;
  try {
    const text = typeof file.text === 'function' ? await file.text() : '';
    parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('配置文件格式无效');
    }
  } catch (error) {
    appendLog('导入配置', 'error', error.message);
    showBanner(`导入失败：${error.message}`, 'err');
    return;
  }
  const fileName = file.name || '配置文件';
  appendLog('导入配置', 'ok', `正在预演导入 ${fileName}…`);
  // 先只读预演（dryRun）拿到差异，用共享差异模态预览；用户确认前不发正式导入请求
  let preview;
  try {
    preview = await api.importConfig(parsed, { dryRun: true });
  } catch (error) {
    appendLog('导入配置', 'error', error.message);
    showBanner(`导入失败：${error.message}`, 'err');
    return;
  }
  const diff = normalizeDiff(preview);
  const answer = await showDiffModal(diff, {
    title: '导入配置差异预览',
    message: '导入配置将覆盖当前所有设置与凭据；正式导入前会自动备份当前配置为快照。',
    okLabel: '确认导入',
    cancelLabel: '取消',
    danger: true,
    selectable: false,
  });
  if (!answer || !answer.confirmed) {
    appendLog('导入配置', 'ok', '已取消导入');
    return;
  }
  appendLog('导入配置', 'ok', `正在导入 ${fileName}…`);
  try {
    const data = await api.importConfig(parsed);
    const backup = typeof data?.backup === 'string' ? data.backup.trim() : '';
    let backupNote;
    if (backup) backupNote = `（当前配置已自动备份为 ${backup}）`;
    else if (data?.backupError) backupNote = `（自动备份失败：${data.backupError}）`;
    else backupNote = '（未生成自动备份）';
    showBanner(`配置已导入${backupNote}，页面刷新中…`, 'ok');
    appendLog('导入配置', 'ok', backup ? `配置已导入（自动备份：${backup}）` : '配置已导入');
    // 通过 setConfig 触发 config-changed：刷新应用、预设/模板缓存、口令状态并清除未保存标记
    setConfig(data.config);
    fillFormFromConfig(data.config);
    refreshSummary();
    setSaveState('已保存', true);
  } catch (error) {
    appendLog('导入配置', 'error', error.message);
    showBanner(`导入失败：${error.message}`, 'err');
  }
}

function navigate() {
  const route = (location.hash.replace(/^#\/?/, '') || 'overview').split('?')[0];
  const page = document.querySelector(`.page[data-page="${route}"]`);
  const target = page ? route : 'overview';
  document.querySelectorAll('.page').forEach((el) => {
    el.hidden = el.dataset.page !== target;
  });
  document.querySelectorAll('.nav-item').forEach((item) => {
    const active = item.dataset.route === target;
    item.classList.toggle('active', active);
    item.setAttribute('aria-current', active ? 'page' : 'false');
  });
  // 顶栏标题跟随路由（Lucky 风格顶栏）
  const titleMap = { overview: '概览', apps: '应用管理', settings: '设置', logs: '日志' };
  const titleEl = document.getElementById('topbar-title');
  if (titleEl) titleEl.textContent = titleMap[target] || 'EdgeLink';
  window.scrollTo({ top: 0 });
  if (target === 'logs') refreshHistory();
  if (target === 'overview') refreshAlerts();
  if (target === 'settings') {
    refreshNotifyHistory();
    refreshAuditFailures();
    refreshAutoBackup();
  }
}

// G6：命令面板动作事件分发（面板只派发，复用既有函数；不复制业务逻辑）
function handlePaletteCommand(event) {
  const detail = event && event.detail && typeof event.detail === 'object' ? event.detail : {};
  const command = detail.command === undefined || detail.command === null ? '' : String(detail.command);
  if (!command) return;
  if (command === 'navigate') {
    const page = ['overview', 'apps', 'settings', 'logs'].includes(String(detail.page || ''))
      ? String(detail.page)
      : '';
    if (!page) return;
    const nextHash = `#/${page}`;
    if (location.hash === nextHash) navigate();
    else location.hash = nextHash;
    return;
  }
  if (command === 'theme') {
    persistTheme(String(detail.theme || ''));
    return;
  }
  if (command === 'deploy-plan') {
    deployApps(detail.appId ? String(detail.appId) : null);
    return;
  }
  if (command === 'recheck-app') {
    if (detail.appId) recheckApp(String(detail.appId));
    return;
  }
  if (command === 'health-run') {
    runAppHealth();
    return;
  }
  if (command === 'refresh-alerts') {
    refreshAlerts();
    return;
  }
  if (command === 'open-certs') {
    openCertsModal();
    return;
  }
  if (command === 'refresh-certs') {
    // refreshCertsStatus 会一并打开证书模态并执行 POST 刷新 + GET 重渲染
    refreshCertsStatus();
    return;
  }
}

function closeAllRowMenus() {
  document.querySelectorAll('.row-menu-pop:not(.hidden)').forEach((pop) => {
    pop.classList.add('hidden');
  });
}

function bindEvents() {
  window.addEventListener('hashchange', navigate);
  // 告警中心事件解耦：告警模块只派发事件，不直接依赖 apps.js
  window.addEventListener('edgelink:open-app', (event) => {
    const appId = event && event.detail && event.detail.appId;
    if (!appId) return;
    openAppDetailModal(String(appId));
  });
  window.addEventListener('edgelink:diagnose-app', (event) => {
    const appId = event && event.detail && event.detail.appId;
    if (!appId) return;
    const id = String(appId);
    openAppDetailModal(id);
    Promise.resolve(runAppDiagnose(id)).catch(() => {});
  });
  window.addEventListener('edgelink:command', handlePaletteCommand);
  document.addEventListener('click', (event) => {
    if (!event.target.closest('.row-menu')) {
      closeAllRowMenus();
    }
  });
  document.getElementById('app-form').addEventListener('submit', addOrUpdateApp);
  // 应用模板 / 预设：选择预设仅预填模板字段；「另存为模板」保存当前表单
  document.getElementById('app-preset-select')?.addEventListener('change', (event) => {
    const preset = findPreset(event.target.value);
    if (preset) applyPreset(preset);
  });
  document.getElementById('app-save-template')?.addEventListener('click', () => {
    saveTemplateFromForm();
  });
  // 单应用导入弹窗：打开 / 选择文件 / 文本输入预览 / 确认导入 / 关闭
  document.getElementById('app-import-btn')?.addEventListener('click', openImportModal);
  document.getElementById('app-import-file')?.addEventListener('change', async (event) => {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    try {
      const text = typeof file.text === 'function' ? await file.text() : '';
      const textarea = document.getElementById('app-import-text');
      if (textarea) textarea.value = text;
      refreshImportPreview();
    } catch (error) {
      showToast(`读取文件失败：${error && error.message ? error.message : String(error)}`, 'err');
    }
    event.target.value = '';
  });
  document.getElementById('app-import-text')?.addEventListener('input', refreshImportPreview);
  document.getElementById('app-import-confirm')?.addEventListener('click', () => {
    confirmImportApp();
  });
  const appImportModal = document.getElementById('app-import-modal');
  if (appImportModal) {
    appImportModal.addEventListener('click', (event) => {
      if (event.target === appImportModal || event.target.closest('[data-close-app-import]')) {
        closeImportModal();
      }
    });
  }
  document.getElementById('save-config').addEventListener('click', async () => {
    if (!state.configLoaded) {
      showToast('配置尚未加载，请先点击重试加载', 'err');
      setConfigLoadErrorState('配置尚未加载');
      return;
    }
    try {
      await saveConfig();
    } catch (error) {
      setSaveState('保存失败', false);
      appendLog('保存配置', 'error', error.message);
      showBanner(`保存失败：${error.message}`, 'err');
      showToast(`保存失败：${error.message}`, 'err');
    }
  });
  document.getElementById('export-config').addEventListener('click', exportConfig);
  document.getElementById('audit-run').addEventListener('click', runAudit);
  document.getElementById('snapshots-refresh').addEventListener('click', refreshSnapshots);
  bindMaintenance(document.getElementById('snapshot-list'));
  document.getElementById('import-config').addEventListener('click', () => {
    document.getElementById('import-file').click();
  });
  document.getElementById('import-file').addEventListener('change', (event) => {
    importConfigFromFile(event.target.files[0]);
    event.target.value = '';
  });
  document.getElementById('lucky-test').addEventListener('click', testLucky);
  document.getElementById('esa-load-sites').addEventListener('click', loadSites);
  document.getElementById('clear-logs').addEventListener('click', clearLogs);
  document.getElementById('refresh-status')?.addEventListener('click', refreshStatus);
  document.getElementById('health-retry')?.addEventListener('click', () => {
    refreshSummary();
  });
  document.getElementById('batch-clear-hidden')?.addEventListener('click', () => {
    clearHiddenSelectedApps();
  });
  // 性能图错误态内的重试按钮（容器每次重绘 innerHTML，使用事件委托）
  document.getElementById('perf-line-chart')?.addEventListener('click', (event) => {
    const target = event.target;
    if (target && typeof target.closest === 'function' && target.closest('#perf-retry')) {
      refreshPerf();
    }
  });
  document.getElementById('esa-site-select').addEventListener('change', (event) => {
    document.getElementById('esa-site-id').value = event.target.value;
  });
  // 操作历史：刷新按钮 + 动作/状态/应用/时间范围筛选 + 加载更多 + 导出
  document.getElementById('op-history-refresh')?.addEventListener('click', refreshHistory);
  document.getElementById('op-history-action')?.addEventListener('change', refreshHistory);
  document.getElementById('op-history-status')?.addEventListener('change', refreshHistory);
  document.getElementById('op-history-app')?.addEventListener('change', refreshHistory);
  document.getElementById('op-history-range')?.addEventListener('change', refreshHistory);
  document.getElementById('op-history-more')?.addEventListener('click', loadMoreHistory);
  document.getElementById('op-history-export')?.addEventListener('click', exportHistoryFile);
  document.getElementById('gateway-origin-scheme').addEventListener('change', (event) => {
    if (event.target.value === 'https') {
      document.getElementById('gateway-enable-tls').checked = true;
    }
  });
  document.getElementById('app-cards').addEventListener('click', async (event) => {
    // 分组头：折叠 / 展开分组
    const groupToggle = event.target.closest('[data-group-toggle]');
    if (groupToggle) {
      toggleGroupCollapsed(groupToggle.dataset.groupToggle);
      return;
    }
    // 卡片选择复选框：仅切换选中，不触发行点击打开详情
    if (event.target.closest('.app-card-select')) {
      return;
    }
    // 卡内按钮：重试 / 三点菜单
    const cardAction = event.target.closest('[data-card-action]');
    if (cardAction) {
      event.stopPropagation();
      const action = cardAction.dataset.cardAction;
      const id = cardAction.dataset.id;
      if (action === 'retest') {
        // 统一走 apps.recheckApp：置检测中并禁用按钮 → 轮询状态 → 按应用名提示；内部会调用 refreshSummary 刷新摘要
        recheckApp(id);
      } else if (action === 'menu') {
        // 打开抽屉（含所有操作）
        openAppDetailModal(id);
      }
      return;
    }
    // 卡片其余区域：打开抽屉
    const card = event.target.closest('.app-card');
    if (card) {
      openAppDetailModal(card.dataset.appId);
    }
  });
  // 应用卡片复选框：切换批量选中集合
  document.getElementById('app-cards').addEventListener('change', (event) => {
    const box = event.target.closest('.app-card-select');
    if (!box) return;
    setAppSelected(box.dataset.selectId, box.checked === true);
  });
  // 侧边抽屉：应用开关（反代/加速/网页认证）
  document.getElementById('drawer-body').addEventListener('change', async (event) => {
    const input = event.target.closest('input[data-app-toggle]');
    if (!input) return;
    const field = input.dataset.appToggle;
    const id = input.dataset.id;
    const apps = state.config?.apps || [];
    const app = apps.find((a) => a.id === id);
    if (!app) return;
    const previous = app[field];
    if (previous === input.checked) return;
    app[field] = input.checked;
    const label = field === 'luckyEnabled' ? '反代' : field === 'esaEnabled' ? '加速' : '网页认证';
    let luckySynced = false;
    let saved = false;
    try {
      // 先同步 Lucky 子规则，再落盘配置；任一步失败都完整回滚
      if (field === 'luckyEnabled' || field === 'webAuth') {
        await api.toggleLuckyProxy(managedProxyKey(id), field, input.checked);
        luckySynced = true;
      }
      await saveConfig(false);
      saved = true;
      setSaveState('已保存', true);
      appendLog('应用开关', 'ok', `${app.name || app.prefix}：${label} ${input.checked ? '开' : '关'}`);
      if (luckySynced) {
        appendLog('Lucky 子规则', 'ok', `${app.name || app.prefix}：${label} 已即时同步到 Lucky`);
      }
    } catch (error) {
      app[field] = previous;
      input.checked = previous;
      // 尽力回滚已生效的副作用，回滚失败不覆盖原始错误
      if (saved) {
        try {
          await saveConfig(false);
        } catch {
          // 回滚磁盘配置失败：保留原始错误
        }
      }
      if (luckySynced) {
        try {
          await api.toggleLuckyProxy(managedProxyKey(id), field, previous);
        } catch {
          // 回滚 Lucky 子规则失败：保留原始错误
        }
      }
      appendLog('应用开关', 'error', error.message);
      showToast(error.message, 'err');
    } finally {
      renderApps();
    }
  });
  // 侧边抽屉：内嵌动作按钮（复制/打开/同步/二维码/编辑/删除）
  document.getElementById('drawer-foot').addEventListener('click', async (event) => {
    const btn = event.target.closest('button[data-drawer-action]');
    if (!btn) return;
    const action = btn.dataset.drawerAction;
    const id = btn.dataset.id;
    const domain = btn.dataset.domain;
    if (action === 'copy' && domain) {
      const ok = await copyText(domain);
      if (ok) showToast(`已复制 ${domain}`, 'ok');
      else showToast('复制失败', 'err');
    } else if (action === 'open' && domain) {
      // 弹新窗（不离开当前页）
      const port = btn.dataset.port || '';
      const url = port ? `https://${domain}:${port}` : `https://${domain}`;
      window.open(url, '_blank', 'noopener');
    } else if (action === 'deploy') {
      closeDrawer();
      deployApps(id);
    } else if (action === 'qr') {
      closeDrawer();
      showQrModal(id);
    } else if (action === 'edit') {
      closeDrawer();
      editApp(id);
    } else if (action === 'export-app') {
      await exportAppFile(id);
    } else if (action === 'delete') {
      closeDrawer();
      deleteApp(id);
    }
  });
  // 抽屉 body 里的域名行操作（复制/打开）——和 foot 共用 data-drawer-action
  document.getElementById('drawer-body').addEventListener('click', async (event) => {
    const btn = event.target.closest('button[data-drawer-action]');
    if (!btn) return;
    const action = btn.dataset.drawerAction;
    const domain = btn.dataset.domain;
    if (action === 'copy' && domain) {
      const ok = await copyText(domain);
      if (ok) showToast(`已复制 ${domain}`, 'ok');
      else showToast('复制失败', 'err');
    } else if (action === 'open' && domain) {
      const port = btn.dataset.port || '';
      const url = port ? `https://${domain}:${port}` : `https://${domain}`;
      window.open(url, '_blank', 'noopener');
    }
  });
  // 侧边抽屉：故障诊断触发与步骤修复动作
  document.getElementById('drawer-body').addEventListener('click', async (event) => {
    // 历史 / 可用率：24h / 7d 时间窗口切换
    const rangeBtn = event.target.closest('button[data-history-range]');
    if (rangeBtn) {
      const wrap = rangeBtn.closest('[data-history-app-id]');
      const appId = wrap ? wrap.dataset.historyAppId : '';
      const range = rangeBtn.dataset.historyRange || '24h';
      wrap?.querySelectorAll('button[data-history-range]').forEach((btn) => {
        const active = btn === rangeBtn;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', String(active));
      });
      await loadAppHistory(appId, range);
      return;
    }
    const actionBtn = event.target.closest('button[data-diagnose-action]');
    if (actionBtn) {
      const fixAction = actionBtn.dataset.diagnoseAction;
      const appId = actionBtn.dataset.appId || '';
      await handleDiagnoseAction(fixAction, appId);
      return;
    }
    const runBtn = event.target.closest('button[data-drawer-action="diagnose"]');
    if (runBtn) {
      await runAppDiagnose(runBtn.dataset.id || '');
    }
  });
  // 抽屉关闭（背景 / 关闭按钮 / Esc）
  document.getElementById('drawer-close').addEventListener('click', closeDrawer);
  document.getElementById('drawer-backdrop').addEventListener('click', closeDrawer);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      closeDrawer();
      closeQrModal();
      closeImportModal();
    }
  });
  // 异常悬浮按钮 → 切换到应用 tab 并打开第一个异常 app 的抽屉
  document.getElementById('exception-fab').addEventListener('click', () => {
    const firstError = (state.config?.apps || []).find((a) => a.status === 'failed' || (a.lastError && (a.status === 'building' || a.status === 'pending')));
    if (firstError) {
      // 切换到应用 tab
      if (location.hash !== '#/apps') location.hash = '#/apps';
      openAppDetailModal(firstError.id);
    }
  });
  // 主页待处理条：按按钮 data.mode 分支（view-apps / fix-cname / fix-cname-retry）
  // 失败下拉里的单条按钮：点哪个修哪个（数据写 summary.js 模块作用域）
  document.getElementById('pending-banner-action').addEventListener('click', async (event) => {
    const btn = event.currentTarget;
    const mode = btn.dataset.mode;
    if (mode === 'refresh-summary') {
      await refreshSummary();
      return;
    }
    if (mode === 'fix-cname' || mode === 'fix-cname-retry') {
      btn.disabled = true;
      const setProgress = (done, total, current) => {
        btn.innerHTML = `<i data-lucide="loader-circle"></i><span>修复 ${done}/${total}${current ? ` · ${escapeHtml(current)}` : ''}</span>`;
        window.lucide?.createIcons();
      };
      setProgress(0, 0, mode === 'fix-cname-retry' ? '加载失败项…' : '查询中…');
      let fixed = 0;
      let targets = [];
      try {
        const { fixEsaCname, fetchEsaCnameDiagnostics, getFailedItems, setFailedItems, addFailedItem, removeFailedItem } = await import('./summary.js');
        if (mode === 'fix-cname-retry') {
          targets = getFailedItems().slice();
          setFailedItems([]); // 清空本轮先，由循环重新填充仍失败的
        } else {
          const items = await fetchEsaCnameDiagnostics();
          targets = items.filter((i) => i.fixable);
        }
        if (targets.length === 0) {
          setFailedItems([]);
          showToast('没有需要修复的项目', 'ok');
          await refreshSummary();
          return;
        }
        for (let i = 0; i < targets.length; i++) {
          const item = targets[i];
          setProgress(i, targets.length, item.domain);
          try {
            await fixEsaCname(item.appId);
            fixed++;
            // 整批 retry 模式：成功的从失败列表移除
            if (mode === 'fix-cname-retry') removeFailedItem(item.appId);
          } catch (error) {
            addFailedItem({ appId: item.appId, domain: item.domain, error: error.message });
            appendLog('一键修复', 'error', `${item.domain} 修复失败：${error.message}`);
          }
        }
        appendLog('一键修复', 'ok', `已尝试修复 ${targets.length} 个，${fixed} 个成功`);
        showToast(`已修复 ${fixed}/${targets.length} 个 ESA CNAME`, 'ok');
      } finally {
        // refreshSummary 已根据当前 failedItems 重画了 banner / 失败下拉 / 按钮，不覆盖其文案
        await refreshSummary();
        btn.disabled = false;
      }
      return;
    }
    const firstError = (state.config?.apps || []).find((a) => a.status === 'failed' || (a.lastError && (a.status === 'building' || a.status === 'pending')));
    if (firstError) {
      if (location.hash !== '#/apps') location.hash = '#/apps';
      openAppDetailModal(firstError.id);
    }
  });

  // 失败下拉单条点击：点哪个修哪个
  document.getElementById('pending-failed-list').addEventListener('click', async (event) => {
    const item = event.target.closest('button[data-failed-app]');
    if (!item) return;
    const appId = item.dataset.failedApp;
    const domainEl = item.querySelector('.pending-failed-item-domain');
    const domain = domainEl ? domainEl.textContent : '';
    // 关闭下拉
    const menu = document.getElementById('pending-failed-menu');
    if (menu) menu.removeAttribute('open');
    const btn = document.getElementById('pending-banner-action');
    btn.disabled = true;
    btn.innerHTML = `<i data-lucide="loader-circle"></i><span>重试 ${escapeHtml(domain)}</span>`;
    window.lucide?.createIcons();
    try {
      const { fixEsaCname, getFailedItems, removeFailedItem, addFailedItem } = await import('./summary.js');
      try {
        await fixEsaCname(appId);
        removeFailedItem(appId);
        appendLog('单条重试', 'ok', `${domain} 修复成功`);
        showToast(`${domain} 修复成功`, 'ok');
      } catch (error) {
        // 仍在失败列表：更新错误信息
        const list = getFailedItems();
        const idx = list.findIndex((f) => f.appId === appId);
        if (idx >= 0) addFailedItem({ appId, domain, error: error.message });
        appendLog('单条重试', 'error', `${domain} 修复失败：${error.message}`);
        showToast(`${domain} 修复失败：${error.message}`, 'err');
      }
    } finally {
      // refreshSummary 已重画 banner / 失败下拉 / 按钮，不再用旧快照覆盖新文案
      await refreshSummary();
      btn.disabled = false;
      window.lucide?.createIcons();
    }
  });
  // 性能图时间范围切换
  document.querySelectorAll('.perf-range-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const range = btn.dataset.perfRange;
      document.querySelectorAll('.perf-range-btn').forEach((b) => b.classList.toggle('active', b === btn));
      // 触发刷新
      if (typeof window.__perfSetRange === 'function') window.__perfSetRange(range);
    });
  });
  // G7：性能趋势指标切换（延迟 / 可用率）与当前时间窗 CSV 导出
  document.querySelectorAll('.perf-mode-btn[data-perf-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.perfMode === 'uptime' ? 'uptime' : 'latency';
      perfMode = mode;
      document.querySelectorAll('.perf-mode-btn[data-perf-mode]').forEach((b) => {
        const active = b === btn;
        b.classList.toggle('active', active);
        b.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      refreshPerf();
    });
  });
  document.getElementById('perf-export')?.addEventListener('click', () => {
    try {
      const result = exportPerfCsv(lastPerfSeries, lastPerfMeta, { range: perfRange });
      if (!result || result.rows === 0) {
        showToast('当前时间窗暂无可导出的历史数据', 'warn');
        return;
      }
      appendLog('导出性能数据', 'ok', `已导出 ${result.rows} 条样本：${result.filename}`);
      showToast(`已导出 ${result.filename}`, 'ok');
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      appendLog('导出性能数据', 'error', message);
      showToast(`导出 CSV 失败：${message}`, 'err');
    }
  });
  // 待处理条独立 CNAME 修复入口：复用主按钮的 fix-cname 分支
  document.getElementById('pending-cname-action')?.addEventListener('click', () => {
    const mainBtn = document.getElementById('pending-banner-action');
    if (!mainBtn) return;
    mainBtn.dataset.mode = 'fix-cname';
    mainBtn.click();
  });
  document.getElementById('existing-refresh').addEventListener('click', loadExistingRules);
  document.getElementById('existing-enable-all').addEventListener('click', enableAllEsa);

  // 应用搜索防抖（150-250ms），避免每次输入都重绘卡片并刷新摘要
  document.getElementById('app-search').addEventListener('input', handleAppSearchInput);
  document.getElementById('app-group-filter').addEventListener('change', renderApps);
  // 批量操作工具区：全选当前可见、批量栏按钮、批量修改字段联动
  document.getElementById('app-select-all').addEventListener('change', (event) => {
    setVisibleAppsSelection(event.target.checked === true);
  });
  document.getElementById('app-batch-bar').addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-batch-action]');
    if (!btn) return;
    const action = btn.dataset.batchAction;
    if (action === 'recheck') batchRecheckSelected();
    else if (action === 'deploy') batchDeploySelected();
    else if (action === 'export') batchExportSelected();
    else if (action === 'delete') batchDeleteSelected();
  });
  document.getElementById('batch-patch-field').addEventListener('change', syncBatchPatchValueOptions);
  document.getElementById('batch-patch-apply').addEventListener('click', () => applyBatchPatch());
  document.getElementById('app-health-btn').addEventListener('click', runAppHealth);
  // 一键部署：先预演（/api/deploy/plan）→ 弹窗确认 → 携带 planHash 执行
  document.getElementById('deploy-all')?.addEventListener('click', () => deployApps());
  // 首次配置加载失败后的重试入口
  document.getElementById('config-retry-load')?.addEventListener('click', () => retryLoadConfig());

  // 维护：端口预检 + 巡检差异一键修复（按钮在 audit-result 内动态渲染，用委托）
  document.getElementById('port-precheck').addEventListener('click', runPortPrecheck);
  document.getElementById('audit-result').addEventListener('click', (event) => {
    if (event.target.closest('#audit-fix-btn')) {
      fixAudit();
    }
  });

  // 性能图表：60s 自动刷新（首页纯展示，无手动按钮）

  // 二维码弹窗：关闭（按钮/遮罩/Esc）、复制链接
  document.getElementById('qr-modal').addEventListener('click', (event) => {
    if (event.target.id === 'qr-modal' || event.target.closest('[data-close-qr]')) {
      closeQrModal();
    }
  });
  document.getElementById('qr-modal-body').addEventListener('click', async (event) => {
    const copyBtn = event.target.closest('button[data-qr-copy]');
    const openBtn = event.target.closest('button[data-qr-open]');
    if (copyBtn) {
      const ok = await copyText(copyBtn.dataset.qrCopy);
      if (ok) showToast('链接已复制', 'ok');
      else showToast('复制失败', 'err');
    } else if (openBtn) {
      window.open(openBtn.dataset.qrOpen, '_blank', 'noopener');
    }
  });
  // DDNS 解析记录弹窗已移除
  document.getElementById('existing-rules-body').addEventListener('change', async (event) => {
    const input = event.target.closest('input[data-ex-switch]');
    if (!input) return;
    const field = input.dataset.exSwitch;
    const value = input.checked;
    try {
      if (field === 'esaEnabled') {
        const domain = input.dataset.domain;
        const r = await api.toggleEsaDomain(domain, value);
        appendLog('加速开关', 'ok', r.message);
        if (window.lucide) window.lucide.createIcons();
      } else {
        const key = input.dataset.key;
        const r = await api.toggleLuckyProxy(key, field, value);
        appendLog('现存规则开关', 'ok', r.message);
      }
    } catch (error) {
      input.checked = !value;
      appendLog('现存规则开关', 'error', error.message);
    }
  });
  document.getElementById('existing-rules-body').addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-existing-action]');
    if (!button) {
      // 行级弹窗入口：非按钮/开关区域点击触发详情（开关通过 change 事件独立处理）
      const luckyRow = event.target.closest('tr[data-existing-lucky-key]');
      if (luckyRow && !event.target.closest('.app-switches')) {
        openExistingLuckyModal(luckyRow.dataset.existingLuckyKey);
        return;
      }
      const esaRow = event.target.closest('tr[data-existing-esa-record-id]');
      if (esaRow && !event.target.closest('.app-switches')) {
        openExistingEsaModal(esaRow.dataset.existingEsaRecordId);
        return;
      }
      return;
    }
    const action = button.dataset.existingAction;
    if (action === 'import') {
      importLuckyRule(button.dataset.key);
    } else if (action === 'enable-esa') {
      requestEnableEsaForRule(button.dataset.key, button.dataset.domain);
    } else if (action === 'edit-esa') {
      editEsaRecord(button.dataset.recordId, button.dataset.domain);
    } else if (action === 'del-esa') {
      deleteEsaRecord(button.dataset.recordId, button.dataset.domain);
    } else if (action === 'copy') {
      const ok = await copyText(button.dataset.domain);
      if (ok) showToast(`已复制 ${button.dataset.domain}`, 'ok');
      else showToast('复制失败', 'err');
    } else if (action === 'open') {
      openDomain(button.dataset.domain, button.dataset.port);
    }
  });
  // 现存规则抽屉内嵌动作按钮：委托到 #drawer-foot（因为现有规则的按钮与 app 详情共用同一 drawer）
  document.getElementById('drawer-foot').addEventListener('click', async (event) => {
    const existingBtn = event.target.closest('button[data-existing-detail-action], button[data-existing-esa-detail-action]');
    if (!existingBtn) return; // 让非现有规则的按钮（data-drawer-action）由 app-cards 监听器处理
    if (existingBtn.dataset.existingDetailAction) {
      const action = existingBtn.dataset.existingDetailAction;
      if (action === 'copy' && existingBtn.dataset.domain) {
        const ok = await copyText(existingBtn.dataset.domain);
        if (ok) showToast(`已复制 ${existingBtn.dataset.domain}`, 'ok');
        else showToast('复制失败', 'err');
      } else if (action === 'open' && existingBtn.dataset.domain) {
        // 弹新窗（与 app 详情一致）
        const port = existingBtn.dataset.port || '';
        const url = port ? `https://${existingBtn.dataset.domain}:${port}` : `https://${existingBtn.dataset.domain}`;
        window.open(url, '_blank', 'noopener');
      } else if (action === 'import') {
        closeDrawer();
        importLuckyRule(existingBtn.dataset.key);
      } else if (action === 'enable-esa') {
        closeDrawer();
        requestEnableEsaForRule(existingBtn.dataset.key, existingBtn.dataset.domain);
      }
      return;
    }
    if (existingBtn.dataset.existingEsaDetailAction) {
      const action = existingBtn.dataset.existingEsaDetailAction;
      if (action === 'copy' && existingBtn.dataset.domain) {
        const ok = await copyText(existingBtn.dataset.domain);
        if (ok) showToast(`已复制 ${existingBtn.dataset.domain}`, 'ok');
        else showToast('复制失败', 'err');
      } else if (action === 'open' && existingBtn.dataset.domain) {
        window.open(`https://${existingBtn.dataset.domain}`, '_blank', 'noopener');
      } else if (action === 'edit') {
        closeDrawer();
        editEsaRecord(existingBtn.dataset.recordId, existingBtn.dataset.domain);
      } else if (action === 'delete') {
        closeDrawer();
        deleteEsaRecord(existingBtn.dataset.recordId, existingBtn.dataset.domain);
      }
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      closeExistingLuckyModal();
      closeExistingEsaModal();
      closeEsaEnableModal();
    }
  });
  document.querySelectorAll('input[name="existing-source"]').forEach((input) => {
    input.addEventListener('change', renderExistingRules);
  });
  // 现存规则来源分段（各自分组独立切换，避免与部署范围分段互相取消选中）
  document.querySelectorAll('.existing-tools .segmented button').forEach((button) => {
    button.addEventListener('click', () => {
      document.querySelectorAll('.existing-tools .segmented button').forEach((item) => {
        const active = item === button;
        item.classList.toggle('active', active);
        item.setAttribute('aria-checked', String(active));
      });
    });
  });
  // 部署范围分段（全部 / Lucky / ESA）
  document.querySelectorAll('.deploy-parts button').forEach((button) => {
    button.addEventListener('click', () => {
      document.querySelectorAll('.deploy-parts button').forEach((item) => {
        const active = item === button;
        item.classList.toggle('active', active);
        item.setAttribute('aria-checked', String(active));
      });
    });
  });
  document.getElementById('panel-token-gen').addEventListener('click', regenerateToken);
  document.getElementById('panel-token-clear').addEventListener('click', clearPanelToken);

  // H3：设置页改动标记「未保存」
  document
    .querySelectorAll('#page-settings input, #page-settings select')
    .forEach((field) => {
      field.addEventListener('input', markDirty);
      field.addEventListener('change', markDirty);
    });
  // BasicAuth 用户行动态增删后补绑输入委托（新增行不会经过上面的初始绑定）
  const basicAuthUsers = document.getElementById('basic-auth-users');
  if (basicAuthUsers) {
    basicAuthUsers.addEventListener('input', markDirty);
    basicAuthUsers.addEventListener('change', markDirty);
  }
  window.addEventListener('beforeunload', (event) => {
    if (dirty) {
      event.preventDefault();
      event.returnValue = '';
    }
  });
}

let swReloading = false;
let hadServiceWorkerController = false;
let swUpdateNoticeShown = false;

// 监听 SW 更新：仅当此前已有 controller（即不是首次安装）时 reload 一次，避免首次安装与重复 reload
function initServiceWorkerUpdateWatch() {
  if (typeof navigator.serviceWorker.addEventListener !== 'function') return;
  hadServiceWorkerController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    const previouslyControlled = hadServiceWorkerController;
    hadServiceWorkerController = true;
    if (!previouslyControlled || swReloading) return;
    swReloading = true;
    showToast('检测到面板新版本，正在刷新页面…', 'ok');
    window.location.reload();
  });
}

function watchServiceWorkerUpdate(registration) {
  if (!registration) return;
  const notifyInstalled = () => {
    if (!navigator.serviceWorker.controller || swUpdateNoticeShown) return;
    swUpdateNoticeShown = true;
    showToast('检测到面板新版本，正在应用更新…', 'ok');
  };
  if (registration.waiting) notifyInstalled();
  if (typeof registration.addEventListener !== 'function') return;
  registration.addEventListener('updatefound', () => {
    const installing = registration.installing;
    if (!installing || typeof installing.addEventListener !== 'function') return;
    installing.addEventListener('statechange', () => {
      if (installing.state === 'installed') notifyInstalled();
    });
  });
}

// PWA：仅在安全上下文（HTTPS / localhost）且浏览器支持时注册 Service Worker；
// 失败只告警，不影响面板启动（局域网明文 HTTP 不注册）。
function registerServiceWorker() {
  if (typeof window !== 'undefined' && window.isSecureContext && 'serviceWorker' in navigator) {
    initServiceWorkerUpdateWatch();
    try {
      const registerPromise = navigator.serviceWorker.register('/sw.js');
      registerPromise.catch((error) => {
        console.warn('[EdgeLink] Service Worker 注册失败：', error);
      });
      registerPromise.then((registration) => {
        watchServiceWorkerUpdate(registration);
      }).catch((error) => {
        console.warn('[EdgeLink] Service Worker 更新监听失败：', error);
      });
    } catch (error) {
      console.warn('[EdgeLink] Service Worker 注册失败：', error);
    }
  }
}

async function mainInit() {
  registerServiceWorker();
  bindEvents();
  bindDdnsDeleteHandler();
  initTheme();
  navigate();
  document.addEventListener('config-changed', renderApps);
  document.addEventListener('config-changed', refreshQuickStart);
  document.addEventListener('config-changed', () => {
    refreshSummary().catch(() => {});
  });
  document.addEventListener('config-changed', () => {
    dirty = false;
    refreshPanelTokenStatus();
  });
  document.addEventListener('config-changed', loadPresets);
  document.addEventListener('config-changed', syncHistoryAppOptions);
  // 后台巡检单独保存成功后同步内存配置；仅当没有其它字段差异时才清除全局未保存标记
  document.addEventListener('scheduler-saved', (event) => {
    const scheduler = event && event.detail && event.detail.scheduler;
    if (scheduler && state.config) {
      state.config.scheduler = scheduler;
    }
    if (formMatchesConfig()) {
      dirty = false;
      setSaveState('已保存', true);
    } else {
      dirty = true;
      setSaveState('未保存', false);
    }
  });
  // 通知渠道添加/删除等非输入控件操作通过自定义事件标记未保存
  document.addEventListener('edgelink-dirty', markDirty);
  clearLogs();
  try {
    await loadConfig();
    // 服务端持久化主题优先：覆盖 localStorage 初始值
    const serverTheme = state.config?.panel?.theme;
    if (serverTheme && VALID_THEMES.includes(serverTheme)) {
      applyTheme(serverTheme);
      localStorage.setItem(THEME_KEY, serverTheme);
    }
  } catch (error) {
    appendLog('加载配置', 'error', error.message);
    setConfigLoadErrorState(error.message);
  }
  await loadPresets();
  renderApps();
  refreshQuickStart();
  refreshSummary();
  refreshAlerts();
  refreshDdns();
  initBasicAuth();
  initAlertSettingsUI();
  initAuditUI();
  initNotifyUI();
  initSchedulerUI();
  initTokensUI();
  initBackupUI();
  initAlertsUI();
  initTemplatesModal();
  initCertsUI();
  initAppCardKeyboard();
  initCommandPalette({
    getApps: () => (state.config && Array.isArray(state.config.apps) ? state.config.apps : []),
  });
  renderBasicAuth(state.config);
  loadExistingRules();
  refreshIcons();
  refreshSnapshots();
  refreshStatus();
  startAutoRefresh();
  fetchLogHistory();
  startLogStream();
  refreshPerf();
}

// 备份导入/快照恢复失败但本地已恢复：用服务端返回的 config 刷新页面状态，不丢恢复结果。
// 在模块加载时注册（不依赖 mainInit 完成），确保任何时机的恢复事件都能刷新配置与告警设置面板。
document.addEventListener('config-restored', (event) => {
  const config = event && event.detail && event.detail.config;
  if (!config) return;
  setConfig(config);
  fillFormFromConfig(config);
  setSaveState('已保存', true);
  refreshSummary();
});

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', mainInit);
} else {
  mainInit();
}

// 状态自动刷新：概览页可见时每 60s 刷新摘要/DDNS/状态，页面隐藏时暂停
let autoRefreshTimer = null;

/* ---------- 服务端日志实时流（SSE over fetch，携带口令头） ---------- */

function appendServerEntry(entry) {
  if (!entry || typeof entry !== 'object') return;
  appendLog(
    entry.step || '服务端',
    entry.status === 'error' ? 'error' : entry.status === 'warn' ? 'warn' : 'ok',
    entry.detail || '',
  );
}

async function fetchLogHistory() {
  try {
    const data = await api.fetchLogs();
    (data.logs || []).forEach(appendServerEntry);
  } catch {
    // 历史拉取失败不阻断，流式连接会重试
  }
}

function startLogStream() {
  let retryDelay = 3000;
  let stopped = false;

  const connect = async () => {
    if (stopped) return;
    try {
      const res = await fetch('/api/logs/stream', {
        headers: { 'X-Panel-Token': getToken() },
      });
      if (!res.ok || !res.body) {
        throw new Error(`stream ${res.status}`);
      }
      retryDelay = 3000;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n\n')) >= 0) {
          const chunk = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const line = chunk.split('\n').find((l) => l.startsWith('data: '));
          if (line) {
            try {
              appendServerEntry(JSON.parse(line.slice(6)));
            } catch {
              // 忽略坏帧
            }
          }
        }
      }
    } catch {
      // 连接断开：指数退避重连
    }
    if (!stopped) {
      window.setTimeout(connect, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 30000);
    }
  };

  window.addEventListener('beforeunload', () => {
    stopped = true;
  });
  connect();
}

function startAutoRefresh() {
  if (autoRefreshTimer) {
    return;
  }
  const tick = () => {
    if (document.hidden) {
      return;
    }
    const route = (location.hash.replace(/^#\/?/, '') || 'overview').split('?')[0];
    // 顶栏连接状态在所有路由都静默刷新（不切换按钮 loading）
    refreshStatus({ silent: true });
    if (route === 'overview') {
      refreshSummary();
      refreshAlerts();
      refreshDdns();
      refreshPerf();
    }
  };
  autoRefreshTimer = window.setInterval(tick, 60000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      tick();
    }
  });
}

let perfBusy = false;
let perfMode = 'latency';
let perfRange = '1h';
// 性能图当前时间范围（默认 1h）
let perfRangeMs = 60 * 60 * 1000;
// 最近一次 refreshPerf 的当前时间窗 :cdn 序列与元信息（供模式切换 / CSV 导出复用）
let lastPerfSeries = {};
let lastPerfMeta = {};

/* 性能图：60s 自动刷新（首页纯展示，无手动按钮） */
// 把切换器暴露成全局：charts.js 改完后 main.js 仍可触发局部重渲染
window.__perfSetRange = (range) => {
  const map = { '1h': 60 * 60 * 1000, '24h': 24 * 60 * 60 * 1000, '7d': 7 * 24 * 60 * 60 * 1000 };
  if (map[range]) {
    perfRange = range;
    perfRangeMs = map[range];
  }
  refreshPerf();
};

async function refreshPerf() {
  if (perfBusy) return;
  perfBusy = true;
  const container = document.getElementById('perf-line-chart');
  try {
    // 首次加载显示加载态；已有图表时静默刷新，避免每 60s 闪一下
    if (container && container.dataset && container.dataset.perfLoaded !== 'true') {
      container.innerHTML = '<div class="empty-state perf-loading"><i data-lucide="loader-circle"></i><span>加载中…</span></div>';
      refreshIcons();
    }
    const [healthRes, historyRes] = await Promise.allSettled([
      api.appHealth(),
      api.fetchHealthHistory(),
    ]);
    if (historyRes.status === 'rejected') {
      const message = historyRes.reason && historyRes.reason.message ? historyRes.reason.message : String(historyRes.reason || '未知错误');
      if (container) {
        container.innerHTML = `<div class="empty-state error-state"><i data-lucide="alert-triangle"></i><span>性能历史加载失败：${escapeHtml(message)}</span><button id="perf-retry" class="btn btn-ghost btn-sm perf-retry" type="button"><i data-lucide="refresh-cw"></i><span>重试</span></button></div>`;
        if (container.dataset) container.dataset.perfLoaded = 'false';
        refreshIcons();
      }
      return;
    }
    const health = healthRes.status === 'fulfilled' && healthRes.value ? healthRes.value : { results: [], statuses: [] };
    const history = historyRes.value || { series: {} };
    // 探测结果已由服务端回写并落盘：同步内存状态，概览异常条/健康率/应用卡即时更新
    if (applyAppStatuses(health.statuses)) {
      renderApps();
      refreshSummary();
    }
    // 延迟历史展示所有有历史点的应用（包括当前失败的应用；失败样本由图表标红/断点标红），
    // nas 不再探测，遗留 :nas 序列一律忽略
    const nowMs = Date.now();
    const cutoff = nowMs - perfRangeMs;
    const filteredSeries = {};
    for (const [key, points] of Object.entries(history.series || {})) {
      if (!key.endsWith(':cdn')) continue; // nas.* 序列不再展示
      const recentPoints = (points || []).filter((p) => !p.t || p.t >= cutoff);
      if (recentPoints.length > 0) filteredSeries[key] = recentPoints;
    }
    const meta = {};
    for (const r of health.results || []) {
      meta[r.id] = { name: r.name };
    }
    // 补全健康探测暂无结果的应用名（配置内存中的名称）
    for (const app of state.config?.apps || []) {
      if (app && app.id && !meta[app.id]) meta[app.id] = { name: app.name || app.prefix || app.id };
    }
    lastPerfSeries = filteredSeries;
    lastPerfMeta = meta;
    renderPerfLineChart(container, filteredSeries, meta, {
      mode: perfMode,
      rangeMs: perfRangeMs,
      range: perfRange,
      now: nowMs,
    });
    if (container && container.dataset) container.dataset.perfLoaded = 'true';
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    if (container) {
      container.innerHTML = `<div class="empty-state error-state"><i data-lucide="alert-triangle"></i><span>性能历史加载失败：${escapeHtml(message)}</span><button id="perf-retry" class="btn btn-ghost btn-sm perf-retry" type="button"><i data-lucide="refresh-cw"></i><span>重试</span></button></div>`;
      if (container.dataset) container.dataset.perfLoaded = 'false';
      refreshIcons();
    }
  } finally {
    perfBusy = false;
  }
}
