// 部署编排：Lucky 反代规则 + ESA 加速域名 + DDNS 记录的组合业务。
// 依赖：./lucky、./esa、./ddns、./config、./snapshots、./normalize、node:crypto。
// 无全局状态（readConfig/writeConfig 每次读最新，避免快照陈旧）。

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');
const { appendOperation } = require('./oplog');
const { getEsaClient, esaListDomains } = require('./esa');
const {
  getLuckyRules,
  luckyRequest,
  luckyLogin,
  buildLuckyProxy,
  buildLuckyRule,
  keepExistingProxies,
  findGatewayRule,
  isManagedProxyKey,
  managedProxyKey,
} = require('./lucky');
const {
  getLuckyDdnsTasks,
  getLuckyDdnsTasksWithSession,
  findDdnsTaskByType,
  readRecordDetail,
  readRecordContent,
  recordMatches,
  recordHasContent,
  mergeTaskRecords,
  addDdnsCnameRecord,
  addDdnsAaaaRecord,
  ddnsRemarkForApp,
} = require('./ddns');
const { precheckEsaCertsForApps } = require('./certs');
const { readConfig, writeConfig, normalizeDeployConfig, CONFIG_PATH } = require('./config');
const {
  saveSnapshot,
  loadSnapshot,
  findLatestPreDeploySnapshot,
  PRE_DEPLOY_LABEL,
} = require('./snapshots');
const { GATEWAY_RULE_NAME, PROXY_KEY_PREFIX } = require('./constants');
const {
  normalizeDomain,
  cdnDomainOf,
  nasDomainOf,
  nativeDomainOf,
  isCustomDomainManaged,
  assertNoHostConflicts,
  validateDeployConfig,
} = require('./normalize');
const { scheduleLiveCheck, resetLiveCheck, clearLiveCheckState } = require('./health');
const { buildRestoredConfig } = require('./backup');
const notify = require('./notify');
const {
  DeleteRecordRequest,
  CreateRecordRequest,
  UpdateRecordRequest,
} = require('@alicloud/esa20240910');

// 进程级远端读改写互斥：部署 / 子规则删除 / DDNS 任务改写 / 路由层的 Lucky 规则 PUT 共用。
// 串行队列通过 AsyncLocalStorage 支持同一异步上下文内重入，避免内部嵌套调用自锁死。
const deployLockStorage = new AsyncLocalStorage();
let deployLockTail = Promise.resolve();

function withDeployLock(fn) {
  if (typeof fn !== 'function') return Promise.reject(new TypeError('withDeployLock 需要函数'));
  if (deployLockStorage.getStore() === true) {
    return Promise.resolve().then(fn);
  }
  const run = deployLockTail.then(() => deployLockStorage.run(true, fn));
  deployLockTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

// 通知事件触发（通知模块内部串行队列永不 reject；这里再兜底隔离异常，避免影响部署主流程）
function safeNotify(event, payload) {
  try {
    const promise = notify.emit(event, payload);
    if (promise && typeof promise.catch === 'function') promise.catch(() => {});
  } catch {
    // 通知失败不得阻断部署
  }
}

// ---------- 稳定序列化（键序无关深比较 / planHash 输入） ----------
function stableStringify(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

// 计划展示用：剔除 URL 中的用户信息（user:pass@），避免把 target 用户信息带进计划
function sanitizeLocation(location) {
  const raw = String(location || '');
  try {
    const url = new URL(raw);
    if (url.username || url.password) {
      return `${url.protocol}//${url.host}${url.pathname}${url.search}${url.hash}`;
    }
    return raw;
  } catch {
    return raw.replace(/\/\/[^/@]+@/, '//');
  }
}

// 浅层字段差异：用于 update 条目展示（不输出任何代理对象，避免凭据泄露）
function changedProxyFields(existingProxy, generatedProxy) {
  const keys = new Set([...Object.keys(existingProxy || {}), ...Object.keys(generatedProxy || {})]);
  const changed = [];
  for (const key of keys) {
    if (key === 'Key') continue;
    if (stableStringify(existingProxy?.[key]) !== stableStringify(generatedProxy?.[key])) {
      changed.push(key);
    }
  }
  return changed.sort();
}

// 共用 Lucky 差异计算：applyLucky 与 planDeploy 复用同一套对比/冲突判定逻辑。
// selectedApps 为本次范围内的应用；existing 为现有网关规则（可为 null）。
// 纯函数：不修改 config / existing。
function computeLuckyDiff(config, selectedApps, existing, { fullRange = true } = {}) {
  const existingProxies = Array.isArray(existing?.ProxyList) ? existing.ProxyList : [];
  const selectedKeys = new Set((selectedApps || []).map((app) => managedProxyKey(app.id)));
  const generatedProxies = (selectedApps || []).map((app) => buildLuckyProxy(app, config));
  const generatedByKey = new Map(generatedProxies.map((proxy) => [proxy.Key, proxy]));

  const create = [];
  const update = [];
  for (const app of selectedApps || []) {
    const key = managedProxyKey(app.id);
    const generated = generatedByKey.get(key);
    const current = existingProxies.find((proxy) => proxy && proxy.Key === key) || null;
    if (!current) {
      create.push({
        appId: app.id,
        key,
        name: app.name || app.prefix || '',
        domains: [...(generated.Domains || [])],
        locations: (generated.Locations || []).map(sanitizeLocation),
        enable: generated.Enable !== false,
      });
    } else if (stableStringify(current) !== stableStringify(generated)) {
      update.push({
        appId: app.id,
        key,
        name: app.name || app.prefix || '',
        domains: [...(generated.Domains || [])],
        locations: (generated.Locations || []).map(sanitizeLocation),
        enable: generated.Enable !== false,
        changedFields: changedProxyFields(current, generated),
      });
    }
  }

  // 全量范围才把不再对应任何应用的托管子规则列为删除；部分 appIds 范围不动范围外托管项
  const remove = [];
  if (fullRange) {
    for (const proxy of existingProxies) {
      if (!proxy || !isManagedProxyKey(proxy.Key)) continue;
      if (selectedKeys.has(proxy.Key)) continue;
      remove.push({
        appId: String(proxy.Key).slice(PROXY_KEY_PREFIX.length),
        key: proxy.Key,
        domains: [...(proxy.Domains || [])],
      });
    }
  }

  // 保留项：非托管规则全部保留；托管规则仅部分范围保留范围外的（全量范围下范围外托管项即孤儿，丢弃）
  const preservedProxies = existingProxies.filter((proxy) => {
    if (!proxy) return false;
    if (!isManagedProxyKey(proxy.Key)) return true;
    if (selectedKeys.has(proxy.Key)) return false;
    return !fullRange;
  });

  // Lucky PUT 拒绝任何重复的 host：新建托管子规则若与既有非托管子规则同 domain，
  // 会被 `has exist [...]` 拒掉。先把冲突的非托管子规则从 preservedProxies 里过滤掉。
  const generatedDomains = new Set(generatedProxies.flatMap((p) => p.Domains || []));
  const conflicts = [];
  const conflictsRemoved = [];
  const conflictFree = preservedProxies.filter((proxy) => {
    if (isManagedProxyKey(proxy.Key)) return true; // 托管子规则我们自己管
    const overlap = (proxy.Domains || []).some((d) => generatedDomains.has(d));
    if (overlap) {
      conflicts.push({
        key: proxy.Key,
        domains: [...(proxy.Domains || [])],
        remark: proxy.Remark || '',
        locations: (proxy.Locations || []).map(sanitizeLocation),
      });
      conflictsRemoved.push(`${proxy.Key} (${(proxy.Domains || []).join(',')})`);
    }
    return !overlap;
  });
  return { generatedProxies, preservedProxies, conflictFree, conflicts, conflictsRemoved, create, update, remove };
}

async function applyLuckyInternal(config, logs, appId) {
  const { baseUrl, token, rules } = await getLuckyRules(config);
  const gatewayPort = Number(config.gateway.listenPort) || 8443;
  const existing = findGatewayRule(rules, config) || null;
  const ruleKey = existing?.RuleKey || config.gateway.ruleKey || crypto.randomBytes(8).toString('hex');
  config.gateway.ruleKey = ruleKey;

  // 端口冲突预检：网关端口不得被其它 Lucky 规则占用
  const clash = (rules || []).find(
    (r) =>
      Number(r.ListenPort) === gatewayPort &&
      r !== existing &&
      r.RuleName !== GATEWAY_RULE_NAME,
  );
  if (clash) {
    throw new Error(`网关端口 ${gatewayPort} 与 Lucky 规则「${clash.RuleName}」监听冲突，请先到 Lucky 调整`);
  }

  const apps = appId ? config.apps.filter((app) => app.id === appId) : config.apps;
  if (appId && apps.length === 0) {
    throw new Error(`找不到应用: ${appId}`);
  }

  const diff = computeLuckyDiff(config, apps, existing, { fullRange: !appId });
  const { generatedProxies, conflictFree, conflictsRemoved } = diff;
  if (conflictsRemoved.length > 0) {
    logs.push({
      step: 'Lucky 冲突清理',
      status: 'ok',
      detail: `已移除 ${conflictsRemoved.length} 条与新建子规则同域名的手动规则：${conflictsRemoved.join('；')}`,
    });
  }
  const proxyList = [...conflictFree, ...generatedProxies];
  const rule = buildLuckyRule(config, proxyList, ruleKey);

  if (existing) {
    await luckyRequest(baseUrl, token, 'PUT', `/api/webservice/rule/${ruleKey}`, rule);
    logs.push({ step: 'Lucky 反向代理', status: 'ok', detail: `已更新 ${GATEWAY_RULE_NAME} 监听 ${rule.ListenIP}:${rule.ListenPort}` });
  } else {
    const created = await luckyRequest(baseUrl, token, 'POST', '/api/webservice/rules', rule);
    if (created.ruleKey && created.ruleKey !== ruleKey) {
      config.gateway.ruleKey = created.ruleKey;
    }
    logs.push({ step: 'Lucky 反向代理', status: 'ok', detail: `已创建 ${GATEWAY_RULE_NAME} 监听 ${rule.ListenIP}:${rule.ListenPort}` });
  }
  logs.push({ step: 'Lucky 子规则', status: 'ok', detail: `${proxyList.length} 条规则（含非面板规则 ${diff.preservedProxies.length} 条）` });
}

// 对外：在互斥锁内重新读取 Lucky 规则后计算 diff 并写回
async function applyLucky(config, logs, appId) {
  return withDeployLock(() => applyLuckyInternal(config, logs, appId));
}

async function deployInternal(config, appId, parts, logs, options = {}) {
  // 批量/恢复重同步场景可跳过内部快照（由调用方统一保存一次）
  const opts = options && typeof options === 'object' ? options : {};
  const skipSnapshot = opts.skipSnapshot === true;
  const startedAt = Date.now();
  const selected = new Set(
    Array.isArray(parts) && parts.length > 0 ? parts.filter((part) => part === 'lucky' || part === 'esa') : ['lucky', 'esa'],
  );
  // 校验失败不记操作历史（尚未产生真实写入）
  validateDeployConfig(config, selected);
  const validParts = Array.isArray(parts) ? parts.filter((part) => part === 'lucky' || part === 'esa') : [];
  const targetApp = (config.apps || []).find((app) => app.id === appId) || null;
  const opTarget = { appId: appId || '', prefix: targetApp?.prefix || '' };
  const appLabel = targetApp?.name || targetApp?.prefix || appId || '全部应用';
  const notifyEnabled = opts.notify !== false;
  let snapshotName = opts.snapshotFile ? path.basename(String(opts.snapshotFile)) : '';
  let snapshotWarning = typeof opts.snapshotWarning === 'string' ? opts.snapshotWarning : '';
  const recordOp = (status, summary) => {
    const durationMs = Date.now() - startedAt;
    if (opts.record === false) return;
    appendOperation({
      action: opts.action || 'deploy',
      target: opTarget,
      status,
      durationMs,
      summary,
      steps: logs,
      snapshotFile: snapshotName || opts.snapshotFile || '',
      actor: opts.actor || null,
    });
  };
  try {
    // 部署前快照（可回滚）：调用方已预存（POST /api/deploy 在写新配置前保存旧配置）时直接复用；
    // 快照失败仅告警、不阻断部署（后续自动回滚会明确报告缺少快照）。
    if (!snapshotName && !snapshotWarning && !skipSnapshot) {
      let snapFile = null;
      try {
        snapFile = saveSnapshot(config, opts.snapshotLabel || PRE_DEPLOY_LABEL);
      } catch (error) {
        snapshotWarning = `部署前快照保存失败：${error && error.message ? error.message : String(error)}`;
      }
      if (snapFile) snapshotName = path.basename(snapFile);
      else if (!snapshotWarning) {
        snapshotWarning = '部署前快照保存失败（不影响本次部署，但失败时无法自动回滚）';
      }
    }
    if (opts.snapshotLog !== false) {
      if (snapshotName) {
        logs.push({ step: '配置快照', status: 'ok', detail: `已保存部署前快照 ${snapshotName}（可在设置页回滚）` });
      } else if (snapshotWarning) {
        logs.push({ step: '配置快照', status: 'warn', detail: snapshotWarning });
      }
    }
    const errors = [];
    // 本次 deploy 实际进入 building 的应用 id：写回状态时只处理这些应用，避免重放共享快照中其它应用的 building
    const processedStatusIds = new Set();
    if (selected.has('lucky')) {
      try {
        await applyLuckyInternal(config, logs, appId);
      } catch (error) {
        errors.push({ part: 'lucky', message: error.message });
        logs.push({ step: 'Lucky 反向代理', status: 'error', detail: error.message });
      }
    }
    if (selected.has('esa')) {
      // ESA 加速域名 + Lucky DDNS CNAME：CNAME 是公网可访问前提，必须先于回源规则
      const esaTargets = (appId ? config.apps.filter((a) => a.id === appId) : config.apps)
        .filter((app) => app.esaEnabled !== false);
      for (const app of esaTargets) {
        try {
          const result = await enableEsaDomainInternal(
            config,
            cdnDomainOf(app, config),
            nasDomainOf(app, config),
            ddnsRemarkForApp(app),
          );
          logs.push({ step: 'ESA 加速域名', status: 'ok', detail: result.esa?.updated
            ? `${app.name} ESA 加速域名回源已更新 -> ${nasDomainOf(app, config)}`
            : result.esa?.existed
              ? `${app.name} ESA 加速域名已存在`
              : `${app.name} ESA 加速域名已创建` });
          const ddns = result.ddns || {};
          const ddnsStatus = ddns.error ? 'error' : ddns.warning ? 'warn' : 'ok';
          const ddnsDetail = ddns.error
            ? `${app.name} Lucky DDNS CNAME 失败：${ddns.error}`
            : ddns.warning
              ? `${app.name} Lucky DDNS CNAME 跳过：${ddns.warning}`
              : ddns.added
                ? `${app.name} Lucky DDNS CNAME added -> ${result.cnameTarget}`
                : ddns.updated
                  ? `${app.name} Lucky DDNS CNAME updated -> ${result.cnameTarget}`
                  : `${app.name} Lucky DDNS CNAME skipped（已存在且一致）`;
          logs.push({ step: 'Lucky DDNS CNAME', status: ddnsStatus, detail: ddnsDetail });
          if (ddns.error) {
            throw new Error(`Lucky DDNS CNAME 同步失败：${ddns.error}`);
          }
          // nas AAAA 写入结果（Lucky 动态 IPv6 占位符 {ipv6Addr}）
          if (result.nasAaaa && (result.nasAaaa.added || result.nasAaaa.updated || result.nasAaaa.skipped || result.nasAaaa.error)) {
            if (result.nasAaaa.error) {
              logs.push({ step: 'Lucky DDNS nas AAAA', status: 'warn', detail: `${app.name} ${result.nasAaaa.error}` });
            } else {
              const action = result.nasAaaa.added ? 'added' : result.nasAaaa.updated ? 'updated' : 'skipped';
              logs.push({ step: 'Lucky DDNS nas AAAA', status: 'ok', detail: `${app.name} ${nasDomainOf(app, config)} AAAA ${action}` });
            }
          }
        } catch (error) {
          errors.push({ part: 'esa', message: error.message });
          logs.push({ step: 'Lucky DDNS CNAME', status: 'error', detail: error.message });
          break;
        }
      }
      try {
        logs.push({
          step: 'ESA 回源规则',
          status: 'ok',
          detail: '用户统一管理，本次未创建、更新或删除',
        });
      } catch (error) {
        errors.push({ part: 'esa', message: error.message });
        logs.push({ step: 'ESA 回源规则', status: 'error', detail: error.message });
      }
      // ESA 成功完成后启动该应用的后台 CDN 健康探测
      if (errors.length === 0) {
        for (const app of esaTargets) {
          if (typeof scheduleLiveCheck === 'function') {
            // 重新部署时取消旧轮询（含 await 中的旧探测），再启动新轮询，避免旧结果覆盖新状态
            if (typeof resetLiveCheck === 'function') resetLiveCheck(app.id);
            app.status = 'building';
            scheduleLiveCheck(app.id);
            processedStatusIds.add(String(app.id));
            logs.push({ step: 'cdn 健康探测', status: 'ok', detail: `${app.name} 已启动后台轮询（每 10s，最多 5 分钟）` });
          }
        }
      }
    }
    // 写回：不整体覆盖旧快照（异步窗口内其他编辑会被冲掉），
    // 只把 deploy 自己改的状态字段合并进最新配置：本次处理 app 的 status='building' + gateway.ruleKey（部署中从 Lucky 学到）
    const persistDeployState = () => {
      const latest = readConfig();
      const statusChanges = (config.apps || [])
        .filter((a) => a.status === 'building' && processedStatusIds.has(String(a.id)))
        .map((a) => ({ id: a.id, status: 'building' }));
      let changed = false;
      for (const { id, status } of statusChanges) {
        const target = (latest.apps || []).find((x) => x.id === id);
        if (target && target.status !== status) {
          target.status = status;
          changed = true;
        }
      }
      if (config.gateway && config.gateway.ruleKey && latest.gateway?.ruleKey !== config.gateway.ruleKey) {
        latest.gateway = { ...latest.gateway, ruleKey: config.gateway.ruleKey };
        changed = true;
      }
      if (changed) writeConfig(latest);
    };
    if (errors.length === 0) {
      persistDeployState();
    } else if (selected.size === errors.length) {
      throw new Error(`同步失败：${errors.map((e) => e.message).join('；')}`);
    } else {
      persistDeployState();
    }

    // ESA 健康探测启动已移入 ESA 块（避免 lucky 抛错时 esaTargets 未定义）

    // 完整性自检：所有 luckyEnabled 应用都应在 Lucky 上有托管子规则
    if (errors.length === 0) {
      try {
        const { rules: refreshedRules } = await getLuckyRules(config);
        const refreshedProxies = (refreshedRules || []).flatMap((r) => r.ProxyList || []);
        const refreshedKeys = new Set(refreshedProxies.map((p) => p.Key));
        const missing = [];
        for (const app of (appId ? config.apps.filter((a) => a.id === appId) : config.apps)) {
          if (app.luckyEnabled === false) continue;
          const key = managedProxyKey(app.id);
          if (!refreshedKeys.has(key)) missing.push(`${key} (${nativeDomainOf(app, config)})`);
        }
        if (missing.length > 0) {
          logs.push({
            step: 'Lucky 自检',
            status: 'warn',
            detail: `检测到以下应用缺少托管子规则（deploy 阶段未被 Lucky 接受）：${missing.join('、')}。可能是 Lucky 限流，建议稍后重试 /api/audit/fix`,
          });
        }
      } catch (e) {
        // 自检失败不阻断
      }
    }

    const scopeText = selected.has('lucky') && selected.has('esa') ? '全部' : selected.has('lucky') ? 'Lucky' : 'ESA';
    if (errors.length === 0) {
      logs.push({ step: '完成', status: 'ok', detail: `${scopeText}同步完成，配置已保存，DNS 记录请继续由 Lucky DDNS 自动更新` });
    } else {
      logs.push({ step: '完成', status: 'error', detail: `${scopeText}同步部分失败（${errors.map((e) => e.part).join('、')}），配置已保存` });
    }
    const hasError = logs.some((item) => item && item.status === 'error');
    recordOp(hasError ? 'partial' : 'ok', `部署 ${validParts.length > 0 ? validParts.join('+') : '全部'}`);
    if (hasError && notifyEnabled) {
      const detail = logs
        .filter((item) => item && item.status === 'error')
        .map((item) => `${item.step}: ${item.detail}`)
        .join('；');
      safeNotify('deploy_partial', {
        title: `部署部分失败：${appLabel}`,
        message: detail || `${appLabel} 部分步骤失败`,
        target: appId || 'all',
        level: 'warn',
        key: `deploy_partial:${appId || 'all'}`,
      });
    }
    const result = { snapshot: snapshotName, snapshotFile: snapshotName, logs, hasError };
    if (snapshotWarning) result.warning = snapshotWarning;
    return result;
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    recordOp('failed', message);
    if (notifyEnabled) {
      safeNotify('deploy_failed', {
        title: `部署失败：${appLabel}`,
        message,
        target: appId || 'all',
        level: 'error',
        key: `deploy_failed:${appId || 'all'}`,
      });
    }
    // 标记已进入实际部署阶段：外层自动回滚据此区分参数/校验错误（不回滚）与执行失败（触发回滚）
    if (error && typeof error === 'object') {
      error.deployAttempted = true;
      error.snapshotFile = snapshotName;
      error.snapshotWarning = snapshotWarning;
      error.deployLogs = logs;
    } else {
      const wrapped = new Error(message);
      wrapped.deployAttempted = true;
      wrapped.snapshotFile = snapshotName;
      wrapped.snapshotWarning = snapshotWarning;
      wrapped.deployLogs = logs;
      throw wrapped;
    }
    throw error;
  }
}

async function deploy(config, appId, parts, logs, options = {}) {
  return withDeployLock(() => deployWithGuards(config, appId, parts, logs, options));
}

function badRequestError(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

// 批量/恢复重同步执行：统一保存一次快照，逐个应用执行 deploy 并收集 items。
// 单个应用失败不影响其它应用；status 用 ok/partial/failed 表达。
// 调用方负责 writeConfig；deployFn 内部只回写 deploy 自己改的状态字段。
async function deployBatchInternal(config, appIds, parts, logs, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const startedAt = Date.now();
  const idSet = Array.isArray(appIds) ? new Set(appIds) : null;
  const targetApps = idSet ? (config.apps || []).filter((app) => idSet.has(app.id)) : config.apps || [];
  let snapshotName = opts.snapshotFile ? path.basename(String(opts.snapshotFile)) : '';
  let snapshotWarning = typeof opts.snapshotWarning === 'string' ? opts.snapshotWarning : '';
  if (!snapshotName && !snapshotWarning && opts.snapshot !== false) {
    let snapshotFile = null;
    try {
      snapshotFile = saveSnapshot(config, opts.snapshotLabel || PRE_DEPLOY_LABEL);
    } catch (error) {
      snapshotWarning = `部署前快照保存失败：${error && error.message ? error.message : String(error)}`;
    }
    snapshotName = snapshotFile ? path.basename(snapshotFile) : '';
    if (!snapshotName && !snapshotWarning) {
      snapshotWarning = '部署前快照保存失败（不影响本次部署，但失败时无法自动回滚）';
    }
  }
  if (opts.snapshotLog !== false) {
    if (snapshotName) {
      logs.push({
        step: '配置快照',
        status: 'ok',
        detail: `已保存部署前快照 ${snapshotName}（可在设置页回滚）`,
      });
    } else if (snapshotWarning) {
      logs.push({ step: '配置快照', status: 'warn', detail: snapshotWarning });
    }
  }
  const items = [];
  for (const app of targetApps) {
    const itemLogs = [];
    const item = { appId: app.id, status: 'ok', logs: itemLogs, error: '' };
    try {
      await deployInternal(config, app.id, parts, itemLogs, {
        actor: opts.actor || null,
        record: false,
        skipSnapshot: true,
        snapshotFile: snapshotName,
        snapshotWarning,
        // 批量部署由 deployBatch 统一保存/提示一次快照，避免逐应用重复记录与告警
        snapshotLog: false,
        // 批量部署由 deployBatch 统一触发 deploy_failed/deploy_partial，避免逐应用重复通知
        notify: false,
      });
      const hasError = itemLogs.some((entry) => entry && entry.status === 'error');
      item.status = hasError ? 'partial' : 'ok';
      if (hasError) {
        item.error = itemLogs
          .filter((entry) => entry && entry.status === 'error')
          .map((entry) => entry.detail)
          .join('；');
      }
    } catch (error) {
      item.status = 'failed';
      item.error = error && error.message ? error.message : String(error);
      if (!itemLogs.some((entry) => entry && entry.status === 'error')) {
        itemLogs.push({ step: '部署', status: 'error', detail: item.error });
      }
    }
    for (const entry of itemLogs) logs.push(entry);
    items.push(item);
  }
  const failedCount = items.filter((item) => item.status === 'failed').length;
  const partialCount = items.filter((item) => item.status === 'partial').length;
  const status =
    failedCount === 0 && partialCount === 0
      ? 'ok'
      : items.length > 0 && failedCount === items.length
        ? 'failed'
        : 'partial';
  if (opts.record !== false) {
    const validParts = Array.isArray(parts) ? parts.filter((p) => p === 'lucky' || p === 'esa') : [];
    const summary =
      opts.summary ||
      `批量部署 ${targetApps.length} 个应用（${validParts.join('+') || '全部'}）：成功 ${
        items.filter((item) => item.status === 'ok').length
      }，部分成功 ${partialCount}，失败 ${failedCount}`;
    appendOperation({
      action: opts.action || 'deploy',
      target: opts.target || { appIds: targetApps.map((app) => app.id), mode: 'batch' },
      status,
      durationMs: Date.now() - startedAt,
      summary,
      steps: logs,
      snapshotFile: snapshotName,
      actor: opts.actor || null,
    });
    if (status === 'failed' || status === 'partial') {
      const badItems = items.filter((item) => item.status !== 'ok');
      const detail = badItems
        .slice(0, 5)
        .map((item) => `${item.appId}: ${item.error || '部分步骤失败'}`)
        .join('；');
      safeNotify(status === 'failed' ? 'deploy_failed' : 'deploy_partial', {
        title: status === 'failed' ? '批量部署失败' : '批量部署部分失败',
        message: detail || summary,
        target: 'batch',
        level: status === 'failed' ? 'error' : 'warn',
        key: status === 'failed' ? 'deploy_failed:batch' : 'deploy_partial:batch',
      });
    }
  }
  const result = { snapshot: snapshotName, snapshotFile: snapshotName, logs, items, status };
  if (snapshotWarning) result.warning = snapshotWarning;
  return result;
}

// 批量部署整体持锁：逐个应用执行期间不允许其它部署/远端读改写插入
async function deployBatch(config, appIds, parts, logs, options = {}) {
  return withDeployLock(() => deployBatchWithGuards(config, appIds, parts, logs, options));
}

// ==================== F6：部署后健康验证门禁与失败自动回滚 ====================

function deployErrorMessage(error) {
  return error && error.message ? error.message : String(error);
}

function rollbackRequestError(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function resolveAutoRollbackEnabled(config, options) {
  const opts = options && typeof options === 'object' ? options : {};
  if (typeof opts.autoRollback === 'boolean') return opts.autoRollback === true;
  // 快照恢复 / 备份导入的重新同步显式关闭了自动快照与操作记录（snapshot:false + record:false），
  // 由调用方自行管理备份与错误报告，此处不重复触发自动回滚。
  if (opts.snapshot === false && opts.record === false && !opts.snapshotFile) return false;
  return config?.deploy?.autoRollback === true;
}

// 验证等待时限：优先测试注入 verifyTimeoutMs，其次环境变量 EDGELINK_DEPLOY_VERIFY_TIMEOUT_MS（毫秒），
// 最后取配置 deploy.verifyTimeoutSec（5–300 秒整数）；上限 5 分钟，避免无限等待。
function resolveVerifyTimeoutMs(config, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const pick = (raw) => {
    if (raw === undefined || raw === null) return NaN;
    if (typeof raw === 'string' && raw.trim() === '') return NaN;
    const num = typeof raw === 'number' ? raw : Number(String(raw).trim());
    return Number.isFinite(num) && num > 0 ? num : NaN;
  };
  const optionMs = pick(opts.verifyTimeoutMs);
  if (Number.isFinite(optionMs)) return Math.min(300000, Math.max(1, Math.floor(optionMs)));
  const envMs = pick(process.env.EDGELINK_DEPLOY_VERIFY_TIMEOUT_MS);
  if (Number.isFinite(envMs)) return Math.min(300000, Math.max(1, Math.floor(envMs)));
  const deployCfg = normalizeDeployConfig(config?.deploy, { autoRollback: false, verifyTimeoutSec: 60 });
  return deployCfg.verifyTimeoutSec * 1000;
}

// 受影响且会启动 CDN 健康探测的应用：仅在选中 esa 且应用未禁用 ESA 时产生
function affectedEsaAppIds(config, appId, parts) {
  const selected = normalizePlanParts(parts);
  if (!selected.has('esa')) return [];
  const filterId = appId === undefined || appId === null || appId === '' ? null : String(appId);
  return (Array.isArray(config?.apps) ? config.apps : [])
    .filter((app) => app && app.esaEnabled !== false && (filterId === null || String(app.id) === filterId))
    .map((app) => String(app.id));
}

function affectedBatchEsaAppIds(config, appIds, parts) {
  const selected = normalizePlanParts(parts);
  if (!selected.has('esa')) return [];
  const idSet = Array.isArray(appIds) ? new Set(appIds.map(String)) : null;
  return (Array.isArray(config?.apps) ? config.apps : [])
    .filter((app) => app && app.esaEnabled !== false && (!idSet || idSet.has(String(app.id))))
    .map((app) => String(app.id));
}

function appDisplayName(app) {
  return (app && (app.name || app.prefix || app.id)) || '';
}

function sleepBrief(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 有界验证：轮询 readConfig 与 liveCheckState，等待在途探测收敛到 live/failed 或超时。
// 失败判定：任一应用最终 failed、探测已结束但仍非 live、或超时仍非 live（如 building/pending）。
async function verifyDeployedAppsLive(appIds, config, options = {}) {
  const ids = Array.isArray(appIds) ? [...new Set(appIds.map(String))] : [];
  if (ids.length === 0) return { ok: true, detail: '' };
  const opts = options && typeof options === 'object' ? options : {};
  const timeoutMs = resolveVerifyTimeoutMs(config, opts);
  const rawPoll = Number(opts.verifyPollMs);
  const pollMs = Number.isFinite(rawPoll) && rawPoll > 0 ? Math.min(1000, Math.max(5, Math.floor(rawPoll))) : 20;
  const deadline = Date.now() + timeoutMs;
  let lastStatuses = {};
  for (;;) {
    let current;
    try {
      current = readConfig();
    } catch (error) {
      return {
        ok: false,
        detail: `部署后验证读取配置失败：${deployErrorMessage(error)}`,
        statuses: lastStatuses,
      };
    }
    const apps = Array.isArray(current?.apps) ? current.apps : [];
    const pending = [];
    const failed = [];
    lastStatuses = {};
    for (const id of ids) {
      const app = apps.find((item) => item && String(item.id) === id) || null;
      const status = app ? String(app.status || '') : 'missing';
      lastStatuses[id] = status;
      if (status === 'live') continue;
      if (status === 'failed') {
        failed.push(`${appDisplayName(app) || id}（failed）`);
        continue;
      }
      pending.push({ id, app, status });
    }
    if (failed.length > 0) {
      return {
        ok: false,
        detail: `部署后验证失败：应用 ${failed.join('、')} 最终状态为 failed`,
        statuses: lastStatuses,
      };
    }
    if (pending.length === 0) {
      return {
        ok: true,
        detail: `部署后验证通过：${ids.join('、')} 状态均为 live`,
        statuses: lastStatuses,
      };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const detail = pending
        .map((item) => `${appDisplayName(item.app) || item.id}（${item.status || '未知'}）`)
        .join('、');
      return {
        ok: false,
        detail: `部署后验证超时（${timeoutMs}ms）：应用 ${detail} 仍未达到 live`,
        statuses: lastStatuses,
      };
    }
    await sleepBrief(Math.min(pollMs, remaining));
  }
}

const ROLLBACK_SNAPSHOT_RE = /^snapshot-[^/\\]+\.json$/;

function validateRollbackSnapshotName(snapshotFile) {
  const name = typeof snapshotFile === 'string' ? snapshotFile.trim() : '';
  if (!name || !ROLLBACK_SNAPSHOT_RE.test(name) || name.includes('..')) {
    throw rollbackRequestError('无效的快照文件', 400);
  }
  return name;
}

// 缺省选取最近一份标签为“部署前自动备份”的快照；无可用快照 404
function resolveRollbackSnapshotFile(snapshotFile) {
  if (snapshotFile !== undefined && snapshotFile !== null && String(snapshotFile).trim() !== '') {
    return validateRollbackSnapshotName(String(snapshotFile));
  }
  const latest = findLatestPreDeploySnapshot();
  if (!latest || !latest.file) {
    throw rollbackRequestError('没有可用的部署前快照，无法回滚', 404);
  }
  return latest.file;
}

function loadRollbackSnapshotData(name) {
  try {
    return loadSnapshot(name);
  } catch (error) {
    const message = deployErrorMessage(error);
    if (message.startsWith('快照不存在')) throw rollbackRequestError(message, 404);
    if (message === '无效的快照文件') throw rollbackRequestError(message, 400);
    throw rollbackRequestError('快照内容无效', 400);
  }
}

// Z1-B：回滚远端清理失败后的待清理状态文件（与 config.json 同目录，测试通过 LUCKY_ESA_CONFIG_PATH 隔离）
const ROLLBACK_PENDING_FILE = path.join(path.dirname(CONFIG_PATH), 'deploy-rollback-pending.json');

// 仅持久化重算清理目标所需的最小应用字段（不落 target/凭据等敏感字段）
function rollbackPendingAppSnapshot(app) {
  if (!app || typeof app !== 'object') return null;
  const pick = (value) => String(value == null ? '' : value);
  return {
    id: pick(app.id),
    prefix: pick(app.prefix),
    name: pick(app.name),
    customDomain: pick(app.customDomain),
    externalDomain: pick(app.externalDomain),
    originDomain: pick(app.originDomain),
    originHostHeader: pick(app.originHostHeader),
    esaEnabled: app.esaEnabled !== false,
    luckyEnabled: app.luckyEnabled !== false,
  };
}

// W1-B/W1-C：仅保存重试回滚清理 DDNS / 全量同步 Lucky 所需的恢复前 Lucky 连接凭据
// （与 config.json 同目录、0600 权限；恢复后配置缺凭据时用于兜底清理）
function rollbackPendingLuckyCredentials(lucky) {
  if (!lucky || typeof lucky !== 'object') return null;
  const pick = (value) => String(value == null ? '' : value);
  const baseUrl = pick(lucky.baseUrl).trim();
  const openToken = pick(lucky.openToken).trim();
  const account = pick(lucky.account).trim();
  const password = pick(lucky.password);
  if (!baseUrl || (!openToken && !(account && password))) return null;
  const tasks = lucky.ddnsTasks && typeof lucky.ddnsTasks === 'object' ? lucky.ddnsTasks : {};
  return {
    baseUrl,
    pathPrefix: pick(lucky.pathPrefix),
    openToken,
    account,
    password,
    ddnsTasks: {
      ipv6: pick(tasks.ipv6),
      esa: pick(tasks.esa),
      other: pick(tasks.other),
    },
  };
}

// 用恢复前 Lucky 凭据补全恢复后配置（仅用于回滚远端清理/Lucky 同步，不写回磁盘）
function configWithFallbackLuckyCredentials(config, fallbackLucky) {
  const creds = rollbackPendingLuckyCredentials(fallbackLucky);
  if (!creds) return null;
  const base = config || {};
  const baseLucky = base.lucky && typeof base.lucky === 'object' ? base.lucky : {};
  const baseTasks =
    baseLucky.ddnsTasks && typeof baseLucky.ddnsTasks === 'object' ? baseLucky.ddnsTasks : {};
  const mergedTasks = { ...baseTasks };
  for (const key of ['ipv6', 'esa', 'other']) {
    // 恢复后快照显式给出的 ddnsTasks 映射优先，兜底凭据只补缺不覆盖
    if (String(mergedTasks[key] == null ? '' : mergedTasks[key]).trim() === '' && creds.ddnsTasks[key]) {
      mergedTasks[key] = creds.ddnsTasks[key];
    }
  }
  return {
    ...base,
    lucky: {
      ...baseLucky,
      baseUrl: creds.baseUrl || baseLucky.baseUrl || '',
      pathPrefix: creds.pathPrefix || baseLucky.pathPrefix || '',
      openToken: creds.openToken,
      account: creds.account,
      password: creds.password,
      ddnsTasks: mergedTasks,
    },
  };
}

// 恢复后配置已配置 Lucky 凭据时直接使用；缺失时依次尝试恢复前配置与 pending 快照凭据
function resolveRollbackLuckyConfig(config, fallbacks) {
  if (luckyCredsConfigured(config)) return config;
  for (const fallback of Array.isArray(fallbacks) ? fallbacks : []) {
    if (!fallback) continue;
    const resolved = configWithFallbackLuckyCredentials(config, fallback);
    if (resolved && luckyCredsConfigured(resolved)) return resolved;
  }
  return null;
}

// 兼容损坏/旧版 pending 内容：结构非法返回 null；字段逐项清洗去重
function normalizeRollbackPendingState(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const esaDomains = [];
  for (const item of Array.isArray(raw.esaDomains) ? raw.esaDomains : []) {
    const d = normalizeDomain(item || '');
    if (d && !esaDomains.includes(d)) esaDomains.push(d);
  }
  const ddnsTargets = [];
  const seenDdns = new Set();
  for (const item of Array.isArray(raw.ddnsTargets) ? raw.ddnsTargets : []) {
    const sub = String(item?.sub || '').trim();
    const type = String(item?.type || '').trim().toUpperCase();
    if (!sub || !type) continue;
    const key = `${type}:${sub.toLowerCase()}`;
    if (seenDdns.has(key)) continue;
    seenDdns.add(key);
    ddnsTargets.push({ sub, type });
  }
  const beforeApps = [];
  const seenApps = new Set();
  for (const item of Array.isArray(raw.beforeApps) ? raw.beforeApps : []) {
    const app = rollbackPendingAppSnapshot(item);
    if (!app || !app.id) continue;
    const key = stableStringify(app);
    if (seenApps.has(key)) continue;
    seenApps.add(key);
    beforeApps.push(app);
  }
  const deployIds = [];
  for (const item of Array.isArray(raw.deployIds) ? raw.deployIds : []) {
    const id = String(item == null ? '' : item).trim();
    if (id && !deployIds.includes(id)) deployIds.push(id);
  }
  const parts = [];
  for (const item of Array.isArray(raw.parts) ? raw.parts : []) {
    if ((item === 'lucky' || item === 'esa') && !parts.includes(item)) parts.push(item);
  }
  const beforeLucky = rollbackPendingLuckyCredentials(raw.beforeLucky);
  const attemptsRaw = Number(raw.attempts);
  return {
    version: 1,
    snapshotFile: typeof raw.snapshotFile === 'string' ? raw.snapshotFile : '',
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : '',
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
    attempts: Number.isFinite(attemptsRaw) && attemptsRaw >= 0 ? Math.floor(attemptsRaw) : 0,
    lastError: typeof raw.lastError === 'string' ? raw.lastError : '',
    rootDomain: normalizeDomain(raw.rootDomain || ''),
    esaDomains,
    ddnsTargets,
    beforeApps,
    deployIds,
    parts,
    luckySync: raw.luckySync === true,
    beforeLucky,
  };
}

// 读取 pending：不存在/不可读/JSON 损坏均返回 null（损坏容错，不阻断正常回滚）
function readRollbackPendingState() {
  let content;
  try {
    content = fs.readFileSync(ROLLBACK_PENDING_FILE, 'utf8');
  } catch {
    return null;
  }
  try {
    return normalizeRollbackPendingState(JSON.parse(content));
  } catch {
    return null;
  }
}

// 原子写入 pending（临时文件 + rename，Windows rename 覆盖失败时先移除再重试）
function writeRollbackPendingState(state) {
  fs.mkdirSync(path.dirname(ROLLBACK_PENDING_FILE), { recursive: true, mode: 0o700 });
  const tmp = `${ROLLBACK_PENDING_FILE}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
    try {
      fs.renameSync(tmp, ROLLBACK_PENDING_FILE);
    } catch (error) {
      try {
        fs.rmSync(ROLLBACK_PENDING_FILE, { force: true });
        fs.renameSync(tmp, ROLLBACK_PENDING_FILE);
      } catch {
        throw error;
      }
    }
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // 清理临时文件失败不覆盖原始错误
    }
    throw error;
  }
}

function clearRollbackPendingState() {
  fs.rmSync(ROLLBACK_PENDING_FILE, { force: true });
}

function rollbackView(rollback) {
  const view = {
    ok: rollback.ok === true,
    snapshotFile: rollback.snapshotFile || '',
    backup: rollback.backup || '',
    logs: Array.isArray(rollback.logs) ? rollback.logs : [],
    deployed: rollback.deployed || { items: [], status: 'failed', logs: [] },
  };
  if (rollback.error) view.error = rollback.error;
  return view;
}

function appendRollbackLogs(logs, rollback) {
  if (!Array.isArray(logs) || !rollback || !Array.isArray(rollback.logs)) return;
  for (const entry of rollback.logs) logs.push(entry);
}

// VA-4：应用远端同步签名（忽略 status 等部署回写字段），用于识别回滚前后发生变化的恢复应用
function appRemoteSignature(app, config) {
  return stableStringify({
    prefix: String(app?.prefix ?? ''),
    customDomain: String(app?.customDomain ?? ''),
    externalDomain: String(app?.externalDomain ?? ''),
    originDomain: String(app?.originDomain ?? ''),
    originHostHeader: String(app?.originHostHeader ?? ''),
    target: String(app?.target ?? ''),
    name: String(app?.name ?? ''),
    webAuth: app?.webAuth === true,
    luckyEnabled: app?.luckyEnabled !== false,
    esaEnabled: app?.esaEnabled !== false,
    pathPrefix: String(app?.pathPrefix ?? ''),
    cdnDomain: normalizeDomain(cdnDomainOf(app, config)),
    nasDomain: normalizeDomain(nasDomainOf(app, config)),
    nativeDomain: normalizeDomain(nativeDomainOf(app, config)),
  });
}

// VA-4：Lucky 托管相关签名（忽略 status/esa 等不影响 Lucky 的字段），用于判断回滚是否需要补同步 lucky
function appLuckySignature(app, config) {
  return stableStringify({
    prefix: String(app?.prefix ?? ''),
    customDomain: String(app?.customDomain ?? ''),
    externalDomain: String(app?.externalDomain ?? ''),
    originDomain: String(app?.originDomain ?? ''),
    originHostHeader: String(app?.originHostHeader ?? ''),
    target: String(app?.target ?? ''),
    name: String(app?.name ?? ''),
    webAuth: app?.webAuth === true,
    luckyEnabled: app?.luckyEnabled !== false,
    pathPrefix: String(app?.pathPrefix ?? ''),
    nativeDomain: normalizeDomain(nativeDomainOf(app, config)),
  });
}

// W1-E：ESA 语义签名（仅包含影响 ESA 加速域名/DDNS 的字段与有效域名），
// 不把 target/name/webAuth/pathPrefix/luckyEnabled 等非 ESA 字段变化当作 ESA 同步依据。
function appEsaSignature(app, config) {
  return stableStringify({
    esaEnabled: app?.esaEnabled !== false,
    prefix: String(app?.prefix ?? ''),
    customDomain: normalizeDomain(app?.customDomain),
    externalDomain: normalizeDomain(app?.externalDomain),
    originDomain: normalizeDomain(app?.originDomain),
    cdnDomain: normalizeDomain(cdnDomainOf(app, config)),
    nasDomain: normalizeDomain(nasDomainOf(app, config)),
  });
}

// VA-4：按应用派生需要从 Lucky DDNS 清理的记录目标（CNAME + AAAA，兼容 customDomain/legacy 字段）
function ddnsCleanupTargetsForApp(app, config) {
  const targets = [];
  if (!app) return targets;
  const root = normalizeDomain(config?.esa?.rootDomain || '');
  const push = (sub, type) => {
    const s = String(sub || '').trim().toLowerCase();
    if (!s) return;
    if (!targets.some((t) => t.type === type && t.sub.toLowerCase() === s)) {
      targets.push({ sub, type });
    }
  };
  const toSub = (host) => {
    const h = normalizeDomain(host);
    if (!h) return '';
    if (root && h.endsWith(`.${root}`)) return h.slice(0, -(root.length + 1));
    return h;
  };
  const customRaw = String(app.customDomain || '').trim();
  const managedCustom = !!customRaw && isCustomDomainManaged(app, config);
  const customSub = customRaw ? toSub(app.customDomain) : '';
  if (customRaw) {
    // 根域内 customDomain 才由面板维护 CNAME；域外自定义域名由用户手动解析
    if (managedCustom) push(customSub, 'CNAME');
  } else {
    const cdn = normalizeDomain(cdnDomainOf(app, config));
    if (cdn) push(toSub(cdn), 'CNAME');
  }
  const prefix = String(app.prefix || '').trim();
  const fallbackNasSub =
    prefix ||
    (customRaw
      ? managedCustom
        ? customSub
        : normalizeDomain(app.customDomain).split('.')[0]
      : app.externalDomain
        ? normalizeDomain(app.externalDomain).split('.')[0]
        : '');
  if (fallbackNasSub) push(`${fallbackNasSub}.nas`, 'AAAA');
  const nasHost = normalizeDomain(nasDomainOf(app, config));
  if (nasHost) push(toSub(nasHost), 'AAAA');
  return targets;
}

// 回滚核心：恢复部署前快照（保留面板口令与 Token 表、防主机冲突、清探测状态）→
// 按恢复前后配置并集对账远端（清理被移除/禁用/旧域名资源 + 全量同步恢复后配置）→ 记录 oplog / 发送通知。
// 运行时失败不抛出，统一返回 { ok:false, error, backup, deployed, logs }。
async function rollbackDeploySnapshotInternal(snapshotFile, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const startedAt = Date.now();
  const logs = [];
  const parts = [...normalizePlanParts(opts.parts)];
  let partLabel = parts.join('+') || '全部';
  const actor = opts.actor || null;
  const recordEnabled = opts.record !== false;
  const notifyEnabled = opts.notify !== false;
  let targetFile = snapshotFile === undefined || snapshotFile === null ? '' : String(snapshotFile).trim();
  const idSet = Array.isArray(opts.appIds) ? opts.appIds.map(String) : null;
  const target =
    opts.target && typeof opts.target === 'object'
      ? opts.target
      : idSet
        ? { appIds: idSet, mode: 'batch' }
        : { appId: '', prefix: '' };
  const notifyTarget =
    opts.notifyTarget || (target.appId ? String(target.appId) : Array.isArray(target.appIds) ? 'batch' : 'all');
  let backupName = '';
  let deployed = { items: [], status: 'failed', logs: [] };
  let failure = '';

  const finalize = (ok) => {
    const error = ok ? '' : failure || '部署回滚失败';
    if (recordEnabled) {
      try {
        appendOperation({
          action: 'deploy_rollback',
          target,
          status: ok ? 'ok' : 'failed',
          durationMs: Date.now() - startedAt,
          summary: ok
            ? `部署回滚：已恢复快照 ${targetFile} 并重新同步（${partLabel}，${deployed.items.length} 个应用）`
            : `部署回滚失败：${error}`,
          steps: logs,
          snapshotFile: targetFile,
          actor,
        });
      } catch {
        // 操作历史写入失败不得影响回滚结果返回
      }
    }
    if (notifyEnabled) {
      if (ok) {
        safeNotify('deploy_rollback', {
          title: '部署已自动回滚',
          message: `已回滚到部署前快照 ${targetFile}${backupName ? `（回滚前备份：${backupName}）` : ''}，并重新同步 ${deployed.items.length} 个应用`,
          target: notifyTarget,
          level: 'warn',
          key: `deploy_rollback:${notifyTarget}`,
        });
      } else {
        safeNotify('deploy_rollback_failed', {
          title: '部署回滚失败',
          message: error,
          target: notifyTarget,
          level: 'error',
          key: `deploy_rollback_failed:${notifyTarget}`,
        });
      }
    }
    return {
      ok,
      snapshotFile: targetFile,
      backup: backupName,
      deployed,
      logs,
      ...(ok ? {} : { error }),
    };
  };

  const fail = (message) => {
    failure = message || '部署回滚失败';
    logs.push({ step: '部署回滚', status: 'error', detail: failure });
    deployed = { ...deployed, status: 'failed', logs };
    return finalize(false);
  };

  if (!targetFile) {
    return fail(
      opts.reason
        ? `缺少可用的部署前快照，无法自动回滚（${opts.reason}）`
        : '缺少可用的部署前快照，无法回滚',
    );
  }
  try {
    targetFile = validateRollbackSnapshotName(targetFile);
  } catch (error) {
    return fail(deployErrorMessage(error));
  }

  let data;
  try {
    if (opts.snapshotData && typeof opts.snapshotData === 'object') data = opts.snapshotData;
    else data = loadRollbackSnapshotData(targetFile);
  } catch (error) {
    return fail(deployErrorMessage(error));
  }
  const snapshotConfig = data && data.config;
  if (!snapshotConfig || typeof snapshotConfig !== 'object' || Array.isArray(snapshotConfig)) {
    return fail('快照内容无效：缺少配置数据');
  }

  let current;
  let restored;
  try {
    current = readConfig();
    restored = buildRestoredConfig(current, snapshotConfig);
    assertNoHostConflicts(restored.apps, restored);
  } catch (error) {
    return fail(`恢复快照配置失败：${deployErrorMessage(error)}`);
  }

  try {
    // 恢复前自动备份当前（失败时）配置；备份失败仅告警，不阻断回滚
    const backupPath = saveSnapshot(current, '恢复前自动备份');
    if (backupPath) backupName = path.basename(backupPath);
    else logs.push({ step: '回滚前备份', status: 'warn', detail: '回滚前自动备份保存失败，继续回滚' });
  } catch (error) {
    logs.push({ step: '回滚前备份', status: 'warn', detail: `回滚前自动备份失败：${deployErrorMessage(error)}` });
  }

  try {
    writeConfig(restored);
    // 停止失败配置残留的后台健康探测，避免继续覆写恢复后的状态
    clearLiveCheckState();
    logs.push({
      step: '恢复快照配置',
      status: 'ok',
      detail: `已恢复部署前快照 ${targetFile}${backupName ? `（回滚前备份 ${backupName}）` : ''}`,
    });
  } catch (error) {
    return fail(`恢复快照配置失败：${deployErrorMessage(error)}`);
  }

  // VA-4：以恢复前配置（current）与恢复后配置（restored）的并集做远端对账，
  // 不再只重放失败 appId，避免已成功部署的其它应用/新建应用在回滚后远端残留。
  const currentBefore = current;
  const beforeApps = Array.isArray(currentBefore?.apps) ? currentBefore.apps : [];
  const restoredApps = Array.isArray(restored.apps) ? restored.apps : [];
  const beforeById = new Map(beforeApps.map((app) => [String(app.id), app]));
  const restoredById = new Map(restoredApps.map((app) => [String(app.id), app]));
  const restoredIds = restoredApps.map((app) => String(app.id));
  const restoredIdSet = new Set(restoredIds);
  const requestedParts = new Set(parts);
  // W1-A/W1-C：读取上次回滚遗留的待办状态（重试时合并并完整重放收官流程）
  const pendingState = readRollbackPendingState();
  // W1-B-FALLBACK-PLAN：恢复后快照缺 Lucky 凭据时，回滚的预演 / 重同步 / DDNS 清理 / Lucky 全量同步
  // 统一使用恢复前配置或 pending 记录里的凭据兜底（仅内存配置，写盘仍保持快照 restored 语义）
  const resolvedRollbackLuckyConfig = resolveRollbackLuckyConfig(restored, [
    currentBefore?.lucky,
    pendingState && pendingState.beforeLucky,
  ]);
  const rollbackOpsConfig = resolvedRollbackLuckyConfig || restored;

  // 恢复后发生变化的（或新增的）应用：自动回滚时即使调用方只传失败 appId 也要补全同步范围
  const changedRestoredIds = restoredApps
    .filter((app) => {
      const beforeApp = beforeById.get(String(app.id));
      if (!beforeApp) return true;
      return appRemoteSignature(app, restored) !== appRemoteSignature(beforeApp, currentBefore);
    })
    .map((app) => String(app.id));
  // W1-E：ESA 语义签名变化（忽略 target/name/webAuth/pathPrefix/luckyEnabled 等非 ESA 字段）
  const changedEsaRestoredIds = restoredApps
    .filter((app) => {
      const beforeApp = beforeById.get(String(app.id));
      if (!beforeApp) return true;
      return appEsaSignature(app, restored) !== appEsaSignature(beforeApp, currentBefore);
    })
    .map((app) => String(app.id));
  const deployIdCandidates = idSet
    ? [...new Set([...idSet.filter((id) => restoredIdSet.has(id)), ...changedRestoredIds])]
    : [...restoredIds];
  if (pendingState) {
    for (const id of pendingState.deployIds) {
      if (restoredIdSet.has(id) && !deployIdCandidates.includes(id)) deployIdCandidates.push(id);
    }
  }
  const deployIds = deployIdCandidates;
  const deployIdSet = new Set(deployIds);

  // 计算恢复前存在、恢复后不再应存在的远端资源（被移除应用 / 禁用 ESA / 变化的旧域名）。
  // Z1-A：先完整计算差异（不受请求时 opts.parts 限制），再据差异补全回滚所需 parts。
  const cleanupEsaDomains = [];
  const cleanupDdnsTargets = [];
  const restoredExpectedEsaDomains = new Set();
  const restoredExpectedDdns = new Set();
  const ddnsTargetKey = (target) =>
    `${String(target?.type || '').toUpperCase()}:${String(target?.sub || '').toLowerCase()}`;
  const addEsaCleanupDomain = (domain) => {
    const d = normalizeDomain(domain || '');
    if (!d) return;
    if (restoredExpectedEsaDomains.has(d)) return;
    if (!cleanupEsaDomains.includes(d)) cleanupEsaDomains.push(d);
  };
  const addDdnsCleanupTarget = (target) => {
    if (!target || !target.sub || !target.type) return;
    const key = ddnsTargetKey(target);
    if (restoredExpectedDdns.has(key)) return;
    if (!cleanupDdnsTargets.some((t) => ddnsTargetKey(t) === key)) cleanupDdnsTargets.push(target);
  };
  for (const app of restoredApps) {
    if (!app || app.esaEnabled === false) continue;
    const cdn = normalizeDomain(cdnDomainOf(app, restored));
    if (cdn) restoredExpectedEsaDomains.add(cdn);
    for (const target of ddnsCleanupTargetsForApp(app, restored)) {
      restoredExpectedDdns.add(ddnsTargetKey(target));
    }
  }
  const collectBeforeCleanup = (beforeApp, beforeConfig) => {
    addEsaCleanupDomain(cdnDomainOf(beforeApp, beforeConfig));
    for (const target of ddnsCleanupTargetsForApp(beforeApp, beforeConfig)) {
      addDdnsCleanupTarget(target);
    }
  };
  const collectCleanupForBeforeApp = (beforeApp, beforeConfig) => {
    if (!beforeApp) return;
    const restoredApp = restoredById.get(String(beforeApp.id));
    const beforeEsaOn = beforeApp.esaEnabled !== false;
    if (!restoredApp) {
      // 应用被回滚移除（如模板导入新建应用）：清理其远端 ESA/DDNS 资源；
      // 未启用 ESA 的应用也按 purge 语义清理可能同名的 DDNS 目标
      if (beforeEsaOn) collectBeforeCleanup(beforeApp, beforeConfig);
      else {
        for (const target of ddnsCleanupTargetsForApp(beforeApp, beforeConfig)) {
          addDdnsCleanupTarget(target);
        }
      }
      return;
    }
    if (!beforeEsaOn) return;
    const restoredEsaOn = restoredApp.esaEnabled !== false;
    if (!restoredEsaOn) {
      // ESA 由启用变停用：删除恢复前远端 ESA 记录并清理 DDNS
      collectBeforeCleanup(beforeApp, beforeConfig);
      return;
    }
    // W1-D：两边均启用：ESA 域名变化时清理旧 ESA 记录；DDNS 清理目标按规范化目标集合
    // 与恢复后目标集合的差集决定，覆盖 customDomain+originDomain 掩盖 prefix 变化时
    // 新前缀派生 AAAA（如 {prefix}.nas）的残留场景。
    const beforeCdn = normalizeDomain(cdnDomainOf(beforeApp, beforeConfig));
    const restoredCdn = normalizeDomain(cdnDomainOf(restoredApp, restored));
    if (beforeCdn !== restoredCdn) addEsaCleanupDomain(beforeCdn);
    const restoredTargetKeys = new Set(
      ddnsCleanupTargetsForApp(restoredApp, restored).map((target) => ddnsTargetKey(target)),
    );
    for (const target of ddnsCleanupTargetsForApp(beforeApp, beforeConfig)) {
      if (!restoredTargetKeys.has(ddnsTargetKey(target))) addDdnsCleanupTarget(target);
    }
  };
  for (const beforeApp of beforeApps) {
    collectCleanupForBeforeApp(beforeApp, currentBefore);
  }

  // Z1-B：合并上次回滚失败遗留的待清理目标，重试同一快照也能继续清理远端残留
  let pendingEsaNeeded = false;
  if (pendingState) {
    const pendingRoot =
      pendingState.rootDomain || normalizeDomain(restored?.esa?.rootDomain || '') || '';
    const pendingConfig = {
      ...(currentBefore || {}),
      esa: { ...((currentBefore && currentBefore.esa) || {}), rootDomain: pendingRoot },
    };
    for (const domain of pendingState.esaDomains) addEsaCleanupDomain(domain);
    for (const target of pendingState.ddnsTargets) addDdnsCleanupTarget(target);
    for (const app of pendingState.beforeApps) {
      collectCleanupForBeforeApp(app, pendingConfig);
      if (!app || !app.id) continue;
      const restoredApp = restoredById.get(String(app.id));
      if (!restoredApp || restoredApp.esaEnabled === false || !deployIdSet.has(String(restoredApp.id))) {
        continue;
      }
      if (appEsaSignature(app, pendingConfig) !== appEsaSignature(restoredApp, restored)) {
        pendingEsaNeeded = true;
      }
    }
    const pendingCount = cleanupEsaDomains.length + cleanupDdnsTargets.length;
    logs.push({
      step: '回滚待清理',
      status: pendingCount > 0 ? 'warn' : 'ok',
      detail:
        pendingCount > 0
          ? `检测到上次回滚未完成的远端清理（${pendingCount} 项），本次继续重试`
          : '检测到上次回滚待清理状态，相关域名已由恢复后的配置接管，无需继续清理',
    });
  }

  // Z1-A：按恢复前后配置差异补全回滚所需 parts，不再被请求时的 opts.parts 限制：
  // 恢复后仍有 ESA 启用且变化/被清理的应用必须同步 ESA；Lucky 启用/停用或托管配置变化必须同步 Lucky；
  // DDNS 清理/重建随 ESA 一并执行。
  const changedEsaRestoredIdSet = new Set(changedEsaRestoredIds);
  const restoredEsaReady = !!(
    restored?.esa?.siteId &&
    restored?.esa?.accessKeyId &&
    restored?.esa?.accessKeySecret
  );
  const esaNeeded =
    cleanupEsaDomains.length > 0 ||
    cleanupDdnsTargets.length > 0 ||
    (restoredEsaReady &&
      (pendingEsaNeeded ||
        restoredApps.some((app) => {
          if (!app || app.esaEnabled === false) return false;
          const id = String(app.id);
          return changedEsaRestoredIdSet.has(id) && deployIdSet.has(id);
        })));
  const luckyRelevantChanged =
    beforeApps.some(
      (app) => app && !restoredIdSet.has(String(app.id)) && app.luckyEnabled !== false,
    ) ||
    restoredApps.some((app) => {
      if (!app) return false;
      const beforeApp = beforeById.get(String(app.id));
      if (!beforeApp) return app.luckyEnabled !== false;
      if (beforeApp.luckyEnabled === false && app.luckyEnabled === false) return false;
      return appLuckySignature(beforeApp, currentBefore) !== appLuckySignature(app, restored);
    });
  const pendingRemovedLucky =
    !!pendingState &&
    pendingState.beforeApps.some(
      (app) => app && !restoredIdSet.has(String(app.id)) && app.luckyEnabled !== false,
    );
  const pendingLuckySync = !!(pendingState && pendingState.luckySync);
  const effectiveParts = new Set(requestedParts);
  if (pendingState && Array.isArray(pendingState.parts)) {
    for (const part of pendingState.parts) {
      if (part === 'lucky' || part === 'esa') effectiveParts.add(part);
    }
  }
  if (esaNeeded) effectiveParts.add('esa');
  if (luckyRelevantChanged || pendingRemovedLucky || pendingLuckySync) effectiveParts.add('lucky');
  const effectivePartList = ['lucky', 'esa'].filter((part) => effectiveParts.has(part));
  partLabel = effectivePartList.join('+') || '全部';

  const beforeRemovedAny = beforeApps.some((app) => app && !restoredIdSet.has(String(app.id)));
  const luckyNeeded =
    (requestedParts.has('lucky') &&
      (deployIds.length > 0 || beforeRemovedAny || changedRestoredIds.length > 0)) ||
    luckyRelevantChanged ||
    pendingRemovedLucky ||
    pendingLuckySync;
  const hasRemoteWork =
    deployIds.length > 0 ||
    cleanupEsaDomains.length > 0 ||
    cleanupDdnsTargets.length > 0 ||
    luckyNeeded;
  // 存在 pending 时不得走早退成功分支：必须继续重放清理/重同步/Lucky 全量同步的收官流程
  if (!pendingState && !hasRemoteWork) {
    logs.push({ step: '重新同步', status: 'ok', detail: '恢复后的配置没有需要重新同步的应用' });
    deployed = { items: [], status: 'ok', logs };
    return finalize(true);
  }

  // W1-A/W1-C：writeConfig(restored) 后立即持久化本次回滚完整待办（清理目标 + 待同步应用 +
  // Lucky 同步意图）；任何失败路径都保留 pending，只有清理 + 重同步 + Lucky 全量同步全部成功后才清除。
  const pendingApps = [];
  const seenPendingApps = new Set();
  const pushPendingApp = (app) => {
    const snapApp = rollbackPendingAppSnapshot(app);
    if (!snapApp) return;
    const key = stableStringify(snapApp);
    if (seenPendingApps.has(key)) return;
    seenPendingApps.add(key);
    pendingApps.push(snapApp);
  };
  for (const app of (pendingState && pendingState.beforeApps) || []) pushPendingApp(app);
  for (const app of beforeApps) pushPendingApp(app);
  const pendingDeployIds = [];
  for (const id of [...deployIds, ...((pendingState && pendingState.deployIds) || [])]) {
    const sid = String(id);
    if (restoredIdSet.has(sid) && !pendingDeployIds.includes(sid)) pendingDeployIds.push(sid);
  }
  const pendingParts = [];
  for (const part of [...effectivePartList, ...((pendingState && pendingState.parts) || [])]) {
    if ((part === 'lucky' || part === 'esa') && !pendingParts.includes(part)) pendingParts.push(part);
  }
  const pendingRootDomain =
    normalizeDomain(currentBefore?.esa?.rootDomain || '') ||
    (pendingState && pendingState.rootDomain) ||
    normalizeDomain(restored?.esa?.rootDomain || '') ||
    '';
  const pendingBeforeLucky =
    rollbackPendingLuckyCredentials(currentBefore?.lucky) ||
    (pendingState && pendingState.beforeLucky) ||
    null;
  const pendingLuckySyncIntent = luckyNeeded || pendingLuckySync;
  const pendingAttempts = ((pendingState && pendingState.attempts) || 0) + 1;
  let pendingWriteError = '';
  const buildPendingState = (lastError) => {
    const nowIso = new Date().toISOString();
    return normalizeRollbackPendingState({
      version: 1,
      snapshotFile: targetFile,
      createdAt: (pendingState && pendingState.createdAt) || nowIso,
      updatedAt: nowIso,
      attempts: pendingAttempts,
      lastError:
        typeof lastError === 'string' ? lastError : (pendingState && pendingState.lastError) || '',
      rootDomain: pendingRootDomain,
      esaDomains: cleanupEsaDomains,
      ddnsTargets: cleanupDdnsTargets,
      beforeApps: pendingApps,
      deployIds: pendingDeployIds,
      parts: pendingParts,
      luckySync: pendingLuckySyncIntent,
      beforeLucky: pendingBeforeLucky,
    });
  };
  const persistPendingState = (lastError) => {
    try {
      writeRollbackPendingState(buildPendingState(lastError));
      pendingWriteError = '';
      return true;
    } catch (error) {
      const message = `保存待清理状态失败：${deployErrorMessage(error)}`;
      pendingWriteError = message;
      logs.push({ step: '回滚待清理', status: 'error', detail: message });
      return false;
    }
  };
  const persistPendingFailure = (message) => persistPendingState(message || '部署回滚失败');
  if (pendingState || hasRemoteWork) {
    if (persistPendingState((pendingState && pendingState.lastError) || '')) {
      logs.push({
        step: '回滚待清理',
        status: hasRemoteWork ? 'warn' : 'ok',
        detail: hasRemoteWork
          ? `已登记回滚待办状态（${cleanupEsaDomains.length} 个 ESA 域名 / ${cleanupDdnsTargets.length} 条 DDNS 目标 / ${pendingDeployIds.length} 个待同步应用）`
          : '检测到上次回滚待办状态，正在完成收官校验',
      });
    }
  }

  if (deployIds.length > 0) {
    try {
      const plan = await planDeploy(rollbackOpsConfig, { parts: effectivePartList, appIds: deployIds });
      if (Array.isArray(plan.blockingErrors) && plan.blockingErrors.length > 0) {
        failure = `部署回滚预演失败：${plan.blockingErrors.join('；')}`;
        logs.push({ step: '重新同步预演', status: 'error', detail: failure });
        deployed = { items: [], status: 'failed', logs };
        persistPendingFailure(failure);
        return finalize(false);
      }
    } catch (error) {
      failure = `部署回滚预演失败：${deployErrorMessage(error)}`;
      logs.push({ step: '重新同步预演', status: 'error', detail: failure });
      deployed = { items: [], status: 'failed', logs };
      persistPendingFailure(failure);
      return finalize(false);
    }
  }

  // 远端清理：恢复前存在但恢复后不再应存在的 ESA/DDNS 资源
  const cleanupErrors = [];
  let cleanedEsaCount = 0;
  let cleanedDdnsCount = 0;
  if (effectiveParts.has('esa')) {
    for (const domain of cleanupEsaDomains) {
      try {
        const result = await disableEsaDomainInternal(restored, domain);
        if (result.deleted) {
          cleanedEsaCount += 1;
          logs.push({ step: 'ESA 回滚清理', status: 'ok', detail: `已删除回滚前远端 ESA 记录 ${domain}` });
        } else if (result.reason === 'not_found') {
          logs.push({
            step: 'ESA 回滚清理',
            status: 'warn',
            detail: `远端 ESA 记录 ${domain} 无需清理（not_found）`,
          });
        } else {
          const reason = result.reason || 'deleted=false';
          cleanupErrors.push(`ESA ${domain}: ${reason}`);
          logs.push({
            step: 'ESA 回滚清理',
            status: 'error',
            detail: `清理 ESA 记录 ${domain} 失败：${reason}`,
          });
        }
      } catch (error) {
        const message = deployErrorMessage(error);
        cleanupErrors.push(`ESA ${domain}: ${message}`);
        logs.push({ step: 'ESA 回滚清理', status: 'error', detail: `清理 ESA 记录 ${domain} 失败：${message}` });
      }
    }
    if (cleanupDdnsTargets.length > 0) {
      const targetText = cleanupDdnsTargets.map((t) => `${t.sub} (${t.type})`).join(' / ');
      // W1-B：恢复后配置缺少 Lucky 凭据时优先改用恢复前配置（currentBefore / pending 记录）的凭据清理；
      // 仍无可用凭据视为未完成清理（不得静默跳过、不得虚报 cleanedCount）。
      if (resolvedRollbackLuckyConfig) {
        try {
          const root =
            normalizeDomain(restored?.esa?.rootDomain || '') ||
            normalizeDomain(pendingState?.rootDomain || '') ||
            normalizeDomain(currentBefore?.esa?.rootDomain || '');
          const ddnsResult = await deleteDdnsRecordsInternal(
            resolvedRollbackLuckyConfig,
            root,
            cleanupDdnsTargets,
          );
          cleanedDdnsCount = ddnsResult.count;
          logs.push({
            step: 'DDNS 回滚清理',
            status: ddnsResult.count > 0 ? 'ok' : 'warn',
            detail:
              ddnsResult.count > 0
                ? `已删除 ${ddnsResult.count} 条回滚前 DDNS 记录：${targetText}`
                : `未找到需清理的 DDNS 记录：${targetText}`,
          });
        } catch (error) {
          const message = deployErrorMessage(error);
          cleanupErrors.push(`DDNS: ${message}`);
          logs.push({ step: 'DDNS 回滚清理', status: 'error', detail: `清理 DDNS 记录失败：${message}` });
        }
      } else {
        const message = `未配置 Lucky 凭据，无法清理 DDNS 记录：${targetText}`;
        cleanupErrors.push(`DDNS: ${message}`);
        logs.push({ step: 'DDNS 回滚清理', status: 'error', detail: message });
      }
    }
  }

  // 按恢复后配置重新同步：内部直接调用 deployBatchInternal 并禁用自动回滚，确保回滚失败只报告一次、不递归
  let syncError = '';
  let batchResult = null;
  if (deployIds.length > 0) {
    try {
      batchResult = await deployBatchInternal(rollbackOpsConfig, deployIds, effectivePartList, logs, {
        actor,
        snapshot: false,
        record: false,
        notify: false,
        autoRollback: false,
        snapshotLog: false,
      });
      deployed = { items: batchResult.items, status: batchResult.status, logs };
      if (batchResult.status !== 'ok') {
        const badItems = (batchResult.items || []).filter((item) => item.status !== 'ok');
        const detail = badItems
          .map((item) => `${item.appId}: ${item.error || '部分步骤失败'}`)
          .join('；');
        syncError = `部署回滚重新同步失败：${detail || batchResult.status}`;
        logs.push({ step: '部署回滚', status: 'error', detail: syncError });
      }
    } catch (error) {
      syncError = `部署回滚重新同步失败：${deployErrorMessage(error)}`;
      logs.push({ step: '部署回滚', status: 'error', detail: syncError });
      deployed = { items: deployed.items || [], status: 'failed', logs };
    }
  } else {
    deployed = { items: [], status: 'ok', logs };
  }

  // Lucky 全量同步：按恢复后配置重建网关规则，移除不再受管的子规则并停用已禁用的子规则
  let luckySyncError = '';
  if (luckyNeeded) {
    const luckySyncConfig = resolvedRollbackLuckyConfig;
    if (!luckySyncConfig) {
      luckySyncError = 'Lucky 子规则回滚同步失败：未配置 Lucky 凭据';
      logs.push({ step: 'Lucky 回滚同步', status: 'error', detail: luckySyncError });
    } else {
      try {
        const { rules } = await getLuckyRules(luckySyncConfig);
        const existing = findGatewayRule(rules, luckySyncConfig) || null;
        const hasLuckyApp = restoredApps.some((app) => app && app.luckyEnabled !== false);
        if (!existing && !hasLuckyApp) {
          logs.push({ step: 'Lucky 回滚清理', status: 'ok', detail: 'Lucky 无网关规则且恢复后无启用应用，无需清理' });
        } else {
          await applyLuckyInternal(luckySyncConfig, logs);
          logs.push({
            step: 'Lucky 回滚同步',
            status: 'ok',
            detail: '已按恢复后配置全量同步 Lucky 子规则（停用/移除不再受管或已禁用项）',
          });
        }
      } catch (error) {
        const message = deployErrorMessage(error);
        luckySyncError = `Lucky 子规则回滚同步失败：${message}`;
        logs.push({ step: 'Lucky 回滚同步', status: 'error', detail: luckySyncError });
      }
    }
  }

  const problems = [];
  if (syncError) problems.push(syncError);
  if (luckySyncError) problems.push(luckySyncError);
  if (cleanupErrors.length > 0) {
    problems.push(`部署回滚远端清理失败：${cleanupErrors.join('；')}`);
  }
  if (pendingWriteError) problems.push(pendingWriteError);
  if (problems.length > 0) {
    failure = problems.join('；');
    if (!syncError && deployed.status === 'ok') {
      deployed = { ...deployed, status: 'failed', logs };
    }
    if (!syncError || luckySyncError || cleanupErrors.length > 0) {
      logs.push({ step: '部署回滚', status: 'error', detail: failure });
    }
    // W1-C：任一阶段失败都保留待办状态（供重试完整重放），不得提前清除
    persistPendingFailure(failure);
    return finalize(false);
  }

  // W1-A/W1-C：只有清理 + 重同步 + Lucky 全量同步全部成功后才清除 pending
  if (pendingState || hasRemoteWork) {
    try {
      clearRollbackPendingState();
      if (pendingState) {
        logs.push({
          step: '回滚待清理',
          status: 'ok',
          detail: '上次回滚遗留的待清理与待同步事项已全部完成，已清除待办状态',
        });
      }
    } catch (error) {
      logs.push({
        step: '回滚待清理',
        status: 'warn',
        detail: `清除待清理状态失败：${deployErrorMessage(error)}`,
      });
    }
  }

  const cleanedCount = cleanedEsaCount + cleanedDdnsCount;
  logs.push({
    step: '重新同步',
    status: 'ok',
    detail:
      `回滚完成：已恢复部署前快照 ${targetFile}，并按旧配置重新同步 ${deployIds.length} 个应用` +
      (cleanedCount > 0 ? `，清理 ${cleanedCount} 项回滚前远端资源` : ''),
  });
  return finalize(true);
}

async function rollbackDeploySnapshot(snapshotFile, options = {}) {
  return withDeployLock(() => rollbackDeploySnapshotInternal(snapshotFile, options));
}

async function deployWithGuards(config, appId, parts, logs, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const autoRollback = resolveAutoRollbackEnabled(config, opts);
  let result;
  try {
    result = await deployInternal(config, appId, parts, logs, opts);
  } catch (error) {
    if (!autoRollback || !error || error.deployAttempted !== true) throw error;
    const message = deployErrorMessage(error);
    const oldPrefix = (config.apps || []).find((app) => app.id === appId)?.prefix || '';
    const rollback = await rollbackDeploySnapshotInternal(error.snapshotFile || '', {
      actor: opts.actor || null,
      parts,
      appIds: appId ? [String(appId)] : null,
      target: { appId: appId || '', prefix: oldPrefix },
      notify: opts.notify !== false,
      record: true,
      notifyTarget: appId || 'all',
      reason: `部署失败：${message}`,
    });
    appendRollbackLogs(logs, rollback);
    logs.push({
      step: '自动回滚',
      status: rollback.ok ? 'ok' : 'error',
      detail: rollback.ok
        ? `部署失败，已自动回滚到部署前快照 ${rollback.snapshotFile}`
        : `部署失败，自动回滚失败：${rollback.error || '未知错误'}`,
    });
    const out = {
      snapshot: error.snapshotFile || '',
      snapshotFile: error.snapshotFile || '',
      logs,
      hasError: true,
      status: 'failed',
      error: message,
      rolledBack: rollback.ok === true,
      rollback: rollbackView(rollback),
    };
    if (error.snapshotWarning) out.warning = error.snapshotWarning;
    return out;
  }
  if (!autoRollback) return result;

  const affected = affectedEsaAppIds(config, appId, parts);
  let verification;
  if (result.hasError) {
    verification = { ok: false, detail: '部署步骤存在失败，已触发自动回滚' };
  } else if (affected.length > 0) {
    verification = await verifyDeployedAppsLive(affected, config, opts);
  } else {
    verification = { ok: true, detail: '' };
  }
  if (verification.ok) {
    if (affected.length > 0) {
      logs.push({ step: '部署后验证', status: 'ok', detail: verification.detail });
    }
    return result;
  }
  logs.push({ step: '部署后验证', status: 'error', detail: verification.detail });

  const oldPrefix = (config.apps || []).find((app) => app.id === appId)?.prefix || '';
  const rollback = await rollbackDeploySnapshotInternal(result.snapshotFile || result.snapshot || '', {
    actor: opts.actor || null,
    parts,
    appIds: appId ? [String(appId)] : null,
    target: { appId: appId || '', prefix: oldPrefix },
    notify: opts.notify !== false,
    record: true,
    notifyTarget: appId || 'all',
    reason: verification.detail,
  });
  appendRollbackLogs(logs, rollback);
  logs.push({
    step: '自动回滚',
    status: rollback.ok ? 'ok' : 'error',
    detail: rollback.ok
      ? `部署后验证未通过，已自动回滚到部署前快照 ${rollback.snapshotFile}`
      : `部署后验证未通过，自动回滚失败：${rollback.error || '未知错误'}`,
  });
  result.hasError = true;
  result.status = 'failed';
  result.rolledBack = rollback.ok === true;
  result.rollback = rollbackView(rollback);
  return result;
}

async function deployBatchWithGuards(config, appIds, parts, logs, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const autoRollback = resolveAutoRollbackEnabled(config, opts);
  const result = await deployBatchInternal(config, appIds, parts, logs, opts);
  if (!autoRollback) return result;
  const affected = affectedBatchEsaAppIds(config, appIds, parts);
  let verification;
  if (result.status !== 'ok') {
    verification = { ok: false, detail: '批量部署存在失败步骤，已触发自动回滚' };
  } else if (affected.length > 0) {
    verification = await verifyDeployedAppsLive(affected, config, opts);
  } else {
    verification = { ok: true, detail: '' };
  }
  if (verification.ok) {
    if (affected.length > 0) {
      logs.push({ step: '部署后验证', status: 'ok', detail: verification.detail });
    }
    return result;
  }
  logs.push({ step: '部署后验证', status: 'error', detail: verification.detail });

  const batchIds = Array.isArray(appIds) ? appIds.map(String) : null;
  const rollback = await rollbackDeploySnapshotInternal(result.snapshotFile || result.snapshot || '', {
    actor: opts.actor || null,
    parts,
    appIds: batchIds,
    target: batchIds ? { appIds: batchIds, mode: 'batch' } : { appId: '', prefix: '' },
    notify: opts.notify !== false,
    record: true,
    notifyTarget: batchIds ? 'batch' : 'all',
    reason: verification.detail,
  });
  appendRollbackLogs(logs, rollback);
  logs.push({
    step: '自动回滚',
    status: rollback.ok ? 'ok' : 'error',
    detail: rollback.ok
      ? `批量部署验证未通过，已自动回滚整批到部署前快照 ${rollback.snapshotFile}`
      : `批量部署验证未通过，自动回滚失败：${rollback.error || '未知错误'}`,
  });
  result.hasError = true;
  result.status = 'failed';
  result.rolledBack = rollback.ok === true;
  result.rollback = rollbackView(rollback);
  return result;
}

function normalizePlanParts(parts) {
  const list = Array.isArray(parts) ? parts : [];
  if (list.length === 0) return new Set(['lucky', 'esa']);
  return new Set(list.filter((part) => part === 'lucky' || part === 'esa'));
}

// 只读解析 Lucky DDNS 任务记录：list 端点记录不含 SyncRecordData 内容（CNAMEContent/ipv6Address），
// 必须 GET 任务明细补全；明细读取失败、返回空或补全后仍无可读内容时，仅当 list 记录自带内容
// （旧版扁平结构）才回退 list，否则抛 DDNS_DETAIL_FAILED，避免把无内容字段的记录误判为 update。
async function readDdnsTaskRecords(config, candidate, cache, session) {
  if (!candidate || !candidate.TaskKey) return null;
  const key = candidate.TaskKey;
  if (cache && cache.has(key)) return cache.get(key);
  const promise = (async () => {
    const listRecords = Array.isArray(candidate.Records) ? candidate.Records : [];
    const needsHydration = listRecords.some((record) => !recordHasContent(record));
    let detailRecords = [];
    let detailError = null;
    try {
      const s = session || (await luckyLogin(config));
      const detail = await luckyRequest(s.baseUrl, s.token, 'GET', `/api/ddns/task/${key}`);
      const task = detail.task || detail.data || null;
      detailRecords = task && Array.isArray(task.Records) ? task.Records : [];
    } catch (error) {
      detailError = error;
    }
    if (detailRecords.length > 0) {
      if (!needsHydration) return detailRecords;
      const merged = mergeTaskRecords(listRecords, detailRecords);
      if (merged.every((record) => recordHasContent(record))) return merged;
      const error = new Error(`Lucky DDNS 任务明细读取失败（${key}）：明细缺少记录内容`);
      error.code = 'DDNS_DETAIL_FAILED';
      throw error;
    }
    if (listRecords.length > 0 && !needsHydration) return listRecords;
    if (detailError) {
      const error = new Error(
        `Lucky DDNS 任务明细读取失败（${key}）：${(detailError && detailError.message) || String(detailError)}`,
      );
      error.code = 'DDNS_DETAIL_FAILED';
      error.cause = detailError;
      throw error;
    }
    if (listRecords.length === 0) return detailRecords;
    const error = new Error(`Lucky DDNS 任务明细读取失败（${key}）：明细记录为空`);
    error.code = 'DDNS_DETAIL_FAILED';
    throw error;
  })();
  if (cache) cache.set(key, promise);
  return promise;
}

function luckyCredsConfigured(config) {
  const lucky = config?.lucky || {};
  return !!(lucky.baseUrl && (lucky.openToken || (lucky.account && lucky.password)));
}

// 期望 DDNS 记录与现有任务记录比对：返回 { status, current }，status: add|update|unchanged
function compareDdnsRecord(records, expected, field) {
  const matched = (records || []).find((record) =>
    recordMatches(record, expected.sub, expected.siteRoot, expected.type),
  );
  if (!matched) return { status: 'add', current: '' };
  const currentContent = String(readRecordContent(matched, field) ?? '');
  const currentRemark = String(readRecordDetail(matched).remark ?? '');
  const expectedTarget = String(expected.target ?? '');
  const expectedRemark = String(expected.remark ?? '');
  const current = currentContent;
  if (currentContent === expectedTarget && currentRemark === expectedRemark) {
    return { status: 'unchanged', current };
  }
  return { status: 'update', current };
}

// 纯只读部署预演：计算 Lucky / ESA / DDNS 差异，不写 config、不调写 API、不存快照、不排健康探测、不写 oplog。
async function planDeploy(config, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const allApps = Array.isArray(config?.apps) ? config.apps : [];
  let selectedIds = null; // null 表示全量
  if (opts.appIds !== undefined) {
    if (!Array.isArray(opts.appIds) || !opts.appIds.every((id) => typeof id === 'string')) {
      throw badRequestError('appIds 必须是字符串数组');
    }
    if (opts.appIds.length > 100) {
      throw badRequestError('appIds 最多允许 100 个应用');
    }
    const known = new Set(allApps.map((app) => app.id));
    const missing = [...new Set(opts.appIds.filter((id) => !known.has(id)))];
    if (missing.length > 0) {
      throw badRequestError(`找不到应用: ${missing.join('、')}`);
    }
    selectedIds = new Set(opts.appIds);
  }
  // 仅省略 appIds 才视为全量范围：与 deployBatch/applyLucky 的按应用执行范围保持一致，
  // 显式传入 appIds（即使恰好覆盖全部应用）不列孤儿 remove，避免计划与执行不一致。
  const fullRange = selectedIds === null;
  const selectedApps = selectedIds === null ? allApps : allApps.filter((app) => selectedIds.has(app.id));
  const selected = normalizePlanParts(opts.parts);

  const warnings = [];
  const blockingErrors = [];
  let luckyInfo = { create: [], update: [], remove: [], conflicts: [] };
  const esaInfo = { domainsCreate: [], domainsExist: [], domainsUpdate: [], cnames: [], aaaa: [] };
  const ddnsInfo = { add: [], update: [], remove: [] };

  // 配置自洽校验（含 Lucky/ESA 凭据、域名合法性、重复外网域名等）
  try {
    validateDeployConfig(config, [...selected]);
  } catch (error) {
    blockingErrors.push(error && error.message ? error.message : String(error));
  }

  // ---- Lucky 差异 ----
  if (selected.has('lucky')) {
    let rules = null;
    try {
      const result = await getLuckyRules(config);
      rules = Array.isArray(result?.rules) ? result.rules : [];
    } catch (error) {
      blockingErrors.push(`Lucky 不可达：${error && error.message ? error.message : String(error)}`);
    }
    if (rules) {
      try {
        const existing = findGatewayRule(rules, config) || null;
        const gatewayPort = Number(config.gateway?.listenPort) || 8443;
        // 端口冲突预检：网关端口不得被其它 Lucky 规则占用
        const clash = (rules || []).find(
          (r) =>
            Number(r.ListenPort) === gatewayPort &&
            r !== existing &&
            r.RuleName !== GATEWAY_RULE_NAME,
        );
        if (clash) {
          blockingErrors.push(
            `网关端口 ${gatewayPort} 与 Lucky 规则「${clash.RuleName}」监听冲突，请先到 Lucky 调整`,
          );
        }
        const diff = computeLuckyDiff(config, selectedApps, existing, { fullRange });
        luckyInfo = {
          create: diff.create,
          update: diff.update,
          remove: diff.remove,
          conflicts: diff.conflicts,
        };
      } catch (error) {
        blockingErrors.push(error && error.message ? error.message : String(error));
      }
    }
  }

  // ---- ESA / DDNS 差异 ----
  if (selected.has('esa')) {
    const esaApps = selectedApps.filter((app) => app.esaEnabled !== false);
    let esaRecords = null;
    try {
      const siteId = Number(config.esa?.siteId);
      if (!siteId) throw new Error('请先选择 ESA 站点');
      if (!config.esa?.accessKeyId || !config.esa?.accessKeySecret) {
        throw new Error('请先填写阿里云 ESA AccessKey ID 和 Secret');
      }
      const client = getEsaClient(config.esa);
      esaRecords = await esaListDomains(client, siteId);
    } catch (error) {
      blockingErrors.push(`ESA 不可达：${error && error.message ? error.message : String(error)}`);
    }
    if (esaRecords) {
      // ESA 证书门控：证书未覆盖/已过期时阻断部署预演，恢复路径（快照/备份 redeploy）会据此拒绝执行
      try {
        const certErrors = await precheckEsaCertsForApps(config, esaApps);
        blockingErrors.push(...certErrors);
      } catch (error) {
        blockingErrors.push(
          `ESA 证书预检失败：${error && error.message ? error.message : String(error)}`,
        );
      }
      const byName = new Map(
        (esaRecords || []).map((record) => [normalizeDomain(record.name), record]),
      );
      const expectedCnameSubs = new Set();
      const expectedAaaaSubs = new Set();
      for (const app of esaApps) {
        const cdn = normalizeDomain(cdnDomainOf(app, config));
        const nas = normalizeDomain(nasDomainOf(app, config));
        if (!cdn) {
          blockingErrors.push(`应用 ${app.name || app.id} 缺少外网域名`);
          continue;
        }
        const rec = byName.get(cdn) || null;
        if (rec) {
          const currentOrigin = normalizeDomain(rec.value);
          const originMismatch = !!nas && currentOrigin !== nas;
          esaInfo.domainsExist.push({
            appId: app.id,
            name: app.name || app.prefix || '',
            domain: cdn,
            recordCname: rec.recordCname || '',
            target: nas,
            currentOrigin,
            originMismatch,
          });
          if (originMismatch) {
            esaInfo.domainsUpdate.push({
              appId: app.id,
              name: app.name || app.prefix || '',
              domain: cdn,
              currentOrigin,
              target: nas,
            });
          }
        } else {
          esaInfo.domainsCreate.push({
            appId: app.id,
            name: app.name || app.prefix || '',
            domain: cdn,
            target: nas,
          });
        }
      }

      // DDNS 差异：需要 Lucky 凭据；未配置时仅警告（与 enableEsaDomain 跳过 DDNS 的行为一致）
      if (!luckyCredsConfigured(config)) {
        warnings.push('未配置 Lucky，跳过 DDNS CNAME/AAAA 差异检查');
      } else if (esaApps.length > 0) {
        try {
          const { tasks, baseUrl, token } = await getLuckyDdnsTasksWithSession(config);
          const configuredTasks = config.lucky?.ddnsTasks || {};
          const cnameTask = findDdnsTaskByType(tasks, 'CNAME', configuredTasks);
          const aaaaTask = findDdnsTaskByType(tasks, 'AAAA', configuredTasks);
          const taskCache = new Map();
          const ddnsSession = { baseUrl, token };
          // 无任务时按空记录处理，仅告警（与 enableEsaDomain 未配置 Lucky 时跳过 DDNS 一致，不阻断 ESA 创建）
          if (!cnameTask && esaApps.length > 0) {
            warnings.push('未找到 Lucky DDNS 任务（CNAME 类型），DDNS CNAME 差异无法比对');
          }
          if (!aaaaTask && esaApps.length > 0) {
            warnings.push('未找到 Lucky DDNS 任务（AAAA 类型），nas AAAA 差异无法比对');
          }
          const cnameRecords = await readDdnsTaskRecords(config, cnameTask, taskCache, ddnsSession);
          const aaaaRecords = await readDdnsTaskRecords(config, aaaaTask, taskCache, ddnsSession);

          for (const app of esaApps) {
            const domain = normalizeDomain(cdnDomainOf(app, config));
            if (!domain) {
              blockingErrors.push(`应用 ${app.name || app.id} 缺少外网域名`);
              continue;
            }
            const remark = ddnsRemarkForApp(app);
            const hasCustom = !!String(app.customDomain || '').trim();
            const managedCustom = hasCustom && isCustomDomainManaged(app, config);
            const rootDomain = normalizeDomain(config.esa?.rootDomain || '');
            let siteRoot;
            let subDomain = '';
            let nasSub;
            if (hasCustom) {
              siteRoot = rootDomain || domain.split('.').slice(-2).join('.');
              if (managedCustom) {
                subDomain = siteRoot ? domain.slice(0, -(siteRoot.length + 1)) : '';
                nasSub = app.prefix || subDomain;
              } else {
                // 域外 customDomain：不做相对根域的 CNAME 推导，仅保留 prefix 派生的 nas AAAA
                nasSub = app.prefix || domain.split('.')[0] || '';
              }
            } else {
              const rootMatch = domain.match(/^[^.]+\.cdn\.(.+)$/);
              siteRoot = normalizeDomain(
                rootMatch ? rootMatch[1] : domain.split('.').slice(-2).join('.'),
              );
              subDomain = siteRoot ? domain.slice(0, -(siteRoot.length + 1)) : '';
              if (!subDomain) {
                blockingErrors.push(`应用 ${app.name || app.id} 的外网域名无法推导 CNAME 子域: ${domain}`);
                continue;
              }
              nasSub = subDomain.replace(/\.cdn$/, '');
            }
            if (!nasSub) {
              blockingErrors.push(`应用 ${app.name || app.id} 缺少 prefix，无法推导 nas AAAA 子域`);
              continue;
            }
            const aaaaSub = `${nasSub}.nas`;
            const rec = byName.get(domain) || null;
            const cnameTarget = rec && rec.recordCname ? rec.recordCname : '';
            // ESA 加速域名尚未创建（或缺少 recordCname）：DDNS 记录待创建后补，标记 pending
            const pendingCname = !rec || !cnameTarget;
            if (rec && !cnameTarget) {
              warnings.push(`应用 ${app.name || app.prefix || app.id} 的 ESA 记录缺少 recordCname，无法同步 DDNS`);
            }
            if (hasCustom && !managedCustom) {
              // 域外自定义域名：CNAME 需用户手动指向回源域名，不产生 CNAME 期望/增删改
              const nasTarget = normalizeDomain(nasDomainOf(app, config)) || domain;
              warnings.push(
                `自定义域名 ${domain} 不在根域 ${rootDomain || siteRoot} 下，请手动将 CNAME 指向 ${nasTarget}`,
              );
              expectedAaaaSubs.add(aaaaSub.toLowerCase());
              const aaaaExpected = { type: 'AAAA', sub: aaaaSub, siteRoot, target: '{ipv6Addr}', remark };
              let aaaaStatus = 'pending';
              let aaaaCurrent = '';
              if (!pendingCname && aaaaTask) {
                const cmp = compareDdnsRecord(aaaaRecords || [], aaaaExpected, 'ipv6Address');
                aaaaStatus = cmp.status;
                aaaaCurrent = cmp.current;
                if (cmp.status === 'add') {
                  ddnsInfo.add.push({
                    type: 'AAAA',
                    appId: app.id,
                    sub: aaaaSub,
                    siteRoot,
                    domain: `${aaaaSub}.${siteRoot}`,
                    target: '{ipv6Addr}',
                  });
                } else if (cmp.status === 'update') {
                  ddnsInfo.update.push({
                    type: 'AAAA',
                    appId: app.id,
                    sub: aaaaSub,
                    siteRoot,
                    domain: `${aaaaSub}.${siteRoot}`,
                    target: '{ipv6Addr}',
                    current: cmp.current,
                  });
                }
              }
              esaInfo.cnames.push({
                appId: app.id,
                name: app.name || app.prefix || '',
                type: 'CNAME',
                sub: '',
                siteRoot,
                domain,
                target: '',
                remark,
                current: '',
                status: 'manual',
              });
              esaInfo.aaaa.push({
                appId: app.id,
                name: app.name || app.prefix || '',
                type: 'AAAA',
                sub: aaaaSub,
                siteRoot,
                domain: `${aaaaSub}.${siteRoot}`,
                target: '{ipv6Addr}',
                remark,
                current: aaaaCurrent,
                status: aaaaStatus,
              });
              continue;
            }
            expectedCnameSubs.add(subDomain.toLowerCase());
            expectedAaaaSubs.add(aaaaSub.toLowerCase());
            const cnameExpected = { type: 'CNAME', sub: subDomain, siteRoot, target: cnameTarget, remark };
            const aaaaExpected = { type: 'AAAA', sub: aaaaSub, siteRoot, target: '{ipv6Addr}', remark };
            let cnameStatus = 'pending';
            let cnameCurrent = '';
            let aaaaStatus = 'pending';
            let aaaaCurrent = '';
            if (!pendingCname && cnameTask) {
              const cmp = compareDdnsRecord(cnameRecords || [], cnameExpected, 'CNAMEContent');
              cnameStatus = cmp.status;
              cnameCurrent = cmp.current;
              if (cmp.status === 'add') {
                ddnsInfo.add.push({
                  type: 'CNAME',
                  appId: app.id,
                  sub: subDomain,
                  siteRoot,
                  domain,
                  target: cnameTarget,
                });
              } else if (cmp.status === 'update') {
                ddnsInfo.update.push({
                  type: 'CNAME',
                  appId: app.id,
                  sub: subDomain,
                  siteRoot,
                  domain,
                  target: cnameTarget,
                  current: cmp.current,
                });
              }
            }
            if (!pendingCname && aaaaTask) {
              const cmp = compareDdnsRecord(aaaaRecords || [], aaaaExpected, 'ipv6Address');
              aaaaStatus = cmp.status;
              aaaaCurrent = cmp.current;
              if (cmp.status === 'add') {
                ddnsInfo.add.push({
                  type: 'AAAA',
                  appId: app.id,
                  sub: aaaaSub,
                  siteRoot,
                  domain: `${aaaaSub}.${siteRoot}`,
                  target: '{ipv6Addr}',
                });
              } else if (cmp.status === 'update') {
                ddnsInfo.update.push({
                  type: 'AAAA',
                  appId: app.id,
                  sub: aaaaSub,
                  siteRoot,
                  domain: `${aaaaSub}.${siteRoot}`,
                  target: '{ipv6Addr}',
                  current: cmp.current,
                });
              }
            }
            esaInfo.cnames.push({
              appId: app.id,
              name: app.name || app.prefix || '',
              type: 'CNAME',
              sub: subDomain,
              siteRoot,
              domain,
              target: pendingCname ? '' : cnameTarget,
              remark,
              current: cnameCurrent,
              status: cnameStatus,
            });
            esaInfo.aaaa.push({
              appId: app.id,
              name: app.name || app.prefix || '',
              type: 'AAAA',
              sub: aaaaSub,
              siteRoot,
              domain: `${aaaaSub}.${siteRoot}`,
              target: '{ipv6Addr}',
              remark,
              current: aaaaCurrent,
              status: aaaaStatus,
            });
          }

          // 全量范围：列出不再对应任何选中应用的 DDNS 记录（只报告，不自动删除）
          if (fullRange) {
            const rootDomain = normalizeDomain(config.esa?.rootDomain || '');
            const scanTask = (records, type, suffix, expectedSet, field) => {
              for (const record of records || []) {
                const d = readRecordDetail(record);
                if (d.type !== type || d.domainName !== rootDomain) continue;
                if (!d.subDomainName.endsWith(suffix)) continue;
                if (expectedSet.has(d.subDomainName)) continue;
                ddnsInfo.remove.push({
                  type,
                  sub: d.subDomainName,
                  siteRoot: d.domainName,
                  domain: d.fullDomainName || `${d.subDomainName}.${d.domainName}`,
                  current: readRecordContent(record, field),
                });
              }
            };
            if (cnameTask) scanTask(cnameRecords, 'CNAME', '.cdn', expectedCnameSubs, 'CNAMEContent');
            if (aaaaTask) scanTask(aaaaRecords, 'AAAA', '.nas', expectedAaaaSubs, 'ipv6Address');
          }
        } catch (error) {
          blockingErrors.push(
            `Lucky DDNS 不可达：${error && error.message ? error.message : String(error)}`,
          );
        }
      }
    }
  }

  const core = {
    parts: [...selected].sort(),
    scope: { fullRange, appIds: selectedApps.map((app) => app.id) },
    lucky: luckyInfo,
    esa: esaInfo,
    ddns: ddnsInfo,
    warnings,
    blockingErrors,
  };
  const planHash = crypto.createHash('sha256').update(stableStringify(core)).digest('hex');
  return { planHash, lucky: luckyInfo, esa: esaInfo, ddns: ddnsInfo, warnings, blockingErrors };
}

// 删除 ESA 加速域名记录：仅删 ESA 记录，DDNS CNAME 不动
// ESA 记录创建后短时间内可能处于"配置中"状态（ServiceBusy），加轻量重试
// 传 recordId 时按 recordId 删除并重试（不按 name 查找），避免 name 重试误删同名其他类型记录
async function disableEsaDomainInternal(config, domain, { retries = 4, delayMs = 1500, recordId = 0 } = {}) {
  const client = getEsaClient(config.esa);
  const siteId = Number(config.esa.siteId);
  if (!siteId) throw new Error('缺少 ESA siteId');
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    let recId = recordId;
    if (!recId) {
      const list = await esaListDomains(client, siteId);
      const rec = list.find((r) => normalizeDomain(r.name) === domain);
      if (!rec) {
        return { deleted: false, reason: 'not_found', domain };
      }
      if (!rec.id) {
        return { deleted: false, reason: 'no_record_id', domain };
      }
      recId = rec.id;
    }
    try {
      await client.deleteRecord(new DeleteRecordRequest({ recordId: recId }));
      return { deleted: true, domain, recordId: recId, attempts: attempt + 1 };
    } catch (error) {
      const msg = String(error?.message || error);
      const busy = /ServiceBusy|being configured|Try again later/i.test(msg);
      if (busy && attempt < retries) {
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      throw error;
    }
  }
  return { deleted: false, reason: 'exhausted_retries', domain };
}

async function disableEsaDomain(config, domain, options = {}) {
  return withDeployLock(() => disableEsaDomainInternal(config, domain, options));
}

// 单条旧记录匹配：优先复用 recordMatches（root+sub+type 精确匹配）；
// FE-4 legacy 域外主机（如 blog.example.com / home.example.com）可能以完整主机名作为
// DomainName/SubDomainName 存储，补充按完整主机名匹配，避免漏删旧记录。
function ddnsCleanupTargetMatches(record, target, siteRoot) {
  const { sub, type } = target || {};
  if (!sub || !type) return false;
  if (recordMatches(record, sub, siteRoot, type)) return true;
  const d = readRecordDetail(record);
  if (d.type !== type) return false;
  if (d.fullDomainName && d.fullDomainName === sub) return true;
  if (d.domainName === sub && (d.subDomainName === '' || d.subDomainName === '@')) return true;
  return false;
}

// 从所有 Lucky DDNS 任务中精确删除匹配记录（root+sub+type，复用 recordMatches）。
// targets: [{ sub, type }]；siteRoot 为站点根域（如 alanmaster.top）。
// 返回 { count, tasks }：count 为删除条数，tasks 为实际改写的任务 Key 列表。
async function deleteDdnsRecordsInternal(config, siteRoot, targets) {
  const removed = { count: 0, tasks: [] };
  const tasks = await getLuckyDdnsTasks(config);
  for (const t of tasks) {
    if (!t.TaskKey) continue;
    const { baseUrl, token } = await luckyLogin(config);
    const detail = await luckyRequest(baseUrl, token, 'GET', `/api/ddns/task/${t.TaskKey}`);
    const task = detail.task || detail.data;
    const before = (task.Records || []).length;
    task.Records = (task.Records || []).filter(
      (r) => !targets.some((target) => ddnsCleanupTargetMatches(r, target, siteRoot)),
    );
    if (task.Records.length < before) {
      await luckyRequest(baseUrl, token, 'PUT', `/api/ddns?key=${t.TaskKey}`, task);
      removed.count += before - task.Records.length;
      removed.tasks.push(t.TaskKey);
    }
  }
  return removed;
}

async function deleteDdnsRecords(config, siteRoot, targets) {
  return withDeployLock(() => deleteDdnsRecordsInternal(config, siteRoot, targets));
}

async function enableEsaDomainInternal(config, domain, target, remark) {
  const client = getEsaClient(config.esa);
  const siteId = Number(config.esa.siteId);
  const messages = [];
  let created = false;
  let updated = false;
  let ddnsAdded = false;
  let ddnsUpdated = false;
  let ddnsSkipped = false;
  let nasAaaaAdded = false;
  let nasAaaaUpdated = false;
  let nasAaaaSkipped = false;
  let nasAaaaError = '';
  let ddnsError = '';
  let cnameTarget = '';
  let esaRecord = null;
  const existing = await esaListDomains(client, siteId);
  esaRecord = existing.find((record) => normalizeDomain(record.name) === domain) || null;
  if (esaRecord) {
    cnameTarget = esaRecord.recordCname || '';
    const desiredOrigin = normalizeDomain(target);
    const currentOrigin = normalizeDomain(esaRecord.value);
    if (desiredOrigin && currentOrigin !== desiredOrigin) {
      // 已存在的 ESA 加速域名回源与期望不一致（如 prefix 变更）：更新记录回源值，
      // 避免部署/自愈误报成功而回源仍停留在旧域名。
      await client.updateRecord(
        new UpdateRecordRequest({
          siteId,
          recordId: esaRecord.id,
          recordName: esaRecord.name,
          type: esaRecord.type || 'CNAME',
          data: { value: target },
          proxied: true,
          hostPolicy: esaRecord.hostPolicy || 'follow_origin_domain',
          sourceType: esaRecord.sourceType || 'Domain',
          ttl: esaRecord.ttl ?? 1,
          bizName: esaRecord.bizName || 'web',
        }),
      );
      updated = true;
      esaRecord.value = target;
      messages.push(`已更新 ESA 加速域名回源 ${domain} -> ${target}`);
    } else {
      messages.push(`ESA 加速域名已存在（${domain}）`);
    }
  } else {
    const request = new CreateRecordRequest({
      siteId,
      recordName: domain,
      type: 'CNAME',
      data: { value: target },
      proxied: true,
      hostPolicy: 'follow_origin_domain',
      sourceType: 'Domain',
      ttl: 1,
      bizName: 'web',
    });
    await client.createRecord(request);
    created = true;
    // 创建响应无 recordCname，重新查询获取 ESA 分配的接入节点
    const refreshed = await esaListDomains(client, siteId);
    esaRecord = refreshed.find((record) => normalizeDomain(record.name) === domain) || null;
    cnameTarget = esaRecord?.recordCname || '';
    messages.push(`已创建 ESA 加速域名 ${domain} -> ${target}`);
  }

  // 同步到 Lucky DDNS（CNAME 指向 ESA 节点 + nas AAAA 用动态占位符 {ipv6Addr}）
  let ddnsWarning = '';
  if (!cnameTarget) {
    ddnsError = 'ESA 记录缺少 recordCname，无法同步 DDNS';
    messages.push(ddnsError);
  } else if (config.lucky.openToken || (config.lucky.account && config.lucky.password)) {
    const normalizedDomain = normalizeDomain(domain);
    const matchedApp =
      (config.apps || []).find((app) => normalizeDomain(cdnDomainOf(app, config)) === normalizedDomain) ||
      null;
    const effectiveRemark =
      String(remark == null ? '' : remark).trim() || (matchedApp ? ddnsRemarkForApp(matchedApp) : '');
    const hasCustom = !!(matchedApp && String(matchedApp.customDomain || '').trim());
    const managedCustom = hasCustom && isCustomDomainManaged(matchedApp, config);
    const rootDomain = normalizeDomain(config.esa?.rootDomain || '');
    let siteRoot;
    let subDomain = '';
    let nasSub;
    if (hasCustom) {
      siteRoot = rootDomain || normalizedDomain.split('.').slice(-2).join('.');
      if (managedCustom) {
        // 根域内自定义子域：CNAME 子域为相对根域的部分，AAAA 仍按 prefix 派生
        subDomain = siteRoot ? normalizedDomain.slice(0, -(siteRoot.length + 1)) : '';
        nasSub = matchedApp.prefix || subDomain;
      } else {
        // 域外自定义域名：跳过 CNAME（用户手动指向回源域名），AAAA 仍按 prefix 派生
        nasSub = matchedApp.prefix || normalizedDomain.split('.')[0] || '';
      }
    } else {
      const rootMatch = domain.match(/^[^.]+\.cdn\.(.+)$/);
      siteRoot = normalizeDomain(rootMatch ? rootMatch[1] : domain.split('.').slice(-2).join('.'));
      subDomain = domain.slice(0, -(siteRoot.length + 1));
      // subDomain 此时形如 "aiusage.cdn"；nas AAAA 的子域是 "{prefix}.nas"，要剥掉 .cdn 后缀
      nasSub = subDomain.replace(/\.cdn$/, '');
    }
    const hasWildcardSub =
      String(subDomain || '').includes('*') ||
      String(nasSub || '').includes('*') ||
      String(siteRoot || '').includes('*');
    // A3：派生出的 DDNS 子域含通配符（如 ESA 记录本身为 *.cdn.<root>）时拒绝写入，
    // 防止把通配符记录写入 Lucky DNS 任务/alidns 造成越权或异常解析
    if (hasWildcardSub) {
      const wildcardError = '派生 DDNS 子域包含通配符，拒绝写入 Lucky DDNS';
      ddnsError = wildcardError;
      nasAaaaError = wildcardError;
      messages.push(wildcardError);
    } else if (hasCustom && !managedCustom) {
      ddnsSkipped = true;
      ddnsWarning = '自定义域名不在根域下，跳过 DDNS CNAME，请手动配置';
      messages.push(ddnsWarning);
    } else {
      try {
        const ddnsResult = await addDdnsCnameRecord(config, subDomain, cnameTarget, siteRoot, effectiveRemark);
        ddnsAdded = ddnsResult.added;
        ddnsUpdated = !!ddnsResult.updated;
        ddnsSkipped = !ddnsResult.added && !ddnsResult.updated;
        messages.push(ddnsResult.message);
      } catch (error) {
        ddnsError = error.message;
        messages.push(`Lucky DDNS 同步失败：${error.message}`);
      }
    }
    // nas AAAA：写 Lucky 动态占位符 {ipv6Addr}，由 Lucky DDNS 引擎同步时取本机当前公网 IPv6
    // 替换——前缀变化自动跟随，无需再维护 config.lucky.publicIPv6 固定值
    if (siteRoot && nasSub && !hasWildcardSub) {
      try {
        // nas AAAA 子域固定 "{prefix}.nas"，与 ESA 任务主域通过 cdn 任务的 cname 值共享 rootDomain，
        // 写入 IPv6 任务（aliyun alidns 同步），siteRoot 仍传 alanmaster.top 让 addDdnsRecord 内部
        // 把 DomainName 字段设为 "alanmaster.top"，SubDomainName 字段设为 "aiusage.nas"。
        const aaaaResult = await addDdnsAaaaRecord(config, `${nasSub}.nas`, siteRoot, effectiveRemark);
        nasAaaaAdded = aaaaResult.added;
        nasAaaaUpdated = aaaaResult.updated;
        nasAaaaSkipped = !aaaaResult.added && !aaaaResult.updated;
        messages.push(`Lucky DDNS nas AAAA ${aaaaResult.added ? 'added' : aaaaResult.updated ? 'updated' : 'skipped'}: ${nasSub} -> {ipv6Addr}（Lucky 动态获取）`);
      } catch (error) {
        nasAaaaError = error.message;
        messages.push(`Lucky DDNS nas AAAA 同步失败：${error.message}`);
      }
    }
  } else {
    messages.push('未配置 Lucky，跳过 DNS CNAME 同步');
  }
  // DDNS 同步失败时触发 ddns_error 通知（所有调用方共享同一事件与稳定冷却 key）
  if (ddnsError || nasAaaaError) {
    const matchedForNotify =
      (config.apps || []).find(
        (app) => normalizeDomain(cdnDomainOf(app, config)) === normalizeDomain(domain),
      ) || null;
    const notifyTarget = matchedForNotify?.id || domain;
    const notifyName = matchedForNotify?.name || matchedForNotify?.prefix || domain;
    safeNotify('ddns_error', {
      title: ddnsError ? `DDNS 同步失败：${notifyName}` : `DDNS AAAA 同步异常：${notifyName}`,
      message: ddnsError
        ? `${notifyName} Lucky DDNS CNAME 失败：${ddnsError}`
        : `${notifyName} Lucky DDNS nas AAAA 失败：${nasAaaaError}`,
      target: notifyTarget,
      level: ddnsError ? 'error' : 'warn',
      key: `ddns_error:${notifyTarget}`,
    });
  }
  return {
    created,
    updated,
    domain,
    cnameTarget,
    esa: { created, existed: !!esaRecord && !created, updated },
    ddns: {
      added: ddnsAdded,
      updated: ddnsUpdated,
      skipped: ddnsSkipped,
      error: ddnsError,
      warning: ddnsWarning,
    },
    nasAaaa: {
      added: nasAaaaAdded,
      updated: nasAaaaUpdated,
      skipped: nasAaaaSkipped,
      error: nasAaaaError,
    },
    message: messages.join('；'),
  };
}

async function enableEsaDomain(config, domain, target, remark) {
  return withDeployLock(() => enableEsaDomainInternal(config, domain, target, remark));
}

module.exports = {
  withDeployLock,
  applyLucky,
  deploy,
  deployBatch,
  planDeploy,
  computeLuckyDiff,
  stableStringify,
  disableEsaDomain,
  deleteDdnsRecords,
  enableEsaDomain,
  precheckEsaCertsForApps,
  ddnsRemarkForApp,
  rollbackDeploySnapshot,
  resolveRollbackSnapshotFile,
  validateRollbackSnapshotName,
};
