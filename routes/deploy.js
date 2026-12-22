// 部署预演与回滚路由：POST /api/deploy/plan（纯只读）、POST /api/deploy/rollback。
// 注意：现有 POST /api/deploy 在 routes/apps.js，本文件不重复注册同一路径。
const {
  readConfig,
  mergeCandidateConfig,
  sanitizeConfig,
  findPrivilegedConfigChanges,
} = require('../lib/config');
const {
  authHasScope,
  isTokenAppRestricted,
  assertTokenAppAccess,
  assertTokenAppsAllowed,
} = require('../middleware/scopes');
const { planDeploy, rollbackDeploySnapshot, resolveRollbackSnapshotFile } = require('../lib/deploy');
const { buildRestoredConfig } = require('../lib/backup');
const { loadSnapshot, PRE_DEPLOY_LABEL } = require('../lib/snapshots');
const { actorOf } = require('../lib/oplog');
const { pushServerLog } = require('../lib/logs');
const { asyncHandler } = require('../utils/http');

function forbidden(message) {
  const error = new Error(message);
  error.status = 403;
  return error;
}

function register(app) {
  app.post(
    '/api/deploy/plan',
    asyncHandler(async (req, res) => {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      // 受限令牌与 POST /api/deploy 同口径：必须显式 appIds 且全部命中授权范围，禁止全量预演
      if (isTokenAppRestricted(req)) {
        if (
          body.appIds === undefined ||
          body.appIds === null ||
          (Array.isArray(body.appIds) && body.appIds.length === 0)
        ) {
          throw forbidden('受限令牌须显式指定 appIds 且不得全量部署');
        }
        if (Array.isArray(body.appIds)) {
          for (const id of body.appIds) {
            if (typeof id === 'string') assertTokenAppAccess(req, id);
          }
        }
        if (body.appId !== undefined && body.appId !== null && String(body.appId) !== '') {
          assertTokenAppAccess(req, String(body.appId));
        }
      }
      // 与 POST /api/deploy 相同的合并口径（仅在内存中合并，不落盘），保证 planHash 可复核；
      // 非 admin 候选配置不得覆盖敏感连接/凭据字段，避免把已保存凭据发往候选地址（A1）
      const currentConfig = readConfig();
      const config = mergeCandidateConfig(currentConfig, body.config || body, {
        validatePanelToken: true,
        allowPrivileged: authHasScope(req, 'admin'),
      });
      // 受限 API Token 同样不得借预演候选配置改写授权范围外的应用
      assertTokenAppsAllowed(req, currentConfig.apps, config.apps);
      const options = {};
      if (body.appIds !== undefined) options.appIds = body.appIds;
      if (body.parts !== undefined) options.parts = body.parts;
      const plan = await planDeploy(config, options);
      res.json({ ok: true, plan });
    }),
  );

  // 手动一键回滚此次部署：恢复指定（缺省最近部署前自动快照）并重新同步 Lucky/ESA。
  // 作用域 ops；受限令牌（绑定应用范围）禁止整包回滚，避免越权修改范围外应用。
  app.post(
    '/api/deploy/rollback',
    asyncHandler(async (req, res) => {
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      if (isTokenAppRestricted(req)) {
        throw forbidden('受限令牌不得执行部署回滚（整包操作）');
      }
      // 缺省用最近一份“部署前自动备份”快照；无效文件名 400，无可用快照 404
      const snapshotFile = resolveRollbackSnapshotFile(body.snapshotFile);
      let data;
      try {
        data = loadSnapshot(snapshotFile);
      } catch (error) {
        const message = error && error.message ? error.message : String(error);
        const status = message.startsWith('快照不存在') ? 404 : 400;
        const mapped = new Error(
          message.startsWith('无效') || message.startsWith('快照不存在') || message === '快照内容无效'
            ? message
            : '快照内容无效',
        );
        mapped.status = status;
        throw mapped;
      }
      if (
        !data ||
        typeof data !== 'object' ||
        !data.config ||
        typeof data.config !== 'object' ||
        Array.isArray(data.config)
      ) {
        throw badRequest('快照内容无效');
      }
      // SEC-1：在加载快照后、任何写盘/远端调用前做特权配置变更校验。
      // 非 admin（如 ops 令牌）不得用任意快照回滚面板令牌表与口令（面板口令由 buildRestoredConfig 保留当前值）、
      // Lucky/ESA/网关/通知/审计/备份远端凭据，也不得恢复已删除应用或旧 prefix。
      // 同时限制非 admin 只能选择标签为「部署前自动备份」的快照，避免借手动快照绕过。
      let currentConfig = null;
      let restoredConfig = null;
      try {
        currentConfig = readConfig();
        restoredConfig = buildRestoredConfig(currentConfig, data.config);
      } catch {
        // 快照配置本身无法合并时交由 rollbackDeploySnapshot 统一返回失败（不会写盘）
        currentConfig = null;
        restoredConfig = null;
      }
      if (restoredConfig && !authHasScope(req, 'admin')) {
        if (data.label !== PRE_DEPLOY_LABEL) {
          throw forbidden('权限不足：非管理员仅允许回滚「部署前自动备份」快照');
        }
        const privileged = findPrivilegedConfigChanges(currentConfig, restoredConfig);
        if (privileged.length > 0) {
          throw forbidden(
            `权限不足：仅管理员可回滚包含特权配置变更的快照（${privileged.join('、')}）`,
          );
        }
      }
      const result = await rollbackDeploySnapshot(snapshotFile, {
        actor: actorOf(req),
        snapshotData: data,
        parts: ['lucky', 'esa'],
        notify: true,
        record: true,
        notifyTarget: 'manual',
        target: { mode: 'manual' },
      });
      for (const entry of result.logs || []) {
        try {
          pushServerLog(entry.step, entry.status, entry.detail);
        } catch {
          // 服务端日志失败不影响回滚响应
        }
      }
      if (!result.ok) {
        res.status(500).json({
          ok: false,
          error: result.error || '部署回滚失败',
          backup: result.backup || '',
          deployed: result.deployed || { items: [], status: 'failed', logs: [] },
          logs: result.logs || [],
          snapshotFile,
          // FE-1：即使重新同步失败，磁盘配置已恢复为快照内容，返回脱敏 config 供前端刷新状态
          config: sanitizeConfig(readConfig()),
        });
        return;
      }
      res.json({
        ok: true,
        backup: result.backup || '',
        deployed: result.deployed || { items: [], status: 'ok', logs: [] },
        logs: result.logs || [],
        snapshotFile,
        message: `已回滚到快照 ${snapshotFile} 并重新同步 Lucky/ESA`,
        // FE-1：返回脱敏 config，前端刷新 state.config 避免用旧状态覆盖已恢复配置
        config: sanitizeConfig(readConfig()),
      });
    }),
  );
}

function badRequest(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

module.exports = { register };
