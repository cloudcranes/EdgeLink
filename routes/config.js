// 面板配置：读 / 存 / 导出 / 导入
const {
  readConfig,
  writeConfig,
  mergeConfig,
  sanitizeConfig,
  defaultConfig,
  assertStrongPanelToken,
  findPrivilegedConfigChanges,
} = require('../lib/config');
const { MASK } = require('../lib/constants');
const { assertNoHostConflicts } = require('../lib/normalize');
const { pushServerLog } = require('../lib/logs');
const { appendOperation, actorOf } = require('../lib/oplog');
const { authHasScope } = require('../middleware/scopes');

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
      // 条件 admin：ops 可保存普通设置与新增应用，但不得借整包保存改面板口令 / Token 表 / 删应用 / 改 prefix
      if (!authHasScope(req, 'admin')) {
        const privileged = findPrivilegedConfigChanges(current, config);
        if (privileged.length > 0) {
          const error = new Error('权限不足：仅管理员可修改面板访问口令、API Token、删除应用或修改应用 prefix');
          error.status = 403;
          throw error;
        }
      }
      assertNoHostConflicts(config.apps, config);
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
  app.post('/api/config/import', (req, res) => {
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
      config = mergeConfig(defaultConfig(), incoming);
      // 面板访问口令与分权 API Token 始终保持当前设置，避免导入旧配置回滚/复活凭据
      config.panel = {
        ...config.panel,
        token: current.panel?.token || '',
        tokens: Array.isArray(current.panel?.tokens) ? current.panel.tokens : [],
      };
      assertNoHostConflicts(config.apps, config);
      writeConfig(config);
    } catch (error) {
      appendOperation({
        action: 'config_import',
        target: '',
        status: 'failed',
        durationMs: Date.now() - startedAt,
        summary: error && error.message ? error.message : String(error),
        steps: [],
        actor,
      });
      throw error;
    }
    // 只记录动作与结果，绝不写任何配置值/凭据
    appendOperation({
      action: 'config_import',
      target: '',
      status: 'ok',
      durationMs: Date.now() - startedAt,
      summary: '导入配置',
      steps: [],
      actor,
    });
    res.json({
      ok: true,
      config: sanitizeConfig(config),
      message: '配置已导入（面板访问口令保持当前设置）',
    });
  });
}

module.exports = { register };
