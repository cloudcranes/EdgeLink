// 后台巡检：状态查询与巡检配置更新（重启运行中的调度器使新间隔生效）
const scheduler = require('../lib/scheduler');
const { readConfig, writeConfig, mergeConfig } = require('../lib/config');
const { asyncHandler } = require('../utils/http');

const BOOLEAN_FIELDS = {
  enabled: '启用后台巡检',
  autoHeal: '自动自愈',
};

// 范围与 lib/config.js 的 scheduler 范围保持一致
const NUMBER_FIELDS = {
  healthIntervalSec: { min: 30, max: 3600, label: '健康巡检间隔' },
  auditIntervalSec: { min: 60, max: 86400, label: '一致性巡检间隔' },
  certIntervalSec: { min: 300, max: 604800, label: '证书巡检间隔' },
  autoHealCooldownSec: { min: 0, max: 86400, label: '自愈冷却秒数' },
  maxHealPerRun: { min: 0, max: 50, label: '每轮最多自愈条数' },
  // 0 表示关闭自动备份；其余允许 300~2592000
  backupIntervalSec: {
    min: 300,
    max: 2592000,
    label: '自动备份间隔',
    allowZero: true,
  },
};

function badRequest(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

function validatePatch(body) {
  const updates = {};
  for (const [key, label] of Object.entries(BOOLEAN_FIELDS)) {
    if (!Object.prototype.hasOwnProperty.call(body, key)) continue;
    if (typeof body[key] !== 'boolean') {
      throw badRequest(`${label}（${key}）必须是布尔值`);
    }
    updates[key] = body[key];
  }
  for (const [key, spec] of Object.entries(NUMBER_FIELDS)) {
    if (!Object.prototype.hasOwnProperty.call(body, key)) continue;
    const value = body[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw badRequest(`${spec.label}（${key}）必须是数字`);
    }
    if (spec.allowZero && value === 0) {
      updates[key] = 0;
      continue;
    }
    if (spec.allowZero && (value < spec.min || value > spec.max)) {
      throw badRequest(
        `${spec.label}（${key}）超出允许范围 ${spec.min}~${spec.max}（0 表示关闭）`,
      );
    }
    if (!spec.allowZero && (value < spec.min || value > spec.max)) {
      throw badRequest(`${spec.label}（${key}）超出允许范围 ${spec.min}~${spec.max}`);
    }
    updates[key] = value;
  }
  return updates;
}

function register(app) {
  app.get('/api/scheduler/state', (req, res) => {
    res.json({ ok: true, state: scheduler.getState() });
  });

  app.patch(
    '/api/scheduler/config',
    asyncHandler(async (req, res) => {
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const updates = validatePatch(body);
      const current = readConfig();
      const next = mergeConfig(current, { scheduler: updates });
      writeConfig(next);
      // 按最新配置应用调度器：先停掉旧定时器再 start()。
      // start() 内部会读取最新配置并遵循 EDGELINK_SCHEDULER=0：
      // enabled=false 时置 disabled=true/running=false；从禁用改为启用时也能真正启动。
      scheduler.stop();
      scheduler.start();
      res.json({ ok: true, scheduler: next.scheduler, state: scheduler.getState() });
    }),
  );
}

module.exports = { register };
