// 部署编排：Lucky 反代规则 + ESA 加速域名 + DDNS 记录的组合业务。
// 依赖：./lucky、./esa、./ddns、./config、./snapshots、./normalize、node:crypto。
// 无全局状态（readConfig/writeConfig 每次读最新，避免快照陈旧）。

const crypto = require('crypto');
const path = require('path');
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
  findDdnsTaskByType,
  readRecordDetail,
  readRecordContent,
  recordMatches,
  addDdnsCnameRecord,
  addDdnsAaaaRecord,
} = require('./ddns');
const { readConfig, writeConfig } = require('./config');
const { saveSnapshot } = require('./snapshots');
const { GATEWAY_RULE_NAME, PROXY_KEY_PREFIX } = require('./constants');
const {
  normalizeDomain,
  cdnDomainOf,
  nasDomainOf,
  nativeDomainOf,
  isCustomDomainManaged,
  validateDeployConfig,
} = require('./normalize');
const { scheduleLiveCheck } = require('./health');
const notify = require('./notify');
const {
  DeleteRecordRequest,
  CreateRecordRequest,
  UpdateRecordRequest,
} = require('@alicloud/esa20240910');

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

async function applyLucky(config, logs, appId) {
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

async function deploy(config, appId, parts, logs, options = {}) {
  // 批量/恢复重同步场景可跳过内部快照（由调用方统一保存一次）
  const skipSnapshot = options && options.skipSnapshot === true;
  const startedAt = Date.now();
  const opts = options && typeof options === 'object' ? options : {};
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
  let snapshotName = '';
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
      snapshotFile: opts.snapshotFile || snapshotName,
      actor: opts.actor || null,
    });
  };
  try {
    // 部署前快照（可回滚）
    const scopeLabel = appId ? `同步应用 ${appId}` : '全量部署';
    const snapFile = skipSnapshot ? null : saveSnapshot(config, opts.snapshotLabel || scopeLabel);
    if (snapFile) {
      snapshotName = path.basename(snapFile);
      logs.push({ step: '配置快照', status: 'ok', detail: `已保存部署前快照 ${snapshotName}（可在设置页回滚）` });
    }
    const errors = [];
    if (selected.has('lucky')) {
      try {
        await applyLucky(config, logs, appId);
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
          const result = await enableEsaDomain(
            config,
            cdnDomainOf(app, config),
            nasDomainOf(app, config),
            `EdgeLink ${app.name}`,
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
            app.status = 'building';
            scheduleLiveCheck(app.id);
            logs.push({ step: 'cdn 健康探测', status: 'ok', detail: `${app.name} 已启动后台轮询（每 10s，最多 5 分钟）` });
          }
        }
      }
    }
    // 写回：不整体覆盖旧快照（异步窗口内其他编辑会被冲掉），
    // 只把 deploy 自己改的状态字段合并进最新配置：app.status='building' + gateway.ruleKey（部署中从 Lucky 学到）
    const persistDeployState = () => {
      const latest = readConfig();
      const statusChanges = (config.apps || [])
        .filter((a) => a.status === 'building')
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
    return { snapshot: snapshotName, logs, hasError };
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
    throw error;
  }
}

function badRequestError(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

// 批量/恢复重同步执行：统一保存一次快照，逐个应用执行 deploy 并收集 items。
// 单个应用失败不影响其它应用；status 用 ok/partial/failed 表达。
// 调用方负责 writeConfig；deployFn 内部只回写 deploy 自己改的状态字段。
async function deployBatch(config, appIds, parts, logs, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const startedAt = Date.now();
  const idSet = Array.isArray(appIds) ? new Set(appIds) : null;
  const targetApps = idSet ? (config.apps || []).filter((app) => idSet.has(app.id)) : config.apps || [];
  let snapshotName = opts.snapshotFile || '';
  if (opts.snapshot !== false && !snapshotName) {
    const snapshotFile = saveSnapshot(config, opts.snapshotLabel || '批量部署');
    snapshotName = snapshotFile ? path.basename(snapshotFile) : '';
    if (snapshotName) {
      logs.push({
        step: '配置快照',
        status: 'ok',
        detail: `已保存部署前快照 ${snapshotName}（可在设置页回滚）`,
      });
    }
  }
  const items = [];
  for (const app of targetApps) {
    const itemLogs = [];
    const item = { appId: app.id, status: 'ok', logs: itemLogs, error: '' };
    try {
      await deploy(config, app.id, parts, itemLogs, {
        actor: opts.actor || null,
        record: false,
        skipSnapshot: true,
        snapshotFile: snapshotName,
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
  return { snapshot: snapshotName, logs, items, status };
}

function normalizePlanParts(parts) {
  const list = Array.isArray(parts) ? parts : [];
  if (list.length === 0) return new Set(['lucky', 'esa']);
  return new Set(list.filter((part) => part === 'lucky' || part === 'esa'));
}

// 只读解析 Lucky DDNS 任务明细：列表已带 Records 时直接复用，否则 GET 详情（只读）
async function readDdnsTaskRecords(config, candidate, cache) {
  if (!candidate || !candidate.TaskKey) return null;
  const key = candidate.TaskKey;
  if (cache && cache.has(key)) return cache.get(key);
  const promise = (async () => {
    if (Array.isArray(candidate.Records) && candidate.Records.length > 0) {
      return candidate.Records;
    }
    const { baseUrl, token } = await luckyLogin(config);
    const detail = await luckyRequest(baseUrl, token, 'GET', `/api/ddns/task/${key}`);
    const task = detail.task || detail.data || candidate;
    return Array.isArray(task.Records) ? task.Records : [];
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
  const currentContent = readRecordContent(matched, field);
  const currentRemark = readRecordDetail(matched).remark;
  const current = currentContent;
  if (currentContent === expected.target && currentRemark === expected.remark) {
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
          const tasks = await getLuckyDdnsTasks(config);
          const configuredTasks = config.lucky?.ddnsTasks || {};
          const cnameTask = findDdnsTaskByType(tasks, 'CNAME', configuredTasks);
          const aaaaTask = findDdnsTaskByType(tasks, 'AAAA', configuredTasks);
          const taskCache = new Map();
          // 无任务时按空记录处理，仅告警（与 enableEsaDomain 未配置 Lucky 时跳过 DDNS 一致，不阻断 ESA 创建）
          if (!cnameTask && esaApps.length > 0) {
            warnings.push('未找到 Lucky DDNS 任务（CNAME 类型），DDNS CNAME 差异无法比对');
          }
          if (!aaaaTask && esaApps.length > 0) {
            warnings.push('未找到 Lucky DDNS 任务（AAAA 类型），nas AAAA 差异无法比对');
          }
          const cnameRecords = await readDdnsTaskRecords(config, cnameTask, taskCache);
          const aaaaRecords = await readDdnsTaskRecords(config, aaaaTask, taskCache);

          for (const app of esaApps) {
            const domain = normalizeDomain(cdnDomainOf(app, config));
            if (!domain) {
              blockingErrors.push(`应用 ${app.name || app.id} 缺少外网域名`);
              continue;
            }
            const remark = `EdgeLink ${app.name || app.prefix || ''}`;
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
async function disableEsaDomain(config, domain, { retries = 4, delayMs = 1500, recordId = 0 } = {}) {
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

// 从所有 Lucky DDNS 任务中精确删除匹配记录（root+sub+type，复用 recordMatches）。
// targets: [{ sub, type }]；siteRoot 为站点根域（如 alanmaster.top）。
// 返回 { count, tasks }：count 为删除条数，tasks 为实际改写的任务 Key 列表。
async function deleteDdnsRecords(config, siteRoot, targets) {
  const removed = { count: 0, tasks: [] };
  const tasks = await getLuckyDdnsTasks(config);
  for (const t of tasks) {
    if (!t.TaskKey) continue;
    const { baseUrl, token } = await luckyLogin(config);
    const detail = await luckyRequest(baseUrl, token, 'GET', `/api/ddns/task/${t.TaskKey}`);
    const task = detail.task || detail.data;
    const before = (task.Records || []).length;
    task.Records = (task.Records || []).filter(
      (r) => !targets.some(({ sub, type }) => recordMatches(r, sub, siteRoot, type)),
    );
    if (task.Records.length < before) {
      await luckyRequest(baseUrl, token, 'PUT', `/api/ddns?key=${t.TaskKey}`, task);
      removed.count += before - task.Records.length;
      removed.tasks.push(t.TaskKey);
    }
  }
  return removed;
}

async function enableEsaDomain(config, domain, target, remark) {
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
    if (hasCustom && !managedCustom) {
      ddnsSkipped = true;
      ddnsWarning = '自定义域名不在根域下，跳过 DDNS CNAME，请手动配置';
      messages.push(ddnsWarning);
    } else {
      try {
        const ddnsResult = await addDdnsCnameRecord(config, subDomain, cnameTarget, siteRoot, remark || '');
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
    if (siteRoot && nasSub) {
      try {
        // nas AAAA 子域固定 "{prefix}.nas"，与 ESA 任务主域通过 cdn 任务的 cname 值共享 rootDomain，
        // 写入 IPv6 任务（aliyun alidns 同步），siteRoot 仍传 alanmaster.top 让 addDdnsRecord 内部
        // 把 DomainName 字段设为 "alanmaster.top"，SubDomainName 字段设为 "aiusage.nas"。
        const aaaaResult = await addDdnsAaaaRecord(config, `${nasSub}.nas`, siteRoot, remark || '');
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

module.exports = {
  applyLucky,
  deploy,
  deployBatch,
  planDeploy,
  computeLuckyDiff,
  stableStringify,
  disableEsaDomain,
  deleteDdnsRecords,
  enableEsaDomain,
};
