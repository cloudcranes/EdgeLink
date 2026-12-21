// 应用路由：部署 / 状态 / 热更 / 删除（含破坏性保护：dryRun/confirm）
const crypto = require('crypto');
const express = require('express');
const {
  readConfig,
  writeConfig,
  mergeConfig,
  sanitizeConfig,
  findPrivilegedConfigChanges,
} = require('../lib/config');
const {
  normalizeDomain,
  normalizeTarget,
  normalizeCustomDomain,
  normalizePathPrefix,
  certificateCoversDomain,
  validateLuckySelfReference,
  cdnDomainOf,
  frontHostsOf,
  isCustomDomainManaged,
  assertNoHostConflicts,
} = require('../lib/normalize');
const { getLuckyRules, managedProxyKey, findGatewayRule, luckyLogin, luckyRequest } = require('../lib/lucky');
const { getEsaClient, esaListCertificates } = require('../lib/esa');
const { deploy: deployFn, deployBatch, disableEsaDomain, deleteDdnsRecords, planDeploy } = require('../lib/deploy');
const { liveCheckState, setAppStatus, scheduleLiveCheck, cdnProbeUrl } = require('../lib/health');
const { pushServerLog } = require('../lib/logs');
const { asyncHandler } = require('../utils/http');
const { appendOperation, actorOf } = require('../lib/oplog');
const { authHasScope, sendForbidden } = require('../middleware/scopes');
const { sanitizeAppExport } = require('../lib/templates');

const BATCH_APP_ID_MAX = 100;
const BATCH_PATCH_FIELDS = ['group', 'luckyEnabled', 'esaEnabled', 'webAuth'];
const BATCH_EXPORT_SCHEMA = 'edgelink-apps/v1';

function badRequest(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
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

// PATCH /api/apps/:id 旧域名清理判定：preview 与真实执行共用，保证清理预告与实际副作用一致。
// 输入 before/after 应用快照、config、migrate；返回 { prefixChanged, oldHost, newHost, hostChanged, legacyMode, esaDelete, ddnsTargets }。
function computePatchCleanup(before, after, config, migrate) {
  const prefixChanged = before.prefix !== after.prefix;
  const oldHost = normalizeDomain(cdnDomainOf(before, config));
  const newHost = normalizeDomain(cdnDomainOf(after, config));
  const hostChanged = oldHost !== newHost;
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
  if (legacyMode) {
    if (prefixChanged && before.prefix && esaSiteId && root) {
      result.esaDelete = `${before.prefix}.cdn.${root}`.toLowerCase();
    }
    if (prefixChanged && before.prefix && root) {
      result.ddnsTargets = [
        { sub: `${before.prefix}.cdn`, type: 'CNAME' },
        { sub: `${before.prefix}.nas`, type: 'AAAA' },
      ];
    }
    return result;
  }
  if (!prefixChanged && !hostChanged) return result;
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
      } else if (before.prefix) {
        // legacy 无 customDomain：沿用旧 {prefix}.cdn 子域
        cnameSub = `${before.prefix}.cdn`;
      }
      if (cnameSub) result.ddnsTargets.push({ sub: cnameSub, type: 'CNAME' });
    }
    if (before.prefix) result.ddnsTargets.push({ sub: `${before.prefix}.nas`, type: 'AAAA' });
  }
  return result;
}

// 单应用删除核心（DELETE /api/apps/:id 与批量删除共用）：
// Lucky 子规则移除 + purge 时 ESA/DDNS 清理 + 从配置移除；不修改传入的 config 快照。
// 返回 { ok, removed, luckyRemoved, esaRemoved, ddnsRemoved, purge, logs, config? , error? }；
// purge 清理失败时 ok:false + retained:true（应用保留在配置中）；配置移除失败时 ok:false（由调用方决定抛错/收集）。
async function deleteOneApp(config, appId, options = {}) {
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

// 解析证书 notAfter（秒/毫秒时间戳或日期字符串）；仅用于过期预检，无法解析返回 null（不阻断旧数据）
function certNotAfterMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value.trim());
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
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
      const currentConfig = readConfig();
      const config = mergeConfig(currentConfig, body.config || body, { validatePanelToken: true });
      // 合并后的应用配置（含导入式整体提交）先做自定义域名 host 冲突校验，避免先落盘后失败
      assertNoHostConflicts(config.apps, config);
      // 条件 admin：ops 可部署并保存普通配置，但不得借 body.config 改面板口令 / Token 表 / 删应用 / 改 prefix
      if (!authHasScope(req, 'admin')) {
        const privileged = findPrivilegedConfigChanges(currentConfig, config);
        if (privileged.length > 0) {
          const error = new Error('权限不足：仅管理员可修改面板访问口令、API Token、删除应用或修改应用 prefix');
          error.status = 403;
          throw error;
        }
      }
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
        const client = getEsaClient(config.esa);
        const certs = await esaListCertificates(client, siteId, '');
        const nowMs = Date.now();
        const missing = [];
        const expired = [];
        for (const app of deployApps) {
          const frontHosts = frontHostsOf(app, config);
          const cdnList = frontHosts.length > 0 ? frontHosts : [`${app.prefix}.cdn.${rootDomain}`.toLowerCase()];
          for (const cdn of cdnList) {
            const covering = (Array.isArray(certs) ? certs : []).filter(
              (c) => Array.isArray(c.sans) && c.sans.some((s) => certificateCoversDomain(s, cdn)),
            );
            if (covering.length === 0) {
              missing.push(cdn);
              continue;
            }
            // 过期判定：仅当覆盖证书的 notAfter 均可解析且全部早于当前时间才阻断；
            // notAfter 缺失/不可解析的旧数据不阻断部署。
            let hasUnparseable = false;
            let latestMs = null;
            let latestNotAfter = null;
            for (const c of covering) {
              const ms = certNotAfterMs(c.notAfter);
              if (ms == null) {
                hasUnparseable = true;
                continue;
              }
              if (latestMs == null || ms > latestMs) {
                latestMs = ms;
                latestNotAfter = c.notAfter;
              }
            }
            if (!hasUnparseable && latestMs != null && latestMs < nowMs) {
              expired.push({ cdn, notAfter: latestNotAfter });
            }
          }
        }
        if (expired.length > 0) {
          throw new Error(
            `ESA 证书已过期：${expired
              .map((item) => `${item.cdn}（notAfter ${item.notAfter}）`)
              .join('、')}。请到 ESA 控制台续期或上传覆盖 *.cdn.${rootDomain} 的新证书后再部署`,
          );
        }
        if (missing.length > 0) {
          throw new Error(
            `ESA 证书未覆盖：${missing.join('、')}。请到 ESA 控制台申请覆盖 *.cdn.${rootDomain} 的证书（含 SAN *.cdn.${rootDomain} 或精确域名）后再部署`,
          );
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
      // 批量部署：统一保存一次部署前快照，逐个应用执行并收集 items（部分失败不整体 500）
      if (isBatch) {
        writeConfig(config);
        const logs = [];
        const result = await deployBatch(config, deployApps.map((app) => app.id), parts, logs, {
          actor: actorOf(req),
        });
        for (const entry of result.logs) {
          pushServerLog(entry.step, entry.status, entry.detail);
        }
        const latest = readConfig();
        res.json({
          ok: true,
          status: result.status,
          items: result.items,
          logs: result.logs,
          snapshot: result.snapshot,
          config: sanitizeConfig(latest),
        });
        return;
      }
      // save+deploy 契约：ESA 证书预检通过后先落盘，再执行部署，避免配置只在内存中生效
      writeConfig(config);
      const logs = [];
      let snapshotName = '';
      // 失败时已收集的步骤日志也要落到服务端日志（deploy 抛错前可能已写入快照/部分步骤）
      try {
        const result = await deployFn(config, appId, parts, logs, { actor: actorOf(req) });
        snapshotName = result?.snapshot || '';
      } finally {
        for (const item of logs) {
          pushServerLog(item.step, item.status, item.detail);
        }
      }
      // 部署期间 deploy 会回写 gateway.ruleKey / app.status，重新读取最新配置保证响应与磁盘一致
      const latest = readConfig();
      const hasError = logs.some((item) => item && item.status === 'error');
      res.json({
        ok: true,
        status: hasError ? 'partial' : 'ok',
        logs,
        snapshot: snapshotName,
        config: sanitizeConfig(latest),
      });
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
        const config = readConfig();
        const app = (config.apps || []).find((a) => a.id === appId);
        if (!app) throw new Error(`找不到应用: ${appId}`);
        // 未启用 ESA 或没有可探测的 CDN 域名：building 状态无法收敛，直接拒绝重探
        if (app.esaEnabled === false || !cdnProbeUrl(app, config)) {
          return res.json({ ok: false, error: '应用未启用 ESA 加速或缺少探测域名，无法重新探测' });
        }
        const existing = liveCheckState.get(appId);
        if (existing && existing.timer) {
          clearTimeout(existing.timer);
        }
        liveCheckState.delete(appId);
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
      } else {
        const config = readConfig();
        targetIds = (config.apps || []).map((app) => app.id);
      }
      const config = readConfig();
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
          const existing = liveCheckState.get(appId);
          if (existing && existing.timer) {
            clearTimeout(existing.timer);
          }
          liveCheckState.delete(appId);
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
      const config = readConfig();
      const appId = String(req.params.id || '');
      const migrate = String(req.query.migrate || '') === '1';
      const preview = String(req.query.preview || '') === '1' || req.body?.preview === true;
      const idx = (config.apps || []).findIndex((a) => a.id === appId);
      if (idx < 0) throw new Error(`找不到应用: ${appId}`);
      const app = config.apps[idx];
      const before = { ...app };
      const editable = ['name', 'prefix', 'target', 'group', 'luckyEnabled', 'esaEnabled', 'webAuth', 'customDomain', 'pathPrefix'];
      // 条件 admin：prefix 实际变化（归一化后与现值不同）才要求 admin；ops 可改其余字段
      if ('prefix' in (req.body || {})) {
        const nextPrefix = normalizeDomain(req.body.prefix);
        if (nextPrefix !== before.prefix && !authHasScope(req, 'admin')) {
          sendForbidden(res);
          return;
        }
      }
      for (const k of editable) {
        if (k in (req.body || {})) {
          if (k === 'prefix') {
            app.prefix = normalizeDomain(req.body.prefix);
          } else if (k === 'target') {
            app.target = normalizeTarget(req.body.target);
          } else if (k === 'customDomain') {
            try {
              app.customDomain = normalizeCustomDomain(req.body.customDomain);
            } catch (error) {
              throw badRequest(error.message);
            }
          } else if (k === 'pathPrefix') {
            try {
              app.pathPrefix = normalizePathPrefix(req.body.pathPrefix);
            } catch (error) {
              throw badRequest(error.message);
            }
          } else if (k === 'luckyEnabled' || k === 'esaEnabled') {
            app[k] = !!req.body[k];
          } else if (k === 'webAuth') {
            app.webAuth = !!req.body.webAuth;
          } else {
            app[k] = req.body[k];
          }
        }
      }
      // 自定义域名 host 冲突检查（排除自身；legacy 无 customDomain 应用行为不变）
      assertNoHostConflicts(config.apps, config);
      validateLuckySelfReference(app, config);
      // 单应用部署范围：lucky 需覆盖「启用 → 停用」场景，才能把 Enable=false 同步回 Lucky；
      // 旧数据 luckyEnabled=undefined 视为启用。preview 与真实部署共用同一逻辑。
      const parts = [];
      if (app.luckyEnabled !== false || before.luckyEnabled !== false) parts.push('lucky');
      if (app.esaEnabled !== false && config.esa?.siteId) parts.push('esa');
      if (preview) {
        const cleanup = computePatchCleanup(before, app, config, migrate);
        const plan = {
          before,
          after: { ...app },
          changed: Object.keys(req.body || {}).filter((k) => editable.includes(k) && before[k] !== app[k]),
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
      const startedAt = Date.now();
      const actor = actorOf(req);
      const changedKeys = Object.keys(req.body || {}).filter((k) => editable.includes(k) && before[k] !== app[k]);
      const target = { appId: app.id, prefix: app.prefix || '' };
      const logs = [];
      let recorded = false;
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
      try {
        config.apps[idx] = app;
        writeConfig(config);

        // 仅当 prefix/customDomain 实际变更导致域名变化时清理旧域名/旧记录（migrate=1 保留迁移语义）
        // preview 与真实执行共用 computePatchCleanup，保证清理预告与实际副作用一致
        const cleanup = computePatchCleanup(before, app, config, migrate);
        if (cleanup.esaDelete) {
          try {
            const r = await disableEsaDomain(config, cleanup.esaDelete);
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
            // 复用 deleteDdnsRecords 跨所有 Lucky DDNS 任务精确删除旧 CNAME / 旧 prefix 的 .nas AAAA
            const root = normalizeDomain(config.esa.rootDomain);
            const ddnsResult = await deleteDdnsRecords(config, root, cleanup.ddnsTargets);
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

        // 单应用 deploy（parts 已在上面按开关计算）；由 PATCH 统一记一条 app_patch
        if (parts.length > 0) {
          try {
            await deployFn(config, app.id, parts, logs, { record: false, actor });
          } catch (error) {
            logs.push({ step: '部署', status: 'error', detail: error.message });
          }
        }

        for (const item of logs) pushServerLog(item.step, item.status, item.detail);
        const changedText = changedKeys.length > 0 ? changedKeys.join(',') : '无字段变更';
        recordPatch(
          logs.some((l) => l && l.status === 'error') ? 'partial' : 'ok',
          `编辑应用 ${app.prefix || app.id}（${changedText}）`,
        );
        res.json({
          ok: true,
          before,
          app,
          logs,
          config: sanitizeConfig(config),
          message: `应用 ${app.prefix} 已更新` + (logs.some((l) => l.status === 'error') ? '（部分失败）' : ''),
        });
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

      const beforeMap = new Map(
        apps.map((app) => [app.id, { luckyEnabled: app.luckyEnabled, esaEnabled: app.esaEnabled }]),
      );
      for (const app of apps) {
        if (hasGroup) app.group = groupValue;
        if (hasLucky) app.luckyEnabled = !!patch.luckyEnabled;
        if (hasEsa) app.esaEnabled = !!patch.esaEnabled;
        if (hasWebAuth) app.webAuth = !!patch.webAuth;
      }
      const startedAt = Date.now();
      const actor = actorOf(req);
      writeConfig(config);

      const items = [];
      const allLogs = [];
      for (const app of apps) {
        const before = beforeMap.get(app.id);
        const toggled =
          (hasLucky && before.luckyEnabled !== app.luckyEnabled) ||
          (hasEsa && before.esaEnabled !== app.esaEnabled);
        const logs = [];
        if (!toggled) {
          items.push({ appId: app.id, ok: true, logs });
          continue;
        }
        try {
          // 与 PATCH /api/apps/:id 相同的 parts 规则：
          // lucky 覆盖「启用 → 停用」场景；esa 仅开启且配置了 siteId 时同步
          const parts = [];
          if (app.luckyEnabled !== false || before.luckyEnabled !== false) parts.push('lucky');
          if (app.esaEnabled !== false && config.esa?.siteId) parts.push('esa');
          if (parts.length > 0) {
            await deployFn(config, app.id, parts, logs, { record: false, actor });
          }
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
        summary: `批量修改 ${apps.length} 个应用（${present.join(',')}）：成功 ${items.length - failed}，失败 ${failed}`,
        steps: allLogs,
        actor,
      });
      const latest = readConfig();
      res.json({
        ok: true,
        updated: apps.length,
        failed,
        items,
        config: sanitizeConfig(latest),
        message: `已更新 ${apps.length} 个应用` + (failed > 0 ? `（${failed} 个同步失败）` : ''),
      });
    }),
  );

  // 批量删除（admin）：dryRun 预览返回稳定 confirmToken；真实执行要求令牌一致，逐应用删除
  batchRouter.post(
    '/api/apps/batch-delete',
    asyncHandler(async (req, res) => {
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const config = readConfig();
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
