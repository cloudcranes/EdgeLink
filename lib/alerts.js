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
  return filtered.slice().sort((a, b) => {
    const aActive = a.status === 'active' ? 0 : 1;
    const bActive = b.status === 'active' ? 0 : 1;
    if (aActive !== bActive) return aActive - bActive;
    return timeMs(b.lastSeen) - timeMs(a.lastSeen);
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

function syncAlert({ kind, target, level, message, title } = {}, { now = Date.now(), notifyEvent, recoverEvent } = {}) {
  const k = String(kind == null ? '' : kind);
  const t = String(target == null ? '' : target);
  const iso = toIso(now);
  const list = readAlerts();
  const existing = findExisting(list, k, t);
  const hasLevel = level !== null && level !== undefined && String(level).trim() !== '';
  const nextLevel = hasLevel ? String(level) : '';
  const nextMessage = message === undefined || message === null ? undefined : String(message);
  const nextTitle = title === undefined || title === null ? undefined : String(title);

  let alert = null;
  let action = 'none';
  let changed = false;
  let notification = null;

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
      alert.lastNotifiedAt = null;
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
        // 升级为更严重等级后需重新确认，并按本次通知结果重新记录通知时间
        alert.ackedAt = null;
        alert.lastNotifiedAt = null;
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

    if (action === 'created' || action === 'escalated') {
      if (notifyEvent) {
        alert.lastNotifiedAt = iso;
        changed = true;
        notification = emitNotification(notifyEvent, {
          title: (nextTitle || nextMessage || alert.title || alert.message || ''),
          message: nextMessage !== undefined ? nextMessage : alert.message,
          target: `${k}:${t}`,
          level: alert.level,
          key: `alert:${k}:${t}:${alert.level}`,
        });
      }
    }
  } else if (existing && existing.status === 'active') {
    alert = existing;
    alert.status = 'resolved';
    alert.resolvedAt = iso;
    alert.lastSeen = iso;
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

function ackAlert(id) {
  const targetId = String(id == null ? '' : id);
  const list = readAlerts();
  const alert = list.find((item) => String(item.id) === targetId);
  if (!alert) throw new Error('找不到告警');
  alert.ackedAt = new Date().toISOString();
  writeAlerts(list);
  return alert;
}

module.exports = {
  ALERTS_FILE,
  readAlerts,
  writeAlerts,
  listAlerts,
  activeAlertCount,
  syncAlert,
  ackAlert,
};
