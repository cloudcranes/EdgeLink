// 配置差异计算：纯函数（不读写磁盘、不修改入参），供快照 diff / 恢复 dryRun / 配置导入 dryRun 复用。
// 输出形状：
// {
//   apps: { added: [{ id, name, prefix, customDomain }], removed: [...], changed: [{ id, name, fields: [{ field, before, after, secret? }] }] },
//   settings: [{ path, before, after, secret? }],
//   summary: { added, removed, changed, settings }
// }
// 所有凭据一律以 MASK 输出并标记 secret:true；panel.token 与 panel.tokens 永远排除在差异之外。

const { MASK } = require('./constants');

const SUMMARY_MAX = 300;
const EXCLUDED_TOP_KEYS = new Set(['apps', 'panel.token']);
const EXCLUDED_SETTING_PATHS = new Set(['panel.token', 'panel.tokens']);
// backup.remote 下除了这些显而易见的非凭据控制项之外，其余字段一律按凭据脱敏
const SAFE_REMOTE_KEYS = new Set([
  'enabled',
  'type',
  'provider',
  'method',
  'region',
  'bucket',
  'path',
  'prefix',
  'interval',
  'timeout',
  'verify',
  'insecure',
  'retention',
  'keep',
  'days',
  'schedule',
]);

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function lastKeyOf(path) {
  const parts = String(path || '').split('.');
  return parts[parts.length - 1] || '';
}

// 敏感字段名：覆盖 passpassword / secret / token / AK/SK / username / url 等常见凭据键
function isSensitiveKeyName(name) {
  const key = String(name == null ? '' : name);
  const lower = key.toLowerCase();
  if (lower === 'key' || lower === 'password' || lower === 'passwd' || lower === 'pass' || lower === 'pwd') {
    return true;
  }
  if (
    lower === 'secret' ||
    lower === 'token' ||
    lower === 'username' ||
    lower === 'account' ||
    lower === 'credential' ||
    lower === 'credentials' ||
    lower === 'authorization' ||
    lower === 'hmac' ||
    lower === 'salt' ||
    lower === 'hash' ||
    lower === 'passphrase' ||
    lower === 'apikey' ||
    lower === 'api_key' ||
    lower === 'accesskey' ||
    lower === 'accesskeyid' ||
    lower === 'accesskeysecret' ||
    lower === 'secretkey' ||
    lower === 'privatekey' ||
    lower === 'url' ||
    lower === 'uri' ||
    lower === 'endpoint' ||
    lower === 'webhook'
  ) {
    return true;
  }
  if (/(secret|token|password|passwd|passphrase|credential|apikey|accesskey|privatekey|hmac)$/i.test(key)) {
    return true;
  }
  if (/url$/i.test(key) && lower !== 'baseurl') return true;
  return false;
}

// 判断点分路径是否为敏感配置（供 diff 脱敏与测试复用）
function isSensitiveConfigPath(path) {
  const raw = String(path == null ? '' : path);
  if (!raw) return false;
  if (raw === 'panel.token' || raw === 'panel.tokens' || raw.startsWith('panel.tokens.')) return true;
  if (raw.startsWith('lucky.')) {
    const rest = raw.slice('lucky.'.length);
    if (
      rest === 'openToken' ||
      rest === 'account' ||
      rest === 'password' ||
      rest === 'basicAuth' ||
      rest === 'basicAuth.users' ||
      rest.startsWith('basicAuth.users.')
    ) {
      return true;
    }
  }
  if (raw === 'esa.accessKeySecret' || raw === 'esa.accessKeyId') return true;
  if (raw === 'notifications.channels' || raw.startsWith('notifications.channels.')) return true;
  if (raw.startsWith('backup.remote.')) {
    return !SAFE_REMOTE_KEYS.has(lastKeyOf(raw).toLowerCase());
  }
  if (raw.startsWith('audit.') && isSensitiveKeyName(lastKeyOf(raw))) return true;
  return isSensitiveKeyName(lastKeyOf(raw));
}

function isExcludedSettingPath(path) {
  return EXCLUDED_SETTING_PATHS.has(path) || path.startsWith('panel.tokens.');
}

function truncate(text, max = SUMMARY_MAX) {
  const value = String(text == null ? '' : text);
  if (value.length <= max) return value;
  return `${value.slice(0, max)}…`;
}

// 深比较：数组按顺序、对象键序无关；不修改入参
function stableEqual(a, b) {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  const aArr = Array.isArray(a);
  const bArr = Array.isArray(b);
  if (aArr !== bArr) return false;
  if (aArr) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!stableEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!stableEqual(a[key], b[key])) return false;
  }
  return true;
}

// 递归检测值内部是否包含敏感键名
function containsSensitive(value, seen) {
  const visited = seen || new WeakSet();
  if (!value || typeof value !== 'object') return false;
  if (visited.has(value)) return false;
  visited.add(value);
  try {
    if (Array.isArray(value)) return value.some((item) => containsSensitive(item, visited));
    return Object.keys(value).some(
      (key) => isSensitiveKeyName(key) || containsSensitive(value[key], visited),
    );
  } finally {
    visited.delete(value);
  }
}

// 深拷贝用于展示的值：敏感键名一律替换为 MASK，不修改原值
function sanitizeForDisplay(value, seen) {
  const visited = seen || new WeakSet();
  if (value === undefined || value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'number' || type === 'boolean') return value;
  if (type !== 'object') return String(value);
  if (visited.has(value)) return '[循环引用]';
  visited.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => sanitizeForDisplay(item, visited));
    const out = {};
    for (const key of Object.keys(value)) {
      if (isSensitiveKeyName(key)) out[key] = MASK;
      else out[key] = sanitizeForDisplay(value[key], visited);
    }
    return out;
  } finally {
    visited.delete(value);
  }
}

function summarizeValue(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return truncate(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    const sanitized = sanitizeForDisplay(value);
    if (typeof sanitized === 'string') return truncate(sanitized);
    return truncate(JSON.stringify(sanitized));
  } catch {
    return truncate(String(value));
  }
}

function settingLeafValue(value) {
  if (value === undefined || value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'number' || type === 'boolean') return value;
  return summarizeValue(value);
}

// 应用字段值：统一为可读字符串或 null
function readableAppValue(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return truncate(value);
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return truncate(String(value));
  }
  try {
    const sanitized = sanitizeForDisplay(value);
    if (typeof sanitized === 'string') return truncate(sanitized);
    return truncate(JSON.stringify(sanitized));
  } catch {
    return truncate(String(value));
  }
}

function normalizeAppRef(app) {
  const src = isPlainObject(app) ? app : {};
  return {
    id: src.id == null ? '' : String(src.id),
    name: src.name == null ? '' : String(src.name),
    prefix: src.prefix == null ? '' : String(src.prefix),
    customDomain: src.customDomain == null ? '' : String(src.customDomain),
  };
}

function indexApps(apps) {
  const map = new Map();
  for (const app of Array.isArray(apps) ? apps : []) {
    if (!isPlainObject(app)) continue;
    const id = app.id == null ? '' : String(app.id);
    if (!map.has(id)) map.set(id, app);
  }
  return map;
}

function diffApps(currentApps, nextApps) {
  const curMap = indexApps(currentApps);
  const nextMap = indexApps(nextApps);
  const added = [];
  const removed = [];
  const changed = [];

  for (const [id, app] of nextMap) {
    if (!curMap.has(id)) added.push(normalizeAppRef(app));
  }
  for (const [id, app] of curMap) {
    if (!nextMap.has(id)) removed.push(normalizeAppRef(app));
  }
  for (const [id, curApp] of curMap) {
    if (!nextMap.has(id)) continue;
    const nextApp = nextMap.get(id);
    const fields = [];
    const fieldNames = new Set([...Object.keys(curApp), ...Object.keys(nextApp)]);
    for (const field of fieldNames) {
      const beforeVal = curApp[field];
      const afterVal = nextApp[field];
      if (stableEqual(beforeVal, afterVal)) continue;
      const sensitive =
        isSensitiveKeyName(field) ||
        isSensitiveConfigPath(`apps.${id}.${field}`) ||
        containsSensitive(beforeVal) ||
        containsSensitive(afterVal);
      if (sensitive) {
        fields.push({ field, before: MASK, after: MASK, secret: true });
      } else {
        fields.push({
          field,
          before: readableAppValue(beforeVal),
          after: readableAppValue(afterVal),
        });
      }
    }
    if (fields.length > 0) {
      changed.push({
        id,
        name: nextApp.name != null ? String(nextApp.name) : curApp.name != null ? String(curApp.name) : '',
        fields,
      });
    }
  }
  return { added, removed, changed };
}

function walkSetting(beforeVal, afterVal, path, out) {
  if (isExcludedSettingPath(path) || stableEqual(beforeVal, afterVal)) return;
  const beforeObj = isPlainObject(beforeVal);
  const afterObj = isPlainObject(afterVal);
  if (beforeObj || afterObj) {
    const beforeMissing = beforeVal === undefined || beforeVal === null;
    const afterMissing = afterVal === undefined || afterVal === null;
    if ((beforeObj && (afterObj || afterMissing)) || (afterObj && (beforeObj || beforeMissing))) {
      const b = beforeObj ? beforeVal : {};
      const a = afterObj ? afterVal : {};
      const keys = new Set([...Object.keys(b), ...Object.keys(a)]);
      for (const key of keys) {
        walkSetting(b[key], a[key], path ? `${path}.${key}` : key, out);
      }
      return;
    }
  }
  // 数组整项输出：含凭据时 before/after 均为 MASK，并标记 secret:true
  const isArrayDiff = Array.isArray(beforeVal) || Array.isArray(afterVal);
  const sensitive =
    isSensitiveConfigPath(path) || containsSensitive(beforeVal) || containsSensitive(afterVal);
  if (sensitive) {
    out.push({ path, before: MASK, after: MASK, secret: true });
    return;
  }
  if (isArrayDiff) {
    out.push({ path, before: summarizeValue(beforeVal), after: summarizeValue(afterVal) });
    return;
  }
  out.push({ path, before: settingLeafValue(beforeVal), after: settingLeafValue(afterVal) });
}

function diffSettings(current, next) {
  const cur = isPlainObject(current) ? current : {};
  const nxt = isPlainObject(next) ? next : {};
  const settings = [];
  const keys = new Set([...Object.keys(cur), ...Object.keys(nxt)]);
  for (const key of keys) {
    if (EXCLUDED_TOP_KEYS.has(key) || isExcludedSettingPath(key)) continue;
    walkSetting(cur[key], nxt[key], key, settings);
  }
  return settings;
}

// 纯函数配置差异：current 为当前配置，next 为目标配置；不读写磁盘、不修改入参
function diffConfig(current, next) {
  const cur = isPlainObject(current) ? current : {};
  const nxt = isPlainObject(next) ? next : {};
  const apps = diffApps(cur.apps, nxt.apps);
  const settings = diffSettings(cur, nxt);
  return {
    apps,
    settings,
    summary: {
      added: apps.added.length,
      removed: apps.removed.length,
      changed: apps.changed.length,
      settings: settings.length,
    },
  };
}

module.exports = {
  diffConfig,
  isSensitiveConfigPath,
  MASK,
};
