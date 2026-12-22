// 审计外送测试与鉴权失败记录查询路由：
// - POST /api/audit/test（ops）：按已保存配置（admin 可附带候选配置）立即投递一条测试审计事件，绕过 enabled 开关；
// - GET  /api/audit/failures（read）：查询最近鉴权失败记录（白名单字段，最新在前，limit 默认 50、上限 200）。
// 路由以子 Router 挂载，不改变 server.js 既有顶层路由计数。
const express = require('express');
const { readConfig, mergeConfig } = require('../lib/config');
const { pushServerLog } = require('../lib/logs');
const { actorFromRequest, readAuthFailures, resolveAuditSink, sendAuditEvent } = require('../lib/audit');
const { requestHasScope } = require('../middleware/scopes');
const { asyncHandler } = require('../utils/http');

function normalizeLimit(raw) {
  if (raw === undefined || raw === null || raw === '') return 50;
  const n = Number(raw);
  if (!Number.isFinite(n)) return 50;
  return Math.max(0, Math.min(200, Math.floor(n)));
}

function register(app) {
  const router = express.Router();

  router.get('/api/audit/failures', (req, res) => {
    const limit = normalizeLimit(req.query ? req.query.limit : undefined);
    const failures = readAuthFailures({ limit });
    const total = typeof failures.total === 'number' ? failures.total : failures.length;
    res.json({ ok: true, failures, total });
  });

  router.post(
    '/api/audit/test',
    asyncHandler(async (req, res) => {
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      let saved;
      try {
        saved = readConfig();
      } catch (error) {
        res.status(400).json({ ok: false, error: (error && error.message) || '读取配置失败' });
        return;
      }
      let effectiveConfig = saved;
      // 仅 admin（或未启用鉴权上下文）可使用未保存候选配置；ops 一律忽略候选，防借测试接口外发已保存凭据
      const requestAuth = req && req.auth;
      const isAdmin = !requestAuth || requestHasScope(req, 'admin');
      let candidate = null;
      if (Object.prototype.hasOwnProperty.call(body, 'config')) candidate = body.config;
      else if (Object.prototype.hasOwnProperty.call(body, 'audit')) candidate = { audit: body.audit };
      else if (Object.prototype.hasOwnProperty.call(body, 'sink')) candidate = { audit: body };
      // admin 也可直接提交审计区块本身（{ enabled, allowPrivateTargets, sink }）
      if (
        candidate &&
        typeof candidate === 'object' &&
        !Array.isArray(candidate) &&
        !Object.prototype.hasOwnProperty.call(candidate, 'audit') &&
        (Object.prototype.hasOwnProperty.call(candidate, 'sink') ||
          Object.prototype.hasOwnProperty.call(candidate, 'allowPrivateTargets') ||
          Object.prototype.hasOwnProperty.call(candidate, 'enabled'))
      ) {
        candidate = { audit: candidate };
      }
      if (candidate && typeof candidate === 'object' && isAdmin) {
        try {
          effectiveConfig = mergeConfig(saved, candidate);
        } catch (error) {
          const status =
            error && Number.isInteger(error.status) && error.status >= 400 && error.status < 600
              ? error.status
              : 400;
          res.status(status).json({ ok: false, error: (error && error.message) || '审计配置无效' });
          return;
        }
      }
      const auditCfg =
        effectiveConfig && effectiveConfig.audit && typeof effectiveConfig.audit === 'object'
          ? effectiveConfig.audit
          : {};
      const sinkInfo = resolveAuditSink(auditCfg);
      if (!sinkInfo.configured) {
        const isSyslog =
          auditCfg.sink && typeof auditCfg.sink === 'object' && auditCfg.sink.type === 'syslog';
        const message = isSyslog
          ? '尚未配置审计外送目标：Syslog 主机或端口无效'
          : '尚未配置审计外送目标：Webhook URL 不能为空';
        res.status(400).json({ ok: false, error: message });
        return;
      }

      const event = {
        time: new Date().toISOString(),
        level: 'info',
        action: 'audit_test',
        status: 'ok',
        actor: actorFromRequest(req),
        summary: '测试审计外送事件',
      };
      let result;
      try {
        result = await sendAuditEvent(event, effectiveConfig);
      } catch (error) {
        result = { ok: false, error: (error && error.message) || '发送失败' };
      }
      const item = {
        sink: result.sink || sinkInfo.type,
        ok: result.ok === true,
        attempts: Number.isInteger(result.attempts) ? result.attempts : 0,
      };
      if (result.error) item.error = result.error;
      if (result.status !== undefined) item.status = result.status;
      if (result.ok === true) {
        try {
          pushServerLog('审计外送', 'ok', '审计外送测试成功');
        } catch {
          // 日志失败不影响响应
        }
        res.json({
          ok: true,
          message: '测试审计外送成功',
          sink: item.sink,
          results: [item],
        });
        return;
      }
      const errorText = result.error || '发送失败';
      try {
        pushServerLog('审计外送', 'warn', `审计外送测试失败：${errorText}`);
      } catch {
        // 日志失败不影响响应
      }
      res.status(502).json({
        ok: false,
        error: `审计外送测试失败：${errorText}`,
        sink: item.sink,
        results: [item],
      });
    }),
  );

  app.use(router);
}

module.exports = { register };
