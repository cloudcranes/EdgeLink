// 统一告警存储与同步：alerts.json 持久化、告警生命周期（新建/升级/恢复/再激活）与主动通知。
// 依赖：node:fs、node:path、node:crypto、./config（CONFIG_PATH）、./notify（emit）。
// 文件结构：{ alerts: [...] }；所有时间字段使用 ISO 字符串。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { CONFIG_PATH } = require('./config');
const notify = require('./notify');

const ALERTS_FILE = path.join(path.dirname(CONFIG_PATH), 'alerts.json');

function chmodBestEffort(target, mode) {
  try {
    fs.chmodSync(target, mode);
  } catch {
    // 忽略：权限收紧失败不阻断读写（Windows 等平台不支持 POSIX mode 位）
  }
}

function backupCorrupt(reason) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, '');
  const rand = crypto.randomBytes(3).toString('hex');
  const backupPath = path.join(path.dirname(ALERTS_FILE), `alerts.json.corrupt-${stamp}-${rand}`);
  try {
    // 直接将损坏文件重命名为备份：原路径不再存在，后续读取不会重复备份，下次写入即可重建有效文件
    fs.renameSync(ALERTS_FILE, backupPath);
    chmodBestEffort(backupPath, 0o600);
    console.warn(`alerts.json 解析失败（已备份为 ${path.basename(backupPath)}）: ${reason}`);
    return;
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      console.warn(`alerts.json 解析失败: ${reason}`);
      return;
    }
  }
  // rename 失败时回退为复制备份，并立即写回有效空文件避免每次读取重复备份
  try {
    fs.copyFileSync(ALERTS_FILE, backupPath);
    chmodBestEffort(backupPath, 0o600);
    console.warn(`alerts.json 解析失败（已备份为 ${path.basename(backupPath)}）: ${reason}`);
    writeAlerts([]);
  } catch {
    // 备份失败不阻断：读取方仍返回空列表
    console.warn(`alerts.json 解析失败: ${reason}`);
  }
}

function readAlerts() {
  let raw;
  try {
    raw = fs.readFileSync(ALERTS_FILE, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    console.warn(`alerts.json 读取失败: ${error && error.message ? error.message : String(error)}`);
    return [];
  }
  try {
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.filter((item) => item && typeof item === 'object');
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.alerts)) {
      return parsed.alerts.filter((item) => item && typeof item === 'object');
    }
    backupCorrupt('结构无效（缺少 alerts 数组）');
    return [];
  } catch (error) {
    backupCorrupt(error && error.message ? error.message : String(error));
    return [];
  }
}

function writeAlerts(list) {
  const file = ALERTS_FILE;
  const dir = path.dirname(file);
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const alerts = Array.isArray(list)
    ? list
    : list && Array.isArray(list.alerts)
      ? list.alerts
      : [];
  const payload = { alerts };
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodBestEffort(dir, 0o700);
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
    chmodBestEffort(file, 0o600);
    return true;
  } catch (error) {
    console.warn(`alerts.json 写入失败: ${error && error.message ? error.message : String(error)}`);
    try {
      fs.unlinkSync(tmp);
    } catch {
      // 临时文件可能未创建，忽略清理失败
    }
    return false;
  }
}

function timeMs(iso) {
  const ms = Date.parse(String(iso || ''));
  return Number.isFinite(ms) ? ms : 0;
}

function listAlerts(filter = {}) {
  const status = typeof filter === 'string' ? filter : filter && filter.status;
  const list = readAlerts();
  const filtered =
    status === 'active' || status === 'resolved'
      ? list.filter((item) => item.status === status)
      : list;
  return filtered
    .slice()
    .sort((a, b) => {
      const aActive = a.status === 'active' ? 0 : 1;
      const bActive = b.status === 'active' ? 0 : 1;
      if (aActive !== bActive) return aActive - bActive;
      return timeMs(b.lastSeen) - timeMs(a.lastSeen);
    })
    .map((item) => {
      const out = { ...item };
      refreshAlertFields(out);
      return out;
    });
}

function activeAlertCount() {
  return readAlerts().filter((item) => item.status === 'active').length;
}

function toIso(now) {
  if (now instanceof Date) return now.toISOString();
  if (typeof now === 'string' && now.trim()) {
    const parsed = Date.parse(now.trim());
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  const ms = Number(now);
  return new Date(Number.isFinite(ms) ? ms : Date.now()).toISOString();
}

function findExisting(list, kind, target) {
  const active = list.find(
    (item) => item.kind === kind && item.target === target && item.status === 'active',
  );
  if (active) return active;
  const resolved = list
    .filter((item) => item.kind === kind && item.target === target)
    .sort((a, b) => timeMs(b.lastSeen) - timeMs(a.lastSeen));
  return resolved[0] || null;
}

function emitNotification(event, payload) {
  try {
    return Promise.resolve(notify.emit(event, payload)).catch(() => ({}));
  } catch {
    return Promise.resolve({});
  }
}

// 在途通知去重：同一 alert 同一次发送完成前，后续 syncAlert 不重复触发重试
const notifyInFlight = new Set();

function notifyCooldownMs() {
  try {
    const { readConfig } = require('./config');
    const cfg = readConfig();
    const raw = Number(cfg && cfg.notifications ? cfg.notifications.cooldownSec : NaN);
    if (Number.isFinite(raw) && raw >= 0) return raw * 1000;
  } catch {
    // 配置读取失败按默认冷却窗口处理
  }
  return 300000;
}

function interpretNotifyResult(result) {
  const results = result && Array.isArray(result.results) ? result.results : [];
  const okCount = results.filter((item) => item && item.ok).length;
  const success = okCount > 0 || Number(result && result.okCount) > 0;
  const skipped = result && typeof result.skipped === 'string' ? result.skipped : '';
  let error = '';
  if (!success) {
    if (skipped) {
      error = `通知跳过: ${skipped}`;
    } else {
      const failed = results.find((item) => item && !item.ok);
      error = (failed && failed.error) || (result && result.error) || '通知发送失败';
    }
  }
  return { attempted: results.length > 0, success, skipped, error, results, okCount };
}

function resetNotifyState(alert) {
  alert.lastNotifiedAt = null;
  alert.notifyFailed = false;
  alert.notifyAttempts = 0;
  alert.lastNotifyAttemptAt = null;
  alert.lastNotifyError = '';
}

// 告警记录新字段兜底：旧数据缺失时补默认值（silenced/remindCount/escalatedAt）
function refreshAlertFields(alert) {
  if (!alert || typeof alert !== 'object') return alert;
  if (typeof alert.silenced !== 'boolean') alert.silenced = alert.silenced === true;
  const reminders = Number(alert.remindCount);
  alert.remindCount =
    Number.isFinite(reminders) && reminders >= 0 ? Math.floor(reminders) : 0;
  if (alert.escalatedAt === undefined) alert.escalatedAt = null;
  return alert;
}

function resetAlertCycleFields(alert) {
  alert.silenced = false;
  alert.remindCount = 0;
  alert.escalatedAt = null;
}

// 读取告警相关配置（失败回退默认值，避免配置短暂损坏导致告警流程崩溃）
function readAlertSettings() {
  try {
    const { readConfig } = require('./config');
    const cfg = readConfig();
    const src = cfg && cfg.alerts && typeof cfg.alerts === 'object' ? cfg.alerts : {};
    const toNum = (value, fallback) => {
      const num = Number(value);
      return Number.isFinite(num) ? num : fallback;
    };
    return {
      enabled: src.enabled !== false,
      maintenanceWindows: Array.isArray(src.maintenanceWindows) ? src.maintenanceWindows : [],
      renotifyMin: Math.max(0, toNum(src.renotifyMin, 0)),
      maxReminders: Math.max(0, Math.floor(toNum(src.maxReminders, 3))),
      escalateAfterMin: Math.max(0, toNum(src.escalateAfterMin, 0)),
    };
  } catch {
    return {
      enabled: true,
      maintenanceWindows: [],
      renotifyMin: 0,
      maxReminders: 3,
      escalateAfterMin: 0,
    };
  }
}

function maintenanceBoundMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value.trim());
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

// 判断告警在 nowMs 是否命中维护窗口（闭区间 [start, end]；notifyCritical:true 时 critical 不静默）
function isAlertSilencedByWindows(alert, windows, nowMs) {
  if (!alert || !Array.isArray(windows)) return false;
  const kind = alert.kind == null ? '' : String(alert.kind);
  const target = alert.target == null ? '' : String(alert.target);
  const level = alert.level == null ? '' : String(alert.level);
  for (const win of windows) {
    if (!win || typeof win !== 'object' || win.enabled === false) continue;
    const startMs = maintenanceBoundMs(win.start);
    const endMs = maintenanceBoundMs(win.end);
    if (startMs === null || endMs === null) continue;
    if (nowMs < startMs || nowMs > endMs) continue;
    const kinds = Array.isArray(win.kinds) ? win.kinds : [];
    if (kinds.length > 0 && !kinds.includes(kind)) continue;
    const appIds = Array.isArray(win.appIds) ? win.appIds : [];
    if (appIds.length > 0 && !appIds.includes(target)) continue;
    if (level === 'critical' && win.notifyCritical === true) continue;
    return true;
  }
  return false;
}

function applyNotifyAttemptFields(alert, iso, outcome) {
  alert.notifyAttempts = (Number(alert.notifyAttempts) || 0) + 1;
  alert.notifyFailed = outcome.success !== true;
  alert.lastNotifyError = outcome.success ? '' : outcome.error || '';
  if (outcome.success) {
    alert.lastNotifiedAt = iso;
    alert.lastNotifyAttemptAt = iso;
  } else if (outcome.attempted) {
    // 真实渠道尝试全失败：记录尝试时间，后续 syncAlert 需等待通知冷却窗口后再重试
    alert.lastNotifyAttemptAt = iso;
  } else {
    // skipped（disabled/no-channels/cooldown/error）：未真正尝试，不消耗失败冷却，后续启用渠道可立即重试
    alert.lastNotifyAttemptAt = null;
  }
}

// 通知异步完成后才回写 lastNotifiedAt / 失败标记：重新读取 alerts.json 定位同 id，避免覆盖并发告警变更
function persistNotifyOutcome(alertId, iso, outcome) {
  const list = readAlerts();
  const alert = list.find((item) => String(item.id) === String(alertId));
  if (!alert) return;
  refreshAlertFields(alert);
  applyNotifyAttemptFields(alert, iso, outcome);
  writeAlerts(list);
}

function startAlertNotification(event, payload, alertId, key, iso) {
  notifyInFlight.add(key);
  const promise = emitNotification(event, payload)
    .then((result) => {
      const outcome = interpretNotifyResult(result);
      if (alertId) persistNotifyOutcome(alertId, iso, outcome);
      return outcome;
    })
    .finally(() => {
      notifyInFlight.delete(key);
    });
  return promise;
}

const ALERT_NOTIFY_FIELDS = {
  notifyFailed: false,
  notifyAttempts: 0,
  lastNotifyAttemptAt: null,
  lastNotifyError: '',
};

function syncAlert({ kind, target, level, message, title } = {}, { now = Date.now(), notifyEvent, recoverEvent } = {}) {
  const k = String(kind == null ? '' : kind);
  const t = String(target == null ? '' : target);
  const iso = toIso(now);
  const nowMs = timeMs(iso) || Date.now();
  const alertSettings = readAlertSettings();
  const list = readAlerts();
  const existing = findExisting(list, k, t);
  if (existing) refreshAlertFields(existing);
  const hasLevel = level !== null && level !== undefined && String(level).trim() !== '';
  const nextLevel = hasLevel ? String(level) : '';
  const nextMessage = message === undefined || message === null ? undefined : String(message);
  const nextTitle = title === undefined || title === null ? undefined : String(title);

  let alert = null;
  let action = 'none';
  let changed = false;
  let notification = null;
  let notificationKey = '';

  if (hasLevel) {
    if (!existing) {
      alert = {
        id: crypto.randomBytes(8).toString('hex'),
        kind: k,
        target: t,
        level: nextLevel,
        status: 'active',
        message: nextMessage || '',
        title: nextTitle || nextMessage || '',
        firstSeen: iso,
        lastSeen: iso,
        lastNotifiedAt: null,
        ackedAt: null,
        resolvedAt: null,
        silenced: false,
        remindCount: 0,
        escalatedAt: null,
        ...ALERT_NOTIFY_FIELDS,
      };
      list.push(alert);
      action = 'created';
      changed = true;
    } else if (existing.status === 'resolved') {
      alert = existing;
      alert.status = 'active';
      alert.level = nextLevel;
      alert.message = nextMessage || '';
      alert.title = nextTitle !== undefined ? nextTitle : alert.title || '';
      alert.firstSeen = iso;
      alert.lastSeen = iso;
      alert.resolvedAt = null;
      alert.ackedAt = null;
      resetNotifyState(alert);
      resetAlertCycleFields(alert);
      action = 'created';
      changed = true;
    } else {
      alert = existing;
      const isEscalation = existing.level === 'warn' && nextLevel === 'critical';
      if (isEscalation) {
        alert.level = 'critical';
        if (nextMessage !== undefined) alert.message = nextMessage;
        if (nextTitle !== undefined) alert.title = nextTitle;
        alert.lastSeen = iso;
        // 升级为更严重等级后需重新确认，重置失败标记并按本次通知结果重新记录通知时间
        alert.ackedAt = null;
        resetNotifyState(alert);
        resetAlertCycleFields(alert);
        action = 'escalated';
        changed = true;
      } else {
        // 同级或降级（保持已有最高等级 critical，不使用低等级文案覆盖 critical 告警），按实际变化写盘
        const isDowngrade = existing.level === 'critical' && nextLevel !== 'critical';
        if (!isDowngrade) {
          if (nextMessage !== undefined && alert.message !== nextMessage) {
            alert.message = nextMessage;
            changed = true;
          }
          if (nextTitle !== undefined && alert.title !== nextTitle) {
            alert.title = nextTitle;
            changed = true;
          }
        }
        if (alert.lastSeen !== iso) {
          alert.lastSeen = iso;
          changed = true;
        }
        action = 'unchanged';
      }
    }

    // 维护窗口静默判定：命中窗口仍正常记录/更新告警，但跳过外部通知且不写 lastNotifiedAt
    const wasSilenced = alert.silenced === true;
    const silencedNow = isAlertSilencedByWindows(
      alert,
      alertSettings.maintenanceWindows,
      nowMs,
    );
    if (alert.silenced !== silencedNow) {
      alert.silenced = silencedNow;
      changed = true;
    }

    if (notifyEvent && (action === 'created' || action === 'escalated')) {
      changed = true;
      if (!alert.silenced) {
        const key = `alert:${k}:${t}:${alert.level}`;
        notificationKey = `${k}\u0000${t}`;
        notification = startAlertNotification(
          notifyEvent,
          {
            title: nextTitle || nextMessage || alert.title || alert.message || '',
            message: nextMessage !== undefined ? nextMessage : alert.message,
            target: `${k}:${t}`,
            level: alert.level,
            key: `alert:${k}:${t}:${alert.level}`,
          },
          alert.id,
          notificationKey,
          iso,
        );
      }
    } else if (
      action === 'unchanged' &&
      notifyEvent &&
      !alert.silenced &&
      (alert.notifyFailed === true || wasSilenced)
    ) {
      const dedupeKey = `${k}\u0000${t}`;
      let retryAllowed = !notifyInFlight.has(dedupeKey);
      const lastAttemptMs = timeMs(alert.lastNotifyAttemptAt);
      if (retryAllowed && lastAttemptMs > 0) {
        const nowMsValue = timeMs(iso);
        if (nowMsValue - lastAttemptMs < notifyCooldownMs()) retryAllowed = false;
      }
      if (retryAllowed) {
        notificationKey = dedupeKey;
        notification = startAlertNotification(
          notifyEvent,
          {
            title: nextTitle || alert.title || alert.message || '',
            message: nextMessage !== undefined ? nextMessage : alert.message,
            target: `${k}:${t}`,
            level: alert.level,
            key: `alert:${k}:${t}:${alert.level}`,
          },
          alert.id,
          notificationKey,
          iso,
        );
      }
    }
  } else if (existing && existing.status === 'active') {
    alert = existing;
    alert.status = 'resolved';
    alert.resolvedAt = iso;
    alert.lastSeen = iso;
    alert.silenced = false;
    action = 'recovered';
    changed = true;
    if (recoverEvent) {
      notification = emitNotification(recoverEvent, {
        title: nextTitle || alert.title || '',
        message: nextMessage || '',
        target: t,
        key: `alert-recovered:${k}:${t}`,
      });
    }
  } else {
    return { alert: existing || null, action: 'none' };
  }

  if (changed) writeAlerts(list);
  const result = { alert, action };
  if (notification) {
    Object.defineProperty(result, '__notifyPromise', {
      value: notification,
      enumerable: false,
      configurable: true,
    });
  }
  return result;
}

// 通用陈旧告警对账：对 active 的指定 kind 告警，若 target 不再有效则以 level:null 恢复
function resolveStaleAlerts(kind, isValidTarget, { now = Date.now() } = {}) {
  const active = readAlerts().filter(
    (item) => item && item.kind === kind && item.status === 'active',
  );
  const resolved = [];
  for (const alert of active) {
    const target = String(alert.target == null ? '' : alert.target);
    let valid = false;
    try {
      valid = isValidTarget(target) === true;
    } catch {
      valid = true;
    }
    if (valid) continue;
    const result = syncAlert({ kind, target, level: null, message: '', title: '' }, { now });
    if (result && result.action === 'recovered') resolved.push(target);
  }
  return resolved;
}

// C6/C8：对账 active 的 app_failure 告警与当前配置应用（probeOnly 时仅保留启用 ESA 探测的应用）
function reconcileAppFailureAlerts(config, { now = Date.now(), probeOnly = false } = {}) {
  const apps = Array.isArray(config) ? config : config && Array.isArray(config.apps) ? config.apps : [];
  const valid = new Set();
  for (const app of apps) {
    if (!app || app.id == null) continue;
    if (probeOnly && (app.esaEnabled === false || !app.prefix)) continue;
    valid.add(String(app.id));
  }
  return resolveStaleAlerts('app_failure', (target) => valid.has(target), { now });
}

function ackAlert(id) {
  const targetId = String(id == null ? '' : id);
  const list = readAlerts();
  const alert = list.find((item) => String(item.id) === targetId);
  if (!alert) throw new Error('找不到告警');
  alert.ackedAt = new Date().toISOString();
  writeAlerts(list);
  return alert;
}

// 全部确认：仅确认 active 且尚未确认的告警；ids 数组可选限定范围（重复/不存在忽略）
function ackAllAlerts(options = {}) {
  const opts = Array.isArray(options)
    ? { ids: options }
    : options && typeof options === 'object'
      ? options
      : {};
  const list = readAlerts();
  let idSet = null;
  if (Array.isArray(opts.ids)) {
    idSet = new Set(opts.ids.map((id) => String(id)));
  }
  const iso = toIso(opts.now === undefined ? Date.now() : opts.now);
  const actor = opts.actor && typeof opts.actor === 'object' ? opts.actor : null;
  let acked = 0;
  for (const alert of list) {
    if (!alert || alert.status !== 'active' || alert.ackedAt) continue;
    if (idSet && !idSet.has(String(alert.id))) continue;
    alert.ackedAt = iso;
    if (actor) alert.ackedBy = actor;
    refreshAlertFields(alert);
    acked += 1;
  }
  if (acked > 0) writeAlerts(list);
  return acked;
}

// 单条告警通知结果回写：重新读取告警文件，按成功/失败更新通知状态；提醒成功累加 remindCount，升级成功写 escalatedAt
async function runSweepNotification(event, alert, payload, iso, type) {
  let result;
  try {
    result = await notify.emit(event, payload);
  } catch {
    result = {};
  }
  const outcome = interpretNotifyResult(result);
  const list = readAlerts();
  const target = list.find((item) => String(item.id) === String(alert.id));
  if (target) {
    refreshAlertFields(target);
    applyNotifyAttemptFields(target, iso, outcome);
    if (outcome.success) {
      if (type === 'escalation') {
        target.escalatedAt = iso;
      } else if (type === 'reminder') {
        target.remindCount = (Number(target.remindCount) || 0) + 1;
      }
    }
    writeAlerts(list);
  }
  return outcome;
}

// 扫描活跃未确认告警：到期重复提醒（alert_reminder）与一次性升级通知（alert_escalated）。
// 维护窗口内静默（notifyCritical 例外）；仅通知成功时累计 remindCount / 写 lastNotifiedAt / escalatedAt。
async function sweepActiveAlerts({ now = Date.now() } = {}) {
  const iso = toIso(now);
  const nowMs = timeMs(iso) || Date.now();
  const settings = readAlertSettings();
  const summary = { reminders: 0, escalations: 0 };
  if (settings.enabled === false) return summary;

  const windows = settings.maintenanceWindows;
  const list = readAlerts();
  const candidates = [];
  let silenceChanged = false;
  for (const alert of list) {
    if (!alert || alert.status !== 'active' || alert.ackedAt) continue;
    refreshAlertFields(alert);
    const silencedNow = isAlertSilencedByWindows(alert, windows, nowMs);
    if (alert.silenced !== silencedNow) {
      alert.silenced = silencedNow;
      silenceChanged = true;
    }
    candidates.push(alert);
  }
  if (silenceChanged) writeAlerts(list);

  const renotifyMs = settings.renotifyMin > 0 ? settings.renotifyMin * 60 * 1000 : 0;
  const escalateMs = settings.escalateAfterMin > 0 ? settings.escalateAfterMin * 60 * 1000 : 0;
  const maxReminders = settings.maxReminders;

  for (const alert of candidates) {
    if (alert.silenced) continue;
    const kind = alert.kind == null ? '' : String(alert.kind);
    const target = alert.target == null ? '' : String(alert.target);
    const baseTitle = alert.title || alert.message || `${kind}:${target}`;
    const messageBase = alert.message || baseTitle;
    const firstMs = timeMs(alert.firstSeen) || timeMs(alert.lastSeen) || timeMs(alert.createdAt);
    const notifyTarget = `${kind}:${target}`;

    // 升级优先：达到阈值且尚未成功升级过，发送一次升级通知；成功写 escalatedAt
    if (
      escalateMs > 0 &&
      !alert.escalatedAt &&
      firstMs > 0 &&
      nowMs - firstMs >= escalateMs
    ) {
      const minutes = Math.max(0, Math.floor((nowMs - firstMs) / 60000));
      const outcome = await runSweepNotification(
        'alert_escalated',
        alert,
        {
          title: `告警升级：${baseTitle}`,
          message: `${messageBase}（已持续 ${minutes} 分钟仍未恢复）`,
          target: notifyTarget,
          level: alert.level,
          key: `alert-escalated:${alert.id}`,
        },
        iso,
        'escalation',
      );
      if (outcome.success) {
        summary.escalations += 1;
        alert.escalatedAt = iso;
        alert.lastNotifiedAt = iso;
      }
      continue;
    }

    if (!renotifyMs || maxReminders <= 0) continue;
    const remindCount = Number(alert.remindCount) || 0;
    if (remindCount >= maxReminders) continue;
    const refMs = timeMs(alert.lastNotifiedAt) || firstMs || timeMs(alert.lastSeen);
    if (!(refMs > 0) || nowMs - refMs < renotifyMs) continue;

    const outcome = await runSweepNotification(
      'alert_reminder',
      alert,
      {
        title: `告警提醒：${baseTitle}`,
        message: `${messageBase}（第 ${remindCount + 1} 次提醒）`,
        target: notifyTarget,
        level: alert.level,
        key: `alert-reminder:${alert.id}:${remindCount + 1}`,
      },
      iso,
      'reminder',
    );
    if (outcome.success) {
      summary.reminders += 1;
      alert.remindCount = remindCount + 1;
      alert.lastNotifiedAt = iso;
    }
  }
  return summary;
}

module.exports = {
  ALERTS_FILE,
  readAlerts,
  writeAlerts,
  listAlerts,
  activeAlertCount,
  syncAlert,
  resolveStaleAlerts,
  reconcileAppFailureAlerts,
  ackAlert,
  ackAllAlerts,
  sweepActiveAlerts,
};
