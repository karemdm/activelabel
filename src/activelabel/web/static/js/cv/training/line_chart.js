// @ts-check
/* A chart of values by epoch (#866): round ticks on both axes, a crosshair and a tooltip with every series at the
   epoch under the pointer (or chosen with the arrow keys), a legend, an optional label at the end of each line, and
   a first value far above the rest left out of the scale (#713). */
import { axisTop, niceTicks } from './chart_scale.js';
import { el, fill } from '../../shell/dom.js';
import { nf3, t } from '../../shell/i18n.js';

const SVGNS = 'http://www.w3.org/2000/svg';
const W = 440;
const H = 210;

function svg(tag, attrs, ...kids) {
  const n = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs || {})) if (v != null) n.setAttribute(k, String(v));
  for (const k of kids) if (k) n.appendChild(typeof k === 'string' ? document.createTextNode(k) : k);
  return n;
}

const finite = (points) => points.filter(([, y]) => Number.isFinite(y));
const threeDecimals = (v) => nf3.format(Math.round(v * 1000) / 1000);

/**
 * The scale of a chart: the epochs and values shown, with round ticks, and the values left above the top.
 *
 * @param {{points: number[][]}[]} series The series, each with `[epoch, value]` points.
 * @returns {{x0: number, x1: number, y0: number, y1: number, xTicks: number[], yTicks: number[], cut: number}|null}
 *   The bounds and ticks (`cut` is the top value kept when a far value is left out, else Infinity); null without values.
 */
export function chartScale(series) {
  const all = series.flatMap((s) => finite(s.points));
  if (!all.length) return null;
  const xs = all.map((p) => p[0]);
  let x0 = Math.min(...xs);
  let x1 = Math.max(...xs);
  if (x0 === x1) { x0 -= 1; x1 += 1; }
  const ys = all.map((p) => p[1]);
  let lo = Math.min(...ys);
  let hi = Math.max(...ys);
  let cut = Infinity;
  if (lo >= 0) {
    const { top, clipped } = axisTop(ys);
    if (clipped.length && top > lo) { hi = top; cut = top; }
  }
  if (lo === hi) { const half = Math.abs(lo) * 0.5 || 0.5; lo -= half; hi += half; }   // a flat curve: a band around it
  const raw = niceTicks(lo, hi, 4);
  const step = raw.length > 1 ? raw[1] - raw[0] : (hi - lo) / 4;
  let y0 = Math.floor(lo / step + 1e-9) * step;
  if (ys.every((y) => y >= 0)) y0 = Math.max(0, y0);   // metrics and losses are never negative
  const y1 = Math.ceil(hi / step - 1e-9) * step;
  const yTicks = [];
  for (let v = y0; v <= y1 + step * 1e-6; v += step) yTicks.push(Number(v.toPrecision(12)));
  const xTicks = niceTicks(x0, x1, 5).filter((x) => Number.isInteger(x));
  return { x0, x1, y0: yTicks[0], y1: yTicks[yTicks.length - 1], xTicks: xTicks.length ? xTicks : [x0, x1], yTicks, cut };
}

/**
 * The epochs of the series, each once, in order.
 *
 * @param {{points: number[][]}[]} series The series.
 * @returns {number[]} The epochs.
 */
export function epochsOf(series) {
  return [...new Set(series.flatMap((s) => finite(s.points).map((p) => p[0])))].sort((a, b) => a - b);
}

/**
 * The epoch nearest to a position on the epoch axis.
 *
 * @param {number[]} epochs The epochs, in order.
 * @param {number} x A position in epochs.
 * @returns {number|null} The nearest epoch.
 */
export function nearestEpoch(epochs, x) {
  if (!epochs.length) return null;
  return epochs.reduce((best, e) => (Math.abs(e - x) < Math.abs(best - x) ? e : best), epochs[0]);
}

/**
 * The value of each series at an epoch (null where a series has none).
 *
 * @param {{name: string, points: number[][]}[]} series The series.
 * @param {number} epoch The epoch.
 * @returns {{name: string, value: (number|null), index: number}[]} One entry per series.
 */
export function valuesAt(series, epoch) {
  return series.map((s, index) => {
    const p = finite(s.points).find(([x]) => x === epoch);
    return { name: s.name, value: p ? p[1] : null, index };
  });
}

/**
 * Spreads labels placed at heights so that no two are closer than `gap`, keeping their order.
 *
 * @param {number[]} ys The wanted heights.
 * @param {number} gap The smallest distance.
 * @returns {number[]} The heights, in the order given.
 */
export function spreadLabels(ys, gap) {
  const order = ys.map((y, i) => [y, i]).sort((a, b) => a[0] - b[0]);
  for (let j = 1; j < order.length; j++) if (order[j][0] - order[j - 1][0] < gap) order[j][0] = order[j - 1][0] + gap;
  const out = [];
  order.forEach(([y, i]) => { out[i] = y; });
  return out;
}

/**
 * Draws the chart.
 *
 * @param {object} o
 * @param {string} o.title The title.
 * @param {{name: string, points: number[][], cls?: string, end?: string}[]} o.series The series; `cls` colours a line
 *   (default `s1`, `s2`… by position) and `end` is a short name for the end of the line.
 * @param {number|null} [o.best] An epoch marked by a dashed vertical line (the best one).
 * @param {(v: number) => string} [o.label] Writes a value (three decimals by default).
 * @param {boolean} [o.endLabels] Writes the name of each series at the end of its line.
 * @returns {HTMLElement|null} The figure, or null without values.
 */
export function lineChart({ title, series, best = null, label = threeDecimals, endLabels = false }) {
  const fm = { title, series, best, label, endLabels };
  fm.sc = chartScale(fm.series);
  if (!fm.sc) return null;
  lineChartStage1(fm);
  return el('figure', { class: 'tr-chart' },
    el('figcaption', null, el('strong', null, fm.title)),
    el('div', { class: 'tr-plot' }, fm.chart, fm.tip),
    fm.live,
    el('ul', { class: 'tr-legend' },
      ...fm.series.map((s, i) => (finite(s.points).length ? el('li', null, el('span', { class: `tr-swatch ${cls(s, i)}`, 'aria-hidden': 'true' }), s.name) : null)),
      fm.best != null ? el('li', null, el('span', { class: 'tr-swatch best', 'aria-hidden': 'true' }), t('tr.best_epoch_n', { n: fm.best })) : null,
      fm.above ? el('li', { class: 'tr-cut-note' }, fm.above) : null));
}

function lineChartStage1(fm) {
  fm.m = { l: 46, r: fm.endLabels ? 64 : 14, t: 12, b: 28 };
  fm.kids = [];
  for (const v of fm.sc.yTicks) {
    fm.kids.push(svg('line', { class: 'tr-grid', x1: fm.m.l, x2: W - fm.m.r, y1: Y(fm, v), y2: Y(fm, v) }));
    fm.kids.push(svg('text', { class: 'tr-axis', x: fm.m.l - 6, y: Y(fm, v) + 4, 'text-anchor': 'end' }, fm.label(v)));
  }
  for (const x of fm.sc.xTicks) fm.kids.push(svg('text', { class: 'tr-axis', x: X(fm, x), y: H - 8, 'text-anchor': 'middle' }, String(x)));
  if (fm.best != null && fm.best >= fm.sc.x0 && fm.best <= fm.sc.x1) fm.kids.push(svg('line', { class: 'tr-best', x1: X(fm, fm.best), x2: X(fm, fm.best), y1: fm.m.t, y2: H - fm.m.b }));
  fm.ends = [];
  fm.series.forEach((s, i) => {
    const pts = finite(s.points);
    if (!pts.length) return;
    fm.kids.push(svg('polyline', { class: `tr-line ${cls(s, i)}`, fill: 'none', points: pts.map(([x, y]) => `${X(fm, x).toFixed(1)},${Y(fm, y).toFixed(1)}`).join(' ') }));
    if (pts.length <= 40) pts.forEach(([x, y]) => fm.kids.push(svg('circle', { class: `tr-pt ${cls(s, i)}${y > fm.sc.cut ? ' cut' : ''}`, cx: X(fm, x), cy: Y(fm, y), r: x === fm.best ? 4.5 : 2.8 })));
    const [lx, ly] = pts[pts.length - 1];
    fm.ends.push({ s, i, x: X(fm, lx), y: Y(fm, ly) });
  });
  if (fm.endLabels) {
    const ys = spreadLabels(fm.ends.map((e) => e.y + 4), 13);
    const short = (name) => (name.length > 9 ? `${name.slice(0, 8)}…` : name);
    fm.ends.forEach((e, k) => fm.kids.push(svg('text', { class: `tr-end ${cls(e.s, e.i)}`, x: W - fm.m.r + 8, y: ys[k] }, svg('title', null, e.s.name), e.s.end || short(e.s.name))));
  }
  fm.cross = svg('line', { class: 'tr-cross', y1: fm.m.t, y2: H - fm.m.b, visibility: 'hidden' });
  fm.marks = svg('g', { class: 'tr-marks' });
  fm.kids.push(fm.cross, fm.marks);
  fm.high = fm.series.flatMap((s) => finite(s.points).filter(([, y]) => y > fm.sc.cut));
  fm.above = fm.high.length ? t('tr.chart_cut', { epochs: [...new Set(fm.high.map(([x]) => x))].join(', '), max: fm.label(Math.max(...fm.high.map(([, y]) => y))) }) : '';
  fm.last = fm.series.map((s) => { const p = finite(s.points).pop(); return p ? `${s.name} ${fm.label(p[1])}` : ''; }).filter(Boolean).join(', ');
  fm.chart = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'tr-svg', role: 'img', tabindex: '0', 'aria-label': `${fm.title}: ${fm.last}. ${t('chart.keys')}` }, ...fm.kids);
  fm.tip = el('div', { class: 'tr-tip', hidden: true });
  fm.live = el('p', { class: 'sr-only', 'aria-live': 'polite' });
  fm.epochs = epochsOf(fm.series);
  fm.at = null;
  fm.chart.addEventListener('pointermove', (ev) => {
    const box = fm.chart.getBoundingClientRect();
    if (!box.width) return;
    const vx = ((ev.clientX - box.left) / box.width) * W;
    show(fm, nearestEpoch(fm.epochs, fm.sc.x0 + ((vx - fm.m.l) / (W - fm.m.l - fm.m.r)) * (fm.sc.x1 - fm.sc.x0)));
  });
  fm.chart.addEventListener('pointerleave', () => { if (document.activeElement !== fm.chart) show(fm, null); });
  fm.chart.addEventListener('blur', () => show(fm, null));
  fm.chart.addEventListener('keydown', (ev) => {
    const i = fm.at == null ? -1 : fm.epochs.indexOf(fm.at);
    const next = { ArrowRight: Math.min(fm.epochs.length - 1, i + 1), ArrowLeft: Math.max(0, i < 0 ? fm.epochs.length - 1 : i - 1), Home: 0, End: fm.epochs.length - 1 }[ev.key];
    if (ev.key === 'Escape') { show(fm, null); return; }
    if (next == null) return;
    ev.preventDefault();
    show(fm, fm.epochs[next]);
  });
}

function cls(s, i) {
  return s.cls || `s${i + 1}`;
}
function X(fm, x) {
  return fm.m.l + ((x - fm.sc.x0) / (fm.sc.x1 - fm.sc.x0)) * (W - fm.m.l - fm.m.r);
}
function Y(fm, y) {
  return H - fm.m.b - ((Math.min(y, fm.sc.y1) - fm.sc.y0) / (fm.sc.y1 - fm.sc.y0)) * (H - fm.m.t - fm.m.b);
}
function show(fm, epoch) {
  fm.at = epoch;
  if (epoch == null) { fm.cross.setAttribute('visibility', 'hidden'); fill(fm.marks); fm.tip.hidden = true; return; }
  const x = X(fm, epoch);
  fm.cross.setAttribute('x1', x);
  fm.cross.setAttribute('x2', x);
  fm.cross.setAttribute('visibility', 'visible');
  const vals = valuesAt(fm.series, epoch).filter((v) => v.value != null);
  fill(fm.marks, ...vals.map((v) => svg('circle', { class: `tr-mark ${cls(fm.series[v.index], v.index)}`, cx: x, cy: Y(fm, v.value), r: 4.5 })));
  fill(fm.tip, el('strong', null, t('tr.epoch_n', { n: epoch })),
    ...vals.map((v) => el('span', { class: 'tr-tip-row' }, el('span', { class: `tr-swatch ${cls(fm.series[v.index], v.index)}`, 'aria-hidden': 'true' }), `${v.name} `, el('b', null, fm.label(v.value)))));
  fm.tip.hidden = false;
  const left = (x / W) * 100;
  fm.tip.style.left = `${left}%`;
  fm.tip.classList.toggle('flip', left > 55);
  fm.live.textContent = [t('tr.epoch_n', { n: epoch }), ...vals.map((v) => `${v.name} ${fm.label(v.value)}`)].join(', ');
}
