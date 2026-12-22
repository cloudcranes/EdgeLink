// 性能图：单应用一行折线（6 app 颜色不同透明度区分）
// 主题色全部走 CSS 变量，6 条折线用 var(--accent) 不同透明度叠加（异常=红）。
// G7：样本坐标映射 / 悬停与点按 tooltip / 首尾时间刻度 / 失败标记与图例 / 可用率模式 / CSV 导出。
import { escapeHtml, refreshIcons } from './ui.js';

const SPARK_W = 240;
const SPARK_H = 28;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
// 命中圆预算：小序列保留逐点透明圆（兼容旧交互/读屏），大序列改由容器按最近样本计算，避免 DOM 节点爆炸
const MAX_HIT_CIRCLES = 120;

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function toFiniteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function parseOkValue(value) {
  if (value === true || value === 'true' || value === 1 || value === '1') return true;
  if (value === false || value === 'false' || value === 0 || value === '0') return false;
  return undefined;
}

function toDate(ts) {
  if (ts instanceof Date) return ts;
  if (typeof ts === 'string' && ts.trim() === '') return null;
  const num = typeof ts === 'number' ? ts : Number(ts);
  if (Number.isFinite(num)) return new Date(num);
  const parsed = new Date(ts);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

// 本地时间：YYYY-MM-DD HH:mm:ss（tooltip 与 title 使用）
export function formatLocalDateTime(ts) {
  const date = toDate(ts);
  if (!date || Number.isNaN(date.getTime())) return '—';
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

// 时间轴刻度：1h 内显示 HH:mm；24h/7d 显示 MM-DD HH:mm
export function formatPerfTick(ts, rangeMs) {
  const date = toDate(ts);
  if (!date || Number.isNaN(date.getTime())) return '—';
  const longRange = Number(rangeMs) >= DAY_MS;
  if (longRange) {
    return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  }
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

// 统一样本分类（红点、可用率、tooltip、命中点 aria-label、CSV 全部共用）：
// 1) 显式 ok（经 parseOkValue 解析的 true/false）优先：ok=false 即失败；
// 2) ok 缺失或无法解析时回退状态码：与后端 probeUrl 口径一致，status > 0 且 < 500（2xx/3xx/4xx 可达）
//    视为正常；>=500、0 或其他无效状态视为失败。
export function classifySample(p) {
  if (!p || typeof p !== 'object') return { ok: false, failed: true };
  const parsedOk = parseOkValue(p.ok);
  if (parsedOk !== undefined) return { ok: parsedOk, failed: !parsedOk };
  const statusNum = toFiniteNumber(p.status);
  const ok = statusNum !== null && statusNum > 0 && statusNum < 500;
  return { ok, failed: !ok };
}

// 样本是否失败（图表标红口径）：与 classifySample 完全一致
export function isFailedSample(p) {
  if (!p || typeof p !== 'object') return false;
  return classifySample(p).failed;
}

// 可用率 ok 口径：与 classifySample 完全一致
export function isOkSample(p) {
  if (!p || typeof p !== 'object') return false;
  return classifySample(p).ok;
}

export function computeUptime(points) {
  const list = Array.isArray(points) ? points.filter((p) => p && typeof p === 'object') : [];
  if (list.length === 0) return null;
  const okCount = list.filter((p) => isOkSample(p)).length;
  return Math.round((okCount / list.length) * 10000) / 10000;
}

export function formatUptime(uptime) {
  if (uptime === null || uptime === undefined) return '—';
  const num = Number(uptime);
  if (!Number.isFinite(num)) return '—';
  return `${(num * 100).toFixed(1)}%`;
}

function sampleFailed(sample) {
  const s = sample && typeof sample === 'object' ? sample : {};
  return classifySample(s).failed;
}

// 纯文本 tooltip（多行）；渲染到 DOM 时再逐行 escapeHtml
export function formatSampleTooltip(sample) {
  const s = sample && typeof sample === 'object' ? sample : {};
  const timeText = formatLocalDateTime(s.t);
  const latNum = toFiniteNumber(s.latency);
  const latencyText = latNum !== null ? `${latNum}ms` : '—';
  const statusText =
    s.status === null || s.status === undefined || s.status === '' ? '' : String(s.status);
  const failed = sampleFailed(s);
  let statusLine = '状态：正常';
  if (failed && statusText) statusLine = `状态：${statusText}（失败）`;
  else if (failed) statusLine = '状态：失败（无响应）';
  else if (statusText) statusLine = `状态：${statusText}（正常）`;
  return [`时间：${timeText}`, `延迟：${latencyText}`, statusLine].join('\n');
}

export function renderSampleTooltipHtml(sample) {
  const lines = formatSampleTooltip(sample).split('\n');
  return lines
    .map((line, idx) => {
      const cls = idx === 0 ? ' perf-tooltip-time' : idx === 2 ? ' perf-tooltip-status' : '';
      return `<span class="perf-tooltip-line${cls}">${escapeHtml(line)}</span>`;
    })
    .join('');
}

// 样本坐标映射（供 buildSparkline 与测试使用）
export function sampleCoords(points, w = SPARK_W, h = SPARK_H) {
  const list = Array.isArray(points) ? points : [];
  if (list.length === 0) return [];
  const lats = list.map((p) => (p && finiteNumber(p.latency) ? p.latency : 0));
  const maxV = Math.max(...lats, 1);
  const stepX = list.length > 1 ? w / (list.length - 1) : 0;
  return list.map((p, i) => {
    const verdict = classifySample(p);
    const failed = verdict.failed;
    const okFlag = verdict.ok;
    const tNum = toFiniteNumber(p && p.t);
    const statusRaw = p && p.status;
    const statusVal =
      statusRaw === null || statusRaw === undefined || statusRaw === ''
        ? null
        : toFiniteNumber(statusRaw) !== null
          ? toFiniteNumber(statusRaw)
          : String(statusRaw);
    const latencyVal = p && finiteNumber(p.latency) ? p.latency : null;
    return {
      x: list.length === 1 ? w / 2 : i * stepX,
      y: h - ((lats[i] - 0) / (maxV - 0)) * h,
      failed,
      ok: okFlag,
      t: tNum,
      latency: latencyVal,
      status: statusVal,
    };
  });
}

function findSampleHit(target) {
  if (!target) return null;
  if (typeof target.closest === 'function') {
    const hit = target.closest('.perf-sample-hit');
    if (hit) return hit;
  }
  if (target.classList && typeof target.classList.contains === 'function' && target.classList.contains('perf-sample-hit')) {
    return target;
  }
  return null;
}

function sampleFromHit(hit) {
  const data = hit && hit.dataset ? hit.dataset : {};
  const attr = (name) => (hit && typeof hit.getAttribute === 'function' ? hit.getAttribute(name) : null);
  const pick = (prop, attrName) => {
    if (data[prop] !== undefined && data[prop] !== null) return data[prop];
    return attr(attrName);
  };
  return {
    t: pick('t', 'data-t'),
    latency: pick('latency', 'data-latency'),
    status: pick('status', 'data-status'),
    ok: pick('ok', 'data-ok'),
    failed: pick('failed', 'data-failed'),
  };
}

function getTooltipEl(container) {
  if (typeof document !== 'undefined' && typeof document.getElementById === 'function') {
    const byId = document.getElementById('perf-tooltip');
    if (byId) return byId;
  }
  if (container && typeof container.querySelector === 'function') {
    return container.querySelector('.perf-tooltip');
  }
  return null;
}

export function showPerfTooltip(container, sample, opts = {}) {
  const tip = getTooltipEl(container);
  if (!tip) return null;
  tip.innerHTML = renderSampleTooltipHtml(sample);
  tip.hidden = false;
  if (tip.classList && typeof tip.classList.add === 'function') tip.classList.add('visible');
  if (opts && opts.position === true) {
    let left;
    let top;
    const target = opts.target;
    if (target && typeof target.getBoundingClientRect === 'function') {
      const rect = target.getBoundingClientRect();
      if (rect && Number.isFinite(rect.left) && Number.isFinite(rect.top)) {
        left = rect.left + (Number.isFinite(rect.width) ? rect.width / 2 : 0);
        top = rect.top;
      }
    }
    if (left === undefined && opts.event) {
      const ev = opts.event;
      if (Number.isFinite(ev.clientX) && Number.isFinite(ev.clientY)) {
        left = ev.clientX;
        top = ev.clientY;
      }
    }
    if (left !== undefined && tip.style) {
      // 依据视口钳制，避免贴近右/下边缘时溢出不可见
      const viewportW = typeof window !== 'undefined' && Number.isFinite(window.innerWidth) ? window.innerWidth : 0;
      const viewportH = typeof window !== 'undefined' && Number.isFinite(window.innerHeight) ? window.innerHeight : 0;
      const tipW = Number(tip.offsetWidth) || 0;
      const tipH = Number(tip.offsetHeight) || 0;
      let clampedLeft = left;
      let clampedTop = Math.max(8, (Number.isFinite(top) ? top : 0) - 8);
      if (viewportW > 0 && tipW > 0) {
        clampedLeft = Math.min(Math.max(8, clampedLeft - tipW / 2), viewportW - tipW - 8);
      }
      if (viewportH > 0 && tipH > 0 && clampedTop + tipH > viewportH - 8) {
        clampedTop = Math.max(8, viewportH - tipH - 8);
      }
      tip.style.position = 'fixed';
      tip.style.left = `${Math.round(clampedLeft)}px`;
      tip.style.top = `${Math.round(clampedTop)}px`;
    }
  }
  return tip;
}

export function hidePerfTooltip(container) {
  const tip = getTooltipEl(container);
  if (!tip) return null;
  tip.hidden = true;
  if (tip.classList && typeof tip.classList.remove === 'function') tip.classList.remove('visible');
  return tip;
}

function nearestSampleForEvent(container, target, clientX) {
  if (!target || typeof target.closest !== 'function') return null;
  const row = target.closest('.perf-line-row');
  if (!row) return null;
  const rows = container.__edgelinkPerfRows;
  const appId = row.dataset ? row.dataset.appId : row.getAttribute('data-app-id');
  const points = rows && appId ? rows[appId] : null;
  if (!Array.isArray(points) || points.length === 0) return null;
  const wrap =
    (typeof target.closest === 'function' ? target.closest('.perf-line-svg-wrap') : null) ||
    (typeof row.querySelector === 'function' ? row.querySelector('.perf-line-svg-wrap') : null);
  let ratio = 0.5;
  if (wrap && typeof wrap.getBoundingClientRect === 'function' && Number.isFinite(clientX)) {
    const rect = wrap.getBoundingClientRect();
    if (rect && Number.isFinite(rect.left) && Number.isFinite(rect.width) && rect.width > 0) {
      ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    }
  }
  const idx = points.length === 1 ? 0 : Math.round(ratio * (points.length - 1));
  return { sample: points[idx], target: wrap || row, index: idx };
}

function bindPerfChartInteractions(container) {
  if (!container || typeof container.addEventListener !== 'function') return;
  if (container.__edgelinkPerfBound === true) return;
  container.__edgelinkPerfBound = true;
  const isPinned = () => container.__edgelinkPerfPinned === true;
  const setPinned = (value) => {
    container.__edgelinkPerfPinned = value === true;
  };
  container.addEventListener('mouseover', (event) => {
    const hit = findSampleHit(event && event.target);
    if (!hit) return;
    const sample = sampleFromHit(hit);
    showPerfTooltip(container, sample, { target: hit, event, position: true });
  });
  // 大序列：无逐点命中圆，按鼠标横坐标映射最近样本
  container.addEventListener('mousemove', (event) => {
    const target = event && event.target;
    if (findSampleHit(target)) return;
    const found = nearestSampleForEvent(container, target, event && event.clientX);
    if (!found) return;
    showPerfTooltip(container, found.sample, { target: found.target, event, position: true });
  });
  container.addEventListener('mouseout', (event) => {
    if (isPinned()) return;
    const related = event && event.relatedTarget;
    if (related && findSampleHit(related)) return;
    if (related && typeof related.closest === 'function' && related.closest('.perf-line-row')) return;
    hidePerfTooltip(container);
  });
  // 移动端点按：点击样本显示并固定；点击非样本区域关闭
  container.addEventListener('click', (event) => {
    const target = event && event.target;
    const hit = findSampleHit(target);
    if (!hit) {
      const found = nearestSampleForEvent(container, target, event && event.clientX);
      if (found) {
        showPerfTooltip(container, found.sample, { target: found.target, event, position: true });
        setPinned(true);
      } else {
        setPinned(false);
        hidePerfTooltip(container);
      }
      return;
    }
    const sample = sampleFromHit(hit);
    showPerfTooltip(container, sample, { target: hit, event, position: true });
    setPinned(true);
  });
}

/* 折线（sparkline）：返回 SVG 字符串 */
// 成功路径保持原 polyline 渲染；失败样本以红色圆点标记，连续失败段额外叠加红色折线段。
// 每个样本额外覆盖透明命中圆，供悬停/点按 tooltip 使用；opts.mode==='uptime' 时折线切换为可用率高低。
export function buildSparkline(points, opts = {}) {
  const w = opts.width || SPARK_W;
  const h = opts.height || SPARK_H;
  const list = Array.isArray(points) ? points : [];
  if (list.length === 0) {
    return `<svg class="perf-line-svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" preserveAspectRatio="none" aria-hidden="true"></svg>`;
  }
  const mode = opts.mode === 'uptime' ? 'uptime' : 'latency';
  const coords = sampleCoords(list, w, h);
  if (mode === 'uptime') {
    for (const c of coords) c.y = c.ok ? 3 : h - 3;
  }
  const toPoints = (items) => items.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
  const pts = toPoints(coords);
  const dotAttrs = opts.className ? `class="${escapeHtml(opts.className)}"` : '';
  // 连续失败段（≥2 个相邻失败样本）叠加红色折线
  const failSegments = [];
  let run = [];
  for (const c of coords) {
    if (c.failed) {
      run.push(c);
    } else if (run.length > 0) {
      if (run.length >= 2) failSegments.push(run);
      run = [];
    }
  }
  if (run.length >= 2) failSegments.push(run);
  const failLines = failSegments
    .map(
      (seg) =>
        `<polyline class="perf-line-fail" fill="none" stroke="var(--danger)" stroke-width="1.6" stroke-linejoin="round" points="${toPoints(seg)}"/>`,
    )
    .join('');
  // 每个失败样本画红色圆点（r=2 便于小尺寸下可见）
  const failDots = coords
    .filter((c) => c.failed)
    .map(
      (c) =>
        `<circle class="perf-line-fail-dot" cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="2" fill="var(--danger)"/>`,
    )
    .join('');
  // 透明命中点：小序列逐个输出（携带样本数据与 aria-label）；大序列不输出，改由容器按最近样本计算
  const hitRadius = opts.hitRadius || 6;
  const usePointHits = list.length <= MAX_HIT_CIRCLES;
  const hits = !usePointHits ? '' : coords
    .map((c, idx) => {
      const sample = {
        t: c.t === null ? '' : c.t,
        latency: c.latency === null ? '' : c.latency,
        status: c.status === null ? '' : c.status,
        ok: c.ok ? 'true' : 'false',
        failed: c.failed ? 'true' : 'false',
      };
      const aria = formatSampleTooltip(sample).replace(/\n/g, '；');
      return (
        `<circle class="perf-sample-hit" cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="${hitRadius}" fill="transparent" ` +
        `data-sample-index="${idx}" data-t="${escapeHtml(c.t === null ? '' : String(c.t))}" ` +
        `data-latency="${escapeHtml(c.latency === null ? '' : String(c.latency))}" ` +
        `data-status="${escapeHtml(c.status === null ? '' : String(c.status))}" ` +
        `data-ok="${c.ok ? 'true' : 'false'}" data-failed="${c.failed ? 'true' : 'false'}" ` +
        `aria-label="${escapeHtml(aria)}"/>`
      );
    })
    .join('');
  const hitLayer = usePointHits
    ? ''
    : `<rect class="perf-hit-layer" x="0" y="0" width="${w}" height="${h}" fill="transparent"/>`;
  return (
    `<svg class="perf-line-svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" preserveAspectRatio="none" aria-hidden="true">` +
    `<polyline ${dotAttrs} fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" points="${pts}"/>` +
    failLines +
    failDots +
    hitLayer +
    hits +
    '</svg>'
  );
}

/* 性能图：1 个大块，6 app 一行一折线 */
/* 主题色用 var(--accent) 不同透明度叠加，避免多色噪点；异常点/段用红叠加 */
const APP_OPACITIES = [1.0, 0.8, 0.6, 0.5, 0.4, 0.3];

function renderTicks(points, opts) {
  const list = Array.isArray(points) ? points : [];
  const valid = list.filter((p) => p && toFiniteNumber(p.t) !== null);
  if (valid.length === 0) {
    return '<span class="perf-ticks"><span class="perf-tick perf-tick-start">—</span><span class="perf-tick perf-tick-end">—</span></span>';
  }
  const firstT = toFiniteNumber(valid[0].t);
  const lastT = toFiniteNumber(valid[valid.length - 1].t);
  const startIso = new Date(firstT).toISOString();
  const endIso = new Date(lastT).toISOString();
  const startLabel = formatPerfTick(firstT, opts.rangeMs);
  const endLabel = formatPerfTick(lastT, opts.rangeMs);
  return (
    '<span class="perf-ticks">' +
    `<span class="perf-tick perf-tick-start" data-time="${escapeHtml(startIso)}" title="${escapeHtml(startIso)}">${escapeHtml(startLabel)}</span>` +
    `<span class="perf-tick perf-tick-end" data-time="${escapeHtml(endIso)}" title="${escapeHtml(endIso)}">${escapeHtml(endLabel)}</span>` +
    '</span>'
  );
}

export function renderPerfLineChart(container, series, appsMeta = {}, opts = {}) {
  if (!container) return;
  const mode = opts.mode === 'uptime' ? 'uptime' : 'latency';
  if (container.classList && typeof container.classList.remove === 'function') {
    container.classList.remove('mode-latency', 'mode-uptime');
    if (typeof container.classList.add === 'function') container.classList.add(`mode-${mode}`);
  }
  if (container.dataset) container.dataset.perfMode = mode;

  const keys = Object.keys(series || {}).filter((k) => k.endsWith(':cdn'));
  if (keys.length === 0) {
    container.innerHTML = '<div class="empty-state"><i data-lucide="activity"></i><span>暂无历史数据，多次「连通自检」后自动累计。</span></div>';
    refreshIcons();
    return;
  }
  // 收集所有应用（去重 appId），保持顺序
  const seen = new Set();
  const apps = [];
  for (const key of keys) {
    const appId = key.slice(0, key.lastIndexOf(':'));
    if (seen.has(appId)) continue;
    seen.add(appId);
    apps.push({ appId, points: Array.isArray(series[key]) ? series[key] : [] });
  }
  const modeLabel = mode === 'uptime' ? '可用率视图' : '延迟视图';
  const legend =
    '<div class="perf-legend" data-perf-legend="' +
    mode +
    '" data-perf-mode="' +
    mode +
    '">' +
    '<span class="perf-legend-item"><span class="perf-legend-dot ok"></span>正常样本</span>' +
    '<span class="perf-legend-item"><span class="perf-legend-dot fail"></span>失败样本</span>' +
    `<span class="perf-legend-item perf-legend-mode">${escapeHtml(modeLabel)}</span>` +
    '</div>';
  // 按容器实测宽度生成 viewBox（避免固定 240 在宽屏被拉伸/裁切）；无测量时回退 240 兼容旧测试
  const measuredWidth = Number(container.clientWidth);
  const chartWidth = Number.isFinite(measuredWidth) && measuredWidth > 0 ? Math.max(SPARK_W, Math.round(measuredWidth)) : SPARK_W;
  const rows = apps.map((a, idx) => {
    const meta = appsMeta[a.appId] || { name: a.appId.slice(0, 8) };
    const metaName = typeof meta.name === 'string' && meta.name ? meta.name : a.appId;
    const last = a.points[a.points.length - 1];
    const lastFailed = isFailedSample(last);
    const uptime = computeUptime(a.points);
    const uptimeText = formatUptime(uptime);
    const okCount = a.points.filter((p) => isOkSample(p)).length;
    const uptimeTitle = `可用率 ${uptimeText}（${okCount}/${a.points.length} 个样本正常）`;
    const lastLat = last && last.latency !== undefined && last.latency !== null ? String(last.latency) : '—';
    const lastText =
      mode === 'uptime'
        ? a.points.length === 0
          ? '—'
          : isOkSample(last)
            ? '正常'
            : '失败'
        : `${escapeHtml(lastLat)}ms`;
    const opacity = APP_OPACITIES[idx % APP_OPACITIES.length];
    const maxLat = a.points.reduce((m, p) => Math.max(m, p && finiteNumber(p.latency) ? p.latency : 0), 0);
    const yMax = mode === 'uptime' ? '100%' : `${Math.max(1, Math.round(maxLat))}ms`;
    const srSummary = `${metaName}，可用率 ${uptimeText}，共 ${a.points.length} 个样本，最近${lastFailed ? '失败' : '正常'}`;
    return `
      <div class="perf-line-row${lastFailed ? ' has-error' : ''}" style="--perf-opacity: ${opacity}" data-app-id="${escapeHtml(a.appId)}" data-uptime="${escapeHtml(uptime === null ? '' : String(uptime))}">
        <span class="perf-line-name" title="${escapeHtml(metaName)}">${escapeHtml(metaName)}</span>
        <span class="perf-line-main">
          <span class="perf-line-svg-wrap"><span class="perf-line-y-max" aria-hidden="true">${escapeHtml(yMax)}</span>${buildSparkline(a.points, { width: chartWidth, height: 28, className: 'perf-line-svg-path', mode })}</span>
          ${renderTicks(a.points, { rangeMs: opts.rangeMs })}
        </span>
        <span class="perf-line-metrics">
          <span class="perf-line-uptime" title="${escapeHtml(uptimeTitle)}">可用率 ${escapeHtml(uptimeText)}</span>
          <span class="perf-line-last">${lastText}</span>
        </span>
        <span class="sr-only">${escapeHtml(srSummary)}</span>
      </div>`;
  });
  container.innerHTML = legend + `<div class="perf-line-rows">${rows.join('')}</div>`;
  container.__edgelinkPerfRows = Object.fromEntries(apps.map((a) => [a.appId, a.points]));
  bindPerfChartInteractions(container);
  refreshIcons();
}

/* 旧接口保留：renderSparklines（不再被 main.js 调用，但保留以防外部使用） */
export function renderSparklines(container, series, appsMeta = {}, opts = {}) {
  return renderPerfLineChart(container, series, appsMeta, opts);
}

function csvField(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

// 当前时间窗各应用序列导出为 CSV：表头 t,time,appId,latencyMs,ok,status
export function buildPerfCsv(series, appsMeta = {}) {
  const lines = ['t,time,appId,latencyMs,ok,status'];
  for (const [key, points] of Object.entries(series || {})) {
    if (!key.endsWith(':cdn') || !Array.isArray(points)) continue;
    const appId = key.slice(0, key.lastIndexOf(':'));
    for (const p of points) {
      if (!p || typeof p !== 'object') continue;
      const tNum = toFiniteNumber(p.t);
      const tText = tNum === null ? '' : String(tNum);
      const timeText = tNum === null ? '' : new Date(tNum).toISOString();
      const latNum = toFiniteNumber(p.latency);
      const latencyText = latNum === null ? '' : String(latNum);
      const okText = isOkSample(p) ? 'true' : 'false';
      const statusNum = toFiniteNumber(p.status);
      const statusText =
        statusNum !== null
          ? String(statusNum)
          : p.status === null || p.status === undefined
            ? ''
            : String(p.status);
      lines.push([tText, timeText, appId, latencyText, okText, statusText].map(csvField).join(','));
    }
  }
  return lines.join('\n');
}

export function exportPerfCsv(series, appsMeta = {}, opts = {}) {
  const csv = buildPerfCsv(series, appsMeta);
  const rows = Math.max(0, csv.split('\n').length - 1);
  const filename =
    opts && typeof opts.filename === 'string' && opts.filename
      ? opts.filename
      : `edgelink-perf-${new Date().toISOString().slice(0, 10)}.csv`;
  const result = { csv, rows, filename };
  if (rows === 0) return result;
  if (
    rows > 0 &&
    typeof document !== 'undefined' &&
    typeof Blob !== 'undefined' &&
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function'
  ) {
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url);
  }
  return result;
}

/* 旧接口保留：renderLatencyBars（已不用，但保留兼容） */
export function renderLatencyBars(container, results) {
  if (!container) return;
  if (!results || results.length === 0) {
    container.innerHTML = '<div class="empty-state"><i data-lucide="inbox"></i><span>暂无应用，先在「应用管理」添加。</span></div>';
    return;
  }
  let maxMs = 1;
  for (const r of results) {
    for (const c of r.checks || []) {
      if (c && typeof c.latency === 'number') maxMs = Math.max(maxMs, c.latency);
    }
  }
  const rows = results.map((app) => {
    const nas = (app.checks || []).find((c) => c.label === 'nas');
    const cdn = (app.checks || []).find((c) => c.label === 'cdn');
    return `
      <div class="bar-row">
        <span class="bar-label">${escapeHtml(app.name)}</span>
        <span class="bar-cell">
          ${nas ? barCell('nas', nas, maxMs) : '<span class="bar-empty">—</span>'}
          ${cdn ? barCell('cdn', cdn, maxMs) : '<span class="bar-empty">—</span>'}
        </span>
      </div>`;
  }).join('');
  container.innerHTML = rows;
}

function barCell(kind, check, maxMs) {
  const pct = Math.max(2, Math.round((check.latency / maxMs) * 100));
  const cls = check.ok ? 'ok' : 'err';
  const ms = `${check.latency}ms`;
  const status = check.status ? `HTTP ${check.status}` : check.error || '失败';
  return `<span class="bar ${kind} ${cls}" title="${escapeHtml(status)}" style="width:${pct}%"><span class="bar-ms">${kind} ${ms}</span></span>`;
}
