// 部署快照：列表 + 恢复（可选 redeploy 恢复后全量重新同步到 Lucky/ESA）
const path = require('path');
const { listSnapshots, loadSnapshot, saveSnapshot } = require('../lib/snapshots');
const { readConfig, defaultConfig, mergeConfig, writeConfig, sanitizeConfig } = require('../lib/config');
const { clearLiveCheckState } = require('../lib/health');
const { appendOperation, actorOf } = require('../lib/oplog');
const { deployBatch, planDeploy } = require('../lib/deploy');
const { pushServerLog } = require('../lib/logs');

function register(app) {
  // 部署快照：列表
  app.get('/api/snapshots', (req, res) => {
    res.json({ ok: true, snapshots: listSnapshots() });
  });

  // 部署快照：恢复
  // 未带 redeploy 时行为与旧版完全一致；redeploy === true 时恢复本地配置后执行全量 plan/apply（lucky+esa）。
  app.post('/api/snapshots/restore', async (req, res) => {
    const file = String(req.body?.file || '');
    if (!file || !file.startsWith('snapshot-') || !file.endsWith('.json') || file.includes('..')) {
      throw new Error('无效的快照文件');
    }
    const redeploy = req.body?.redeploy === true;
    const startedAt = Date.now();
    const actor = actorOf(req);
    const data = loadSnapshot(file);
    const current = readConfig();
    let backupName = '';
    let restoredConfig;
    try {
      // 恢复前自动备份当前配置为快照；备份失败返回空则忽略，不阻断恢复
      const backupFile = saveSnapshot(current, '恢复前自动备份');
      restoredConfig = mergeConfig(defaultConfig(), data.config || {});
      // backend-9：恢复不得回滚面板访问口令与分权 API Token，始终保留当前凭据
      restoredConfig.panel = {
        ...restoredConfig.panel,
        token: current.panel?.token || '',
        tokens: Array.isArray(current.panel?.tokens) ? current.panel.tokens : [],
      };
      writeConfig(restoredConfig);
      // 停止旧配置的后台连通性轮询，避免恢复后继续探测/覆盖新状态
      clearLiveCheckState();
      backupName = backupFile ? path.basename(backupFile) : '';
    } catch (error) {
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
      throw error;
    }

    if (!redeploy) {
      appendOperation({
        action: 'snapshot_restore',
        target: '',
        status: 'ok',
        durationMs: Date.now() - startedAt,
        summary: `恢复快照 ${file}${backupName ? `（当前配置已备份为 ${backupName}）` : ''}`,
        steps: [],
        snapshotFile: file,
        actor,
      });
      res.json({
        ok: true,
        config: sanitizeConfig(restoredConfig),
        requiresSync: true,
        backup: backupName,
        message:
          '已恢复快照 ' +
          file +
          (backupName ? `（当前配置已备份为 ${backupName}）` : '') +
          '；回滚只恢复本地配置，Lucky/ESA 远端状态不会自动回退，请重新部署以同步',
      });
      return;
    }

    // redeploy === true：对恢复后的配置执行全量 plan/apply（lucky+esa）
    const logs = [];
    const failRedeploy = (errorMsg, steps) => {
      for (const entry of steps) pushServerLog(entry.step, entry.status, entry.detail);
      appendOperation({
        action: 'snapshot_restore',
        target: '',
        status: 'failed',
        durationMs: Date.now() - startedAt,
        summary: `恢复快照 ${file}${backupName ? `（当前配置已备份为 ${backupName}）` : ''}后重新同步失败：${errorMsg}`,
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
      });
    };
    try {
      // 先只读预演，阻断错误（配置不自洽 / 远端不可达）时不落半截状态
      const plan = await planDeploy(restoredConfig, { parts: ['lucky', 'esa'] });
      if (plan.blockingErrors.length > 0) {
        logs.push({ step: '重新同步预演', status: 'error', detail: plan.blockingErrors.join('；') });
        failRedeploy(plan.blockingErrors.join('；'), logs);
        return;
      }
      const result = await deployBatch(
        restoredConfig,
        restoredConfig.apps.map((app) => app.id),
        ['lucky', 'esa'],
        logs,
        {
          actor,
          snapshot: false,
          record: false,
        },
      );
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
        summary: `恢复快照 ${file}${backupName ? `（当前配置已备份为 ${backupName}）` : ''}并重新同步（${
          result.items.length
        } 个应用）`,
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
        message:
          '已恢复快照 ' +
          file +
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
