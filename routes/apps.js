// 应用路由：部署 / 状态 / 热更 / 删除（含破坏性保护：dryRun/confirm）
const crypto = require('crypto');
const path = require('path');
const express = require('express');
const {
  readConfig,
  writeConfig,
  withConfigLock,
  applyConfigDelta,
  mergeConfig,
  sanitizeConfig,
  assertRootDomainNotCleared,
  findPrivilegedConfigChanges,
} = require('../lib/config');
const {
  normalizeDomain,
  normalizeTarget,
  normalizeCustomDomain,
  normalizeAppPrefix,
  normalizePathPrefix,
  validateLuckySelfReference,
  cdnDomainOf,
  nasDomainOf,
  isCustomDomainManaged,
  assertNoHostConflicts,
  assertAppConflicts,
  assertCandidateHasDomain,
  assertChangedAppsHaveDomainSource,
} = require('../lib/normalize');
const { getLuckyRules, managedProxyKey, findGatewayRule, luckyLogin, luckyRequest } = require('../lib/lucky');
const {
  deploy: deployFn,
  deployBatch,
  disableEsaDomain,
  deleteDdnsRecords,
  planDeploy,
  withDeployLock,
  precheckEsaCertsForApps,
} = require('../lib/deploy');
const {
  liveCheckState,
  setAppStatus,
  scheduleLiveCheck,
  resetLiveCheck,
  removeAppHealthHistory,
  cdnProbeUrl,
} = require('../lib/health');
const { syncAlert } = require('../lib/alerts');
const { clearMetricsCache } = require('../lib/metrics');
const { resetFailCountsForApp } = require('../lib/scheduler');
const { pushServerLog } = require('../lib/logs');
const { asyncHandler } = require('../utils/http');
const { appendOperation, actorOf } = require('../lib/oplog');
const { saveSnapshot, PRE_DEPLOY_LABEL } = require('../lib/snapshots');
const {
  authHasScope,
  isTokenAppRestricted,
  assertTokenAppAccess,
  assertTokenAppsAllowed,
} = require('../middleware/scopes');
const { sanitizeAppExport } = require('../lib/templates');

const BATCH_APP_ID_MAX = 100;
const BATCH_PATCH_FIELDS = ['group', 'luckyEnabled', 'esaEnabled', 'webAuth'];
const BATCH_EXPORT_SCHEMA = 'edgelink-apps/v1';

function badRequest(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

function forbidden(message) {
  const error = new Error(message);
  error.status = 403;
  return error;
}

// 受限 API Token 的应用范围校验：appIds 每项都必须命中令牌授权范围
function assertTokenAppsAccess(req, appIds) {
  for (const id of appIds) {
    assertTokenAppAccess(req, id);
  }
}

// 批量 appIds 形状校验：非空字符串数组、最多 100 条
function assertAppIdsShape(appIds) {
  if (!Array.isArray(appIds)) throw badRequest('appIds 必须是字符串数组');
  if (appIds.some((id) => typeof id !== 'string')) throw badRequest('appIds 必须是字符串数组');
  if (appIds.length === 0) throw badRequest('appIds 不能为空');
  if (appIds.length > BATCH_APP_ID_MAX) throw badRequest(`appIds 最多允许 ${BATCH_APP_ID_MAX} 个应用`);
}

// 校验 appIds 全部存在于 config.apps，按 appIds 顺序返回应用对象（不存在抛 400）
function findAppsByIds(config, appIds, label = 'appIds') {
  assertAppIdsShape(appIds);
  const apps = Array.isArray(config?.apps) ? config.apps : [];
  const byId = new Map(apps.map((app) => [app.id, app]));
  const missing = [...new Set(appIds.filter((id) => !byId.has(id)))];
  if (missing.length > 0) {
    throw badRequest(`找不到应用: ${missing.join('、')}`);
  }
  return appIds.map((id) => byId.get(id));
}

// 批量删除确认令牌：仅依赖排序后的 appIds 与 purge 布尔，便于前端先预览再确认
function batchDeleteToken(appIds, purge) {
  const sorted = [...appIds].sort().join(',');
  return crypto.createHash('sha256').update(`${sorted}|batch-delete|${purge ? 'true' : 'false'}`).digest('hex');
}

// purge 时将要精确删除的 DDNS 记录（root+sub+type 匹配，预览与实际删除用同一份目标）
// customDomain：根域内用相对根域子域作 CNAME，域外不删 CNAME；nas AAAA 仍按 prefix 派生
function ddnsPurgeTargetsFor(removedApp, config) {
  const rootDomain = config?.esa?.rootDomain;
  if (!removedApp || !rootDomain) return [];
  const root = normalizeDomain(rootDomain);
  if (!root) return [];
  const targets = [];
  const customRaw = String(removedApp.customDomain || '').trim();
  let cnameSub = '';
  if (customRaw) {
    if (isCustomDomainManaged(removedApp, config)) {
      const custom = normalizeDomain(customRaw);
      cnameSub = custom.slice(0, -(root.length + 1));
    }
  } else if (removedApp.prefix) {
    cnameSub = `${removedApp.prefix}.cdn`;
  }
  if (cnameSub) targets.push({ sub: cnameSub, type: 'CNAME' });
  if (removedApp.prefix) targets.push({ sub: `${removedApp.prefix}.nas`, type: 'AAAA' });
  return targets;
}

function notFoundError(message) {
  const error = new Error(message);
  error.status = 404;
  return error;
}

function conflictError(message) {
  const error = new Error(message);
  error.status = 409;
  return error;
}

// CORE2-4：写入新配置前保存部署前快照（旧配置）；失败不阻断部署，仅返回 warning。
function savePreDeploySnapshot(config) {
  const info = { file: '', warning: '' };
  try {
    const snapPath = saveSnapshot(config, PRE_DEPLOY_LABEL);
    if (snapPath) info.file = path.basename(snapPath);
    else info.warning = '部署前快照保存失败（不影响本次部署，但失败时无法自动回滚）';
  } catch (error) {
    info.warning = `部署前快照保存失败：${
      error && error.message ? error.message : String(error)
    }（不影响本次部署，但失败时无法自动回滚）`;
  }
  return info;
}

const LEGACY_APP_FIELDS = ['externalDomain', 'originDomain', 'originHostHeader'];

// W2-A / V2：按 enableEsaDomainInternal 实际写入 nas AAAA 的规则推导应用的 nas 目标：
// 返回 { siteRoot, base }（实际记录为 DomainName=siteRoot / SubDomainName=`${base}.nas`）。
// - customDomain 存在：siteRoot 取配置根域（缺失时取该域名末两级）；prefix 优先，
//   否则根域内取相对子域、域外取 first label；
// - 无 customDomain：legacy externalDomain 按 .cdn. 或末两级推导 siteRoot 与 nasSub，
//   否则按 prefix 派生且 siteRoot 为配置根域。
function nasAaaaWriteTargetFor(app, config) {
  if (!app || typeof app !== 'object') return null;
  const root = normalizeDomain(config?.esa?.rootDomain || '');
  const customRaw = String(app.customDomain || '').trim();
  const prefix = String(app.prefix || '').trim();
  if (customRaw) {
    const custom = normalizeDomain(customRaw);
    if (!custom) return null;
    const siteRoot = root || custom.split('.').slice(-2).join('.');
    if (!siteRoot) return null;
    if (prefix) return { siteRoot, base: prefix };
    if (isCustomDomainManaged(app, config)) {
      if (!root || !custom.endsWith(`.${root}`)) return null;
      const base = custom.slice(0, -(root.length + 1));
      return base ? { siteRoot, base } : null;
    }
    const base = custom.split('.')[0] || '';
    return base ? { siteRoot, base } : null;
  }
  const externalRaw = String(app.externalDomain || '').trim();
  if (externalRaw) {
    const external = normalizeDomain(externalRaw);
    if (!external) return null;
    const rootMatch = external.match(/^[^.]+\.cdn\.(.+)$/);
    const siteRoot = normalizeDomain(rootMatch ? rootMatch[1] : external.split('.').slice(-2).join('.'));
    const subDomain =
      siteRoot && external.endsWith(`.${siteRoot}`)
        ? external.slice(0, -(siteRoot.length + 1))
        : '';
    const base = subDomain.replace(/\.cdn$/, '');
    return siteRoot && base ? { siteRoot, base } : null;
  }
  if (prefix) {
    if (!root) return null;
    return { siteRoot: root, base: prefix };
  }
  return null;
}

function nasAaaaBaseFor(app, config) {
  const target = nasAaaaWriteTargetFor(app, config);
  return target ? target.base : '';
}

// Z2-A：非 legacy 分支按 enableEsaDomainInternal 实际写入 nas AAAA 的派生规则
// （prefix 优先；无 prefix 时根域内 customDomain 取相对子域、域外取 first label）。
// 仅对带 customDomain 的旧应用返回，避免 legacy 迁移（before.customDomain 为空）把
// prefix 派生记录误当作清理目标。
function derivedNasAaaaSubFor(app, config) {
  if (!app) return '';
  const customRaw = String(app.customDomain || '').trim();
  if (!customRaw) return '';
  const base = nasAaaaBaseFor(app, config);
  return base ? `${base}.nas` : '';
}

// W2-A / V2：PATCH 后新配置实际会写入的 nas AAAA 目标（未启用 ESA 或未配置 ESA 站点时不写入）。
function patchedNasAaaaWriteTargetFor(app, config) {
  if (!app || app.esaEnabled === false || !config?.esa?.siteId) return null;
  const write = nasAaaaWriteTargetFor(app, config);
  if (!write) return null;
  return { siteRoot: write.siteRoot, sub: `${write.base}.nas` };
}

function patchedNasAaaaWriteSubFor(app, config) {
  const target = patchedNasAaaaWriteTargetFor(app, config);
  return target ? target.sub : '';
}

// W2-A / V2：检查 config.apps 中其它应用（与 before 不同 id）是否也使用同一 nas AAAA 目标。
// 其它应用的共享来源：
// - prefix/customDomain/legacy externalDomain 按 enableEsaDomainInternal 实际推导的
//   `{base}.nas @ siteRoot`；仅当实际写入 siteRoot 与当前清理目标 siteRoot 一致时视为共享
//   （域外 legacy externalDomain 写入其它根域，不视为共享根域内同名子域）；
// - nasDomainOf（originDomain 或 prefix 派生 host）在 DDNS 任务中的 AAAA 子域
//   （如 originDomain 指向 blog.nas.alanmaster.top）。
// targetSiteRoot 为当前清理目标所属的 siteRoot；为空表示 legacy 完整主机名目标，
// 此时按其它应用实际写入的完整域名 `{sub}.{siteRoot}` 精确比较。
function otherAppUsesNasSubdomain(config, excludeId, targetSub, targetSiteRoot) {
  const target = String(targetSub || '').trim().toLowerCase();
  if (!target) return false;
  const root = normalizeDomain(config?.esa?.rootDomain || '');
  const targetRoot = normalizeDomain(targetSiteRoot || '');
  const toDdnsSub = (host) => {
    const normalized = normalizeDomain(host);
    if (!normalized) return '';
    if (root && normalized.endsWith(`.${root}`)) return normalized.slice(0, -(root.length + 1));
    return normalized;
  };
  for (const other of Array.isArray(config?.apps) ? config.apps : []) {
    if (!other || typeof other !== 'object') continue;
    if (excludeId != null && String(other.id) === String(excludeId)) continue;
    const derived = nasAaaaWriteTargetFor(other, config);
    if (derived) {
      const derivedSub = `${derived.base}.nas`.toLowerCase();
      const derivedRoot = derived.siteRoot.toLowerCase();
      if (targetRoot) {
        if (derivedRoot === targetRoot && derivedSub === target) return true;
      } else if (`${derivedSub}.${derivedRoot}` === target) {
        return true;
      }
    }
    const nasHostSub = toDdnsSub(nasDomainOf(other, config));
    if (nasHostSub && nasHostSub.toLowerCase() === target) return true;
  }
  return false;
}

// PATCH /api/apps/:id 旧域名清理判定：preview 与真实执行共用，保证清理预告与实际副作用一致。
// 输入 before/after 应用快照、config、migrate；返回 { prefixChanged, oldHost, newHost, hostChanged, legacyMode, esaDelete, ddnsTargets }。
function computePatchCleanup(before, after, config, migrate) {
  const prefixChanged = before.prefix !== after.prefix;
  const oldHost = normalizeDomain(cdnDomainOf(before, config));
  const newHost = normalizeDomain(cdnDomainOf(after, config));
  const hostChanged = oldHost !== newHost;
  const oldNas = normalizeDomain(nasDomainOf(before, config));
  const newNas = normalizeDomain(nasDomainOf(after, config));
  const nasChanged = oldNas !== newNas;
  const beforeCustom = String(before.customDomain || '').trim();
  const afterCustom = String(after.customDomain || '').trim();
  const legacyMode = !beforeCustom && !afterCustom;
  const root = normalizeDomain(config?.esa?.rootDomain || '');
  const esaSiteId = Number(config?.esa?.siteId) || 0;
  const result = {
    prefixChanged,
    oldHost,
    newHost,
    hostChanged,
    legacyMode,
    esaDelete: '',
    ddnsTargets: [],
  };
  if (migrate) return result;
  // 根域内主机转为相对子域；域外 legacy 主机保留完整主机名作为 DDNS 目标
  const toDdnsSub = (host) => {
    if (!host) return '';
    if (root && host.endsWith(`.${root}`)) return host.slice(0, -(root.length + 1));
    return host;
  };
  // 目标是否为根域内相对子域：是则返回 root，否则返回 ''（legacy 完整主机名目标）。
  const targetRootFor = (host) => (root && host && host.endsWith(`.${root}`) ? root : '');
  const newWriteTarget = patchedNasAaaaWriteTargetFor(after, config);
  const pushTarget = (sub, type) => {
    const value = String(sub || '').trim();
    if (!value) return;
    const lower = value.toLowerCase();
    if (result.ddnsTargets.some((t) => t.type === type && String(t.sub).toLowerCase() === lower)) return;
    result.ddnsTargets.push({ sub: value, type });
  };
  // 新旧写入目标相同（同一 siteRoot 下的同一记录子域，或完整主机名一致）：仅依赖部署幂等更新，不先删
  const targetMatchesWrite = (sub, targetRoot) => {
    if (!newWriteTarget) return false;
    const writeRoot = newWriteTarget.siteRoot.toLowerCase();
    const writeSub = newWriteTarget.sub.toLowerCase();
    if (targetRoot) return writeRoot === targetRoot.toLowerCase() && writeSub === sub.toLowerCase();
    return `${writeSub}.${writeRoot}` === sub.toLowerCase();
  };
  // W2-A / V2：旧 AAAA 清理目标保护（legacy 与非 legacy 分支共用）：
  // - 与 PATCH 后实际写入目标相同：仅依赖部署幂等更新，不先删（避免部署失败时记录丢失）；
  // - 其它应用也使用同一 AAAA 目标（共享）：跳过删除。
  const pushAaaaTarget = (target, targetRoot) => {
    const value = String(target || '').trim();
    if (!value) return;
    if (targetMatchesWrite(value, targetRoot)) return;
    if (otherAppUsesNasSubdomain(config, before.id, value, targetRoot)) return;
    pushTarget(value, 'AAAA');
  };
  if (legacyMode) {
    // FE-4：legacy 模式下以 before 应用的真实旧 host / 旧 originDomain 为清理目标，
    // 不再仅按 prefix 派生，避免误删/漏删 externalDomain/originDomain 对应记录。
    const changed = prefixChanged || hostChanged || nasChanged;
    if (!changed) return result;
    if (oldHost && oldHost !== newHost && esaSiteId) {
      result.esaDelete = oldHost;
    }
    if (root) {
      pushTarget(toDdnsSub(oldHost), 'CNAME');
      // V2：legacy 分支同样复用 AAAA 共享/新旧写入目标保护（如其它应用共享 blog.nas）
      pushAaaaTarget(toDdnsSub(oldNas), targetRootFor(oldNas));
    }
    return result;
  }
  const legacyRemoved = LEGACY_APP_FIELDS.some((key) => {
    const beforeVal = String(before[key] || '').trim();
    const afterVal = String(after[key] || '').trim();
    return !!beforeVal && !afterVal;
  });
  if (!prefixChanged && !hostChanged && !nasChanged && !legacyRemoved) return result;
  if (hostChanged && oldHost && esaSiteId) {
    result.esaDelete = oldHost;
  }
  if (root) {
    if (hostChanged) {
      let cnameSub = '';
      if (beforeCustom) {
        // 根域内 customDomain：CNAME 子域为相对根域部分；域外无根域内 CNAME 可删
        if (isCustomDomainManaged(before, config)) {
          const custom = normalizeDomain(beforeCustom);
          cnameSub = custom.slice(0, -(root.length + 1));
        }
      } else {
        // 无 customDomain：以真实旧 host（externalDomain 或 {prefix}.cdn）为 CNAME 清理目标
        cnameSub = toDdnsSub(oldHost);
      }
      pushTarget(cnameSub, 'CNAME');
    }
    // Z2-A：oldNas（originDomain 或旧 prefix 派生）仅在 nas 派生变化或旧 legacy 字段被实际删除时
    // 才作为 AAAA 清理目标，避免误删仍在使用的 originDomain 记录；同时按 enableEsaDomainInternal
    // 实际写入规则计算旧 prefix/customDomain 派生 AAAA 清理目标（如改 prefix 后的旧 blog.nas）。
    if (nasChanged || legacyRemoved) {
      pushAaaaTarget(toDdnsSub(oldNas), targetRootFor(oldNas));
    }
    // W2-A：从未启用 ESA 的应用不按 ESA 派生规则清理；共享/与新区实际写入目标相同的 AAAA 不先删。
    if (before.esaEnabled !== false) {
      pushAaaaTarget(derivedNasAaaaSubFor(before, config), root);
    }
  }
  return result;
}

const PATCH_EDITABLE_FIELDS = [
  'name',
  'prefix',
  'target',
  'group',
  'luckyEnabled',
  'esaEnabled',
  'webAuth',
  'customDomain',
  'pathPrefix',
];

// FE-5/VA-2：PATCH prefix 宽松规则。
// - 未提交 prefix：保持不变；
// - 空串/纯空白：仅「原本就无前缀（beforePrefix === ''）」或「结果 customDomain 非空」允许，
//   已有非空 prefix 且无 customDomain 时仍走严格校验（返回 400）；
// - 非空且 trim 后与 before.prefix 相同：历史带点 prefix 未变更时按原值接受，不再严格校验；
// - 其余（真正变更的新 prefix）仍走 normalizeAppPrefix 严格单级校验。
function resolvePatchedPrefix(before, body) {
  if (!Object.prototype.hasOwnProperty.call(body, 'prefix')) return before.prefix;
  const rawPrefix = String(body.prefix == null ? '' : body.prefix).trim();
  const beforePrefix = String(before.prefix || '').trim();
  if (!rawPrefix) {
    const nextCustom = Object.prototype.hasOwnProperty.call(body, 'customDomain')
      ? String(body.customDomain == null ? '' : body.customDomain).trim()
      : String(before.customDomain || '').trim();
    if (beforePrefix === '' || nextCustom) return '';
    return normalizeAppPrefix(body.prefix);
  }
  if (rawPrefix === beforePrefix) return before.prefix;
  return normalizeAppPrefix(body.prefix);
}

// VA-2：候选应用必须至少保留一个域名来源（共享校验函数见 lib/normalize.js）
// PATCH 候选应用构建：按白名单字段重放本次请求（不修改传入 before），并处理 FE-4 legacy 字段删除。
// FE-4/VA-1：仅当 prefix 实际变化且结果 customDomain 为空，或首次从无 customDomain 迁移到
// customDomain 时，删除 externalDomain/originDomain/originHostHeader，使 normalize 派生域名真正切换；
// 已带 customDomain 的 legacy 混合应用仅改名/target 等时保留 legacy 字段，避免误删并改写 ESA 回源。
function buildPatchCandidate(before, body, config, req) {
  const candidate = { ...before };
  const hasPrefix = Object.prototype.hasOwnProperty.call(body, 'prefix');
  if (hasPrefix) {
    const nextPrefix = resolvePatchedPrefix(before, body);
    if (nextPrefix !== before.prefix && !authHasScope(req, 'admin')) {
      throw forbidden('权限不足');
    }
    candidate.prefix = nextPrefix;
  }
  for (const k of PATCH_EDITABLE_FIELDS) {
    if (k === 'prefix') continue;
    if (!Object.prototype.hasOwnProperty.call(body, k)) continue;
    if (k === 'target') {
      candidate.target = normalizeTarget(body.target);
    } else if (k === 'customDomain') {
      try {
        candidate.customDomain = normalizeCustomDomain(body.customDomain);
      } catch (error) {
        throw badRequest(error.message);
      }
    } else if (k === 'pathPrefix') {
      try {
        candidate.pathPrefix = normalizePathPrefix(body.pathPrefix);
      } catch (error) {
        throw badRequest(error.message);
      }
    } else if (k === 'luckyEnabled' || k === 'esaEnabled') {
      candidate[k] = !!body[k];
    } else if (k === 'webAuth') {
      candidate.webAuth = !!body.webAuth;
    } else {
      candidate[k] = body[k];
    }
  }
  const prefixChanged = before.prefix !== candidate.prefix;
  const beforeCustom = String(before.customDomain || '').trim();
  const nextCustom = String(candidate.customDomain || '').trim();
  if ((prefixChanged && !nextCustom) || (!beforeCustom && nextCustom)) {
    for (const key of LEGACY_APP_FIELDS) delete candidate[key];
  }
  assertCandidateHasDomain(candidate);
  return { app: candidate, prefixChanged };
}

// PATCH 候选校验：host 冲突 / 派生 host 冲突 / Lucky 自引用。
function validatePatchCandidate(config, candidate, before) {
  const apps = (config.apps || []).map((item) =>
    item && String(item.id) === String(candidate.id) ? candidate : item,
  );
  assertNoHostConflicts(apps, config);
  const domainChanged =
    before.prefix !== candidate.prefix ||
    normalizeDomain(before.customDomain) !== normalizeDomain(candidate.customDomain);
  if (domainChanged) assertAppConflicts(apps, candidate, config);
  validateLuckySelfReference(candidate, config);
}

function computePatchParts(app, before, config) {
  const parts = [];
  if (app.luckyEnabled !== false || before.luckyEnabled !== false) parts.push('lucky');
  if (app.esaEnabled !== false && config.esa?.siteId) parts.push('esa');
  return parts;
}

// 预检/并发一致性签名：应用基础字段 + ESA 站点/根域；不含 status 等部署回写字段。
function patchAppSignature(app) {
  const pick = (source, keys) => {
    const out = {};
    for (const key of keys) out[key] = source && source[key] !== undefined ? source[key] : '';
    return out;
  };
  return pick(app, [
    'id',
    'name',
    'prefix',
    'target',
    'group',
    'luckyEnabled',
    'esaEnabled',
    'webAuth',
    'customDomain',
    'pathPrefix',
    ...LEGACY_APP_FIELDS,
  ]);
}

function patchPrecheckContext(config, app) {
  return JSON.stringify({
    app: patchAppSignature(app),
    siteId: String(config?.esa?.siteId ?? ''),
    rootDomain: normalizeDomain(config?.esa?.rootDomain || ''),
  });
}

function batchPrecheckContext(config, apps) {
  return JSON.stringify({
    apps: (apps || []).map((app) => patchAppSignature(app)),
    siteId: String(config?.esa?.siteId ?? ''),
    rootDomain: normalizeDomain(config?.esa?.rootDomain || ''),
  });
}

// C6：应用删除或关闭 ESA 探测后清理所有残留状态（告警、连续失败计数、轮询、健康历史、指标缓存）
function cleanupAppFailureState(appId) {
  const id = String(appId);
  try {
    syncAlert({ kind: 'app_failure', target: id, level: null, message: '', title: '' });
  } catch {
    // 告警清理失败不阻断主流程
  }
  try {
    resetFailCountsForApp(id);
  } catch {
    // 失败计数清理失败不阻断主流程
  }
  resetLiveCheck(id);
  try {
    removeAppHealthHistory(id);
  } catch {
    // 健康历史清理失败不阻断主流程
  }
  try {
    clearMetricsCache();
  } catch {
    // 指标缓存清理失败不阻断主流程
  }
}

// 单应用删除核心（DELETE /api/apps/:id 与批量删除共用）：
// Lucky 子规则移除 + purge 时 ESA/DDNS 清理 + 从配置移除；不修改传入的 config 快照。
// 返回 { ok, removed, luckyRemoved, esaRemoved, ddnsRemoved, purge, logs, config? , error? }；
// purge 清理失败时 ok:false + retained:true（应用保留在配置中）；配置移除失败时 ok:false（由调用方决定抛错/收集）。
async function deleteOneApp(config, appId, options = {}) {
  return withDeployLock(() => deleteOneAppInternal(config, appId, options));
}

async function deleteOneAppInternal(config, appId, options = {}) {
  const purge = options.purge === true;
  const record = options.record !== false;
  const actor = options.actor || null;
  const startedAt = options.startedAt || Date.now();
  const removed = (config.apps || []).find((a) => a.id === appId);
  if (!removed) throw new Error(`找不到应用: ${appId}`);
  const target = { appId, prefix: removed.prefix || '', name: removed.name || '' };
  const logs = [];
  let recorded = false;
  const recordDelete = (status, summary) => {
    if (!record || recorded) return;
    recorded = true;
    appendOperation({
      action: 'app_delete',
      target,
      status,
      durationMs: Date.now() - startedAt,
      summary,
      steps: logs,
      actor,
    });
  };

  let luckyRemoved = false;
  try {
    const { rules } = await getLuckyRules(config);
    const existing = findGatewayRule(rules, config) || null;
    if (existing && (existing.ProxyList || []).some((p) => p.Key === managedProxyKey(appId))) {
      const before = existing.ProxyList.length;
      existing.ProxyList = existing.ProxyList.filter((p) => p.Key !== managedProxyKey(appId));
      const { baseUrl, token } = await luckyLogin(config);
      await luckyRequest(baseUrl, token, 'PUT', `/api/webservice/rule/${existing.RuleKey}`, existing);
      luckyRemoved = true;
      logs.push({ step: 'Lucky 子规则', status: 'ok', detail: `已删除 ${managedProxyKey(appId)}（${before} → ${existing.ProxyList.length}）` });
    } else {
      logs.push({ step: 'Lucky 子规则', status: 'ok', detail: 'Lucky 上未发现该子规则（无需删除）' });
    }
  } catch (error) {
    // Lucky 删除失败：仅警告，不阻断——配置层删除后 deploy 会重新同步
    logs.push({ step: 'Lucky 子规则', status: 'warn', detail: `Lucky 子规则删除失败：${error.message}。可手动 deploy 重新同步` });
  }

  let esaRemoved = false;
  let ddnsRemoved = false;
  if (purge) {
    // ESA 加速域名删除
    if (removed.esaEnabled !== false && config.esa?.siteId) {
      const cdn = normalizeDomain(cdnDomainOf(removed, config));
      if (cdn) {
        try {
          const r = await disableEsaDomain(config, cdn);
          esaRemoved = !!r.deleted;
          logs.push({
            step: 'ESA 加速域名',
            status: r.deleted ? 'ok' : 'warn',
            detail: r.deleted ? `已删除 ${cdn}` : `未删除 ${cdn}（${r.reason}）`,
          });
        } catch (error) {
          logs.push({ step: 'ESA 加速域名', status: 'error', detail: error.message });
        }
      }
    }
    // DDNS 记录删除：精确匹配 root+sub+type（复用 deleteDdnsRecords / recordMatches）
    const targets = ddnsPurgeTargetsFor(removed, config);
    if (targets.length && (config.lucky.openToken || (config.lucky.account && config.lucky.password))) {
      try {
        const ddnsResult = await deleteDdnsRecords(config, normalizeDomain(config.esa.rootDomain), targets);
        ddnsRemoved = ddnsResult.count > 0;
        logs.push({
          step: 'Lucky DDNS',
          status: ddnsResult.count ? 'ok' : 'warn',
          detail: ddnsResult.count
            ? `已删除 ${targets.map((t) => `${t.sub} (${t.type})`).join(' / ')}`
            : `未找到 ${targets.map((t) => t.sub).join(' / ')} 记录`,
        });
      } catch (error) {
        logs.push({ step: 'Lucky DDNS', status: 'error', detail: error.message });
      }
    }
  }

  // purge 清理失败：保留应用配置以便重试（不 splice、不写盘）；Lucky warn 不算失败。
  const purgeFailed = logs.some((l) => l.status === 'error');
  if (purgeFailed) {
    for (const item of logs) pushServerLog(item.step, item.status, item.detail);
    const errorMsg =
      `清理失败，应用「${removed.prefix || removed.name}」配置已保留，可修复后重试。` +
      logs.filter((l) => l.status === 'error').map((l) => `${l.step}: ${l.detail}`).join('；');
    recordDelete('failed', errorMsg);
    return {
      ok: false,
      retained: true,
      error: errorMsg,
      removed,
      luckyRemoved,
      esaRemoved,
      ddnsRemoved,
      purge,
      logs,
      config,
    };
  }

  // 重新读取最新配置再移除该应用：避免在异步清理期间其他编辑被旧快照整体覆盖
  let latest;
  try {
    latest = readConfig();
    const latestIdx = (latest.apps || []).findIndex((a) => a.id === appId);
    if (latestIdx >= 0) {
      latest.apps.splice(latestIdx, 1);
      writeConfig(latest);
    }
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    recordDelete('failed', message);
    return { ok: false, removed, error: message, luckyRemoved, esaRemoved, ddnsRemoved, purge, logs };
  }
  cleanupAppFailureState(appId);
  for (const item of logs) pushServerLog(item.step, item.status, item.detail);
  const purgeText = purge
    ? `purge 连带清理：ESA ${esaRemoved ? '已删除' : '未删除'}，DDNS ${ddnsRemoved ? '已删除' : '未删除'}`
    : '未 purge（保留 ESA/DDNS）';
  recordDelete('ok', `删除应用 ${removed.prefix || removed.name}（${purgeText}）`);
  return {
    ok: true,
    removed,
    luckyRemoved,
    esaRemoved,
    ddnsRemoved,
    purge,
    logs,
    config: latest,
  };
}

function register(app) {
  // 批量路由子 Router：优先于参数路由挂载；路由定义在下方同步补充，
  // 以子 Router 挂载不改变 server.app.router.stack 顶层路由计数。
  const batchRouter = express.Router();
  app.use(batchRouter);

  app.post(
    '/api/deploy',
    asyncHandler(async (req, res) => {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      // 按应用授权的受限令牌：部署必须显式提供 appIds 且全部在授权范围内；
      // 缺失/空数组等价于全量部署，直接 403 拒绝（须先于合并与任何远端/写盘动作）
      if (isTokenAppRestricted(req)) {
        if (
          body.appIds === undefined ||
          body.appIds === null ||
          (Array.isArray(body.appIds) && body.appIds.length === 0)
        ) {
          throw forbidden('受限令牌须显式指定 appIds 且不得全量部署');
        }
        if (Array.isArray(body.appIds)) {
          assertTokenAppsAccess(req, body.appIds.filter((id) => typeof id === 'string'));
        }
        if (body.appId !== undefined && body.appId !== null && String(body.appId) !== '') {
          assertTokenAppAccess(req, String(body.appId));
        }
      }
      const currentConfig = readConfig();
      let config = mergeConfig(currentConfig, body.config || body, { validatePanelToken: true });
      // 受限 API Token（appIds 非空）按应用范围二次校验：不得借 body.config.apps 新增/删除/修改未授权应用，
      // 与令牌是否具备 admin 作用域无关；须先于特权变更校验、planHash 复核与任何写盘/部署
      assertTokenAppsAllowed(req, currentConfig.apps, config.apps);
      // 条件 admin：ops 可部署并保存普通配置，但不得借 body.config 改面板口令 / Token 表 / 敏感连接凭据 /
      // 删应用 / 改 prefix（须先于 host 冲突与根域校验，确保 ops 越权统一返回 403）
      if (!authHasScope(req, 'admin')) {
        const privileged = findPrivilegedConfigChanges(currentConfig, config);
        if (privileged.length > 0) {
          const error = new Error(
            '权限不足：仅管理员可修改敏感配置（面板访问口令、API Token、Lucky/ESA 连接与凭据、网关、通知等）、删除应用或修改应用 prefix',
          );
          error.status = 403;
          throw error;
        }
      }
      // 根域不可清空（admin 提交空 rootDomain 返回 400）
      assertRootDomainNotCleared(config);
      // 合并后的应用配置（含导入式整体提交）先做自定义域名 host 冲突校验，避免先落盘后失败
      assertNoHostConflicts(config.apps, config);
      // W3-B / VA-2：部署合并配置同样校验新增或相对当前配置修改过的应用至少保留一个域名来源；
      // 须先于计划复核、证书预检与任何快照/写盘，未改动的旧异常应用保持兼容。
      assertChangedAppsHaveDomainSource(currentConfig.apps, config.apps);
      const appId = body.appId || null;
      const appIds = body.appIds;
      // appId 与 appIds 不能同时给出（语义冲突）；批量 appIds 路径要求 confirm + planHash
      if (appId && appIds !== undefined) {
        throw badRequest('不能同时提供 appId 与 appIds');
      }
      const isBatch = appIds !== undefined;
      if (isBatch) {
        if (!Array.isArray(appIds)) throw badRequest('appIds 必须是字符串数组');
        if (body.confirm !== true) throw badRequest('批量部署需要 confirm:true');
        if (typeof body.planHash !== 'string' || !body.planHash) {
          throw badRequest('批量部署需要有效的 planHash（请先调用 /api/deploy/plan 预演）');
        }
      }
      const planHash = typeof body.planHash === 'string' ? body.planHash : '';
      const rootDomain = String(config.esa?.rootDomain || '').trim().toLowerCase();
      const siteId = Number(config.esa.siteId);
      const selectedIdSet = isBatch ? new Set(appIds) : appId ? new Set([appId]) : null;
      const deployApps = selectedIdSet
        ? config.apps.filter((app) => selectedIdSet.has(app.id))
        : config.apps;
      const parts = body.parts || null;
      const selected = new Set(
        Array.isArray(parts) && parts.length > 0
          ? parts.filter((p) => p === 'lucky' || p === 'esa')
          : ['lucky', 'esa'],
      );
      if (selected.has('esa') && siteId && rootDomain) {
        // 与 lib/deploy.js 的 esaTargets 过滤口径一致：未启用 ESA 的应用不参与证书预检
        const certErrors = await precheckEsaCertsForApps(config, deployApps);
        if (certErrors.length > 0) {
          throw new Error(certErrors.join('；'));
        }
      }
      // 计划复核：带 planHash 的请求（批量必带，旧单应用可选带）必须与当前重算一致，否则 409 不落盘
      let recheckedPlan = null;
      if (planHash) {
        recheckedPlan = await planDeploy(config, {
          appIds: isBatch ? appIds : appId ? [appId] : undefined,
          parts: parts || undefined,
        });
        if (recheckedPlan.planHash !== planHash) {
          res.status(409).json({
            ok: false,
            error: '计划已过期',
            plan: recheckedPlan,
          });
          return;
        }
      }
      // C1：await 证书预检/计划复核后重新读取最新配置，只把本次请求相对初始快照的改动
      // 三路合并进最新配置，避免整体写回旧快照覆盖期间并发的 Token/主题/其它应用与设置。
      // F6：在写入新配置前保存部署前快照（旧配置），供自动回滚与手动一键回滚使用；
      // 快照失败不阻断部署，仅记录 warning，由自动回滚明确报告缺少快照。
      const preDeploySnapshot = { file: '', warning: '' };
      config = await withConfigLock(() => {
        const latest = readConfig();
        const merged = applyConfigDelta(currentConfig, config, latest);
        // 重新校验根域、host 冲突与域名来源（合并后仍须合法；锁内校验同样先于快照/写盘）
        assertRootDomainNotCleared(merged);
        assertNoHostConflicts(merged.apps, merged);
        assertChangedAppsHaveDomainSource(currentConfig.apps, merged.apps);
        try {
          const snapPath = saveSnapshot(latest, PRE_DEPLOY_LABEL);
          if (snapPath) preDeploySnapshot.file = path.basename(snapPath);
          else preDeploySnapshot.warning = '部署前快照保存失败（不影响本次部署，但失败时无法自动回滚）';
        } catch (error) {
          preDeploySnapshot.warning = `部署前快照保存失败：${
            error && error.message ? error.message : String(error)
          }（不影响本次部署，但失败时无法自动回滚）`;
        }
        writeConfig(merged);
        return merged;
      });
      // 批量部署：统一保存一次部署前快照，逐个应用执行并收集 items（部分失败不整体 500）
      if (isBatch) {
        const logs = [];
        const result = await deployBatch(config, deployApps.map((app) => app.id), parts, logs, {
          actor: actorOf(req),
          snapshot: false,
          snapshotFile: preDeploySnapshot.file,
          snapshotWarning: preDeploySnapshot.warning,
        });
        for (const entry of result.logs) {
          pushServerLog(entry.step, entry.status, entry.detail);
        }
        const latest = readConfig();
        const payload = {
          ok: true,
          status: result.status,
          items: result.items,
          logs: result.logs,
          snapshot: result.snapshot,
          snapshotFile: result.snapshotFile || result.snapshot || '',
          config: sanitizeConfig(latest),
        };
        if (result.warning) payload.warning = result.warning;
        if (result.rolledBack !== undefined) payload.rolledBack = result.rolledBack;
        if (result.rollback) payload.rollback = result.rollback;
        res.json(payload);
        return;
      }
      // save+deploy 契约：ESA 证书预检通过后先落盘，再执行部署，避免配置只在内存中生效
      const logs = [];
      let snapshotName = '';
      let deployResult = null;
      // 失败时已收集的步骤日志也要落到服务端日志（deploy 抛错前可能已写入快照/部分步骤）
      try {
        const result = await deployFn(config, appId, parts, logs, {
          actor: actorOf(req),
          skipSnapshot: true,
          snapshotFile: preDeploySnapshot.file,
          snapshotWarning: preDeploySnapshot.warning,
        });
        deployResult = result || null;
        snapshotName =
          (result && (result.snapshotFile || result.snapshot)) || preDeploySnapshot.file || '';
      } finally {
        for (const item of logs) {
          pushServerLog(item.step, item.status, item.detail);
        }
      }
      // 部署期间 deploy 会回写 gateway.ruleKey / app.status，重新读取最新配置保证响应与磁盘一致
      const latest = readConfig();
      const hasError = logs.some((item) => item && item.status === 'error');
      const payload = {
        ok: true,
        status:
          (deployResult && typeof deployResult.status === 'string' && deployResult.status) ||
          (hasError ? 'partial' : 'ok'),
        logs,
        snapshot: snapshotName,
        snapshotFile: snapshotName,
        config: sanitizeConfig(latest),
      };
      const warning = (deployResult && deployResult.warning) || preDeploySnapshot.warning || '';
      if (warning) payload.warning = warning;
      if (deployResult && deployResult.rolledBack !== undefined) {
        payload.rolledBack = deployResult.rolledBack;
      }
      if (deployResult && deployResult.rollback) payload.rollback = deployResult.rollback;
      res.json(payload);
    }),
  );

  // 应用状态查询：返回每个应用的 status + cdnUrl + lastError + lastCheckedAt
  // building 期间 setAppStatus 不再每次 writeConfig，需从 liveCheckState 内存合并
  // 最新 lastError/lastCheckedAt，避免 UI 在轮询窗口看到陈旧字段。
  app.get(
    '/api/apps/status',
    asyncHandler(async (req, res) => {
      const config = readConfig();
      const items = (config.apps || []).map((app) => {
        const mem = liveCheckState.get(app.id);
        return {
          id: app.id,
          name: app.name || app.prefix,
          prefix: app.prefix,
          status: app.status || 'pending',
          cdnUrl:
            app.cdnUrl ||
            (app.esaEnabled !== false ? `https://${cdnDomainOf(app, config)}` : ''),
          // 内存字段优先（building 轮询窗口的最新值）
          // mem 存在时一律取 mem（包括空字符串）：避免 UI 在 building→failed/live 切换时
          // 短暂看到落盘的旧 lastError/lastCheckedAt。
          lastError: mem ? (mem.lastError || '') : (app.lastError || ''),
          lastCheckedAt: mem ? (mem.lastCheckedAt || '') : (app.lastCheckedAt || ''),
        };
      });
      res.json({ ok: true, items });
    }),
  );

  // 手动重试：清掉旧 timer 重新探测
  // 兼容旧 { appId } 单应用行为；批量模式支持 { appIds } 或空 body（缺省＝全部应用）
  app.post(
    '/api/apps/status/recheck',
    asyncHandler(async (req, res) => {
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const hasAppIds = Object.prototype.hasOwnProperty.call(body, 'appIds') && body.appIds !== undefined;
      const singleAppId = String(body.appId || '');
      if (hasAppIds && singleAppId) throw badRequest('不能同时提供 appId 与 appIds');
      const isEmptyBody = Object.keys(body).length === 0;
      if (!hasAppIds && !isEmptyBody) {
        // 旧单应用路径：逻辑与响应文案逐字节保持原样
        const appId = singleAppId;
        if (!appId) throw new Error('缺少 appId');
        assertTokenAppAccess(req, appId);
        const config = readConfig();
        const app = (config.apps || []).find((a) => a.id === appId);
        if (!app) throw new Error(`找不到应用: ${appId}`);
        // 未启用 ESA 或没有可探测的 CDN 域名：building 状态无法收敛，直接拒绝重探
        if (app.esaEnabled === false || !cdnProbeUrl(app, config)) {
          return res.json({ ok: false, error: '应用未启用 ESA 加速或缺少探测域名，无法重新探测' });
        }
        resetLiveCheck(appId);
        await setAppStatus(appId, 'building');
        scheduleLiveCheck(appId);
        res.json({ ok: true, message: '已重新探测' });
        return;
      }
      // 批量路径：校验 appIds，空 body 则遍历全部应用
      let targetIds;
      if (hasAppIds) {
        assertAppIdsShape(body.appIds);
        targetIds = body.appIds;
      }
      const config = readConfig();
      if (!targetIds) {
        targetIds = (config.apps || []).map((app) => app.id);
      }
      // 受限令牌：整批任一越权即整批 403，且必须在任何探测状态写入前完成校验
      assertTokenAppsAccess(req, targetIds);
      const items = [];
      for (const appId of targetIds) {
        try {
          const app = (config.apps || []).find((a) => a.id === appId);
          if (!app) {
            items.push({ appId, ok: false, error: `找不到应用: ${appId}` });
            continue;
          }
          if (app.esaEnabled === false || !cdnProbeUrl(app, config)) {
            items.push({ appId, ok: false, error: '应用未启用 ESA 加速或缺少探测域名，无法重新探测' });
            continue;
          }
          resetLiveCheck(appId);
          await setAppStatus(appId, 'building');
          scheduleLiveCheck(appId);
          items.push({ appId, ok: true });
        } catch (error) {
          items.push({
            appId,
            ok: false,
            error: error && error.message ? error.message : String(error),
          });
        }
      }
      const okCount = items.filter((item) => item.ok).length;
      res.json({
        ok: true,
        items,
        message: `批量重新探测完成：成功 ${okCount}，失败 ${items.length - okCount}`,
      });
    }),
  );

  // 热更单应用字段（prefix/target/name/group/认证/开关）：写 config 后立即部署该 app
  // query ?migrate=1 同时把旧 prefix 的 ESA 加速域名 + DDNS CNAME 也迁过去（默认丢弃旧域名）
  app.patch(
    '/api/apps/:id',
    asyncHandler(async (req, res) => {
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const config = readConfig();
      const appId = String(req.params.id || '');
      const migrate = String(req.query.migrate || '') === '1';
      const preview = String(req.query.preview || '') === '1' || body.preview === true;
      assertTokenAppAccess(req, appId);
      const idx = (config.apps || []).findIndex((a) => a.id === appId);
      if (idx < 0) throw notFoundError(`找不到应用: ${appId}`);
      const app = config.apps[idx];
      const before = { ...app };
      const built = buildPatchCandidate(before, body, config, req);
      const candidate = built.app;
      // 自定义域名 host 冲突检查（排除自身；legacy 无 customDomain 应用行为不变）
      validatePatchCandidate(config, candidate, before);
      // 单应用部署范围：lucky 需覆盖「启用 → 停用」场景，才能把 Enable=false 同步回 Lucky；
      // 旧数据 luckyEnabled=undefined 视为启用。preview 与真实部署共用同一逻辑。
      const parts = computePatchParts(candidate, before, config);
      if (preview) {
        const cleanup = computePatchCleanup(before, candidate, config, migrate);
        const plan = {
          before,
          after: { ...candidate },
          changed: Object.keys(body).filter((k) => PATCH_EDITABLE_FIELDS.includes(k) && before[k] !== candidate[k]),
          oldHost: cleanup.oldHost,
          newHost: cleanup.newHost,
          willDeleteOldCdn: !!cleanup.esaDelete,
          willDeleteOldDdnsCname: cleanup.ddnsTargets.some((t) => t.type === 'CNAME'),
          willDeleteOldDdnsAaaa: cleanup.ddnsTargets.some((t) => t.type === 'AAAA'),
          willDeleteOldEsaDomain: cleanup.esaDelete,
          willDeleteOldDdnsTargets: cleanup.ddnsTargets,
          willDeploy: parts.length > 0,
          message: 'preview 模式：以下变更将发生；不带 preview=1 才会真正执行',
        };
        return res.json({ ok: true, preview: true, plan });
      }
      // B6：PATCH 将触发 ESA 部署时，写盘前统一预检证书覆盖/有效期，失败 400 不写盘不部署
      // 预检网络 await 在配置写锁外执行；返回后进入 withConfigLock 重读最新配置并重放修改。
      const prechecked = parts.includes('esa');
      const precheckCtx = prechecked ? patchPrecheckContext(config, before) : '';
      if (prechecked) {
        let certErrors;
        try {
          certErrors = await precheckEsaCertsForApps(config, [candidate]);
        } catch (error) {
          throw badRequest(`ESA 证书预检失败：${error && error.message ? error.message : String(error)}`);
        }
        if (certErrors.length > 0) throw badRequest(certErrors.join('；'));
      }
      const startedAt = Date.now();
      const actor = actorOf(req);
      const logs = [];
      let recorded = false;
      let target = { appId: app.id, prefix: candidate.prefix || '' };
      const recordPatch = (status, summary) => {
        if (recorded) return;
        recorded = true;
        appendOperation({
          action: 'app_patch',
          target,
          status,
          durationMs: Date.now() - startedAt,
          summary,
          steps: logs,
          actor,
        });
      };
      let deployError = null;
      let deployResult = null;
      let lockedBefore = before;
      let lockedApp = candidate;
      let lockedConfig = config;
      let changedKeys = [];
      let preDeploySnapshot = { file: '', warning: '' };
      try {
        // SEC-3/CORE2-3/INTEG-1/META-1：预检 await 后进入配置写锁，基于最新配置重放本次修改，
        // 不覆盖期间并发创建的 Token/吊销/主题/其它应用编辑；目标被删除返回 404，被并发修改返回 409。
        // CORE2-4：写盘前保存旧配置部署前快照，供部署与自动回滚使用。
        const locked = await withConfigLock(() => {
          const latest = readConfig();
          assertTokenAppAccess(req, appId);
          const latestIdx = (latest.apps || []).findIndex((a) => a.id === appId);
          if (latestIdx < 0) throw notFoundError(`找不到应用: ${appId}（可能已被删除）`);
          const latestBefore = { ...latest.apps[latestIdx] };
          if (prechecked && patchPrecheckContext(latest, latestBefore) !== precheckCtx) {
            throw conflictError('应用配置已被并发修改，请重新提交');
          }
          const rebuilt = buildPatchCandidate(latestBefore, body, latest, req);
          const latestCandidate = rebuilt.app;
          validatePatchCandidate(latest, latestCandidate, latestBefore);
          const latestParts = computePatchParts(latestCandidate, latestBefore, latest);
          const snapshot = latestParts.length > 0 ? savePreDeploySnapshot(latest) : { file: '', warning: '' };
          latest.apps[latestIdx] = latestCandidate;
          writeConfig(latest);
          return {
            config: latest,
            before: latestBefore,
            app: latestCandidate,
            parts: latestParts,
            snapshot,
          };
        });
        lockedConfig = locked.config;
        lockedBefore = locked.before;
        lockedApp = locked.app;
        preDeploySnapshot = locked.snapshot;
        changedKeys = Object.keys(body).filter(
          (k) => PATCH_EDITABLE_FIELDS.includes(k) && lockedBefore[k] !== lockedApp[k],
        );
        target = { appId: lockedApp.id, prefix: lockedApp.prefix || '' };
        if (lockedApp.esaEnabled === false) cleanupAppFailureState(lockedApp.id);

        // 远端清理与部署整体持锁，避免与其它部署/删除/Lucky 规则改写交错
        await withDeployLock(async () => {
          // 仅当 prefix/customDomain 实际变更导致域名变化时清理旧域名/旧记录（migrate=1 保留迁移语义）
          // preview 与真实执行共用 computePatchCleanup，保证清理预告与实际副作用一致
          const cleanup = computePatchCleanup(lockedBefore, lockedApp, lockedConfig, migrate);
          if (cleanup.esaDelete) {
            try {
              const r = await disableEsaDomain(lockedConfig, cleanup.esaDelete);
              logs.push({
                step: 'ESA 旧域名',
                status: r.deleted ? 'ok' : 'warn',
                detail: r.deleted ? `已删除旧 ESA 域名 ${cleanup.esaDelete}` : `未删除 ${cleanup.esaDelete}（${r.reason}）`,
              });
            } catch (error) {
              logs.push({ step: 'ESA 旧域名', status: 'error', detail: error.message });
            }
          }
          if (cleanup.ddnsTargets.length > 0) {
            try {
              // 复用 deleteDdnsRecords 跨所有 Lucky DDNS 任务精确删除旧 CNAME / 旧 AAAA
              const root = normalizeDomain(lockedConfig.esa.rootDomain);
              const ddnsResult = await deleteDdnsRecords(lockedConfig, root, cleanup.ddnsTargets);
              const targetText = cleanup.ddnsTargets.map((t) => `${t.sub} (${t.type})`).join(' / ');
              logs.push({
                step: 'DDNS 旧记录',
                status: ddnsResult.count > 0 ? 'ok' : 'warn',
                detail:
                  ddnsResult.count > 0
                    ? `已删除 ${ddnsResult.count} 条旧 DDNS 记录：${targetText}`
                    : `未找到旧 DDNS 记录：${targetText}`,
              });
            } catch (error) {
              logs.push({ step: 'DDNS 旧记录', status: 'error', detail: error.message });
            }
          }

          // 单应用 deploy（parts 已在锁内按最新配置重算）；由 PATCH 统一记一条 app_patch
          if (locked.parts.length > 0) {
            try {
              deployResult = await deployFn(lockedConfig, lockedApp.id, locked.parts, logs, {
                record: false,
                actor,
                skipSnapshot: true,
                snapshotFile: preDeploySnapshot.file,
                snapshotWarning: preDeploySnapshot.warning,
              });
            } catch (error) {
              deployError = error;
              logs.push({ step: '部署', status: 'error', detail: error.message });
            }
          }
        });

        for (const item of logs) pushServerLog(item.step, item.status, item.detail);
        // B5：部署失败不得吞掉返回 ok；记录 failed 后按失败响应返回
        if (deployError) {
          const message = deployError && deployError.message ? deployError.message : String(deployError);
          const failure = new Error(/^同步失败/.test(message) ? message : `同步失败：${message}`);
          failure.status = (deployError && deployError.status) || 500;
          recordPatch('failed', failure.message);
          throw failure;
        }
        const hasErrorLog = logs.some((l) => l && l.status === 'error');
        const changedText = changedKeys.length > 0 ? changedKeys.join(',') : '无字段变更';
        recordPatch(hasErrorLog ? 'partial' : 'ok', `编辑应用 ${lockedApp.prefix || lockedApp.id}（${changedText}）`);
        const latest = readConfig();
        const snapshotName =
          (deployResult && (deployResult.snapshotFile || deployResult.snapshot)) ||
          preDeploySnapshot.file ||
          '';
        const payload = {
          ok: true,
          before: lockedBefore,
          app: lockedApp,
          logs,
          snapshotFile: snapshotName,
          config: sanitizeConfig(latest),
          message: `应用 ${lockedApp.prefix} 已更新` + (hasErrorLog ? '（部分失败）' : ''),
        };
        const warning = (deployResult && deployResult.warning) || preDeploySnapshot.warning || '';
        if (warning) payload.warning = warning;
        if (deployResult && deployResult.rolledBack !== undefined) {
          payload.rolledBack = deployResult.rolledBack;
        }
        if (deployResult && deployResult.rollback) payload.rollback = deployResult.rollback;
        res.json(payload);
      } catch (error) {
        recordPatch('failed', error && error.message ? error.message : String(error));
        throw error;
      }
    }),
  );

  // 删除应用：config 移除 + Lucky 子规则同步删除（lucky-esa-<id>）+ 重 PUT 主规则。
  // ESA 加速域名保留不删（用户可能还想用），DDNS CNAME 保留不删（同理）。
  app.delete(
    '/api/apps/:id',
    asyncHandler(async (req, res) => {
      const config = readConfig();
      const appId = String(req.params.id || '');
      const purge = String(req.query.purge || '') === '1';
      const dryRun = String(req.query.dryRun || '') === '1' || req.body?.dryRun === true;
      const confirm = String(req.query.confirm || '') === String(appId) || req.body?.confirm === String(appId);
      assertTokenAppAccess(req, appId);
      const idx = (config.apps || []).findIndex((a) => a.id === appId);
      if (idx < 0) throw new Error(`找不到应用: ${appId}`);
      const removed = config.apps[idx];
      // dryRun：返回将被删除的 Lucky 子规则 / ESA 加速域名 / DDNS 记录，但不执行
      if (dryRun) {
        const plan = { appId, prefix: removed.prefix, name: removed.name, willRemove: { luckySubRule: null, esaDomain: null, ddnsRecord: null }, purge, confirmRequired: true };
        try {
          const { rules } = await getLuckyRules(config);
          const existing = findGatewayRule(rules, config) || null;
          if (existing) {
            const proxy = (existing.ProxyList || []).find((p) => p.Key === managedProxyKey(appId));
            if (proxy) plan.willRemove.luckySubRule = { key: proxy.Key, domains: proxy.Domains, locations: proxy.Locations };
          }
        } catch (error) { plan.luckyLookupError = error.message; }
        if (purge && removed.esaEnabled !== false && config.esa?.siteId) {
          const cdn = normalizeDomain(cdnDomainOf(removed, config));
          if (cdn) plan.willRemove.esaDomain = cdn;
        }
        if (purge) {
          const targets = ddnsPurgeTargetsFor(removed, config);
          if (targets.length) {
            plan.willRemove.ddnsRecord = targets.map((t) => `${t.sub} (${t.type})`).join(' + ');
          }
        }
        plan.confirmToken = appId;
        plan.message = `dryRun 模式：以下条目将被删除。要继续，请带 confirm=${appId}`;
        return res.json({ ok: true, dryRun: true, plan });
      }
      if (!confirm) {
        throw new Error(`删除操作是破坏性的，必须带 confirm=${appId} 参数（或 dryRun=1 先预览）`);
      }
      const startedAt = Date.now();
      const actor = actorOf(req);
      const result = await deleteOneApp(config, appId, { purge, record: true, actor, startedAt });
      // purge 清理失败：保留应用配置以便重试（不 splice、不写盘）；Lucky warn 不算失败。
      // 这是业务部分失败响应——需要在 5xx 状态码里附带 retained/logs/config 让前端能继续操作，
      // 故不走通用 error middleware（后者只输出 {error, message}）。
      if (!result.ok && result.retained) {
        res.status(500).json({
          ok: false,
          retained: true,
          appId,
          logs: result.logs,
          config: sanitizeConfig(config),
          error: result.error,
          message: result.error,
        });
        return;
      }
      if (!result.ok) {
        // 配置移除失败等：按既有行为交由统一 error middleware
        throw new Error(result.error);
      }
      res.json({
        ok: true,
        removed: { id: appId, prefix: result.removed.prefix, name: result.removed.name },
        luckyRemoved: result.luckyRemoved,
        esaRemoved: result.esaRemoved,
        ddnsRemoved: result.ddnsRemoved,
        purge: result.purge,
        logs: result.logs,
        config: sanitizeConfig(result.config),
        message: `应用 ${result.removed.prefix || result.removed.name} 已删除` +
          (result.luckyRemoved ? '（含 Lucky 子规则）' : '') +
          (purge && result.esaRemoved ? ' + ESA 加速域名' : '') +
          (purge && result.ddnsRemoved ? ' + DDNS 记录' : ''),
      });
    }),
  );

  // 批量热更白名单字段：一次 writeConfig；开关变化时逐应用 deploy，逐项收集结果（部分失败仍 200）
  batchRouter.post(
    '/api/apps/batch-patch',
    asyncHandler(async (req, res) => {
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const config = readConfig();
      assertAppIdsShape(body.appIds);
      assertTokenAppsAccess(req, body.appIds);
      const apps = findAppsByIds(config, body.appIds);
      const patch = body.patch;
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        throw badRequest('patch 必须是对象');
      }
      const unknown = Object.keys(patch).filter((key) => !BATCH_PATCH_FIELDS.includes(key));
      if (unknown.length > 0) {
        throw badRequest(`不支持批量修改字段: ${unknown.join('、')}`);
      }
      const present = BATCH_PATCH_FIELDS.filter((key) =>
        Object.prototype.hasOwnProperty.call(patch, key),
      );
      if (present.length === 0) {
        throw badRequest('patch 至少需要包含一个可批量修改字段（group/luckyEnabled/esaEnabled/webAuth）');
      }
      const hasGroup = present.includes('group');
      const hasLucky = present.includes('luckyEnabled');
      const hasEsa = present.includes('esaEnabled');
      const hasWebAuth = present.includes('webAuth');
      const groupValue = hasGroup ? String(patch.group ?? '').trim() : '';

      const applyBatchPatch = (targetApps) => {
        const beforeMap = new Map();
        const patchedApps = targetApps.map((app) => {
          beforeMap.set(app.id, { luckyEnabled: app.luckyEnabled, esaEnabled: app.esaEnabled });
          const next = { ...app };
          if (hasGroup) next.group = groupValue;
          if (hasLucky) next.luckyEnabled = !!patch.luckyEnabled;
          if (hasEsa) next.esaEnabled = !!patch.esaEnabled;
          if (hasWebAuth) next.webAuth = !!patch.webAuth;
          return next;
        });
        return { beforeMap, apps: patchedApps };
      };
      const isToggled = (before, app) =>
        (hasLucky && before.luckyEnabled !== app.luckyEnabled) ||
        (hasEsa && before.esaEnabled !== app.esaEnabled);
      const initial = applyBatchPatch(apps);
      // B6：批量变更将触发 ESA 部署时，写盘前统一预检证书覆盖/有效期
      const esaDeployApps = initial.apps.filter((app) => {
        const before = initial.beforeMap.get(app.id);
        return isToggled(before, app) && app.esaEnabled !== false;
      });
      const prechecked = esaDeployApps.length > 0 && !!config.esa?.siteId;
      const precheckCtx = prechecked ? batchPrecheckContext(config, esaDeployApps) : '';
      if (prechecked) {
        let certErrors;
        try {
          certErrors = await precheckEsaCertsForApps(config, esaDeployApps);
        } catch (error) {
          throw badRequest(`ESA 证书预检失败：${error && error.message ? error.message : String(error)}`);
        }
        if (certErrors.length > 0) throw badRequest(certErrors.join('；'));
      }
      const startedAt = Date.now();
      const actor = actorOf(req);
      // SEC-3/CORE2-3/INTEG-1/META-1 + CORE2-4：预检 await 后进入配置写锁，重读最新配置、
      // 重新定位全部 appIds、重放白名单 patch 并重跑校验；整批仅写盘一次，写盘前保存一份旧配置快照。
      let preDeploySnapshot = { file: '', warning: '' };
      const locked = await withConfigLock(() => {
        const latest = readConfig();
        assertTokenAppsAccess(req, body.appIds);
        const latestApps = findAppsByIds(latest, body.appIds);
        const replayed = applyBatchPatch(latestApps);
        if (prechecked) {
          const lockedEsaApps = replayed.apps.filter((app) => {
            const before = replayed.beforeMap.get(app.id);
            return isToggled(before, app) && app.esaEnabled !== false;
          });
          if (batchPrecheckContext(latest, lockedEsaApps) !== precheckCtx) {
            throw conflictError('应用配置已被并发修改，请重新提交');
          }
        }
        const willDeploy = replayed.apps.some((app) => isToggled(replayed.beforeMap.get(app.id), app));
        const snapshot = willDeploy ? savePreDeploySnapshot(latest) : { file: '', warning: '' };
        for (const app of replayed.apps) {
          const idx = (latest.apps || []).findIndex((item) => item && item.id === app.id);
          if (idx >= 0) latest.apps[idx] = app;
        }
        writeConfig(latest);
        return {
          config: latest,
          apps: replayed.apps,
          beforeMap: replayed.beforeMap,
          snapshot,
        };
      });
      preDeploySnapshot = locked.snapshot;
      const lockedConfig = locked.config;
      const lockedApps = locked.apps;
      const beforeMap = locked.beforeMap;

      const items = [];
      const allLogs = [];
      let rolledBack = false;
      let hasRolledBackField = false;
      let lastRollback = null;
      let deployWarning = '';
      let batchRolledBack = false;
      for (const app of lockedApps) {
        const before = beforeMap.get(app.id);
        const toggled = isToggled(before, app);
        const logs = [];
        if (!toggled) {
          items.push({ appId: app.id, ok: true, logs });
          continue;
        }
        if (batchRolledBack) {
          // 自动回滚已恢复整批旧配置：剩余应用不得再按旧内存配置继续同步
          items.push({ appId: app.id, ok: false, logs, error: '已触发自动回滚，跳过后续应用同步' });
          continue;
        }
        try {
          // 与 PATCH /api/apps/:id 相同的 parts 规则：
          // lucky 覆盖「启用 → 停用」场景；esa 仅开启且配置了 siteId 时同步
          const parts = [];
          if (app.luckyEnabled !== false || before.luckyEnabled !== false) parts.push('lucky');
          if (app.esaEnabled !== false && lockedConfig.esa?.siteId) parts.push('esa');
          let deployResult = null;
          await withDeployLock(async () => {
            if (hasEsa && app.esaEnabled === false) cleanupAppFailureState(app.id);
            if (parts.length > 0) {
              deployResult = await deployFn(lockedConfig, app.id, parts, logs, {
                record: false,
                actor,
                skipSnapshot: true,
                snapshotFile: preDeploySnapshot.file,
                snapshotWarning: preDeploySnapshot.warning,
              });
            }
          });
          if (deployResult && deployResult.rolledBack !== undefined) {
            hasRolledBackField = true;
            if (deployResult.rolledBack === true) {
              rolledBack = true;
              batchRolledBack = true;
            }
          }
          if (deployResult && deployResult.rollback) lastRollback = deployResult.rollback;
          if (deployResult && deployResult.warning && !deployWarning) deployWarning = deployResult.warning;
          const errorLogs = logs.filter((item) => item && item.status === 'error');
          if (errorLogs.length > 0) {
            items.push({
              appId: app.id,
              ok: false,
              logs,
              error: errorLogs.map((item) => item.detail).join('；'),
            });
          } else {
            items.push({ appId: app.id, ok: true, logs });
          }
        } catch (error) {
          const message = error && error.message ? error.message : String(error);
          if (!logs.some((item) => item && item.status === 'error')) {
            logs.push({ step: '部署', status: 'error', detail: message });
          }
          items.push({ appId: app.id, ok: false, logs, error: message });
        }
        allLogs.push(...logs);
        for (const item of logs) pushServerLog(item.step, item.status, item.detail);
      }

      const failed = items.filter((item) => !item.ok).length;
      const status = failed === 0 ? 'ok' : failed === items.length ? 'failed' : 'partial';
      appendOperation({
        action: 'app_batch_patch',
        target: { appId: '', prefix: '' },
        status,
        durationMs: Date.now() - startedAt,
        summary: `批量修改 ${lockedApps.length} 个应用（${present.join(',')}）：成功 ${items.length - failed}，失败 ${failed}`,
        steps: allLogs,
        actor,
      });
      const latest = readConfig();
      const payload = {
        ok: true,
        updated: lockedApps.length,
        failed,
        items,
        config: sanitizeConfig(latest),
        message: `已更新 ${lockedApps.length} 个应用` + (failed > 0 ? `（${failed} 个同步失败）` : ''),
      };
      const warning = deployWarning || preDeploySnapshot.warning || '';
      if (warning) payload.warning = warning;
      if (hasRolledBackField) payload.rolledBack = rolledBack;
      if (lastRollback) payload.rollback = lastRollback;
      res.json(payload);
    }),
  );

  // 批量删除（admin）：dryRun 预览返回稳定 confirmToken；真实执行要求令牌一致，逐应用删除
  batchRouter.post(
    '/api/apps/batch-delete',
    asyncHandler(async (req, res) => {
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const config = readConfig();
      assertAppIdsShape(body.appIds);
      assertTokenAppsAccess(req, body.appIds);
      const apps = findAppsByIds(config, body.appIds);
      const appIds = body.appIds;
      const purge = body.purge === true || String(req.query.purge || '') === '1';
      const dryRun = body.dryRun === true || String(req.query.dryRun || '') === '1';

      if (dryRun) {
        let gatewayRule = null;
        try {
          const { rules } = await getLuckyRules(config);
          gatewayRule = findGatewayRule(rules, config) || null;
        } catch {
          // 只读汇总失败忽略：预览仍返回配置层将删除的条目
        }
        const proxyByKey = new Map(
          ((gatewayRule && gatewayRule.ProxyList) || []).filter(Boolean).map((p) => [p.Key, p]),
        );
        const items = [];
        for (const app of apps) {
          const willRemove = { luckySubRule: null, esaDomain: null, ddnsRecord: null };
          const proxy = proxyByKey.get(managedProxyKey(app.id));
          if (proxy) {
            willRemove.luckySubRule = {
              key: proxy.Key,
              domains: proxy.Domains,
              locations: proxy.Locations,
            };
          }
          if (purge && app.esaEnabled !== false && config.esa?.siteId) {
            const cdn = normalizeDomain(cdnDomainOf(app, config));
            if (cdn) willRemove.esaDomain = cdn;
          }
          if (purge) {
            const targets = ddnsPurgeTargetsFor(app, config);
            if (targets.length) {
              willRemove.ddnsRecord = targets.map((t) => `${t.sub} (${t.type})`).join(' + ');
            }
          }
          items.push({ appId: app.id, prefix: app.prefix, name: app.name, willRemove });
        }
        const summary = {
          count: items.length,
          prefixes: items.map((item) => item.prefix).filter(Boolean),
          esaDomains: items.map((item) => item.willRemove.esaDomain).filter(Boolean),
          ddnsRecords: items.flatMap((item) =>
            item.willRemove.ddnsRecord ? item.willRemove.ddnsRecord.split(' + ') : [],
          ),
        };
        res.json({
          ok: true,
          dryRun: true,
          items,
          summary,
          confirmToken: batchDeleteToken(appIds, purge),
        });
        return;
      }

      const expectedToken = batchDeleteToken(appIds, purge);
      if (typeof body.confirmToken !== 'string' || body.confirmToken !== expectedToken) {
        throw badRequest('确认令牌无效或已过期，请重新预览');
      }

      const startedAt = Date.now();
      const actor = actorOf(req);
      const items = [];
      const removedIds = [];
      const allLogs = [];
      await withDeployLock(async () => {
        for (const app of apps) {
          try {
            // 每个应用基于最新配置执行，避免覆盖前一个应用删除结果
            const current = readConfig();
            const result = await deleteOneApp(current, app.id, { purge, record: false, actor });
            const logs = Array.isArray(result.logs) ? result.logs : [];
            if (result.ok) {
              items.push({ appId: app.id, ok: true, logs });
              removedIds.push(app.id);
            } else {
              items.push({ appId: app.id, ok: false, logs, error: result.error || '删除失败' });
            }
            allLogs.push(...logs);
          } catch (error) {
            const message = error && error.message ? error.message : String(error);
            const logs = [{ step: '删除应用', status: 'error', detail: message }];
            items.push({ appId: app.id, ok: false, logs, error: message });
            allLogs.push(...logs);
            pushServerLog('删除应用', 'error', message);
          }
        }
      });
      const failed = items.filter((item) => !item.ok).length;
      const status = failed === 0 ? 'ok' : failed === items.length ? 'failed' : 'partial';
      appendOperation({
        action: 'app_batch_delete',
        target: { appId: '', prefix: '' },
        status,
        durationMs: Date.now() - startedAt,
        summary: `批量删除 ${apps.length} 个应用：成功 ${removedIds.length}，失败 ${failed}`,
        steps: allLogs,
        actor,
      });
      const latest = readConfig();
      res.json({
        ok: true,
        items,
        removed: removedIds,
        config: sanitizeConfig(latest),
        message: `批量删除完成：成功 ${removedIds.length}，失败 ${failed}`,
      });
    }),
  );

  // 批量导出（read）：返回 edgelink-apps/v1 包装与纯白名单导出对象数组（顺序与 appIds 一致）
  batchRouter.post(
    '/api/apps/export',
    asyncHandler(async (req, res) => {
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const config = readConfig();
      assertAppIdsShape(body.appIds);
      assertTokenAppsAccess(req, body.appIds);
      const apps = findAppsByIds(config, body.appIds);
      res.json({
        ok: true,
        schema: BATCH_EXPORT_SCHEMA,
        apps: apps.map((app) => sanitizeAppExport(app)),
      });
    }),
  );
}

module.exports = { register };
