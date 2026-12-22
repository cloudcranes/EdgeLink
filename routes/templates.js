// 应用模板 / 预设与单应用导入导出路由：
// - GET    /api/apps/presets                  (read) 内置预设 + 自定义模板
// - POST   /api/apps/templates                (ops)  保存自定义模板
// - PUT    /api/apps/templates/:id            (ops)  更新自定义模板（内置预设只读）
// - DELETE /api/apps/templates/:id            (ops)  删除自定义模板
// - GET    /api/apps/:id/export               (read) 单应用纯白名单导出
// - POST   /api/apps/import                   (ops)  导入单应用（可选 deploy 同步）
// 作用域登记见 middleware/scopes.js；以子 Router 挂载，不改变 server.js 顶层路由计数。
const path = require('path');
const express = require('express');
const crypto = require('crypto');
const { readConfig, writeConfig, withConfigLock, sanitizeConfig } = require('../lib/config');
const {
  normalizeDomain,
  normalizeAppPrefix,
  normalizeApp,
  assertAppConflicts,
  assertCandidateHasDomain,
} = require('../lib/normalize');
const {
  BUILTIN_PRESETS,
  TEMPLATE_LIMIT,
  normalizeTemplate,
  sanitizeAppExport,
  parseAppImport,
} = require('../lib/templates');
const { deploy: deployFn, precheckEsaCertsForApps } = require('../lib/deploy');
const { saveSnapshot, PRE_DEPLOY_LABEL } = require('../lib/snapshots');
const { appendOperation, actorOf } = require('../lib/oplog');
const { pushServerLog } = require('../lib/logs');
const { asyncHandler } = require('../utils/http');
const { isTokenAppRestricted } = require('../middleware/scopes');

const WEB_AUTH_EXPORT_NOTE =
  '该应用开启了网页认证：目标面板需自备认证用户，导入后请在 Lucky 中重新配置认证用户';

function badRequest(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

function notFound(message) {
  const error = new Error(message);
  error.status = 404;
  return error;
}

function forbidden(message) {
  const error = new Error(message);
  error.status = 403;
  return error;
}

function conflict(message) {
  const error = new Error(message);
  error.status = 409;
  return error;
}

// CORE2-4：写入新应用前保存旧配置部署前快照；失败不阻断部署，仅返回 warning。
function savePreDeploySnapshot(config) {
  const info = { file: '', warning: '' };
  try {
    const snapPath = saveSnapshot(config, PRE_DEPLOY_LABEL);
    if (snapPath) info.file = path.basename(snapPath);
    else info.warning = '部署前快照保存失败（不影响本次部署，但失败时无法自动回滚）';
  } catch (error) {
    info.warning = `部署前快照保存失败：${
      error && error.message ? error.message : String(error)
    }（不影响本次部署，但失败时无法自动回滚）`;
  }
  return info;
}

// 预检一致性签名：新应用关键字段 + ESA 站点/根域；不含部署回写字段。
function importPrecheckContext(config, app) {
  return JSON.stringify({
    app: {
      id: app.id,
      name: app.name,
      prefix: app.prefix,
      target: app.target,
      customDomain: app.customDomain || '',
      externalDomain: app.externalDomain || '',
      originDomain: app.originDomain || '',
      originHostHeader: app.originHostHeader || '',
      luckyEnabled: app.luckyEnabled !== false,
      esaEnabled: app.esaEnabled !== false,
    },
    siteId: String(config?.esa?.siteId ?? ''),
    rootDomain: normalizeDomain(config?.esa?.rootDomain || ''),
  });
}

// 导入冲突校验：复用 lib/normalize 的共享域名来源/host/prefix 冲突集合
// （至少保留 prefix/customDomain/externalDomain/originDomain 之一；prefix 不得与现有
// prefix/nasDomain/cdnDomain/originHost 冲突；派生 host 不得与现有 host 冲突；
// 以及裸根域、泛域名、重复 customDomain 校验）。
function assertImportConflicts(existing, newApp, config) {
  assertCandidateHasDomain(newApp);
  if (newApp.prefix) {
    newApp.prefix = normalizeAppPrefix(newApp.prefix);
  }
  assertAppConflicts(existing, newApp, config);
}

function register(app) {
  const router = express.Router();

  // 预设列表：内置预设 + 配置中的自定义模板
  router.get(
    '/api/apps/presets',
    asyncHandler(async (req, res) => {
      const config = readConfig();
      const custom = Array.isArray(config.appTemplates) ? config.appTemplates : [];
      res.json({ ok: true, builtin: BUILTIN_PRESETS, custom });
    }),
  );

  // 保存自定义模板：始终由服务端生成新 id，忽略入参 id
  router.post(
    '/api/apps/templates',
    asyncHandler(async (req, res) => {
      const startedAt = Date.now();
      const actor = actorOf(req);
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const { id: _ignoredId, ...fields } = body;
      const template = normalizeTemplate(fields);
      const config = readConfig();
      const existing = Array.isArray(config.appTemplates) ? config.appTemplates : [];
      if (existing.length >= TEMPLATE_LIMIT) {
        throw badRequest(`自定义模板数量已达上限（${TEMPLATE_LIMIT}）`);
      }
      config.appTemplates = [...existing, template];
      writeConfig(config);
      pushServerLog('应用模板', 'ok', `已保存模板「${template.name}」`);
      appendOperation({
        action: 'template_save',
        target: template.id,
        status: 'ok',
        durationMs: Date.now() - startedAt,
        summary: `保存应用模板「${template.name}」`,
        steps: [],
        actor,
      });
      res.json({ ok: true, template, templates: config.appTemplates });
    }),
  );

  // 更新自定义模板：仅允许自定义模板（内置预设只读）；id 以路径为准，忽略 body id；
  // 复用 normalizeTemplate 白名单校验（含 customDomain/pathPrefix），保留未传字段。
  router.put(
    '/api/apps/templates/:id',
    asyncHandler(async (req, res) => {
      const startedAt = Date.now();
      const actor = actorOf(req);
      const templateId = String(req.params.id || '');
      if (templateId.startsWith('builtin:')) {
        throw badRequest('内置预设为只读，不可编辑或删除');
      }
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const config = readConfig();
      const list = Array.isArray(config.appTemplates) ? config.appTemplates : [];
      const idx = list.findIndex((item) => item && String(item.id) === templateId);
      if (idx < 0) {
        throw notFound(`找不到模板: ${templateId}`);
      }
      const existing = list[idx];
      const { id: _ignoredId, ...fields } = body;
      const template = normalizeTemplate({ ...existing, ...fields, id: templateId });
      const nextList = [...list];
      nextList[idx] = template;
      config.appTemplates = nextList.slice(0, TEMPLATE_LIMIT);
      writeConfig(config);
      pushServerLog('应用模板', 'ok', `已更新模板「${template.name}」`);
      appendOperation({
        action: 'template_update',
        target: templateId,
        status: 'ok',
        durationMs: Date.now() - startedAt,
        summary: `更新应用模板「${template.name}」`,
        steps: [],
        actor,
      });
      res.json({ ok: true, template, templates: config.appTemplates });
    }),
  );

  // 删除自定义模板
  router.delete(
    '/api/apps/templates/:id',
    asyncHandler(async (req, res) => {
      const startedAt = Date.now();
      const actor = actorOf(req);
      const templateId = String(req.params.id || '');
      const config = readConfig();
      const list = Array.isArray(config.appTemplates) ? config.appTemplates : [];
      const idx = list.findIndex((item) => item && String(item.id) === templateId);
      if (idx < 0) {
        throw notFound(`找不到模板: ${templateId}`);
      }
      const [removed] = list.splice(idx, 1);
      config.appTemplates = list;
      writeConfig(config);
      pushServerLog('应用模板', 'ok', `已删除模板「${(removed && removed.name) || templateId}」`);
      appendOperation({
        action: 'template_delete',
        target: templateId,
        status: 'ok',
        durationMs: Date.now() - startedAt,
        summary: `删除应用模板「${(removed && removed.name) || templateId}」`,
        steps: [],
        actor,
      });
      res.json({ ok: true, templates: config.appTemplates });
    }),
  );

  // 单应用导出：纯白名单对象；webAuth=true 时顶层附带 note 提示（不进入 export 对象）
  router.get(
    '/api/apps/:id/export',
    asyncHandler(async (req, res) => {
      const config = readConfig();
      const appId = String(req.params.id || '');
      const found = (config.apps || []).find((item) => item.id === appId);
      if (!found) {
        throw notFound(`找不到应用: ${appId}`);
      }
      const payload = { ok: true, export: sanitizeAppExport(found) };
      if (found.webAuth === true) {
        payload.note = WEB_AUTH_EXPORT_NOTE;
      }
      res.json(payload);
    }),
  );

  // 单应用导入：不覆盖已有应用；生成新 id；冲突校验；可选 deploy 同步（失败不抛 500）
  router.post(
    '/api/apps/import',
    asyncHandler(async (req, res) => {
      const startedAt = Date.now();
      const actor = actorOf(req);
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      // 受限 API Token（appIds 非空）禁止导入新应用：新应用 id 由服务端随机生成，不可能命中授权范围
      if (isTokenAppRestricted(req)) {
        throw forbidden('权限不足：受限 API Token 不得导入应用（新应用不在应用授权范围内）');
      }
      const deploy = body.deploy === true;
      const input = Object.prototype.hasOwnProperty.call(body, 'app') ? { app: body.app } : body;
      const recordFailed = (error) => {
        appendOperation({
          action: 'app_import',
          target: '',
          status: 'failed',
          durationMs: Date.now() - startedAt,
          summary: error && error.message ? error.message : String(error),
          steps: [],
          actor,
        });
      };

      let parsed;
      try {
        parsed = parseAppImport(input);
      } catch (error) {
        recordFailed(error);
        throw error;
      }

      let newApp;
      try {
        // 强制生成新 id：忽略任何入参 id（parse 已过滤 schema/id，这里再次剔除）
        const { id: _ignoredId, schema: _ignoredSchema, ...rawFields } = parsed.raw || {};
        newApp = normalizeApp({
          ...rawFields,
          id: crypto.randomBytes(6).toString('hex'),
        });
        // 与 PATCH / 配置保存 / 配置导入共用域名来源校验：至少保留一个域名来源字段
        assertCandidateHasDomain(newApp);
        if (newApp.prefix) {
          newApp.prefix = normalizeAppPrefix(newApp.prefix);
        }
      } catch (error) {
        if (error && !Number.isInteger(error.status)) error.status = 400;
        recordFailed(error);
        throw error;
      }

      let config;
      let preDeploySnapshot = { file: '', warning: '' };
      let prechecked = false;
      let precheckCtx = '';
      try {
        config = readConfig();
        const existing = Array.isArray(config.apps) ? config.apps : [];
        assertImportConflicts(existing, newApp, config);
        // B6：deploy 同步且新应用启用 ESA 时，写盘前先做证书覆盖/过期预检，失败 400 不落盘不部署
        // 预检网络 await 在配置写锁外执行；返回后进入 withConfigLock 重读最新配置、重跑冲突校验再追加。
        prechecked = deploy && newApp.esaEnabled !== false;
        if (prechecked) {
          precheckCtx = importPrecheckContext(config, newApp);
          let certErrors;
          try {
            certErrors = await precheckEsaCertsForApps(config, [newApp]);
          } catch (error) {
            throw badRequest(
              `ESA 证书预检失败：${error && error.message ? error.message : String(error)}`,
            );
          }
          if (certErrors.length > 0) {
            throw badRequest(certErrors.join('；'));
          }
        }
        // SEC-3/INTEG-2/META-2 + CORE2-4：锁内基于最新配置重跑冲突校验（冲突 400 不写盘），
        // 追加新应用并写盘；deploy:true 时在追加前保存旧配置部署前快照。
        config = await withConfigLock(() => {
          const latest = readConfig();
          const latestExisting = Array.isArray(latest.apps) ? latest.apps : [];
          assertImportConflicts(latestExisting, { ...newApp }, latest);
          if (prechecked && importPrecheckContext(latest, newApp) !== precheckCtx) {
            throw conflict('导入配置已被并发修改，请重新提交');
          }
          if (deploy) preDeploySnapshot = savePreDeploySnapshot(latest);
          latest.apps = [...latestExisting, newApp];
          writeConfig(latest);
          return latest;
        });
      } catch (error) {
        recordFailed(error);
        throw error;
      }

      // 可选同步：单应用 deploy（lucky + esa）；失败不抛 500，记入 logs 并返回 ok:true
      const logs = [];
      let deployStatus = '';
      let deployResult = null;
      if (deploy) {
        try {
          deployResult = await deployFn(config, newApp.id, ['lucky', 'esa'], logs, {
            record: false,
            actor,
            skipSnapshot: true,
            snapshotFile: preDeploySnapshot.file,
            snapshotWarning: preDeploySnapshot.warning,
          });
          const hasErrorLog = logs.some((item) => item && item.status === 'error');
          if (deployResult && deployResult.rolledBack === true) deployStatus = 'failed';
          else if (deployResult && deployResult.status === 'failed') deployStatus = 'failed';
          else if (deployResult && deployResult.status === 'partial') deployStatus = 'partial';
          else if (hasErrorLog) deployStatus = 'partial';
          else deployStatus = 'ok';
        } catch (error) {
          logs.push({
            step: '部署',
            status: 'error',
            detail: error && error.message ? error.message : String(error),
          });
          deployStatus = 'failed';
        }
        for (const item of logs) {
          pushServerLog(item.step, item.status, item.detail);
        }
      }

      const latest = readConfig();
      const savedApp = (latest.apps || []).find((item) => item.id === newApp.id) || newApp;
      const deployText =
        deployStatus === 'ok'
          ? '并已同步'
          : deployStatus === 'partial'
            ? '（同步部分失败，请查看日志）'
            : deployStatus === 'failed'
              ? '（同步失败，请查看日志）'
              : '';
      const summary =
        `导入应用 ${newApp.prefix}（${newApp.name}）` + (deploy ? `并尝试同步（${deployStatus}）` : '');
      appendOperation({
        action: 'app_import',
        target: { appId: newApp.id, prefix: newApp.prefix, name: newApp.name },
        status:
          deployStatus === 'failed' ? 'failed' : deployStatus === 'partial' ? 'partial' : 'ok',
        durationMs: Date.now() - startedAt,
        summary,
        steps: logs,
        actor,
      });
      pushServerLog('导入应用', 'ok', `已导入应用 ${newApp.prefix}（${newApp.name}）`);

      const payload = {
        ok: true,
        app: savedApp,
        warnings: parsed.warnings,
        config: sanitizeConfig(latest),
        message:
          `应用 ${newApp.prefix} 已导入` +
          deployText +
          (parsed.warnings.length > 0 ? `（忽略 ${parsed.warnings.length} 个未知字段）` : ''),
      };
      if (deploy) {
        payload.logs = logs;
        payload.status = deployStatus;
        const snapshotName =
          (deployResult && (deployResult.snapshotFile || deployResult.snapshot)) ||
          preDeploySnapshot.file ||
          '';
        if (snapshotName) payload.snapshotFile = snapshotName;
        const warning = (deployResult && deployResult.warning) || preDeploySnapshot.warning || '';
        if (warning) payload.warning = warning;
        if (deployResult && deployResult.rolledBack !== undefined) {
          payload.rolledBack = deployResult.rolledBack;
        }
        if (deployResult && deployResult.rollback) payload.rollback = deployResult.rollback;
      }
      res.json(payload);
    }),
  );

  app.use(router);
}

module.exports = { register, assertImportConflicts };
