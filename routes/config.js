// 面板配置：读 / 存 / 导出 / 导入
const path = require('path');
const {
  readConfig,
  writeConfig,
  mergeConfig,
  sanitizeConfig,
  defaultConfig,
  assertStrongPanelToken,
  assertRootDomainNotCleared,
  findPrivilegedConfigChanges,
} = require('../lib/config');
const { MASK } = require('../lib/constants');
const { assertNoHostConflicts, assertChangedAppsHaveDomainSource } = require('../lib/normalize');
const { saveSnapshot } = require('../lib/snapshots');
const { diffConfig } = require('../lib/config-diff');
const { pushServerLog } = require('../lib/logs');
const { appendOperation, actorOf } = require('../lib/oplog');
const { authHasScope, assertTokenAppsAllowed } = require('../middleware/scopes');

// 导入配置的合并（dryRun 与正式导入共用同一套逻辑，避免两条路径行为分叉）
// 校验顺序（token 范围 → 根域/host → 域名来源）在 import 路由内与保存路由保持一致，
// 以便未授权改动优先返回 403。
function buildImportedConfig(current, incoming) {
  const config = mergeConfig(defaultConfig(), incoming);
  // 面板访问口令与分权 API Token 始终保持当前设置，避免导入旧配置回滚/复活凭据
  config.panel = {
    ...config.panel,
    token: current.panel?.token || '',
    tokens: Array.isArray(current.panel?.tokens) ? current.panel.tokens : [],
  };
  return config;
}

function register(app) {
  app.get('/api/config', (req, res) => {
    res.json({ ok: true, config: sanitizeConfig(readConfig()) });
  });

  app.post('/api/config', (req, res) => {
    const incoming = req.body?.config || req.body || {};
    // security-6：显式保存新口令时校验强度（空串/掩码跳过，不阻断旧配置读取）
    if (incoming?.panel?.token) {
      assertStrongPanelToken(incoming.panel.token);
    }
    const startedAt = Date.now();
    const actor = actorOf(req);
    const current = readConfig();
    let config;
    try {
      config = mergeConfig(current, incoming);
      // 受限 API Token（appIds 非空）不得借整包保存新增/删除/修改未授权应用（admin 受限令牌同样受限）
      assertTokenAppsAllowed(req, current.apps, config.apps);
      // 条件 admin：ops 可保存普通设置与新增应用，但不得借整包保存改面板口令 / Token 表 / 删应用 / 改 prefix
      if (!authHasScope(req, 'admin')) {
        const privileged = findPrivilegedConfigChanges(current, config);
        if (privileged.length > 0) {
          const error = new Error(
            '权限不足：仅管理员可修改敏感配置（面板访问口令、API Token、Lucky/ESA 凭据与连接、网关、通知等）、删除应用或修改应用 prefix',
          );
          error.status = 403;
          throw error;
        }
      }
      // 根域不可清空：须在 ops 权限校验之后执行（ops 清空必须返回 403 而非 400）
      assertRootDomainNotCleared(config);
      assertNoHostConflicts(config.apps, config);
      // VA-2：对新增或相对当前配置修改过的应用校验域名来源；未改动的旧异常应用保持兼容
      assertChangedAppsHaveDomainSource(current.apps, config.apps);
      writeConfig(config);
    } catch (error) {
      appendOperation({
        action: 'config_save',
        target: '',
        status: 'failed',
        durationMs: Date.now() - startedAt,
        summary: error && error.message ? error.message : String(error),
        steps: [],
        actor,
      });
      throw error;
    }
    pushServerLog('保存配置', 'ok', '配置已保存');
    // 只记录动作与结果，绝不写任何配置值/凭据
    appendOperation({
      action: 'config_save',
      target: '',
      status: 'ok',
      durationMs: Date.now() - startedAt,
      summary: '保存配置',
      steps: [],
      actor,
    });
    res.json({ ok: true, config: sanitizeConfig(config) });
  });

  // 配置导出：完整配置（含凭据，便于换机/备份迁移）
  app.get('/api/config/export', (req, res) => {
    res.setHeader('Content-Disposition', 'attachment; filename="edgelink-config.json"');
    res.setHeader('Content-Type', 'application/json');
    res.send(JSON.stringify(readConfig(), null, 2));
  });

  // 配置导入：整体覆盖保存（面板访问口令始终保持当前设置，仅 /api/panel/token 可更换）
  // dryRun:true 时仅执行与正式导入完全相同的校验/合并并返回脱敏差异，不写盘、不备份、不记 oplog。
  app.post('/api/config/import', (req, res) => {
    const dryRun = req.body?.dryRun === true;
    const incoming = req.body?.config || req.body;
    if (!incoming || typeof incoming !== 'object') {
      throw new Error('导入内容无效');
    }
    // security-5：掩码口令无法还原真实口令，直接拒绝，避免导入后口令被清空或回滚
    if (incoming.panel && typeof incoming.panel === 'object' && incoming.panel.token === MASK) {
      throw new Error(
        `导入配置包含掩码口令（${MASK}），无法恢复真实口令；请使用完整导出文件，或从导入 JSON 中移除 panel.token 字段后重试`,
      );
    }
    assertStrongPanelToken(incoming.panel?.token);
    const current = readConfig();
    const startedAt = Date.now();
    const actor = actorOf(req);
    let config;
    try {
      config = buildImportedConfig(current, incoming);
      // VA-3：受限 API Token（appIds 非空）不得借配置导入（含 dryRun）新增/删除/修改未授权应用，
      // 与 POST 保存及 /api/apps/import 规则一致；admin 受限令牌同样受限，须先于根域/host/域名来源
      // 校验、dryRun 返回与写盘/备份。
      assertTokenAppsAllowed(req, current.apps, config.apps);
      // 根域不可清空 + 自定义域名 host 冲突：与保存路由一致位于令牌范围校验之后
      assertRootDomainNotCleared(config);
      assertNoHostConflicts(config.apps, config);
      // W3-A / VA-2：域名来源校验位于令牌范围与根域/host 校验之后，dryRun 与正式导入共用；
      // 仅对新增或相对当前配置修改过的应用校验，未改动的旧异常应用保持兼容。
      assertChangedAppsHaveDomainSource(current.apps, config.apps);
      if (dryRun) {
        // 仅返回脱敏差异；无任何磁盘/日志/备份副作用
        res.json({ ok: true, dryRun: true, diff: diffConfig(current, config) });
        return;
      }
      // 正式导入：写盘前先自动备份当前配置为快照；备份失败不阻断导入，但需记录警告与 backupError
      let backupName = '';
      let backupError = '';
      let backupFile = null;
      try {
        backupFile = saveSnapshot(current, '导入前自动备份');
      } catch (backupErr) {
        backupError = backupErr && backupErr.message ? backupErr.message : String(backupErr);
      }
      if (backupFile) {
        backupName = path.basename(backupFile);
      } else {
        if (!backupError) backupError = '快照保存失败';
        console.warn(`导入前自动备份失败: ${backupError}`);
        pushServerLog('导入配置', 'warn', `自动备份失败：${backupError}，已继续导入`);
      }
      writeConfig(config);
      // 只记录动作与结果，绝不写任何配置值/凭据
      appendOperation({
        action: 'config_import',
        target: '',
        status: 'ok',
        durationMs: Date.now() - startedAt,
        summary: backupName
          ? `导入配置（当前配置已自动备份为 ${backupName}）`
          : `导入配置（自动备份失败：${backupError}）`,
        steps: [],
        actor,
      });
      res.json({
        ok: true,
        config: sanitizeConfig(config),
        backup: backupName,
        ...(backupError ? { backupError } : {}),
        message: '配置已导入（面板访问口令保持当前设置）',
      });
    } catch (error) {
      if (!dryRun) {
        appendOperation({
          action: 'config_import',
          target: '',
          status: 'failed',
          durationMs: Date.now() - startedAt,
          summary: error && error.message ? error.message : String(error),
          steps: [],
          actor,
        });
      }
      throw error;
    }
  });
}

module.exports = { register };
