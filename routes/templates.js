// 应用模板 / 预设与单应用导入导出路由：
// - GET    /api/apps/presets                  (read) 内置预设 + 自定义模板
// - POST   /api/apps/templates                (ops)  保存自定义模板
// - DELETE /api/apps/templates/:id            (ops)  删除自定义模板
// - GET    /api/apps/:id/export               (read) 单应用纯白名单导出
// - POST   /api/apps/import                   (ops)  导入单应用（可选 deploy 同步）
// 作用域登记见 middleware/scopes.js；以子 Router 挂载，不改变 server.js 顶层路由计数。
const express = require('express');
const crypto = require('crypto');
const { readConfig, writeConfig, sanitizeConfig } = require('../lib/config');
const {
  normalizeDomain,
  normalizeApp,
  cdnDomainOf,
  nasDomainOf,
  originHostOf,
  assertNoHostConflicts,
} = require('../lib/normalize');
const {
  BUILTIN_PRESETS,
  TEMPLATE_LIMIT,
  normalizeTemplate,
  sanitizeAppExport,
  parseAppImport,
} = require('../lib/templates');
const { deploy: deployFn } = require('../lib/deploy');
const { appendOperation, actorOf } = require('../lib/oplog');
const { pushServerLog } = require('../lib/logs');
const { asyncHandler } = require('../utils/http');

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

function appLabel(app) {
  return `「${(app && (app.name || app.prefix || app.id)) || '未命名'}」(${(app && app.prefix) || '无前缀'})`;
}

// 导入冲突校验：
// 1) prefix 不得与现有应用的 prefix / nasDomain / externalDomain 冲突；
// 2) 新应用的 customDomain / cdnDomainOf / nasDomainOf / originHostOf 不得与现有任何 host 冲突；
// 3) 复用 F11 assertNoHostConflicts（裸根域、泛域名、重复 customDomain 等校验）。
function assertImportConflicts(existing, newApp, config) {
  const existingApps = Array.isArray(existing) ? existing : [];
  const incomingPrefix = normalizeDomain(newApp.prefix);
  if (!incomingPrefix) {
    throw badRequest('导入应用缺少域名前缀');
  }

  // 现有应用的全部已知 host（含 legacy 字段与派生域名）
  const existingHostOwners = new Map();
  for (const other of existingApps) {
    if (!other) continue;
    const hosts = [
      other.prefix,
      other.nasDomain,
      other.externalDomain,
      other.originDomain,
      other.originHostHeader,
      other.customDomain,
      cdnDomainOf(other, config),
      nasDomainOf(other, config),
      originHostOf(other, config),
    ];
    for (const raw of hosts) {
      const host = normalizeDomain(raw);
      if (host && !existingHostOwners.has(host)) existingHostOwners.set(host, other);
    }
  }

  // 1) prefix 与现有 prefix / nasDomain / externalDomain 冲突
  const prefixOwners = new Map();
  for (const other of existingApps) {
    if (!other) continue;
    for (const raw of [other.prefix, other.nasDomain, nasDomainOf(other, config), other.externalDomain]) {
      const key = normalizeDomain(raw);
      if (key && !prefixOwners.has(key)) prefixOwners.set(key, other);
    }
  }
  if (prefixOwners.has(incomingPrefix)) {
    const owner = prefixOwners.get(incomingPrefix);
    throw badRequest(`域名前缀 ${incomingPrefix} 已存在，与现有应用${appLabel(owner)}冲突`);
  }

  // 2) 新应用 host 与现有任何 host 冲突
  const newHosts = [
    newApp.customDomain,
    cdnDomainOf(newApp, config),
    nasDomainOf(newApp, config),
    originHostOf(newApp, config),
  ]
    .map((host) => normalizeDomain(host))
    .filter(Boolean);
  for (const host of new Set(newHosts)) {
    if (existingHostOwners.has(host)) {
      const owner = existingHostOwners.get(host);
      throw badRequest(`域名冲突：${host} 已存在，与现有应用${appLabel(owner)}的域名冲突`);
    }
  }

  // 3) 复用 F11 自定义域名 host 冲突校验（裸根域/泛域名/重复 customDomain）
  assertNoHostConflicts([...existingApps, newApp], config);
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
        if (!newApp.prefix) {
          throw badRequest('导入应用缺少域名前缀');
        }
      } catch (error) {
        if (error && !Number.isInteger(error.status)) error.status = 400;
        recordFailed(error);
        throw error;
      }

      let config;
      try {
        config = readConfig();
        const existing = Array.isArray(config.apps) ? config.apps : [];
        assertImportConflicts(existing, newApp, config);
        config.apps = [...existing, newApp];
        writeConfig(config);
      } catch (error) {
        recordFailed(error);
        throw error;
      }

      // 可选同步：单应用 deploy（lucky + esa）；失败不抛 500，记入 logs 并返回 ok:true
      const logs = [];
      let deployStatus = '';
      if (deploy) {
        try {
          await deployFn(config, newApp.id, ['lucky', 'esa'], logs, { record: false, actor });
          deployStatus = logs.some((item) => item && item.status === 'error') ? 'partial' : 'ok';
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
      }
      res.json(payload);
    }),
  );

  app.use(router);
}

module.exports = { register, assertImportConflicts };
