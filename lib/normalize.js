// 域名 / 应用 / URL 规范化工具 + 校验。
// 依赖：node:url、node:crypto、./constants。
// 不依赖其他 lib/，可被任意模块 require。

const crypto = require('crypto');
const { isDeepStrictEqual } = require('node:util');
const { DOMAIN_RE, MASK } = require('./constants');

// ---------- 域名规范化 ----------
function normalizeDomain(value) {
  return String(value || '')
    .trim()
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')
    .toLowerCase();
}

// ---------- 证书 SAN 是否覆盖 domain ----------
// 精确相等直接 true；通配 SAN（以 `*.` 开头）匹配单级子域（domain.endsWith(san.slice(1))，
// 且前缀非空、不含点）。
function certificateCoversDomain(san, domain) {
  const s = normalizeDomain(san);
  const d = normalizeDomain(domain);
  if (!s || !d) return false;
  if (s === d) return true;
  if (s.startsWith('*.')) {
    const suffix = s.slice(1); // ".example.com"
    if (!d.endsWith(suffix)) return false;
    const prefix = d.slice(0, d.length - suffix.length);
    return prefix.length > 0 && !prefix.includes('.');
  }
  return false;
}

function assertDomain(value, label) {
  const domain = normalizeDomain(value);
  if (!domain || !DOMAIN_RE.test(domain)) {
    throw new Error(`${label} 不是有效域名: ${value || '(空)'}`);
  }
  return domain;
}

// ---------- 内网服务地址 ----------
function normalizeTarget(value) {
  let raw = String(value || '').trim();
  if (!raw) {
    throw new Error('内网目标地址不能为空');
  }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    raw = `http://${raw}`;
  }
  const url = new URL(raw);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`内网目标地址仅支持 http/https: ${value}`);
  }
  if (!url.hostname) {
    throw new Error(`内网目标地址格式错误: ${value}`);
  }
  return `${url.protocol}//${url.host}`;
}

// ---------- Lucky 后台地址 ----------
function normalizeBaseUrl(value) {
  let raw = String(value || '').trim();
  if (!raw) {
    throw new Error('Lucky 后台地址不能为空');
  }
  if (!/^https?:\/\//i.test(raw)) {
    raw = `http://${raw}`;
  }
  return new URL(raw).origin;
}

// ---------- Lucky 安全入口路径前缀 ----------
function normalizeApiPrefix(value) {
  const raw = String(value || '').trim();
  if (!raw || raw === '/') {
    return '';
  }
  const cleaned = raw.replace(/\/+$/, '');
  return cleaned.startsWith('/') ? cleaned : `/${cleaned}`;
}

function luckyApiBase(config) {
  return normalizeBaseUrl(config.lucky.baseUrl) + normalizeApiPrefix(config.lucky.pathPrefix);
}

// ---------- 应用规范化 ----------
// 部署状态机：pending → building → live / failed。
// 每次 deploy 进入 building，scheduleLiveCheck 收敛到 live/failed。
// 手动校验（应用行 / 健康检查）不影响 status，只触发一次探测。
function normalizeCustomDomain(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (raw.startsWith('*.')) {
    const err = new Error(`自定义域名不能是泛域名: ${value}`);
    err.status = 400;
    throw err;
  }
  const domain = normalizeDomain(raw);
  if (!domain || !DOMAIN_RE.test(domain)) {
    const err = new Error(`自定义域名格式错误: ${value}`);
    err.status = 400;
    throw err;
  }
  return domain;
}

// 应用域名前缀规范化 + 严格格式校验：prefix 用于派生 <prefix>.cdn/nas.<root>，
// 必须是单级 DNS label（拼到示例根域后用 DOMAIN_RE 校验收敛规则）。
function normalizeAppPrefix(value) {
  const raw = String(value == null ? '' : value).trim();
  const prefix = normalizeDomain(raw);
  if (
    !prefix ||
    prefix.includes('.') ||
    prefix.includes('*') ||
    !DOMAIN_RE.test(`${prefix}.cdn.example.com`)
  ) {
    const err = new Error(`域名前缀格式错误: ${raw || '(空)'}（仅允许单级字母、数字与连字符）`);
    err.status = 400;
    throw err;
  }
  return prefix;
}

function normalizePathPrefix(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const cleaned = raw.replace(/\/+$/, '');
  if (!cleaned) return '';
  if (!/^\/[A-Za-z0-9._~-]+$/.test(cleaned)) {
    const err = new Error(`路径前缀格式错误（应为单级 /xxx）: ${value}`);
    err.status = 400;
    throw err;
  }
  return cleaned;
}

function normalizeApp(app) {
  const normalized = { ...(app || {}) };
  normalized.id = String(normalized.id || crypto.randomBytes(6).toString('hex'));
  normalized.prefix = normalizeDomain(normalized.prefix);
  normalized.name = String(normalized.name || '').trim() || normalized.prefix || '未命名应用';
  normalized.target = normalizeTarget(normalized.target);
  normalized.customDomain = normalizeCustomDomain(normalized.customDomain);
  normalized.pathPrefix = normalizePathPrefix(normalized.pathPrefix);
  const legacyOn = normalized.luckyEnabled ?? normalized.esaEnabled ?? normalized.enabled;
  if (normalized.luckyEnabled === undefined) normalized.luckyEnabled = legacyOn !== false;
  if (normalized.esaEnabled === undefined) normalized.esaEnabled = legacyOn !== false;
  if (!['pending', 'building', 'live', 'failed'].includes(normalized.status)) {
    normalized.status = 'pending';
  }
  delete normalized.enabled;
  return normalized;
}

// ---------- 域名前缀模型派生 ----------
// 与前端 state.js nasDomainFor/cdnDomainFor/originHostFor 对齐
function rootDomainOf(config) {
  return (config && config.esa && config.esa.rootDomain) || '';
}

function nasDomainOf(app, config) {
  if (!app) return '';
  if (app.originDomain) return normalizeDomain(app.originDomain);
  const root = rootDomainOf(config);
  if (!app.prefix || !root) return '';
  return `${app.prefix}.nas.${root}`;
}

function cdnDomainOf(app, config) {
  if (!app) return '';
  const custom = normalizeDomain(app.customDomain);
  if (custom) return custom;
  if (app.externalDomain) return normalizeDomain(app.externalDomain);
  const root = rootDomainOf(config);
  if (!app.prefix || !root) return '';
  return `${app.prefix}.cdn.${root}`;
}

// Lucky 反代域名：优先自定义域名，否则沿用 nasDomainOf（legacy originDomain 优先）
function nativeDomainOf(app, config) {
  if (!app) return '';
  const custom = normalizeDomain(app.customDomain);
  if (custom) return custom;
  return nasDomainOf(app, config);
}

// 对外暴露的加速域名清单：customDomain 存在时以它为准（cdnDomainOf 已优先 customDomain），去重
function frontHostsOf(app, config) {
  if (!app) return [];
  const hosts = [];
  const push = (value) => {
    const d = normalizeDomain(value);
    if (d && !hosts.includes(d)) hosts.push(d);
  };
  if (app.customDomain) push(app.customDomain);
  push(cdnDomainOf(app, config));
  return hosts;
}

// customDomain 是否位于根域之下（严格子域，不等于根域）
function isCustomDomainManaged(app, config) {
  if (!app || !app.customDomain) return false;
  const custom = normalizeDomain(app.customDomain);
  const root = normalizeDomain(rootDomainOf(config));
  if (!custom || !root) return false;
  return custom !== root && custom.endsWith(`.${root}`);
}

function originHostOf(app, config) {
  if (!app) return '';
  if (app.originHostHeader) return normalizeDomain(app.originHostHeader);
  return nasDomainOf(app, config);
}

// ---------- 自定义域名 host 冲突校验 ----------
// 仅以设置了 customDomain 的应用为主体；legacy 无 customDomain 应用保持原有行为。
function assertNoHostConflicts(apps, config) {
  const list = Array.isArray(apps) ? apps : [];
  const root = normalizeDomain(rootDomainOf(config));
  const labelOf = (app) => `应用「${app.name || app.prefix || app.id || '未命名'}」(${app.prefix || '无前缀'})`;
  for (let i = 0; i < list.length; i += 1) {
    const app = list[i];
    const rawCustom = String((app && app.customDomain) || '').trim();
    if (!rawCustom) continue;
    if (rawCustom.startsWith('*.')) {
      const err = new Error(`${labelOf(app)} 的自定义域名不能是泛域名: ${rawCustom}`);
      err.status = 400;
      throw err;
    }
    const custom = normalizeDomain(rawCustom);
    if (!custom || !DOMAIN_RE.test(custom)) {
      const err = new Error(`${labelOf(app)} 的自定义域名格式错误: ${rawCustom}`);
      err.status = 400;
      throw err;
    }
    if (root && custom === root) {
      const err = new Error(`${labelOf(app)} 的自定义域名不能直接使用根域: ${custom}`);
      err.status = 400;
      throw err;
    }
    for (let j = 0; j < list.length; j += 1) {
      if (j === i) continue;
      const other = list[j];
      if (!other) continue;
      const otherHosts = new Set(
        [
          other.customDomain,
          cdnDomainOf(other, config),
          nasDomainOf(other, config),
          originHostOf(other, config),
        ]
          .map((d) => normalizeDomain(d))
          .filter(Boolean),
      );
      if (otherHosts.has(custom)) {
        const err = new Error(
          `自定义域名冲突：${labelOf(app)} 的自定义域名 ${custom} 与 ${labelOf(other)} 的域名冲突`,
        );
        err.status = 400;
        throw err;
      }
    }
  }
}

// ---------- 应用 host / prefix 冲突校验（导入与 PATCH prefix/customDomain 共用） ----------
// 1) 新 prefix 不得与现有应用的 prefix / nasDomain / cdnDomain / originHost 等已知 host 冲突；
// 2) 新应用派生 host 不得与现有任何 host 冲突；
// 3) 复用 assertNoHostConflicts（裸根域、泛域名、重复 customDomain 等校验）。
function appConflictLabel(app) {
  return `「${(app && (app.name || app.prefix || app.id)) || '未命名'}」(${(app && app.prefix) || '无前缀'})`;
}

function assertAppConflicts(existing, candidate, config) {
  const existingApps = (Array.isArray(existing) ? existing : []).filter(
    (app) => app && (!candidate || String(app.id) !== String(candidate.id)),
  );
  const incomingPrefix = normalizeDomain(candidate && candidate.prefix);

  // 现有应用的全部已知 host（含 legacy 字段与派生域名）
  const existingHostOwners = new Map();
  for (const other of existingApps) {
    if (!other) continue;
    const hosts = [
      other.prefix,
      other.nasDomain,
      other.externalDomain,
      other.originDomain,
      other.originHostHeader,
      other.customDomain,
      cdnDomainOf(other, config),
      nasDomainOf(other, config),
      originHostOf(other, config),
    ];
    for (const raw of hosts) {
      const host = normalizeDomain(raw);
      if (host && !existingHostOwners.has(host)) existingHostOwners.set(host, other);
    }
  }

  // 1) prefix 不得与其它应用的 prefix / nasDomain / cdnDomain / originHost 冲突
  if (incomingPrefix && existingHostOwners.has(incomingPrefix)) {
    const owner = existingHostOwners.get(incomingPrefix);
    const err = new Error(
      `域名前缀 ${incomingPrefix} 已存在，与现有应用${appConflictLabel(owner)}冲突`,
    );
    err.status = 400;
    throw err;
  }

  // 2) 新应用 host 与现有任何 host 冲突
  const newHosts = [
    candidate.prefix,
    candidate.nasDomain,
    candidate.externalDomain,
    candidate.originDomain,
    candidate.originHostHeader,
    candidate.customDomain,
    cdnDomainOf(candidate, config),
    nasDomainOf(candidate, config),
    originHostOf(candidate, config),
  ]
    .map((host) => normalizeDomain(host))
    .filter(Boolean);
  for (const host of new Set(newHosts)) {
    if (existingHostOwners.has(host)) {
      const owner = existingHostOwners.get(host);
      const err = new Error(
        `域名冲突：${host} 已存在，与现有应用${appConflictLabel(owner)}的域名冲突`,
      );
      err.status = 400;
      throw err;
    }
  }

  // 3) 复用 F11 自定义域名 host 冲突校验（裸根域/泛域名/重复 customDomain）
  assertNoHostConflicts([...existingApps, candidate], config);
}

// ---------- 域名来源校验（PATCH / 配置保存 / 配置导入 / 模板导入共用） ----------
// 候选应用必须至少保留 prefix、customDomain、externalDomain、originDomain 之一，
// 避免写入无法部署且无任何域名的应用。错误语义与历史 PATCH 校验保持一致（中文 + 400）。
const DOMAIN_SOURCE_FIELDS = ['prefix', 'customDomain', 'externalDomain', 'originDomain'];

function hasDomainSource(app) {
  return DOMAIN_SOURCE_FIELDS.some(
    (key) => !!String((app && app[key]) || '').trim(),
  );
}

function assertCandidateHasDomain(candidate) {
  if (!hasDomainSource(candidate)) {
    const error = new Error(
      '应用至少需要保留 prefix、customDomain、externalDomain、originDomain 之一，不能保存没有任何域名的应用',
    );
    error.status = 400;
    throw error;
  }
}

// 规范化应用对象用于「是否修改过」比较：忽略键顺序，并把 undefined/null/空串视为等价缺省，
// 使旧配置中未改动的异常应用（如历史空 externalDomain 字段）保持兼容。
function canonicalAppForDomainCompare(app) {
  const canonicalize = (value) => {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (value && typeof value === 'object') {
      const out = {};
      for (const key of Object.keys(value).sort()) {
        const next = canonicalize(value[key]);
        if (next === undefined || next === null || next === '') continue;
        out[key] = next;
      }
      return out;
    }
    if (value === undefined || value === null || value === '') return undefined;
    return value;
  };
  return canonicalize(app);
}

function sameAppForDomainValidation(before, after) {
  return isDeepStrictEqual(
    canonicalAppForDomainCompare(before),
    canonicalAppForDomainCompare(after),
  );
}

// 配置保存/导入/模板导入写入前校验：仅对新增或相对 current 修改过的应用执行域名来源校验；
// 与 current 同 id 且字段未变的旧异常应用保持兼容，不阻断其它字段的保存/导入。
function assertChangedAppsHaveDomainSource(currentApps, nextApps) {
  const currentById = new Map();
  for (const app of Array.isArray(currentApps) ? currentApps : []) {
    if (!app || typeof app !== 'object' || app.id == null) continue;
    const id = String(app.id);
    if (!currentById.has(id)) currentById.set(id, app);
  }
  for (const app of Array.isArray(nextApps) ? nextApps : []) {
    if (!app || typeof app !== 'object') continue;
    const id = app.id == null ? '' : String(app.id);
    const before = id ? currentById.get(id) : undefined;
    if (before && sameAppForDomainValidation(before, app)) continue;
    assertCandidateHasDomain(app);
  }
}

// ---------- 部署配置校验 ----------
// lucky-prefix 应用专用：阻断把面板后端本身当外部应用反代/加速。
// 设计原则：阻断配置不自洽；不替用户决策，仅抛错+巡检提示。
function validateLuckySelfReference(app, config) {
  if (!app || app.prefix !== 'lucky') return;
  const target = normalizeTarget(app.target);
  const luckyOrigin = (() => {
    try {
      return new URL(normalizeBaseUrl(config.lucky.baseUrl));
    } catch {
      return null;
    }
  })();
  if (!luckyOrigin) return; // lucky 未配置时不在此处阻断，由 validateDeployConfig 处理
  const targetUrl = new URL(target);
  const sameHost = targetUrl.hostname === luckyOrigin.hostname;
  const samePort =
    (targetUrl.port || (targetUrl.protocol === 'https:' ? '443' : '80')) ===
    (luckyOrigin.port || (luckyOrigin.protocol === 'https:' ? '443' : '80'));
  if (!sameHost || !samePort) {
    throw new Error(
      `应用「lucky」的 target(${target}) 与面板配置 lucky.baseUrl(${luckyOrigin.origin}) 不一致，` +
        `lucky-prefix 应用专用于把面板后端自身反代出去，请保持二者 host:port 相同`,
    );
  }
  // ESA 路径前缀与面板 pathPrefix 一致性提示：不阻断，给巡检用
  const pathPrefix = String(config.lucky.pathPrefix || '').replace(/\/+$/, '');
  if (app.esaEnabled !== false) {
    // 留作 /api/audit 中体现，不抛错
    app.__luckySelfRefNote = pathPrefix
      ? `面板有 pathPrefix=${pathPrefix}，访问 cdn 域名时需带此前缀`
      : '';
  }
}

function validateDeployConfig(config, parts) {
  // parts 兼容数组与 Set（deploy() 内部按 Set 传递；空数组/未传视为全量双凭据校验）
  const selected =
    parts instanceof Set
      ? new Set([...parts].filter((part) => part === 'lucky' || part === 'esa'))
      : new Set(
          Array.isArray(parts) && parts.length > 0
            ? parts.filter((part) => part === 'lucky' || part === 'esa')
            : ['lucky', 'esa'],
        );
  if (
    selected.has('lucky') &&
    (!config.lucky.baseUrl ||
      (!config.lucky.openToken && !(config.lucky.account && config.lucky.password)))
  ) {
    throw new Error('请先填写 Lucky 后台地址，以及 OpenToken 或账号密码');
  }
  if (selected.has('esa') && (!config.esa.accessKeyId || !config.esa.accessKeySecret)) {
    throw new Error('请先填写阿里云 ESA AccessKey ID 和 Secret');
  }
  if (selected.has('esa') && !config.esa.siteId) {
    throw new Error('请先选择 ESA 站点');
  }
  for (const app of config.apps) {
    normalizeTarget(app.target);
    if (selected.has('lucky') || selected.has('esa')) {
      // FE-4：迁移到 customDomain 后 legacy 字段（originDomain/originHostHeader）已删除，
      // 无 prefix 的纯 customDomain 应用没有 {prefix}.nas 回源域名；此时以 customDomain 作为外网入口，
      // 不再要求回源域名/回源 Host（其余应用仍严格校验）。
      const hasCustomDomain = !!normalizeDomain(app.customDomain);
      const hasNasDomain = !!nasDomainOf(app, config);
      const hasOriginHost = !!originHostOf(app, config);
      if (!(hasCustomDomain && !hasNasDomain && !hasOriginHost)) {
        assertDomain(nasDomainOf(app, config), `回源域名 ${app.name}`);
        assertDomain(originHostOf(app, config), `回源 Host ${app.name}`);
      }
    }
    if (selected.has('esa')) {
      assertDomain(cdnDomainOf(app, config), `外网域名 ${app.name}`);
    }
    validateLuckySelfReference(app, config);
  }
  // 自定义域名冲突优先于通用重复检查，便于报出冲突域名与应用名
  assertNoHostConflicts(config.apps, config);
  if (selected.has('esa')) {
    const domains = config.apps.map((app) => cdnDomainOf(app, config));
    if (new Set(domains).size !== domains.length) {
      throw new Error('外网域名不能重复');
    }
  }
}

module.exports = {
  normalizeDomain,
  certificateCoversDomain,
  assertDomain,
  normalizeTarget,
  normalizeBaseUrl,
  normalizeApiPrefix,
  luckyApiBase,
  normalizeCustomDomain,
  normalizeAppPrefix,
  normalizePathPrefix,
  normalizeApp,
  rootDomainOf,
  nasDomainOf,
  cdnDomainOf,
  nativeDomainOf,
  frontHostsOf,
  isCustomDomainManaged,
  originHostOf,
  DOMAIN_SOURCE_FIELDS,
  hasDomainSource,
  assertCandidateHasDomain,
  assertChangedAppsHaveDomainSource,
  assertNoHostConflicts,
  assertAppConflicts,
  validateLuckySelfReference,
  validateDeployConfig,
  MASK, // 转发，避免 lib/config.js 再从 constants 拉
};
