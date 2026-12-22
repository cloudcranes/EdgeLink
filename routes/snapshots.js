// 部署快照：列表 + 差异预览 + 恢复（整包/选择性，可选 dryRun 与 redeploy）
const path = require('path');
const { listSnapshots, loadSnapshot, saveSnapshot } = require('../lib/snapshots');
const {
  readConfig,
  defaultConfig,
  mergeConfig,
  writeConfig,
  sanitizeConfig,
  assertRootDomainNotCleared,
  assertUniqueAppIds,
} = require('../lib/config');
const { diffConfig } = require('../lib/config-diff');
const { assertNoHostConflicts } = require('../lib/normalize');
const { clearLiveCheckState } = require('../lib/health');
const { appendOperation, actorOf } = require('../lib/oplog');
const { deployBatch, planDeploy } = require('../lib/deploy');
const { pushServerLog } = require('../lib/logs');
const { isTokenAppRestricted, assertTokenAppAccess } = require('../middleware/scopes');

function isValidSnapshotName(file) {
  const safeName = String(file || '');
  return !!safeName && safeName.startsWith('snapshot-') && safeName.endsWith('.json') && !safeName.includes('..');
}

function badRequestError(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

function forbiddenError(message) {
  const error = new Error(message);
  error.status = 403;
  return error;
}

function hasDiff(diff) {
  const summary = diff && diff.summary ? diff.summary : {};
  return (
    (Number(summary.added) || 0) +
      (Number(summary.removed) || 0) +
      (Number(summary.changed) || 0) +
      (Number(summary.settings) || 0) >
    0
  );
}

function diffSummary(diff) {
  return { ...diff.summary, requiresSync: hasDiff(diff) };
}

// 预览差异：文件名非法返回 400，不存在返回 404（复用 lib/snapshots 的校验规则）
function loadSnapshotForDiff(file) {
  if (!isValidSnapshotName(file)) throw badRequestError('无效的快照文件');
  try {
    return loadSnapshot(file);
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    if (/^快照不存在/.test(message)) error.status = 404;
    else if (/无效的快照文件/.test(message)) error.status = 400;
    throw error;
  }
}

// 解析可选 appIds：缺省/非数组 → null（整包恢复）；数组必须为非空字符串数组、去重、且元素存在于当前或快照配置
function parseSelectedAppIds(rawAppIds, current, snapshotConfig) {
  if (!Array.isArray(rawAppIds)) return null;
  if (rawAppIds.length === 0) throw badRequestError('appIds 必须是非空字符串数组');
  const ids = [];
  for (const item of rawAppIds) {
    if (typeof item !== 'string') throw badRequestError('appIds 必须是非空字符串数组');
    const id = item.trim();
    if (!id) throw badRequestError('appIds 必须是非空字符串数组');
    if (!ids.includes(id)) ids.push(id);
  }
  const known = new Set();
  for (const app of Array.isArray(current.apps) ? current.apps : []) {
    if (app && app.id != null) known.add(String(app.id));
  }
  for (const app of Array.isArray(snapshotConfig.apps) ? snapshotConfig.apps : []) {
    if (app && app.id != null) known.add(String(app.id));
  }
  const missing = ids.filter((id) => !known.has(id));
  if (missing.length > 0) throw badRequestError(`找不到应用: ${missing.join('、')}`);
  return ids;
}

// 整包恢复目标：快照配置 + 保留当前口令与 Token 表 + 校验根域/host 冲突
function buildFullRestoreConfig(snapshotConfig, current) {
  const target = snapshotConfig;
  assertRootDomainNotCleared(target);
  target.panel = {
    ...target.panel,
    token: current.panel?.token || '',
    tokens: Array.isArray(current.panel?.tokens) ? current.panel.tokens : [],
  };
  assertNoHostConflicts(target.apps, target);
  return target;
}

// 选择性恢复目标：以当前配置为基底；所选应用快照存在则覆盖、快照缺失则删除，其余应用与全局设置不变
function buildSelectiveRestoreConfig(snapshotConfig, current, selectedIds) {
  const selected = new Set(selectedIds);
  const snapshotById = new Map();
  for (const app of Array.isArray(snapshotConfig.apps) ? snapshotConfig.apps : []) {
    if (!app || app.id == null) continue;
    const id = String(app.id);
    if (!snapshotById.has(id)) snapshotById.set(id, app);
  }
  const currentApps = Array.isArray(current.apps) ? current.apps : [];
  const currentIds = new Set();
  const nextApps = [];
  for (const app of currentApps) {
    if (!app || app.id == null) {
      nextApps.push(JSON.parse(JSON.stringify(app)));
      continue;
    }
    const id = String(app.id);
    currentIds.add(id);
    if (!selected.has(id)) {
      nextApps.push(JSON.parse(JSON.stringify(app)));
      continue;
    }
    if (snapshotById.has(id)) {
      nextApps.push(JSON.parse(JSON.stringify(snapshotById.get(id))));
    }
    // 快照中不存在 → 从当前配置删除该应用
  }
  for (const app of Array.isArray(snapshotConfig.apps) ? snapshotConfig.apps : []) {
    if (!app || app.id == null) continue;
    const id = String(app.id);
    if (selected.has(id) && !currentIds.has(id)) {
      nextApps.push(JSON.parse(JSON.stringify(app)));
      currentIds.add(id);
    }
  }
  const target = JSON.parse(JSON.stringify(current));
  target.apps = nextApps;
  assertUniqueAppIds(target.apps);
  assertRootDomainNotCleared(target);
  assertNoHostConflicts(target.apps, target);
  return target;
}

function register(app) {
  // 部署快照：列表
  app.get('/api/snapshots', (req, res) => {
    res.json({ ok: true, snapshots: listSnapshots() });
  });

  // 部署快照：字段级差异预览（只读，凭据全部脱敏）
  app.get('/api/snapshots/:file/diff', (req, res) => {
    const file = String(req.params.file || '');
    const data = loadSnapshotForDiff(file);
    const current = readConfig();
    const target = mergeConfig(defaultConfig(), (data && data.config) || {});
    // 与恢复保持一致：面板访问口令与分权 Token 始终以当前配置为准（快照可能含历史遗留凭据）
    target.panel = {
      ...target.panel,
      token: current.panel?.token || '',
      tokens: Array.isArray(current.panel?.tokens) ? current.panel.tokens : [],
    };
    const diff = diffConfig(current, target);
    res.json({
      ok: true,
      file,
      label: (data && data.label) || '部署前快照',
      time: (data && data.time) || '',
      diff,
      summary: diffSummary(diff),
    });
  });

  // 部署快照：恢复
  // 未带 redeploy 时行为与旧版一致；redeploy === true 时恢复本地配置后执行全量 plan/apply（lucky+esa）。
  // 可选 appIds 为选择性恢复（只动所选应用）；dryRun 仅校验并返回 diff/summary，无任何副作用。
  app.post('/api/snapshots/restore', async (req, res) => {
    const file = String(req.body?.file || '');
    if (!file || !file.startsWith('snapshot-') || !file.endsWith('.json') || file.includes('..')) {
      throw new Error('无效的快照文件');
    }
    if (isTokenAppRestricted(req)) {
      // 受限令牌：禁止整包恢复，必须显式 appIds 且所有所选应用在授权范围内
      const rawAppIds = req.body?.appIds;
      if (!Array.isArray(rawAppIds) || rawAppIds.length === 0) {
        throw forbiddenError('受限令牌须显式指定 appIds 且不得全量恢复');
      }
      for (const item of rawAppIds) {
        if (typeof item === 'string' && item.trim()) {
          assertTokenAppAccess(req, item.trim());
        }
      }
    }
    const redeploy = req.body?.redeploy === true;
    const dryRun = req.body?.dryRun === true;
    const startedAt = Date.now();
    const actor = actorOf(req);
    const data = loadSnapshot(file);
    const current = readConfig();
    const appendFailed = (error) => {
      appendOperation({
        action: 'snapshot_restore',
        target: '',
        status: 'failed',
        durationMs: Date.now() - startedAt,
        summary: error && error.message ? error.message : String(error),
        steps: [],
        snapshotFile: file,
        actor,
      });
    };

    let snapshotConfig;
    try {
      snapshotConfig = mergeConfig(defaultConfig(), data.config || {});
    } catch (error) {
      if (!dryRun) appendFailed(error);
      throw error;
    }

    // 非法 appIds 严格返回 400（不写盘、不备份、不记 oplog、不清探测状态）
    const selectedAppIds = parseSelectedAppIds(req.body?.appIds, current, snapshotConfig);

    let restoredConfig;
    let diff;
    try {
      restoredConfig = selectedAppIds
        ? buildSelectiveRestoreConfig(snapshotConfig, current, selectedAppIds)
        : buildFullRestoreConfig(snapshotConfig, current);
      diff = diffConfig(current, restoredConfig);
    } catch (error) {
      if (!dryRun) appendFailed(error);
      throw error;
    }
    const summary = diffSummary(diff);

    if (dryRun) {
      res.json({ ok: true, dryRun: true, diff, summary, requiresSync: summary.requiresSync });
      return;
    }

    let backupName = '';
    let backupFile = null;
    try {
      // 恢复前自动备份当前配置为快照；备份失败返回空则忽略，不阻断恢复
      backupFile = saveSnapshot(current, '恢复前自动备份');
      backupName = backupFile ? path.basename(backupFile) : '';
      writeConfig(restoredConfig);
      // 停止旧配置的后台连通性轮询，避免恢复后继续探测/覆盖新状态
      clearLiveCheckState();
    } catch (error) {
      appendFailed(error);
      throw error;
    }

    const selectedSuffix = selectedAppIds ? `（选择性恢复 ${selectedAppIds.length} 个应用）` : '';
    const restoreLabel = selectedAppIds
      ? `选择性恢复 ${selectedAppIds.length} 个应用：快照 ${file}`
      : `恢复快照 ${file}`;
    const backupSuffix = backupName ? `（当前配置已备份为 ${backupName}）` : '';
    const responseMeta = {
      diff,
      summary,
      ...(selectedAppIds ? { appIds: selectedAppIds } : {}),
    };

    if (!redeploy) {
      appendOperation({
        action: 'snapshot_restore',
        target: '',
        status: 'ok',
        durationMs: Date.now() - startedAt,
        summary: `${restoreLabel}${backupSuffix}`,
        steps: [],
        snapshotFile: file,
        actor,
      });
      res.json({
        ok: true,
        config: sanitizeConfig(restoredConfig),
        requiresSync: true,
        backup: backupName,
        ...responseMeta,
        message:
          '已恢复快照 ' +
          file +
          selectedSuffix +
          (backupName ? `（当前配置已备份为 ${backupName}）` : '') +
          '；回滚只恢复本地配置，Lucky/ESA 远端状态不会自动回退，请重新部署以同步',
      });
      return;
    }

    // redeploy === true：整包按全量范围、选择性仅对所选且恢复后仍存在的应用执行 plan/apply（lucky+esa）
    const logs = [];
    const deployIds = selectedAppIds
      ? selectedAppIds.filter((id) => restoredConfig.apps.some((app) => app.id === id))
      : restoredConfig.apps.map((app) => app.id);
    const failRedeploy = (errorMsg, steps) => {
      for (const entry of steps) pushServerLog(entry.step, entry.status, entry.detail);
      appendOperation({
        action: 'snapshot_restore',
        target: '',
        status: 'failed',
        durationMs: Date.now() - startedAt,
        summary: `${restoreLabel}${backupSuffix}后重新同步失败：${errorMsg}`,
        steps,
        snapshotFile: file,
        actor,
      });
      res.status(500).json({
        ok: false,
        error: errorMsg,
        backup: backupName,
        requiresSync: true,
        logs: steps,
        config: sanitizeConfig(restoredConfig),
        ...responseMeta,
      });
    };
    try {
      let result;
      if (selectedAppIds && deployIds.length === 0) {
        // 所选应用在快照中均不存在（纯删除），无需触达 Lucky/ESA 远端
        result = {
          status: 'ok',
          logs: [{ step: '重新同步', status: 'ok', detail: '所选应用均为删除操作，无需远端同步' }],
          items: [],
        };
      } else {
        // 先只读预演，阻断错误（配置不自洽 / 远端不可达）时不落半截状态
        const planOptions = selectedAppIds
          ? { parts: ['lucky', 'esa'], appIds: deployIds }
          : { parts: ['lucky', 'esa'] };
        const plan = await planDeploy(restoredConfig, planOptions);
        if (plan.blockingErrors.length > 0) {
          logs.push({ step: '重新同步预演', status: 'error', detail: plan.blockingErrors.join('；') });
          failRedeploy(plan.blockingErrors.join('；'), logs);
          return;
        }
        result = await deployBatch(
          restoredConfig,
          deployIds,
          ['lucky', 'esa'],
          logs,
          {
            actor,
            snapshot: false,
            record: false,
          },
        );
      }
      for (const entry of result.logs) pushServerLog(entry.step, entry.status, entry.detail);
      if (result.status === 'failed') {
        const failed = result.items.filter((item) => item.status === 'failed');
        const errorMsg = `重新同步失败：${failed.map((item) => `${item.appId}: ${item.error}`).join('；')}`;
        failRedeploy(errorMsg, result.logs);
        return;
      }
      appendOperation({
        action: 'snapshot_restore',
        target: '',
        status: result.status === 'ok' ? 'ok' : 'partial',
        durationMs: Date.now() - startedAt,
        summary: `${restoreLabel}${backupSuffix}并重新同步（${result.items.length} 个应用）`,
        steps: result.logs,
        snapshotFile: file,
        actor,
      });
      res.json({
        ok: true,
        config: sanitizeConfig(restoredConfig),
        requiresSync: true,
        backup: backupName,
        redeploy: true,
        deployed: { logs: result.logs, items: result.items },
        ...responseMeta,
        message:
          '已恢复快照 ' +
          file +
          selectedSuffix +
          (backupName ? `（当前配置已备份为 ${backupName}）` : '') +
          '；已重新同步到 Lucky/ESA',
      });
    } catch (error) {
      const errorMsg = error && error.message ? error.message : String(error);
      if (!logs.some((entry) => entry && entry.status === 'error')) {
        logs.push({ step: '重新同步', status: 'error', detail: errorMsg });
      }
      failRedeploy(errorMsg, logs);
    }
  });
}

module.exports = { register };
