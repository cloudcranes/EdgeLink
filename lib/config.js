// 配置持久化层：默认配置、读写、合并、清理（凭据遮罩）。
// 依赖：node:fs、node:path、node:crypto、./constants（MASK）、./normalize（normalizeApp）。
// 不依赖其他 lib/。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { MASK, CONFIG_BACKUP_LIMIT } = require('./constants');
const { normalizeApp } = require('./normalize');
const { normalizeTemplateList } = require('./templates');

// 主动通知事件白名单：与 lib/notify.js 的 NOTIFY_EVENTS 保持一致；
// 此处本地定义避免 config.js <-> notify.js 循环依赖。
const NOTIFY_EVENTS = [
  'app_down',
  'app_up',
  'deploy_failed',
  'deploy_partial',
  'cert_expiring',
  'audit_issue',
  'ddns_error',
];

// 配置路径支持环境变量覆盖（离线测试用临时目录，避免触碰真实配置）
// 默认优先 /app/data/config.json（Docker 卷挂载点），fallback 到项目根 config.json（本地开发）
const DEFAULT_CONFIG_PATHS = [
  path.join(__dirname, '..', 'data', 'config.json'),
  path.join(__dirname, '..', 'config.json'),
];
function resolveConfigPath() {
  if (process.env.LUCKY_ESA_CONFIG_PATH) {
    return path.resolve(process.env.LUCKY_ESA_CONFIG_PATH);
  }
  for (const p of DEFAULT_CONFIG_PATHS) {
    if (fs.existsSync(p)) return p;
  }
  return DEFAULT_CONFIG_PATHS[0]; // 都不存在时返回 data 路径（Docker 默认）
}
const CONFIG_PATH = resolveConfigPath();

// 权限收紧统一 best-effort：Windows 等不支持 POSIX mode 位的平台不得因 chmod 抛错阻断读写
function chmodBestEffort(target, mode) {
  try {
    fs.chmodSync(target, mode);
  } catch {
    // 忽略：权限收紧失败不阻断配置读写
  }
}

// 唯一备份文件名：时间戳 + 随机后缀，避免同一秒内多次写入互相覆盖
function uniqueConfigBackupPath(tag) {
  const timestamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, '');
  const rand = crypto.randomBytes(3).toString('hex');
  return `${CONFIG_PATH}.${tag}-${timestamp}-${rand}.json`;
}

// 注：DNS 写入统一由 Lucky DDNS 引擎负责，本项目禁止直接调用 alidns API。
function defaultConfig() {
  return {
    lucky: {
      baseUrl: 'http://127.0.0.1:16601',
      pathPrefix: '',
      openToken: '',
      account: '',
      password: '',
      basicAuth: { enabled: false, reuse: true, users: [] },
      // Lucky 主机的公网 IPv6，用于为 nas 子域写 AAAA 记录（不配则跳过 nas 解析写入）
      publicIPv6: '',
      // DDNS 任务按类型拆分：记录类型 → 任务 Key 映射（用户在 Lucky 后台手动建任务后填入）
      // 缺省仍走原 findEsaDdnsTask 自动选（兼容旧部署）
      ddnsTasks: { ipv6: '', esa: '', other: '' },
    },
    esa: {
      accessKeyId: '',
      accessKeySecret: '',
      siteName: '',
      siteId: '',
      rootDomain: 'alanmaster.top',
    },
    gateway: {
      listenIp: '::',
      listenPort: 8443,
      originScheme: 'http',
      originHttpPort: 8000,
      enableTls: false,
      originVerify: false,
      originReadTimeout: 30,
      ruleKey: '',
    },
    panel: {
      token: '',
      theme: 'brutal-sun',
      // 分权 API Token：hash/salt 仅存服务端，明文只在创建时返回一次
      tokens: [],
    },
    notifications: {
      enabled: false,
      cooldownSec: 300,
      allowPrivateTargets: false,
      channels: [],
    },
    // 证书到期监控阈值与健康告警评估配置
    certs: {
      warnDays: 30,
      criticalDays: 7,
    },
    alerts: {
      enabled: true,
      failThreshold: 2,
    },
    // 后台定时巡检：只读巡检默认开启，自动自愈默认关闭（仅幂等安全动作）
    scheduler: {
      enabled: true,
      healthIntervalSec: 120,
      auditIntervalSec: 900,
      certIntervalSec: 86400,
      autoHeal: false,
      autoHealCooldownSec: 600,
      maxHealPerRun: 3,
    },
    // Prometheus / JSON 指标端点默认开启
    metrics: {
      enabled: true,
    },
    // 实验性/门控特性开关：须严格布尔化，默认全部关闭
    features: {
      luckyLocationPath: false,
    },
    // 应用模板 / 预设（不落盘内置预设见 lib/templates.js；此处仅存用户自定义模板）
    appTemplates: [],
    apps: [],
  };
}

function readConfig() {
  let raw;
  try {
    raw = fs.readFileSync(CONFIG_PATH, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      return defaultConfig();
    }
    throw error;
  }
  try {
    return mergeConfig(defaultConfig(), JSON.parse(raw));
  } catch (error) {
    // 坏 JSON：保留原文件并备份现场（唯一名），然后抛错——拒绝静默回退默认值，
    // 否则后续任意一次保存都会把损坏的原始配置覆盖掉，无法找回。
    const backupPath = uniqueConfigBackupPath('corrupt');
    try {
      fs.copyFileSync(CONFIG_PATH, backupPath);
      chmodBestEffort(backupPath, 0o600);
    } catch {
      // 备份失败不阻断抛错（原文件仍在，不会被覆盖）
    }
    const err = new Error(
      `config.json 解析失败（已备份为 ${path.basename(backupPath)}）: ${error.message}`,
    );
    err.code = 'EINVALID_CONFIG';
    throw err;
  }
}

function writeConfig(config) {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true, mode: 0o700 });
  chmodBestEffort(path.dirname(CONFIG_PATH), 0o700);
  // 写入前自动备份旧配置（唯一文件名，防同秒覆盖）；备份失败必须中止写入，
  // 否则会把旧配置覆盖掉且无法找回（不允许静默吞错后继续覆盖）。
  if (fs.existsSync(CONFIG_PATH)) {
    const backupPath = uniqueConfigBackupPath('backup');
    fs.copyFileSync(CONFIG_PATH, backupPath);
    chmodBestEffort(backupPath, 0o600);
    // 只保留最近 N 份备份（清理失败不影响写入本身）；按 mtime 排序，
    // 避免同秒内文件名随机后缀导致字典序≠时间序、误删最新备份
    try {
      const dir = path.dirname(CONFIG_PATH);
      const backups = fs
        .readdirSync(dir)
        .filter((name) => name.startsWith('config.json.backup-') || name.startsWith('config.json.corrupt-'))
        .map((name) => ({ name, mtime: fs.statSync(path.join(dir, name)).mtimeMs }))
        .sort((a, b) => a.mtime - b.mtime);
      while (backups.length > CONFIG_BACKUP_LIMIT) {
        fs.unlinkSync(path.join(dir, backups.shift().name));
      }
    } catch (error) {
      console.error(`config 备份清理失败: ${error.message}`);
    }
  }
  const tmp = `${CONFIG_PATH}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, CONFIG_PATH);
  chmodBestEffort(CONFIG_PATH, 0o600);
}

// 面板访问口令强度校验（security-6）：空串/掩码视为“不改口令”，非字符串直接放行；
// 默认仅在显式校验新口令时调用（见 mergeConfig options），不得阻断读取旧弱口令配置。
function assertStrongPanelToken(token) {
  if (typeof token !== 'string' || token === '' || token === MASK) return;
  if (token.length < 16) {
    throw new Error('面板访问口令至少需要 16 个字符，请通过「重新生成口令」生成强口令');
  }
}

// 后台巡检配置范围：数值越界时收敛到边界，非法/缺失时回退默认值
const SCHEDULER_LIMITS = {
  healthIntervalSec: { min: 30, max: 3600 },
  auditIntervalSec: { min: 60, max: 86400 },
  certIntervalSec: { min: 300, max: 604800 },
  autoHealCooldownSec: { min: 0, max: 86400 },
  maxHealPerRun: { min: 0, max: 50 },
};

function coerceFiniteNumber(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return NaN;
    const num = Number(text);
    return Number.isFinite(num) ? num : NaN;
  }
  return NaN;
}

function normalizeSchedulerConfig(raw, defaults) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const merged = { ...defaults, ...src };
  // 严格布尔化：仅字面 true 视为开启，其它值一律 false
  merged.enabled = merged.enabled === true;
  merged.autoHeal = merged.autoHeal === true;
  for (const [key, limits] of Object.entries(SCHEDULER_LIMITS)) {
    const num = coerceFiniteNumber(merged[key]);
    const value = Number.isFinite(num) ? num : defaults[key];
    merged[key] = Math.min(limits.max, Math.max(limits.min, value));
  }
  return merged;
}

// 证书到期阈值：1..365 天，非法值回退默认值；criticalDays 不得大于 warnDays
function normalizeCertsConfig(raw, defaults) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const merged = { ...defaults, ...src };
  for (const key of ['warnDays', 'criticalDays']) {
    const num = coerceFiniteNumber(merged[key]);
    const value = Number.isFinite(num) ? num : defaults[key];
    merged[key] = Math.min(365, Math.max(1, value));
  }
  if (merged.criticalDays > merged.warnDays) {
    merged.criticalDays = merged.warnDays;
  }
  return merged;
}

// 告警评估配置：enabled 严格布尔化，failThreshold 1..20
function normalizeAlertsConfig(raw, defaults) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const merged = { ...defaults, ...src };
  merged.enabled = merged.enabled === true;
  const num = coerceFiniteNumber(merged.failThreshold);
  const value = Number.isFinite(num) ? num : defaults.failThreshold;
  merged.failThreshold = Math.min(20, Math.max(1, value));
  return merged;
}

// 指标配置：enabled 严格布尔化（仅字面 true 开启）；缺省沿用默认/已有值
function normalizeMetricsConfig(raw, defaults) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const merged = { ...defaults, ...src };
  merged.enabled = merged.enabled === true;
  return merged;
}

// 分权 API Token 合法作用域（层级 admin ⊇ ops ⊇ read，判定见 middleware/scopes.js）
const TOKEN_SCOPES = ['read', 'ops', 'admin'];

function trimTokenString(value) {
  if (typeof value === 'string') return value.trim();
  return value == null ? '' : String(value).trim();
}

// 时间字段：ISO 字符串或 null（空串/缺失统一为 null，保持自洽）
function normalizeTokenTime(value) {
  const text = trimTokenString(value);
  return text || null;
}

// 规整单条 API Token 记录（白名单字段）；hash/salt 为 MASK 时按同 id 复用旧记录，找不到则丢弃
function normalizeTokenRecord(raw, oldTokens) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = trimTokenString(raw.id);
  if (!id) return null;
  const old = oldTokens.find((item) => item && typeof item === 'object' && item.id === id);
  const rawHash = trimTokenString(raw.hash);
  const rawSalt = trimTokenString(raw.salt);
  if (rawHash === MASK || rawSalt === MASK) {
    return old ? { ...old } : null;
  }
  const scopes = Array.isArray(raw.scopes)
    ? [...new Set(raw.scopes.filter((s) => typeof s === 'string' && TOKEN_SCOPES.includes(s)))]
    : [];
  if (scopes.length === 0) return null;
  return {
    id,
    label: trimTokenString(raw.label),
    hash: rawHash,
    salt: rawSalt,
    scopes,
    createdAt: trimTokenString(raw.createdAt),
    expiresAt: normalizeTokenTime(raw.expiresAt),
    revokedAt: normalizeTokenTime(raw.revokedAt),
    prefix: trimTokenString(raw.prefix),
  };
}

function mergeConfig(existing, incoming, options = {}) {
  const base = JSON.parse(JSON.stringify(existing || defaultConfig()));
  const inc = incoming || {};

  const incLucky = inc.lucky || {};
  const {
    password: luckyPassword,
    openToken: luckyOpenToken,
    basicAuth: incBasicAuth,
    ...restLucky
  } = incLucky;
  base.lucky = { ...base.lucky, ...restLucky };
  if (luckyPassword && luckyPassword !== MASK) {
    base.lucky.password = luckyPassword;
  }
  if (luckyOpenToken && luckyOpenToken !== MASK) {
    base.lucky.openToken = luckyOpenToken;
  }
  // basicAuth 单独合并：users 中的 MASK 口令需按 username 复用旧值，绝不保存字面 MASK
  if (incBasicAuth && typeof incBasicAuth === 'object' && !Array.isArray(incBasicAuth)) {
    const baseBasicAuth =
      base.lucky.basicAuth && typeof base.lucky.basicAuth === 'object'
        ? base.lucky.basicAuth
        : defaultConfig().lucky.basicAuth;
    const mergedBasicAuth = { ...baseBasicAuth, ...incBasicAuth };
    if (Array.isArray(incBasicAuth.users)) {
      const oldUsers = Array.isArray(baseBasicAuth.users) ? baseBasicAuth.users : [];
      mergedBasicAuth.users = incBasicAuth.users.map((user) => {
        const { password: userPassword, ...restUser } =
          user && typeof user === 'object' ? user : {};
        let nextPassword;
        if (userPassword === MASK) {
          const oldUser = oldUsers.find((item) => item && item.username === restUser.username);
          const oldPassword = oldUser && oldUser.password;
          nextPassword =
            typeof oldPassword === 'string' && oldPassword !== MASK ? oldPassword : '';
        } else {
          nextPassword = typeof userPassword === 'string' ? userPassword : '';
        }
        return { ...restUser, password: nextPassword };
      });
    } else if (Object.prototype.hasOwnProperty.call(baseBasicAuth, 'users')) {
      mergedBasicAuth.users = baseBasicAuth.users;
    } else {
      delete mergedBasicAuth.users;
    }
    base.lucky.basicAuth = mergedBasicAuth;
  }

  const incEsa = inc.esa || {};
  const { accessKeySecret: esaSecret, ...restEsa } = incEsa;
  base.esa = { ...base.esa, ...restEsa };
  if (esaSecret && esaSecret !== MASK) {
    base.esa.accessKeySecret = esaSecret;
  }

  base.gateway = { ...base.gateway, ...(inc.gateway || {}) };
  base.gateway.listenPort = Number(base.gateway.listenPort) || 8443;
  base.gateway.originHttpPort = Number(base.gateway.originHttpPort) || 8000;
  base.gateway.originReadTimeout = Number(base.gateway.originReadTimeout) || 30;

  const incPanel = inc.panel || {};
  const { token: panelToken, tokens: panelTokens, ...restPanel } = incPanel;
  base.panel = { ...base.panel, ...restPanel };
  if (panelToken && panelToken !== MASK) {
    if (typeof panelToken !== 'string') {
      const error = new Error('面板访问口令格式无效（必须为字符串）');
      error.status = 400;
      throw error;
    }
    if (options.validatePanelToken === true) {
      assertStrongPanelToken(panelToken);
    }
    base.panel.token = panelToken;
  }
  // 分权 API Token：incoming.panel 不含 tokens 时保留 base；含数组时逐条白名单规整并按 id 去重，
  // hash/salt 为 MASK 的条目丢弃并保留 base 同 id 旧记录（绝不落字面 MASK）
  {
    const oldTokens = Array.isArray(base.panel?.tokens) ? base.panel.tokens : [];
    if (Array.isArray(panelTokens)) {
      const seen = new Set();
      const mergedTokens = [];
      for (const raw of panelTokens) {
        const record = normalizeTokenRecord(raw, oldTokens);
        if (!record || seen.has(record.id)) continue;
        seen.add(record.id);
        mergedTokens.push(record);
      }
      base.panel.tokens = mergedTokens;
    } else {
      base.panel.tokens = oldTokens;
    }
  }

  // 主动通知：浅合并 + 渠道白名单规整；url/token 收到 MASK 时按同 id 复用旧值，绝不落字面 MASK
  if (inc.notifications && typeof inc.notifications === 'object' && !Array.isArray(inc.notifications)) {
    const baseNotify =
      base.notifications && typeof base.notifications === 'object' && !Array.isArray(base.notifications)
        ? base.notifications
        : defaultConfig().notifications;
    const oldChannels = Array.isArray(baseNotify.channels) ? baseNotify.channels : [];
    const incNotify = inc.notifications;
    const mergedNotify = { ...baseNotify, ...incNotify };
    mergedNotify.enabled = mergedNotify.enabled === true;
    mergedNotify.allowPrivateTargets = mergedNotify.allowPrivateTargets === true;
    const rawCooldown = mergedNotify.cooldownSec;
    const cooldownNum =
      typeof rawCooldown === 'number'
        ? rawCooldown
        : Number(String(rawCooldown == null ? '' : rawCooldown).trim() || NaN);
    mergedNotify.cooldownSec = Number.isFinite(cooldownNum) && cooldownNum >= 0 ? cooldownNum : 300;

    if (Array.isArray(incNotify.channels)) {
      const trimString = (value) => (typeof value === 'string' ? value.trim() : value == null ? '' : String(value).trim());
      mergedNotify.channels = incNotify.channels.map((rawChannel) => {
        const src =
          rawChannel && typeof rawChannel === 'object' && !Array.isArray(rawChannel) ? rawChannel : {};
        const providedId = trimString(src.id);
        const id = providedId || `ch-${crypto.randomBytes(4).toString('hex')}`;
        const type = trimString(src.type);
        const rawUrl = trimString(src.url);
        const rawToken = trimString(src.token);
        const oldChannel = oldChannels.find((item) => item && typeof item === 'object' && item.id === id);
        const resolveMasked = (value, oldValue) => {
          if (value === MASK) {
            return typeof oldValue === 'string' && oldValue !== MASK ? oldValue : '';
          }
          return value;
        };
        const events = Array.isArray(src.events)
          ? src.events.filter((event) => typeof event === 'string' && NOTIFY_EVENTS.includes(event))
          : [];
        return {
          id,
          type,
          name: trimString(src.name),
          url: resolveMasked(rawUrl, oldChannel && oldChannel.url),
          token: resolveMasked(rawToken, oldChannel && oldChannel.token),
          chatId: trimString(src.chatId),
          events,
          enabled: src.enabled !== false,
        };
      });
    } else {
      // incoming 未提供数组渠道时保留 base 渠道，避免被非法值覆盖
      mergedNotify.channels = Array.isArray(baseNotify.channels) ? baseNotify.channels : [];
    }
    base.notifications = mergedNotify;
  }

  // 后台巡检：浅合并 + 数值兜底/范围收敛 + enabled/autoHeal 严格布尔化
  {
    const schedulerDefaults = defaultConfig().scheduler;
    const baseScheduler =
      base.scheduler && typeof base.scheduler === 'object' && !Array.isArray(base.scheduler)
        ? base.scheduler
        : {};
    const incScheduler =
      inc.scheduler && typeof inc.scheduler === 'object' && !Array.isArray(inc.scheduler)
        ? inc.scheduler
        : {};
    base.scheduler = normalizeSchedulerConfig({ ...baseScheduler, ...incScheduler }, schedulerDefaults);
  }

  // 证书到期阈值与告警评估：浅合并 + 数值兜底/范围收敛 + alerts.enabled 布尔化
  {
    const defaults = defaultConfig();
    const baseCerts =
      base.certs && typeof base.certs === 'object' && !Array.isArray(base.certs) ? base.certs : {};
    const incCerts =
      inc.certs && typeof inc.certs === 'object' && !Array.isArray(inc.certs) ? inc.certs : {};
    base.certs = normalizeCertsConfig({ ...baseCerts, ...incCerts }, defaults.certs);

    const baseAlerts =
      base.alerts && typeof base.alerts === 'object' && !Array.isArray(base.alerts) ? base.alerts : {};
    const incAlerts =
      inc.alerts && typeof inc.alerts === 'object' && !Array.isArray(inc.alerts) ? inc.alerts : {};
    base.alerts = normalizeAlertsConfig({ ...baseAlerts, ...incAlerts }, defaults.alerts);

    const baseMetrics =
      base.metrics && typeof base.metrics === 'object' && !Array.isArray(base.metrics)
        ? base.metrics
        : {};
    const incMetrics =
      inc.metrics && typeof inc.metrics === 'object' && !Array.isArray(inc.metrics)
        ? inc.metrics
        : {};
    base.metrics = normalizeMetricsConfig({ ...baseMetrics, ...incMetrics }, defaults.metrics);
  }

  // 特性开关：浅合并 + 严格布尔化（仅字面 true 开启）；incoming 未带 features 时保留 base
  {
    const baseFeatures =
      base.features && typeof base.features === 'object' && !Array.isArray(base.features)
        ? base.features
        : { luckyLocationPath: false };
    const incFeatures =
      inc.features && typeof inc.features === 'object' && !Array.isArray(inc.features)
        ? inc.features
        : {};
    base.features = { ...baseFeatures, ...incFeatures };
    base.features.luckyLocationPath = base.features.luckyLocationPath === true;
  }

  if (Array.isArray(inc.apps)) {
    base.apps = inc.apps.map((app) => normalizeApp(app));
  }
  // 应用自定义模板：incoming 不含数组时保留 base；含数组时逐条白名单规整（非法丢弃）、
  // 按 id 去重并截断到 50 条
  {
    const oldTemplates = Array.isArray(base.appTemplates) ? base.appTemplates : [];
    base.appTemplates = Array.isArray(inc.appTemplates)
      ? normalizeTemplateList(inc.appTemplates)
      : oldTemplates;
  }
  return base;
}

function sanitizeBasicAuth(basicAuth) {
  if (!basicAuth || typeof basicAuth !== 'object') {
    return basicAuth;
  }
  const sanitized = { ...basicAuth };
  if (Array.isArray(basicAuth.users)) {
    sanitized.users = basicAuth.users.map((user) => {
      const baseUser = user && typeof user === 'object' ? user : {};
      const { password: userPassword, ...restUser } = baseUser;
      return { ...restUser, password: userPassword ? MASK : '' };
    });
  }
  return sanitized;
}

function sanitizeNotifications(notifications) {
  if (!notifications || typeof notifications !== 'object' || Array.isArray(notifications)) {
    return notifications;
  }
  const sanitized = { ...notifications };
  if (Array.isArray(notifications.channels)) {
    sanitized.channels = notifications.channels.map((channel) => {
      const baseChannel = channel && typeof channel === 'object' ? channel : {};
      return {
        ...baseChannel,
        url: baseChannel.url ? MASK : '',
        token: baseChannel.token ? MASK : '',
      };
    });
  }
  return sanitized;
}

function sanitizeConfig(config) {
  const lucky = {
    ...config.lucky,
    password: config.lucky.password ? MASK : '',
    openToken: config.lucky.openToken ? MASK : '',
  };
  if (config.lucky.basicAuth && typeof config.lucky.basicAuth === 'object') {
    lucky.basicAuth = sanitizeBasicAuth(config.lucky.basicAuth);
  }
  return {
    ...config,
    ...(config.features && typeof config.features === 'object' && !Array.isArray(config.features)
      ? { features: { ...config.features } }
      : {}),
    // 应用模板无凭据，原样保留（浅拷贝避免调用方修改 sanitize 结果时影响原配置）
    ...(Array.isArray(config.appTemplates)
      ? { appTemplates: config.appTemplates.map((tpl) => (tpl && typeof tpl === 'object' ? { ...tpl } : tpl)) }
      : {}),
    lucky,
    esa: {
      ...config.esa,
      accessKeySecret: config.esa.accessKeySecret ? MASK : '',
    },
    panel: {
      ...config.panel,
      token: config.panel.token ? MASK : '',
      // 分权 API Token：hash/salt 一律置 MASK，其余字段保留（不修改入参）
      tokens: Array.isArray(config.panel?.tokens)
        ? config.panel.tokens.map((record) => {
            const baseRecord = record && typeof record === 'object' ? record : {};
            return {
              ...baseRecord,
              hash: baseRecord.hash ? MASK : '',
              salt: baseRecord.salt ? MASK : '',
            };
          })
        : [],
    },
    notifications: sanitizeNotifications(
      config.notifications && typeof config.notifications === 'object'
        ? config.notifications
        : defaultConfig().notifications,
    ),
  };
}

// 令牌表语义比较：按 id 排序后逐字段比较（与数组顺序无关）
function tokenRecordsForCompare(tokens) {
  return (Array.isArray(tokens) ? tokens : [])
    .filter((record) => record && typeof record === 'object')
    .map((record) => ({
      id: String(record.id || ''),
      label: String(record.label || ''),
      hash: String(record.hash || ''),
      salt: String(record.salt || ''),
      scopes: Array.isArray(record.scopes) ? record.scopes.map(String) : [],
      createdAt: String(record.createdAt || ''),
      expiresAt: record.expiresAt ? String(record.expiresAt) : null,
      revokedAt: record.revokedAt ? String(record.revokedAt) : null,
      prefix: String(record.prefix || ''),
    }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// 找出仅 admin 可做的配置改动（面板访问口令、API Token 表、删除应用、修改既有应用 prefix）。
// 供 ops 作用域的配置保存 / 部署合并二次校验：返回中文描述数组，空数组表示允许保存。
function findPrivilegedConfigChanges(current, merged) {
  const issues = [];
  const curPanel = current && current.panel && typeof current.panel === 'object' ? current.panel : {};
  const nextPanel = merged && merged.panel && typeof merged.panel === 'object' ? merged.panel : {};
  if (String(curPanel.token || '') !== String(nextPanel.token || '')) {
    issues.push('修改面板访问口令');
  }
  if (
    JSON.stringify(tokenRecordsForCompare(curPanel.tokens)) !==
    JSON.stringify(tokenRecordsForCompare(nextPanel.tokens))
  ) {
    issues.push('修改 API Token 表');
  }
  const normalizeApps = (list) =>
    (Array.isArray(list) ? list : [])
      .filter((app) => app && typeof app === 'object' && app.id)
      .map((app) => {
        try {
          return normalizeApp(app);
        } catch {
          return app;
        }
      });
  const curApps = normalizeApps(current && current.apps);
  const nextApps = normalizeApps(merged && merged.apps);
  const nextById = new Map(nextApps.map((app) => [String(app.id), app]));
  for (const app of curApps) {
    const next = nextById.get(String(app.id));
    if (!next) {
      issues.push(`删除应用 ${app.prefix || app.id}`);
      continue;
    }
    if (String(app.prefix || '') !== String(next.prefix || '')) {
      issues.push(`修改应用 ${app.prefix || app.id} 的 prefix`);
    }
  }
  return issues;
}

module.exports = {
  CONFIG_PATH,
  defaultConfig,
  readConfig,
  writeConfig,
  mergeConfig,
  sanitizeConfig,
  assertStrongPanelToken,
  findPrivilegedConfigChanges,
};
