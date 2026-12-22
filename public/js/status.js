import { api } from './api.js';
import { state } from './state.js';
import { appendLog, refreshIcons } from './ui.js';

// 顶栏单项状态：失败/警告保留真实原因到 title 与 aria-label；移动端收成圆点时仍可长按/读屏获取全文
function setStatus(id, text, tone, detail) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = text;
  el.className = `status-value ${tone || ''}`.trim();
  const title = detail ? `${text}：${detail}` : text;
  el.title = title;
  if (typeof el.setAttribute === 'function') el.setAttribute('aria-label', title);
}

function savedGatewayPort() {
  const port = Number(state.config?.gateway?.listenPort);
  return Number.isFinite(port) && port > 0 ? port : 8443;
}

function renderStatus(status) {
  const { lucky, esa, gateway } = status;

  if (!lucky.configured) {
    setStatus('status-lucky', '未配置');
  } else if (lucky.ok) {
    setStatus('status-lucky', `已连接 · ${lucky.managedProxies} 条子规则`, 'ok');
  } else {
    setStatus('status-lucky', '连接失败', 'err', lucky.error || '原因未知');
  }

  if (!esa.configured) {
    setStatus('status-esa', '未配置');
  } else if (esa.ok) {
    setStatus('status-esa', `已连接 · ${esa.managedRules} 条回源规则`, 'ok');
  } else {
    setStatus('status-esa', '连接失败', 'err', esa.error || '原因未知');
  }

  const port = savedGatewayPort();
  if (gateway.listening) {
    setStatus('status-gateway', `监听中 · 端口 ${port}`, 'ok');
  } else {
    const text = gateway.error || '未监听';
    setStatus('status-gateway', text, 'warn', gateway.error && gateway.error !== text ? gateway.error : '');
  }
}

// options.silent：自动刷新使用，不切换按钮 loading/图标，避免每 60s 闪烁
export async function refreshStatus(options = {}) {
  const silent = Boolean(options && options.silent === true);
  const button = document.getElementById('refresh-status');
  // refreshIcons 会把 <i data-lucide> 替换为 <svg data-lucide>，必须每次重新查询当前图标节点
  const setIcon = (name) => {
    if (!button) return;
    const icon = button.querySelector('i, svg[data-lucide]');
    if (icon) icon.setAttribute('data-lucide', name);
    refreshIcons();
  };
  if (button && !silent) {
    button.disabled = true;
    button.classList.add('is-loading');
    setIcon('loader-circle');
  }
  try {
    const data = await api.fetchStatus();
    renderStatus(data.status);
  } catch (error) {
    appendLog('运行状态', 'error', error.message);
    // 失败时也要更新状态条（若存在），否则一直停在「检测中…」
    const errText = `检测失败：${error.message}`;
    setStatus('status-lucky', errText, 'err', error.message);
    setStatus('status-esa', errText, 'err', error.message);
    setStatus('status-gateway', errText, 'err', error.message);
  } finally {
    if (button && !silent) {
      button.disabled = false;
      button.classList.remove('is-loading');
      setIcon('refresh-cw');
    }
  }
}
