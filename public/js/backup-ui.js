// 设置页「备份与恢复」交互：
// - 导出：可选口令加密（promptDialog 输入，仅通过请求头发送，不保存），下载 JSON 附件；
// - 导入：选择文件或粘贴 JSON → 先 dryRun 只读预演并展示差异摘要 → confirmDialog 确认 → confirm:true 执行；
// - 可选勾选「恢复后重新同步到 Lucky/ESA」（默认不勾）。
// 所有动态文本一律 escapeHtml，避免备份内容中的 HTML 注入。
import { api } from './api.js';
import { appendLog, confirmDialog, escapeHtml, promptDialog, refreshIcons, showBanner } from './ui.js';

let backupBound = false;
let pendingImport = null; // { bundle, passphrase }
let importInFlight = false;

export function parseBackupJson(text) {
  const raw = String(text ?? '').trim();
  if (!raw) throw new Error('请选择备份文件或粘贴备份 JSON');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`备份文件不是合法 JSON：${error.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('备份文件格式无效：应为 JSON 对象');
  }
  if (!parsed.manifest || typeof parsed.manifest !== 'object' || Array.isArray(parsed.manifest)) {
    if (parsed.bundle && typeof parsed.bundle === 'object' && !Array.isArray(parsed.bundle)) {
      return parsed.bundle;
    }
    throw new Error('备份文件格式无效：缺少 manifest');
  }
  return parsed;
}

function boolLabel(value, yes, no) {
  return value ? yes : no;
}

// 生成预演摘要 HTML（纯函数式渲染，便于测试；所有动态值均 escapeHtml）。
export function renderBackupPreview(summary) {
  const s = summary && typeof summary === 'object' ? summary : {};
  const config = s.config && typeof s.config === 'object' ? s.config : {};
  const snapshots = s.snapshots && typeof s.snapshots === 'object' ? s.snapshots : {};
  const health = s.healthHistory && typeof s.healthHistory === 'object' ? s.healthHistory : {};
  const operations = s.operations && typeof s.operations === 'object' ? s.operations : {};
  const listNames = (names) => {
    if (!Array.isArray(names) || names.length === 0) return '<span class="settings-tip">无</span>';
    return names.map((name) => `<code>${escapeHtml(String(name))}</code>`).join('、');
  };
  const changesHtml =
    Array.isArray(s.changes) && s.changes.length > 0
      ? `<ul class="backup-change-list">${s.changes
          .map((change) => `<li>${escapeHtml(String(change))}</li>`)
          .join('')}</ul>`
      : '<div class="settings-tip">无差异摘要</div>';
  const html = `
    <div class="backup-preview-grid">
      <div><span class="settings-tip">schemaVersion</span><strong>${escapeHtml(String(s.schemaVersion ?? ''))}</strong></div>
      <div><span class="settings-tip">创建时间</span><strong>${escapeHtml(String(s.createdAt ?? ''))}</strong></div>
      <div><span class="settings-tip">是否加密</span><strong>${escapeHtml(boolLabel(s.encrypted, '是', '否'))}</strong></div>
      <div><span class="settings-tip">应用数</span><strong>${escapeHtml(String(config.appCount ?? 0))}</strong></div>
      <div><span class="settings-tip">根域名</span><strong>${escapeHtml(String(config.rootDomain ?? ''))}</strong></div>
      <div><span class="settings-tip">凭据状态</span><strong>${escapeHtml(
        config.credentialsComplete ? 'Lucky/ESA 凭据齐全' : 'Lucky/ESA 凭据不完整',
      )}</strong></div>
      <div><span class="settings-tip">快照</span><strong>${escapeHtml(String(snapshots.count ?? 0))} 份</strong></div>
      <div><span class="settings-tip">健康历史</span><strong>${escapeHtml(
        health.exists ? `${health.seriesCount ?? 0} 个序列` : '无',
      )}</strong></div>
      <div><span class="settings-tip">操作历史</span><strong>${escapeHtml(String(operations.count ?? 0))} 个文件</strong></div>
    </div>
    <div class="backup-preview-section">
      <div class="settings-tip">快照文件</div>
      <div>${listNames(snapshots.names)}</div>
    </div>
    <div class="backup-preview-section">
      <div class="settings-tip">操作历史文件</div>
      <div>${listNames(operations.names)}</div>
    </div>
    <div class="backup-preview-section">
      <div class="settings-tip">差异摘要</div>
      ${changesHtml}
    </div>
  `;
  const resultEl = document.getElementById('backup-preview-result');
  if (resultEl) {
    resultEl.innerHTML = html;
    resultEl.hidden = false;
  }
  refreshIcons();
  return html;
}

function setImportEnabled(enabled) {
  const btn = document.getElementById('backup-import');
  if (btn) btn.disabled = !enabled;
}

// 清空待导入备份并禁用导入按钮、隐藏旧预览；口令取消/切换文件/任意失败路径都必须调用
function clearPendingImport({ hidePreview = true } = {}) {
  pendingImport = null;
  setImportEnabled(false);
  if (hidePreview) {
    const resultEl = document.getElementById('backup-preview-result');
    if (resultEl) resultEl.hidden = true;
  }
}

// 通知主流程用恢复后的 config 更新页面状态（不直接 import state.js，避免循环依赖）
function dispatchConfigRestored(config) {
  if (!config || typeof document === 'undefined' || typeof document.dispatchEvent !== 'function') return;
  if (typeof CustomEvent !== 'function') return;
  document.dispatchEvent(new CustomEvent('config-restored', { detail: { config } }));
}

function scheduleReload() {
  if (typeof setTimeout !== 'function') return;
  setTimeout(() => {
    if (typeof location !== 'undefined' && location && typeof location.reload === 'function') {
      location.reload();
    }
  }, 1500);
}

function failedDeployItems(deployed) {
  const items = deployed && Array.isArray(deployed.items) ? deployed.items : [];
  return items.filter((item) => item && item.status !== 'ok');
}

async function handleExport() {
  try {
    const encryptEl = document.getElementById('backup-encrypt');
    const encrypt = !!(encryptEl && encryptEl.checked);
    let passphrase = '';
    if (encrypt) {
      const input = await promptDialog({
        title: '设置备份口令',
        message: '加密备份需要口令；口令不会保存在面板中，请务必牢记（丢失后无法恢复备份内容）。',
        placeholder: '备份口令',
        okLabel: '加密导出',
        inputType: 'password',
      });
      if (input === null || input === undefined || input === '') return;
      passphrase = String(input);
    }
    appendLog('导出备份', 'ok', encrypt ? '正在导出加密备份…' : '正在导出备份…');
    const data = await api.exportBackup(encrypt, passphrase);
    let text;
    if (typeof data === 'string') text = data;
    else if (typeof Blob !== 'undefined' && data instanceof Blob) text = await data.text();
    else text = JSON.stringify(data, null, 2);
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const ts = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, '');
    a.href = url;
    a.download = `edgelink-backup-${ts}${encrypt ? '.enc' : ''}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    appendLog(
      '导出备份',
      'ok',
      encrypt
        ? '加密备份已下载（文件含凭据，请妥善保存文件与口令）'
        : '备份已下载（文件含凭据，请妥善保存）',
    );
    showBanner(encrypt ? '加密备份已导出（请牢记口令）' : '备份已导出（含凭据，请妥善保存）', 'ok');
  } catch (error) {
    appendLog('导出备份', 'error', error.message);
    showBanner(`导出失败：${error.message}`, 'err');
  }
}

async function handlePreview() {
  // 任何一次预演开始都先清空旧的 pendingImport / 预览，口令取消或失败时保持清空
  clearPendingImport();
  try {
    const fileInput = document.getElementById('backup-import-file');
    const paste = document.getElementById('backup-paste');
    let text = paste && typeof paste.value === 'string' ? paste.value : '';
    if (!text.trim() && fileInput && fileInput.files && fileInput.files[0]) {
      text = await fileInput.files[0].text();
      if (paste) paste.value = text;
    }
    const bundle = parseBackupJson(text);
    let passphrase = '';
    if (bundle.manifest && bundle.manifest.encrypted === true) {
      const input = await promptDialog({
        title: '输入备份口令',
        message: '该备份已加密，请输入导出时设置的口令。口令仅用于本次解密，不会被保存。',
        placeholder: '备份口令',
        okLabel: '解密并预演',
        inputType: 'password',
      });
      if (input === null || input === undefined || input === '') return;
      passphrase = String(input);
    }
    appendLog('备份恢复预演', 'ok', '正在执行只读预演…');
    const data = await api.importBackup(bundle, { dryRun: true, passphrase });
    pendingImport = { bundle, passphrase };
    renderBackupPreview(data.summary || {});
    setImportEnabled(true);
    appendLog('备份恢复预演', 'ok', '预演完成，尚未写入任何数据，请确认后执行导入');
    showBanner('预演完成，请确认后执行导入', 'ok');
  } catch (error) {
    clearPendingImport();
    appendLog('备份恢复预演', 'error', error.message);
    showBanner(`预演失败：${error.message}`, 'err');
  }
}

async function handleFileChange(event) {
  const file = event && event.target && event.target.files && event.target.files[0];
  if (!file) return;
  // 选择新文件即作废旧预演结果，避免读取/口令取消期间仍可导入上一个备份
  clearPendingImport();
  try {
    const text = await file.text();
    const paste = document.getElementById('backup-paste');
    if (paste) paste.value = text;
    clearPendingImport();
    await handlePreview();
  } catch (error) {
    clearPendingImport();
    appendLog('选择备份文件', 'error', error.message);
    showBanner(`读取备份文件失败：${error.message}`, 'err');
  }
}

async function handleImport() {
  if (importInFlight) return;
  if (!pendingImport) {
    showBanner('请先选择备份文件或粘贴 JSON，并点击「预演」', 'err');
    return;
  }
  const redeployEl = document.getElementById('backup-redeploy');
  const redeploy = !!(redeployEl && redeployEl.checked);
  const confirmed = await confirmDialog({
    title: '确认导入备份',
    message: `导入将覆盖当前配置、快照、健康历史与操作历史，并先把当前数据自动备份到 data/backups。${
      redeploy ? '随后会重新同步到 Lucky/ESA。' : ''
    }确定继续？`,
    okLabel: '导入并覆盖',
    danger: true,
  });
  if (confirmed !== true) return;
  const current = pendingImport;
  if (!current) return;
  importInFlight = true;
  setImportEnabled(false);
  appendLog('导入备份', 'ok', '正在导入备份并恢复数据…');
  try {
    const data = await api.importBackup(current.bundle, {
      confirm: true,
      passphrase: current.passphrase,
      redeploy,
    });
    importInFlight = false;
    appendLog('导入备份', 'ok', `备份已导入（恢复前备份：${data.backup || '无'}）`);
    const deployed = data.restored && data.restored.deployed ? data.restored.deployed : null;
    const redeployed = !!(data.restored && data.restored.redeployed);
    const failedItems = deployed ? failedDeployItems(deployed) : [];
    if (redeployed) {
      if (failedItems.length > 0) {
        const total = Array.isArray(deployed.items) ? deployed.items.length : failedItems.length;
        appendLog('重新同步', 'warn', `重新同步部分失败：成功 ${total - failedItems.length}，异常 ${failedItems.length}`);
        for (const item of failedItems) {
          appendLog('重新同步', item.status === 'failed' ? 'error' : 'warn', `${item.appId || '应用'}：${item.error || '部分步骤失败'}`);
        }
      } else {
        appendLog('重新同步', 'ok', '已重新同步到 Lucky/ESA');
      }
    }
    if (redeployed && failedItems.length > 0) {
      // 本地恢复已完成但部分应用重新同步失败：更新页面配置，保留错误横幅，不自动刷新掩盖
      clearPendingImport();
      dispatchConfigRestored(data.config);
      const failedSummary = failedItems
        .map((item) => `${item.appId || '应用'}：${item.error || '部分步骤失败'}`)
        .join('；');
      showBanner(`备份已导入，但重新同步部分失败：${failedSummary}（已加载恢复后的配置，请检查后手动刷新页面）`, 'err', { persistent: true });
      return;
    }
    showBanner(data.message || '备份已导入，页面即将刷新…', 'ok');
    clearPendingImport();
    scheduleReload();
  } catch (error) {
    importInFlight = false;
    const data = error && error.data ? error.data : null;
    const locallyRestored = !!(data && (data.restored || data.config || data.backup || data.requiresSync));
    if (locallyRestored) {
      // 服务端已把恢复后的数据写盘，只是重新同步失败：不得提示“导入失败”或允许重复导入
      appendLog('导入备份', 'error', `本地已恢复，但重新同步失败：${error.message}`);
      if (Array.isArray(data.logs)) {
        for (const entry of data.logs) {
          if (!entry) continue;
          appendLog('重新同步', entry.status === 'error' ? 'error' : 'warn', `${entry.step || '重新同步'}：${entry.detail || ''}`);
        }
      }
      clearPendingImport();
      dispatchConfigRestored(data.config);
      showBanner(`本地已恢复，但重新同步失败：${error.message}（已加载恢复后的配置，请检查后手动刷新页面）`, 'err', { persistent: true });
      return;
    }
    if (error && error.code === 'TIMEOUT') {
      // 超时后服务端可能仍在恢复，保持禁用并清空待导入，避免重复覆盖
      clearPendingImport();
      appendLog('导入备份', 'error', error.message);
      showBanner('导入请求超时，操作可能仍在服务端进行，请稍后刷新确认；请勿重复导入', 'err', { persistent: true });
      return;
    }
    appendLog('导入备份', 'error', error.message);
    showBanner(`导入失败：${error.message}`, 'err');
    setImportEnabled(true);
  }
}

export function initBackupUI() {
  if (backupBound) return;
  backupBound = true;
  const exportBtn = document.getElementById('backup-export');
  if (exportBtn) exportBtn.addEventListener('click', handleExport);
  const previewBtn = document.getElementById('backup-preview');
  if (previewBtn) previewBtn.addEventListener('click', handlePreview);
  const importBtn = document.getElementById('backup-import');
  if (importBtn) {
    importBtn.disabled = true;
    importBtn.addEventListener('click', handleImport);
  }
  const fileInput = document.getElementById('backup-import-file');
  if (fileInput) fileInput.addEventListener('change', handleFileChange);
  const pickBtn = document.getElementById('backup-pick-file');
  if (pickBtn) {
    pickBtn.addEventListener('click', () => {
      const input = document.getElementById('backup-import-file');
      if (input && typeof input.click === 'function') input.click();
    });
  }
  const paste = document.getElementById('backup-paste');
  if (paste) {
    paste.addEventListener('input', () => {
      clearPendingImport();
    });
  }
}
