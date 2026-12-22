import { api } from './api.js';
import { getDiffAppIds, normalizeDiff, showDiffModal } from './diff-ui.js';
import { appendLog, confirmDialog, escapeHtml, showBanner } from './ui.js';

const $ = (id) => document.getElementById(id);

function fmtTime(iso) {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    return d.toLocaleString('zh-CN', { hour12: false });
  } catch {
    return iso;
  }
}

export async function refreshSnapshots() {
  const container = $('snapshot-list');
  if (!container) return;
  try {
    const data = await api.listSnapshots();
    const snaps = data.snapshots || [];
    if (snaps.length === 0) {
      container.innerHTML = '<div class="empty-state"><i data-lucide="folder-open"></i><span>暂无快照（部署时自动创建）</span></div>';
      window.lucide?.createIcons();
      return;
    }
    container.innerHTML = snaps
      .map(
        (s) => `
      <div class="snapshot-item">
        <div class="snapshot-info">
          <strong>${escapeHtml(s.label || '部署前快照')}</strong>
          <span>${escapeHtml(fmtTime(s.time))} · ${s.apps} 个应用</span>
        </div>
        <button class="btn" type="button" data-restore="${escapeHtml(s.file)}" title="恢复到该快照">
          <i data-lucide="rotate-ccw"></i>
          <span>回滚</span>
        </button>
      </div>`,
      )
      .join('');
    window.lucide?.createIcons();
  } catch (error) {
    container.innerHTML = `<div class="empty-state"><i data-lucide="alert-circle"></i><span>快照加载失败：${escapeHtml(error.message)}</span></div>`;
    window.lucide?.createIcons();
  }
}

// 本地已恢复但重新同步失败时，通知主流程加载恢复后的配置（不自动刷新掩盖错误）
function dispatchConfigRestored(config) {
  if (typeof document === 'undefined' || typeof document.dispatchEvent !== 'function') return;
  try {
    document.dispatchEvent(new CustomEvent('config-restored', { detail: { config } }));
  } catch {
    // 事件派发失败不影响错误提示
  }
}

const RESTORE_NOTICE =
  '恢复快照将覆盖当前配置（恢复前会自动备份当前配置为快照）。注意：回滚只恢复本地配置，快照不含远端状态，Lucky/ESA 远端状态不会自动回退；已删除的 ESA/DDNS 记录不会找回。';

export async function restoreSnapshot(file, triggerBtn = null) {
  // 回滚前先加载差异预览：默认只恢复本地配置；勾选「恢复后重新同步到 Lucky/ESA」才在恢复后执行全量 plan/apply。
  // 应用选择：默认全选；部分勾选时传 appIds 做选择性恢复，全选或 diff 无应用差异时按整包恢复（不传 appIds）。
  const originalHtml = triggerBtn ? triggerBtn.innerHTML : '';
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.innerHTML = '<i data-lucide="loader-circle"></i><span>加载差异…</span>';
    window.lucide?.createIcons();
  }
  try {
    let diffData;
    try {
      diffData = await api.snapshotDiff(file);
    } catch (error) {
      appendLog('回滚快照', 'error', `快照差异加载失败：${error.message}`);
      showBanner(`快照差异加载失败：${error.message}`, 'err', { persistent: true });
      return;
    }
    const diff = normalizeDiff(diffData);
    const allAppIds = getDiffAppIds(diff);
    const answer = await showDiffModal(diff, {
      title: '快照差异预览',
      message: RESTORE_NOTICE,
      okLabel: '恢复',
      cancelLabel: '取消',
      danger: true,
      selectable: true,
      checkbox: {
        label: '恢复后重新同步到 Lucky/ESA（会按恢复后的配置全量部署，可能需要较长时间）',
        checked: false,
      },
    });
    if (!answer || !answer.confirmed) {
      return;
    }
    const redeploy = answer.redeploy === true;
    const selectedRaw = Array.isArray(answer.appIds) ? answer.appIds.map(String) : [];
    const selectedIds = allAppIds.filter((id) => selectedRaw.includes(id));
    // 差异含应用但一个都未勾选：不能当作整包恢复，也不能发送空 appIds（后端必 400）
    if (allAppIds.length > 0 && selectedIds.length === 0) {
      appendLog('回滚快照', 'warn', '请至少选择一个应用');
      showBanner('请至少选择一个应用，或取消本次恢复', 'err');
      return;
    }
    const allSelected = allAppIds.length === 0 || selectedIds.length === allAppIds.length;
    const restoreOpts = redeploy ? { redeploy: true } : {};
    if (!allSelected) restoreOpts.appIds = selectedIds;
    try {
      const data = await api.restoreSnapshot(file, restoreOpts);
      refreshSnapshots().catch(() => {});
      // 重新同步逐应用结果：部分失败时仍已恢复本地配置，必须显式提示失败项而非当成功刷新
      const deployedItems = Array.isArray(data?.deployed?.items) ? data.deployed.items : [];
      const failedItems = deployedItems.filter((item) => item && item.status !== 'ok');
      if (failedItems.length > 0) {
        appendLog(
          '回滚快照',
          'warn',
          `快照已恢复，但重新同步部分失败：成功 ${deployedItems.length - failedItems.length}，异常 ${failedItems.length}`,
        );
        for (const item of failedItems) {
          appendLog(
            '回滚快照',
            item.status === 'failed' ? 'error' : 'warn',
            `${item.appId || item.id || '未知应用'}：${item.error || '部分步骤失败'}`,
          );
        }
        if (data.config) dispatchConfigRestored(data.config);
        const failedText = failedItems
          .map((item) => `${item.appId || item.id || '未知应用'}${item.error ? `（${item.error}）` : ''}`)
          .join('、');
        showBanner(
          `快照已恢复，但重新同步部分失败：${failedText}（已加载恢复后的配置，请检查后手动刷新页面）`,
          'err',
          { persistent: true },
        );
        return;
      }
      if (data.redeploy && data.deployed) {
        const items = data.deployed.items || [];
        appendLog('回滚快照', 'ok', `已恢复并重新同步 ${items.length} 个应用`);
      }
      appendLog('回滚快照', 'ok', data.message);
      showBanner(data.message || '快照已恢复，正在重新加载…', 'ok', { persistent: true });
      window.setTimeout(() => location.reload(), 1500);
    } catch (error) {
      refreshSnapshots().catch(() => {});
      // 服务端 500 响应会带 config/backup/requiresSync/logs 等结构化字段（request 已保留 error.status / error.data）
      const payload = error && error.data && typeof error.data === 'object' ? error.data : null;
      const locallyRestored = !!(payload && (payload.config || payload.requiresSync || payload.restored || payload.backup));
      if (locallyRestored) {
        const message = error.message || '重新同步失败';
        appendLog('回滚快照', 'error', message);
        for (const entry of Array.isArray(payload.logs) ? payload.logs : []) {
          appendLog(
            '回滚快照',
            entry && entry.status === 'error' ? 'error' : 'warn',
            `${entry?.step || '重新同步'}：${entry?.detail || ''}`,
          );
        }
        if (payload.config) dispatchConfigRestored(payload.config);
        showBanner(
          `本地已恢复，但重新同步失败：${message}（已加载恢复后的配置，请检查后手动刷新页面）`,
          'err',
          { persistent: true },
        );
        return;
      }
      appendLog('回滚快照', 'error', error.message);
      showBanner(error.message, 'err', { persistent: true });
    }
  } finally {
    if (triggerBtn) {
      triggerBtn.disabled = false;
      triggerBtn.innerHTML = originalHtml;
      window.lucide?.createIcons();
    }
  }
}

export async function runAudit() {
  const box = $('audit-result');
  if (!box) return;
  box.hidden = false;
  box.innerHTML = '<div class="empty-state"><i data-lucide="loader-circle"></i><span>巡检中…</span></div>';
  window.lucide?.createIcons();
  try {
    const data = await api.audit();
    const { summary, issues } = data;
    const errs = issues.filter((i) => i.level === 'error');
    const warns = issues.filter((i) => i.level === 'warn');
    if (issues.length === 0) {
      box.innerHTML = `<div class="audit-ok"><i data-lucide="check-circle"></i><span>一致：${summary.apps} 个应用、${summary.luckyRules} 条 Lucky 子规则、${summary.esaDomains} 个 ESA 加速域名全部匹配</span></div>`;
      appendLog('一致性巡检', 'ok', `无差异（应用 ${summary.apps}，Lucky ${summary.luckyRules}，ESA ${summary.esaDomains}）`);
    } else {
      box.innerHTML = `
        <div class="audit-summary">发现 ${errs.length} 个问题、${warns.length} 个警告
          <button id="audit-fix-btn" class="btn btn-secondary" type="button" ${errs.length ? '' : 'disabled'} title="按面板配置补齐 Lucky 子规则、ESA 加速域名和 Lucky CNAME">
            <i data-lucide="wrench"></i><span>一键修复</span>
          </button>
        </div>
        ${issues
          .map(
            (i) => `<div class="audit-item ${i.level}">
              <i data-lucide="${i.level === 'error' ? 'x-circle' : i.level === 'warn' ? 'alert-triangle' : 'info'}"></i>
              <span>${escapeHtml(i.app ? `[${i.app}] ` : '')}${escapeHtml(i.detail)}</span>
            </div>`,
          )
          .join('')}`;
      appendLog('一致性巡检', errs.length ? 'error' : 'warn', `${errs.length} 问题 / ${warns.length} 警告`);
    }
    window.lucide?.createIcons();
  } catch (error) {
    box.innerHTML = `<div class="audit-item error"><i data-lucide="x-circle"></i><span>${escapeHtml(error.message)}</span></div>`;
    appendLog('一致性巡检', 'error', error.message);
    window.lucide?.createIcons();
  }
}

export async function fixAudit() {
  const box = $('audit-result');
  if (!box) return;
  const ok = await confirmDialog({ title: '一键修复', message: '按面板配置修复全部差异？会创建/更新 Lucky 子规则与 ESA 记录。', okLabel: '修复' });
  if (!ok) return;
  const btn = box.querySelector('#audit-fix-btn');
  if (btn) {
    btn.disabled = true;
    btn.querySelector('span').textContent = '修复中…';
  }
  try {
    const data = await api.auditFix(null);
    // 修复步骤日志由服务端 SSE 实时推送，避免重复
    showBanner(data.message || '修复完成', data.errors && data.errors.length ? 'err' : 'ok');
    if (data.fixed && data.fixed.length) {
      appendLog('一键修复', 'ok', `已修复：${data.fixed.join('、')}`);
    }
    if (data.errors && data.errors.length) {
      appendLog('一键修复', 'error', `失败：${data.errors.map((e) => `${e.app}: ${e.message}`).join('；')}`);
    }
    runAudit(); // 修复后重新巡检
  } catch (error) {
    box.innerHTML = `<div class="audit-item error"><i data-lucide="x-circle"></i><span>${escapeHtml(error.message)}</span></div>`;
    appendLog('一键修复', 'error', error.message);
    window.lucide?.createIcons();
  }
}

export async function runPortPrecheck() {
  const box = $('audit-result');
  if (!box) return;
  box.hidden = false;
  box.innerHTML = '<div class="empty-state"><i data-lucide="loader-circle"></i><span>正在读取 Lucky 规则…</span></div>';
  window.lucide?.createIcons();
  try {
    const data = await api.portPrecheck();
    const parts = [];
    if (data.gatewayClash && data.gatewayClash.length) {
      parts.push(`<div class="audit-item error"><i data-lucide="x-circle"></i><span>网关端口 ${escapeHtml(String(data.gatewayPort))} 被 Lucky 规则「${escapeHtml(data.gatewayClash.join('、'))}」占用</span></div>`);
    } else {
      parts.push(`<div class="audit-ok"><i data-lucide="check-circle"></i><span>网关端口 ${escapeHtml(String(data.gatewayPort))} 无占用冲突</span></div>`);
    }
    for (const c of data.conflicts || []) {
      parts.push(`<div class="audit-item warn"><i data-lucide="alert-triangle"></i><span>端口 ${escapeHtml(c.listen)} 被多个规则占用：${escapeHtml(c.rules.join('、'))}</span></div>`);
    }
    box.innerHTML = parts.join('') || '<div class="audit-ok"><i data-lucide="check-circle"></i><span>未发现端口冲突</span></div>';
    appendLog('端口预检', data.gatewayClash && data.gatewayClash.length ? 'error' : 'ok', `网关 ${escapeHtml(String(data.gatewayPort))}${data.conflicts && data.conflicts.length ? `，另有 ${data.conflicts.length} 处重复端口` : ''}`);
    window.lucide?.createIcons();
  } catch (error) {
    box.innerHTML = `<div class="audit-item error"><i data-lucide="x-circle"></i><span>${escapeHtml(error.message)}</span></div>`;
    appendLog('端口预检', 'error', error.message);
    window.lucide?.createIcons();
  }
}

export function bindMaintenance(root) {
  if (!root) return;
  root.addEventListener('click', (event) => {
    const restoreBtn = event.target.closest('button[data-restore]');
    if (restoreBtn) {
      restoreSnapshot(restoreBtn.dataset.restore, restoreBtn);
    }
  });
}
