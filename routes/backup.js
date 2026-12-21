// 数据卷整体备份 / 恢复路由：
// - GET  /api/backup/export?encrypt=1（可选 X-Backup-Passphrase）导出 bundle / 加密信封；
// - POST /api/backup/import（dryRun 预演 / confirm 落盘 / 可选 redeploy 重新同步 Lucky+ESA）。
// 全部 admin 作用域；路由以子 Router 挂载，不改变 server.js 既有顶层路由计数。
const express = require('express');
const {
  PASSPHRASE_HEADER,
  badRequest,
  timestampCompact,
  collectBackupData,
  buildBundle,
  encryptBundle,
  prepareImport,
  summarizeBundle,
  restoreBundle,
} = require('../lib/backup');
const { sanitizeConfig } = require('../lib/config');
const { appendOperation, actorOf } = require('../lib/oplog');
const { deployBatch, planDeploy } = require('../lib/deploy');
const { pushServerLog } = require('../lib/logs');
const { asyncHandler } = require('../utils/http');

function register(app) {
  const router = express.Router();

  // 导出：返回 application/json 附件；encrypt=1 时必须带 X-Backup-Passphrase。
  router.get(
    '/api/backup/export',
    asyncHandler(async (req, res) => {
      const startedAt = Date.now();
      const actor = actorOf(req);
      const encrypt = req.query.encrypt === '1' || req.query.encrypt === 'true';
      const passphrase = req.get(PASSPHRASE_HEADER) || '';
      try {
        if (encrypt && !passphrase) {
          throw badRequest(`加密导出需要口令（请求头 ${PASSPHRASE_HEADER}）`);
        }
        const data = collectBackupData();
        const bundle = buildBundle(data);
        const output = encrypt ? encryptBundle(bundle, passphrase) : bundle;
        const filename = `edgelink-backup-${timestampCompact()}${encrypt ? '.enc' : ''}.json`;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.status(200).send(JSON.stringify(output, null, 2));
        appendOperation({
          action: 'backup_export',
          target: '',
          status: 'ok',
          durationMs: Date.now() - startedAt,
          summary: encrypt ? `导出加密备份 ${filename}` : `导出备份 ${filename}`,
          steps: [],
          actor,
        });
      } catch (error) {
        appendOperation({
          action: 'backup_export',
          target: '',
          status: 'failed',
          durationMs: Date.now() - startedAt,
          summary: `导出备份失败：${error && error.message ? error.message : String(error)}`,
          steps: [],
          actor,
        });
        throw error;
      }
    }),
  );

  // 导入：dryRun 只读预演；confirm===true / ?confirm=1 才落盘；redeploy===true / ?redeploy=1 恢复后重同步。
  router.post(
    '/api/backup/import',
    asyncHandler(async (req, res) => {
      const startedAt = Date.now();
      const actor = actorOf(req);
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const flag = (name) => req.query[name] === '1' || req.query[name] === 'true';
      const dryRun = flag('dryRun') || body.dryRun === true;
      const confirm = flag('confirm') || body.confirm === true;
      const redeploy = flag('redeploy') || body.redeploy === true;
      const headerPassphrase = req.get(PASSPHRASE_HEADER) || '';

      // 解析 / 解密 / 校验错误（含缺口令、错口令、schemaVersion、白名单、大小上限）直接 400，
      // 不写盘、不记 backup_import oplog，且错误信息绝不包含口令。
      const prepared = prepareImport(body, headerPassphrase);
      const { bundle, encrypted } = prepared;

      if (dryRun) {
        const summary = summarizeBundle(bundle, { encrypted });
        res.json({ ok: true, dryRun: true, summary });
        return;
      }
      if (!confirm) {
        throw badRequest('需要确认后才能导入：请传 confirm:true 或 ?confirm=1');
      }

      let result;
      try {
        result = restoreBundle(bundle);
      } catch (error) {
        appendOperation({
          action: 'backup_import',
          target: '',
          status: 'failed',
          durationMs: Date.now() - startedAt,
          summary: `导入备份失败：${error && error.message ? error.message : String(error)}`,
          steps: [],
          actor,
        });
        throw error;
      }

      const restoredBase = {
        config: result.restored.config,
        snapshots: result.restored.snapshots,
        healthHistory: result.restored.healthHistory,
        operations: result.restored.operations,
        redeployed: false,
      };

      if (!redeploy) {
        appendOperation({
          action: 'backup_import',
          target: '',
          status: 'ok',
          durationMs: Date.now() - startedAt,
          summary: `导入备份（恢复前备份 ${result.backup}）：配置、${result.restored.snapshots} 个快照、健康历史、${result.restored.operations} 个操作历史文件`,
          steps: [],
          actor,
        });
        res.json({
          ok: true,
          backup: result.backup,
          restored: restoredBase,
          config: sanitizeConfig(result.config),
          requiresSync: true,
          message: `已导入备份（恢复前备份为 ${result.backup}）；Lucky/ESA 远端状态不会自动回退，请按需重新同步`,
        });
        return;
      }

      // redeploy：恢复本地数据后执行只读预演 + 批量同步（lucky+esa）；失败返回 500 并说明恢复已完成。
      const logs = [];
      const failRedeploy = (errorMsg, steps) => {
        for (const entry of steps) pushServerLog(entry.step, entry.status, entry.detail);
        appendOperation({
          action: 'backup_import',
          target: '',
          status: 'failed',
          durationMs: Date.now() - startedAt,
          summary: `导入备份（恢复前备份 ${result.backup}）后重新同步失败：${errorMsg}`,
          steps,
          actor,
        });
        res.status(500).json({
          ok: false,
          error: errorMsg,
          backup: result.backup,
          requiresSync: true,
          restored: restoredBase,
          logs: steps,
          config: sanitizeConfig(result.config),
          message: `已恢复本地数据（恢复前备份为 ${result.backup}），但重新同步到 Lucky/ESA 失败：${errorMsg}`,
        });
      };

      try {
        const plan = await planDeploy(result.config, { parts: ['lucky', 'esa'] });
        if (plan.blockingErrors.length > 0) {
          logs.push({ step: '重新同步预演', status: 'error', detail: plan.blockingErrors.join('；') });
          failRedeploy(plan.blockingErrors.join('；'), logs);
          return;
        }
        const batch = await deployBatch(
          result.config,
          result.config.apps.map((app) => app.id),
          ['lucky', 'esa'],
          logs,
          { actor, snapshot: false, record: false },
        );
        for (const entry of batch.logs) pushServerLog(entry.step, entry.status, entry.detail);
        if (batch.status === 'failed') {
          const failed = batch.items.filter((item) => item.status === 'failed');
          const errorMsg = `重新同步失败：${failed.map((item) => `${item.appId}: ${item.error}`).join('；')}`;
          failRedeploy(errorMsg, batch.logs);
          return;
        }
        appendOperation({
          action: 'backup_import',
          target: '',
          status: batch.status === 'ok' ? 'ok' : 'partial',
          durationMs: Date.now() - startedAt,
          summary: `导入备份（恢复前备份 ${result.backup}）并重新同步（${batch.items.length} 个应用）`,
          steps: batch.logs,
          actor,
        });
        res.json({
          ok: true,
          backup: result.backup,
          restored: {
            ...restoredBase,
            redeployed: true,
            deployed: { logs: batch.logs, items: batch.items },
          },
          config: sanitizeConfig(result.config),
          requiresSync: true,
          message: `已导入备份（恢复前备份为 ${result.backup}）并重新同步到 Lucky/ESA`,
        });
      } catch (error) {
        const errorMsg = error && error.message ? error.message : String(error);
        if (!logs.some((entry) => entry && entry.status === 'error')) {
          logs.push({ step: '重新同步', status: 'error', detail: errorMsg });
        }
        failRedeploy(errorMsg, logs);
      }
    }),
  );

  app.use(router);
}

module.exports = { register };
