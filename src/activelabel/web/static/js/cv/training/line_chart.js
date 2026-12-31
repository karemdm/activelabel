// @ts-check
/* A chart of values by epoch (#866): round ticks on both axes, a crosshair and a tooltip with every series at the
   epoch under the pointer (or chosen with the arrow keys), a legend, an optional label at the end of each line, and
   a first value far above the rest left out of the scale (#713). */
import { axisTop, niceStep, niceTicks } from './chart_scale.js';
import { seriesTable, tableToggle } from './chart_table.js';
import { el, fill, svgEl } from '../../shell/dom.js';
import { nf3, t } from '../../shell/i18n.js';

const W = 440;
const H = 210;

/**
 * The points whose value is a finite number.
 * @param {number[][]} points The `[epoch, value]` points.
 * @returns {number[][]} The finite ones.
 */
const finite = (points) => points.filter(([, y]) => Number.isFinite(y));
/**
 * A value rounded to three decimals and written in the language of the page.
 * @param {number} v The value.
 * @returns {string} The text.
 */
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
  const single = x0 === x1;
  if (single) { x0 -= 1; x1 += 1; }   // one epoch: its point in the middle, and only its tick (no epochs 0 and 2 that do not exist, #3265)
  const ys = all.map((p) => p[1]);
  let lo = Math.min(...ys);
  let hi = Math.max(...ys);
  let cut = Infinity;
  if (lo >= 0) {
    const { top, clipped } = axisTop(ys);
    if (clipped.length && top > lo) { hi = top; cut = top; }
  }
  if (lo === hi) { const half = Math.abs(lo) * 0.5 || 0.5; lo -= half; hi += half; }   // a flat curve: a band around it
  const step = niceStep(lo, hi, 4);   // round even when a single tick falls inside the values (0, 0.0005, 0.001)
  let y0 = Math.floor(lo / step + 1e-9) * step;
  if (ys.every((y) => y >= 0)) y0 = Math.max(0, y0);   // metrics and losses are never negative
  const y1 = Math.ceil(hi / step - 1e-9) * step;
  const yTicks = [];
  for (let v = y0; v <= y1 + step * 1e-6; v += step) yTicks.push(Number(v.toPrecision(12)));
  const xTicks = niceTicks(x0, x1, 5).filter((x) => Number.isInteger(x));
  return { x0, x1, y0: yTicks[0], y1: yTicks[yTicks.length - 1], xTicks: single ? [x0 + 1] : xTicks.length ? xTicks : [x0, x1], yTicks, cut };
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
 * @typedef {object} ChartState What one chart keeps while it is drawn.
 * @property {string} title The title.
 * @property {{name: string, points: number[][], cls?: string, end?: string}[]} series The series.
 * @property {number|null} best The epoch marked as the best one.
 * @property {(v: number) => string} label Writes a value.
 * @property {boolean} endLabels Whether each line is named at its end.
 * @property {NonNullable<ReturnType<typeof chartScale>>} sc The scale.
 * @property {{l: number, r: number, t: number, b: number}} m The margins of the plot.
 * @property {number|null} at The epoch shown now, null when none.
 * @property {Element[]} [kids] The SVG children while the plot is built.
 * @property {{s: {name: string, cls?: string, end?: string}, i: number, x: number, y: number}[]} [ends] The end of each line.
 * @property {SVGElement} [cross] The vertical crosshair.
 * @property {SVGElement} [marks] The marks at the epoch shown.
 * @property {number[][]} [high] The points above the cut.
 * @property {string} [above] The note about the values left above the top.
 * @property {string} [last] The last value of each series, for the label of the chart.
 * @property {SVGElement} [chart] The SVG.
 * @property {HTMLElement} [tip] The tooltip.
 * @property {HTMLElement} [live] The live region read by screen readers.
 * @property {number[]} [epochs] The epochs that have a value.
 */

/**
 * Draws the chart.
 *
 * @param {object} o
 * @param {string} o.title The title.
 * @param {{name: string, points: number[][], cls?: string, end?: string}[]} o.series The series; `cls` colors a line
 *   (default `s1`, `s2`… by position) and `end` is a short name for the end of the line.
 * @param {number|null} [o.best] An epoch marked by a dashed vertical line (the best one).
 * @param {(v: number) => string} [o.label] Writes a value (three decimals by default).
 * @param {boolean} [o.endLabels] Writes the name of each series at the end of its line.
 * @param {string} [o.tableKey] Keeps its table open when the chart is drawn again (#4103); '' for none.
 * @returns {HTMLElement|null} The figure with "View as a table" under it, or null without values.
 */
export function lineChart({ title, series, best = null, label = threeDecimals, endLabels = false, tableKey = '' }) {
  const sc = chartScale(series);
  if (!sc) return null;
  const widest = Math.max(...sc.yTicks.map((v) => label(v).length));   // a long value (0,00008 of a learning rate) must not run out of the margin
  /** @type {ChartState} */
  const state = { title, series, best, label, endLabels, sc, m: { l: Math.max(46, 14 + 6.6 * widest), r: endLabels ? 64 : 14, t: 12, b: 28 }, at: null };
  buildPlot(state);
  bindPointer(state);
  const table = seriesTable(title, series.filter((s) => finite(s.points).length), label);
  return el('figure', { class: 'tr-chart' },
    el('figcaption', null, el('strong', null, state.title)),
    el('div', { class: 'tr-plot' }, state.chart, state.tip),
    state.live,
    el('ul', { class: 'tr-legend' },
      ...state.series.map((s, i) => (finite(s.points).length ? el('li', null, el('span', { class: `tr-swatch ${cls(s, i)}`, 'aria-hidden': 'true' }), s.name) : null)),
      state.best != null ? el('li', null, el('span', { class: 'tr-swatch best', 'aria-hidden': 'true' }), t('tr.best_epoch_n', { n: state.best })) : null,
      state.above ? el('li', { class: 'tr-cut-note' }, state.above) : null),
    tableToggle(table, title, tableKey), table);
}

/** Builds the SVG with its grid, lines, points and end labels, the tooltip and the live region.
 *
 * @param {ChartState} state The chart's state.
 */
function buildPlot(state) {
  state.kids = [];
  for (const v of state.sc.yTicks) {
    state.kids.push(svgEl('line', { class: 'tr-grid', x1: state.m.l, x2: W - state.m.r, y1: Y(state, v), y2: Y(state, v) }));
    state.kids.push(svgEl('text', { class: 'tr-axis', x: state.m.l - 6, y: Y(state, v) + 4, 'text-anchor': 'end' }, state.label(v)));
  }
  for (const x of state.sc.xTicks) state.kids.push(svgEl('text', { class: 'tr-axis', x: X(state, x), y: H - 8, 'text-anchor': 'middle' }, String(x)));
  /* every chart runs over the epochs: the axis says so, in the free corner under the values (#2365) */
  state.kids.push(svgEl('text', { class: 'tr-axis tr-axis-name', x: state.m.l - 6, y: H - 8, 'text-anchor': 'end' }, t('cc.epoch')));
  if (state.best != null && state.best >= state.sc.x0 && state.best <= state.sc.x1) state.kids.push(svgEl('line', { class: 'tr-best', x1: X(state, state.best), x2: X(state, state.best), y1: state.m.t, y2: H - state.m.b }));
  state.ends = [];
  state.series.forEach((s, i) => {
    const pts = finite(s.points);
    if (!pts.length) return;
    state.kids.push(svgEl('polyline', { class: `tr-line ${cls(s, i)}`, fill: 'none', points: pts.map(([x, y]) => `${X(state, x).toFixed(1)},${Y(state, y).toFixed(1)}`).join(' ') }));
    if (pts.length <= 40) pts.forEach(([x, y]) => state.kids.push(svgEl('circle', { class: `tr-pt ${cls(s, i)}${y > state.sc.cut ? ' cut' : ''}`, cx: X(state, x), cy: Y(state, y), r: x === state.best ? 4.5 : 2.8 })));
    const [lx, ly] = pts[pts.length - 1];
    state.ends.push({ s, i, x: X(state, lx), y: Y(state, ly) });
  });
  if (state.endLabels) {
    const ys = spreadLabels(state.ends.map((e) => e.y + 4), 13);
    const short = (name) => (name.length > 9 ? `${name.slice(0, 8)}…` : name);
    state.ends.forEach((e, k) => state.kids.push(svgEl('text', { class: `tr-end ${cls(e.s, e.i)}`, x: W - state.m.r + 8, y: ys[k] }, svgEl('title', null, e.s.name), e.s.end || short(e.s.name))));
  }
  state.cross = svgEl('line', { class: 'tr-cross', y1: state.m.t, y2: H - state.m.b, visibility: 'hidden' });
  state.marks = svgEl('g', { class: 'tr-marks' });
  state.kids.push(state.cross, state.marks);
  state.high = state.series.flatMap((s) => finite(s.points).filter(([, y]) => y > state.sc.cut));
  state.above = state.high.length ? t('tr.chart_cut', { epochs: [...new Set(state.high.map(([x]) => x))].join(', '), max: state.label(Math.max(...state.high.map(([, y]) => y))) }) : '';
  state.last = state.series.map((s) => { const p = finite(s.points).pop(); return p ? `${s.name} ${state.label(p[1])}` : ''; }).filter(Boolean).join(', ');
  state.chart = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, class: 'tr-svg', role: 'group', tabindex: '0', 'aria-label': `${state.title}: ${state.last}. ${t('chart.keys')}` }, ...state.kids);
  state.tip = el('div', { class: 'tr-tip', hidden: true });
  state.live = el('p', { class: 'sr-only', 'aria-live': 'polite' });
  state.epochs = epochsOf(state.series);
}

/** Binds the pointer and the arrow keys to the crosshair and the tooltip.
 *
 * @param {ChartState} state The chart's state.
 */
function bindPointer(state) {
  state.chart.addEventListener('pointermove', (ev) => {
    const box = state.chart.getBoundingClientRect();
    if (!box.width) return;
    const vx = ((ev.clientX - box.left) / box.width) * W;
    show(state, nearestEpoch(state.epochs, state.sc.x0 + ((vx - state.m.l) / (W - state.m.l - state.m.r)) * (state.sc.x1 - state.sc.x0)));
  });
  state.chart.addEventListener('pointerleave', () => { if (document.activeElement !== state.chart) show(state, null); });
  state.chart.addEventListener('blur', () => show(state, null));
  state.chart.addEventListener('keydown', (ev) => {
    const i = state.at == null ? -1 : state.epochs.indexOf(state.at);
    const next = { ArrowRight: Math.min(state.epochs.length - 1, i + 1), ArrowLeft: Math.max(0, i < 0 ? state.epochs.length - 1 : i - 1), Home: 0, End: state.epochs.length - 1 }[ev.key];
    if (ev.key === 'Escape') { show(state, null); return; }
    if (next == null) return;
    ev.preventDefault();
    show(state, state.epochs[next]);
  });
}

/**
 * The style class of a series: its own, or one by position.
 * @param {any} s The series.
 * @param {number} i Its position.
 * @returns {string} The class.
 */
function cls(s, i) {
  return s.cls || `s${i + 1}`;
}
/**
 * @param {ChartState} state The chart.
 * @param {number} x An epoch.
 * @returns {number} Its horizontal position.
 */
function X(state, x) {
  return state.m.l + ((x - state.sc.x0) / (state.sc.x1 - state.sc.x0)) * (W - state.m.l - state.m.r);
}
/**
 * @param {ChartState} state The chart.
 * @param {number} y A value.
 * @returns {number} Its vertical position.
 */
function Y(state, y) {
  return H - state.m.b - ((Math.min(y, state.sc.y1) - state.sc.y0) / (state.sc.y1 - state.sc.y0)) * (H - state.m.t - state.m.b);
}
/**
 * @param {ChartState} state The chart.
 * @param {number|null} epoch The epoch to show, null to hide.
 */
function show(state, epoch) {
  state.at = epoch;
  if (epoch == null) { state.cross.setAttribute('visibility', 'hidden'); fill(state.marks); state.tip.hidden = true; return; }
  const x = X(state, epoch);
  state.cross.setAttribute('x1', String(x));
  state.cross.setAttribute('x2', String(x));
  state.cross.setAttribute('visibility', 'visible');
  const vals = valuesAt(state.series, epoch).filter((v) => v.value != null);
  fill(state.marks, ...vals.map((v) => svgEl('circle', { class: `tr-mark ${cls(state.series[v.index], v.index)}`, cx: x, cy: Y(state, v.value), r: 4.5 })));
  fill(state.tip, el('strong', null, t('tr.epoch_n', { n: epoch })),
    ...vals.map((v) => el('span', { class: 'tr-tip-row' }, el('span', { class: `tr-swatch ${cls(state.series[v.index], v.index)}`, 'aria-hidden': 'true' }), `${v.name} `, el('b', null, state.label(v.value)))));
  state.tip.hidden = false;
  const left = (x / W) * 100;
  state.tip.style.left = `${left}%`;
  state.tip.classList.toggle('flip', left > 55);
  state.live.textContent = [t('tr.epoch_n', { n: epoch }), ...vals.map((v) => `${v.name} ${state.label(v.value)}`)].join(', ');
}
