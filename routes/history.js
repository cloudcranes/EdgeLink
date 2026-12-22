// 操作历史：查询 + NDJSON 导出（持久化数据来自 lib/oplog）
const { readOperations, exportOperations } = require('../lib/oplog');

function queryText(value) {
  if (Array.isArray(value)) return value.join(',');
  return value == null ? '' : String(value);
}

// 与服务端 readOperations 保持同一 limit 归一规则：默认 50，上限 500
function parseLimit(raw) {
  if (raw === undefined || raw === null || raw === '') return 50;
  const n = Number(raw);
  if (!Number.isFinite(n)) return 50;
  return Math.max(0, Math.min(500, Math.floor(n)));
}

// offset 严格校验：必须为非负整数，非法返回 400
function parseOffset(raw) {
  if (raw === undefined || raw === null || raw === '') return 0;
  const text = queryText(raw).trim();
  const invalid = () => {
    const error = new Error('offset 必须是非负整数');
    error.status = 400;
    return error;
  };
  if (!/^\d+$/.test(text)) throw invalid();
  const n = Number(text);
  if (!Number.isSafeInteger(n)) throw invalid();
  return n;
}

// since/until 严格校验：支持毫秒时间戳（数字字符串）或 ISO 时间；无法解析返回 400
function parseTimeQuery(raw, name) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const text = queryText(raw).trim();
  if (!text) return undefined;
  let ms;
  if (/^[+-]?\d+(?:\.\d+)?$/.test(text)) ms = Number(text);
  else ms = Date.parse(text);
  if (!Number.isFinite(ms)) {
    const error = new Error(`${name} 时间格式无效（需为毫秒时间戳或 ISO 时间）`);
    error.status = 400;
    throw error;
  }
  return ms;
}

function parseFilterParams(query) {
  const src = query && typeof query === 'object' ? query : {};
  const action = queryText(src.action).trim();
  const appId = queryText(src.appId).trim();
  const status = queryText(src.status).trim();
  const since = parseTimeQuery(src.since, 'since');
  const until = parseTimeQuery(src.until, 'until');
  const filters = {};
  if (action) filters.action = action;
  if (appId) filters.appId = appId;
  if (status) filters.status = status;
  if (since !== undefined) filters.since = since;
  if (until !== undefined) filters.until = until;
  return filters;
}

function exportTimestamp() {
  // YYYYMMDD-HHmmss（UTC，与文件名其余部分一致）
  return new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
}

function register(app) {
  app.get('/api/history', (req, res) => {
    const query = req.query || {};
    const limit = parseLimit(query.limit);
    const offset = parseOffset(query.offset);
    const filters = { limit, offset, ...parseFilterParams(query) };
    const operations = readOperations(filters);
    const total = typeof operations.total === 'number' ? operations.total : operations.length;
    const hasMore =
      typeof operations.hasMore === 'boolean' ? operations.hasMore : offset + operations.length < total;
    res.json({ ok: true, operations, count: operations.length, limit, offset, total, hasMore });
  });

  app.get('/api/history/export', (req, res) => {
    const filters = parseFilterParams(req.query || {});
    const filename = `edgelink-operations-${exportTimestamp()}.jsonl`;
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(exportOperations(filters));
  });
}

module.exports = { register };
