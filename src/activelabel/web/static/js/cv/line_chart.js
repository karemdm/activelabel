// @ts-check
/* A chart of values by epoch (#866): round ticks on both axes, a crosshair and a tooltip with every series at the
   epoch under the pointer (or chosen with the arrow keys), a legend, an optional label at the end of each line, and
   a first value far above the rest left out of the scale (#713). */
import { axisTop, niceTicks } from './chart_scale.js';
import { el, fill } from '../shell/dom.js';
import { nf3, t } from '../shell/i18n.js';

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
  const sc = chartScale(series);
  if (!sc) return null;
  const m = { l: 46, r: endLabels ? 64 : 14, t: 12, b: 28 };
  const cls = (s, i) => s.cls || `s${i + 1}`;
  const X = (x) => m.l + ((x - sc.x0) / (sc.x1 - sc.x0)) * (W - m.l - m.r);
  const Y = (y) => H - m.b - ((Math.min(y, sc.y1) - sc.y0) / (sc.y1 - sc.y0)) * (H - m.t - m.b);
  const kids = [];
  for (const v of sc.yTicks) {
    kids.push(svg('line', { class: 'tr-grid', x1: m.l, x2: W - m.r, y1: Y(v), y2: Y(v) }));
    kids.push(svg('text', { class: 'tr-axis', x: m.l - 6, y: Y(v) + 4, 'text-anchor': 'end' }, label(v)));
  }
  for (const x of sc.xTicks) kids.push(svg('text', { class: 'tr-axis', x: X(x), y: H - 8, 'text-anchor': 'middle' }, String(x)));
  if (best != null && best >= sc.x0 && best <= sc.x1) kids.push(svg('line', { class: 'tr-best', x1: X(best), x2: X(best), y1: m.t, y2: H - m.b }));
  const ends = [];
  series.forEach((s, i) => {
    const pts = finite(s.points);
    if (!pts.length) return;
    kids.push(svg('polyline', { class: `tr-line ${cls(s, i)}`, fill: 'none', points: pts.map(([x, y]) => `${X(x).toFixed(1)},${Y(y).toFixed(1)}`).join(' ') }));
    if (pts.length <= 40) pts.forEach(([x, y]) => kids.push(svg('circle', { class: `tr-pt ${cls(s, i)}${y > sc.cut ? ' cut' : ''}`, cx: X(x), cy: Y(y), r: x === best ? 4.5 : 2.8 })));
    const [lx, ly] = pts[pts.length - 1];
    ends.push({ s, i, x: X(lx), y: Y(ly) });
  });
  if (endLabels) {
    const ys = spreadLabels(ends.map((e) => e.y + 4), 13);
    const short = (name) => (name.length > 9 ? `${name.slice(0, 8)}…` : name);
    ends.forEach((e, k) => kids.push(svg('text', { class: `tr-end ${cls(e.s, e.i)}`, x: W - m.r + 8, y: ys[k] }, svg('title', null, e.s.name), e.s.end || short(e.s.name))));
  }
  const cross = svg('line', { class: 'tr-cross', y1: m.t, y2: H - m.b, visibility: 'hidden' });
  const marks = svg('g', { class: 'tr-marks' });
  kids.push(cross, marks);
  const high = series.flatMap((s) => finite(s.points).filter(([, y]) => y > sc.cut));
  const above = high.length ? t('tr.chart_cut', { epochs: [...new Set(high.map(([x]) => x))].join(', '), max: label(Math.max(...high.map(([, y]) => y))) }) : '';
  const last = series.map((s) => { const p = finite(s.points).pop(); return p ? `${s.name} ${label(p[1])}` : ''; }).filter(Boolean).join(', ');
  const chart = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'tr-svg', role: 'img', tabindex: '0', 'aria-label': `${title}: ${last}. ${t('chart.keys')}` }, ...kids);
  const tip = el('div', { class: 'tr-tip', hidden: true });
  const live = el('p', { class: 'sr-only', 'aria-live': 'polite' });
  const epochs = epochsOf(series);
  let at = null;

  function show(epoch) {
    at = epoch;
    if (epoch == null) { cross.setAttribute('visibility', 'hidden'); fill(marks); tip.hidden = true; return; }
    const x = X(epoch);
    cross.setAttribute('x1', x);
    cross.setAttribute('x2', x);
    cross.setAttribute('visibility', 'visible');
    const vals = valuesAt(series, epoch).filter((v) => v.value != null);
    fill(marks, ...vals.map((v) => svg('circle', { class: `tr-mark ${cls(series[v.index], v.index)}`, cx: x, cy: Y(v.value), r: 4.5 })));
    fill(tip, el('strong', null, t('tr.epoch_n', { n: epoch })),
      ...vals.map((v) => el('span', { class: 'tr-tip-row' }, el('span', { class: `tr-swatch ${cls(series[v.index], v.index)}`, 'aria-hidden': 'true' }), `${v.name} `, el('b', null, label(v.value)))));
    tip.hidden = false;
    const left = (x / W) * 100;
    tip.style.left = `${left}%`;
    tip.classList.toggle('flip', left > 55);
    live.textContent = [t('tr.epoch_n', { n: epoch }), ...vals.map((v) => `${v.name} ${label(v.value)}`)].join(', ');
  }

  chart.addEventListener('pointermove', (ev) => {
    const box = chart.getBoundingClientRect();
    if (!box.width) return;
    const vx = ((ev.clientX - box.left) / box.width) * W;
    show(nearestEpoch(epochs, sc.x0 + ((vx - m.l) / (W - m.l - m.r)) * (sc.x1 - sc.x0)));
  });
  chart.addEventListener('pointerleave', () => { if (document.activeElement !== chart) show(null); });
  chart.addEventListener('blur', () => show(null));
  chart.addEventListener('keydown', (ev) => {
    const i = at == null ? -1 : epochs.indexOf(at);
    const next = { ArrowRight: Math.min(epochs.length - 1, i + 1), ArrowLeft: Math.max(0, i < 0 ? epochs.length - 1 : i - 1), Home: 0, End: epochs.length - 1 }[ev.key];
    if (ev.key === 'Escape') { show(null); return; }
    if (next == null) return;
    ev.preventDefault();
    show(epochs[next]);
  });

  return el('figure', { class: 'tr-chart' },
    el('figcaption', null, el('strong', null, title)),
    el('div', { class: 'tr-plot' }, chart, tip),
    live,
    el('ul', { class: 'tr-legend' },
      ...series.map((s, i) => (finite(s.points).length ? el('li', null, el('span', { class: `tr-swatch ${cls(s, i)}`, 'aria-hidden': 'true' }), s.name) : null)),
      best != null ? el('li', null, el('span', { class: 'tr-swatch best', 'aria-hidden': 'true' }), t('tr.best_epoch_n', { n: best })) : null,
      above ? el('li', { class: 'tr-cut-note' }, above) : null));
}
