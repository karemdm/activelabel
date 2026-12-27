// @ts-check
/* Step 5, Training, run detail of a regression run (#713): the scores of each target in a table (RMSE, MAE, R², the
   images with a value and the range of the real values) and a predicted × actual chart per target with the line of
   a perfect prediction. The regression worker writes to each part of results.json `per_target`
   ({target: {mae, rmse, r2, count}}) and `points` ({target: [[actual, predicted], …]}, a sample of at most 2000
   pairs over all targets). Older runs have no `points`: the table is drawn without the charts. No chart library:
   SVG in the style of the epoch charts (training.js, training_curves.js). */
import { el, svgEl } from '../../shell/dom.js';
import { LOCALE, num, t, tn } from '../../shell/i18n.js';
import { niceTicks } from './chart_scale.js';

/** The most predicted × actual charts drawn (the table lists every target). */
export const MAX_CHARTS = 12;

/**
 * Whether a part of the results has the scores per target (a regression run of this version or later).
 * @param {any} part The part of the results (`per_target` when the run has the scores per target).
 * @returns {boolean} Whether the part has scores per target.
 */
export function hasTargets(part) {
  const per = (part || {}).per_target;
  return !!per && typeof per === 'object' && Object.keys(per).length > 0;
}

/**
 * The pairs [actual, predicted] of a target that can be drawn (both numbers finite); none for an older run.
 * @param {any} part The part of the results (`points` is read from it).
 * @param {string} name The target.
 * @returns {Array<[number, number]>} The `[actual, predicted]` pairs, empty for an older run.
 */
export function pairsOf(part, name) {
  const list = ((part || {}).points || {})[name];
  return Array.isArray(list) ? list.filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1])) : [];
}

/**
 * Rows of the table, in the order of `targets` (then the targets only `per_target` knows): the scores, the
 *  number of images with a value and the smallest and largest real value of the sample of points (null without).
 * @param {any} part The part of the results (`per_target`, `targets` and `points`).
 * @returns {Array<{name: string, count: number|null, rmse: number, mae: number, r2: number, min: number|null, max: number|null}>} The row of each target.
 */
export function targetRows(part) {
  const per = part.per_target || {};
  const named = (part.targets || []).filter((n) => n in per);
  const order = [...named, ...Object.keys(per).filter((n) => !named.includes(n))];
  return order.map((name) => {
    const m = per[name] || {};
    const actual = pairsOf(part, name).map((p) => p[0]);
    return {
      name,
      count: Number.isFinite(m.count) ? m.count : null,
      rmse: m.rmse,
      mae: m.mae,
      r2: m.r2,
      min: actual.length ? Math.min(...actual) : null,
      max: actual.length ? Math.max(...actual) : null,
    };
  });
}

/**
 * The axis of a predicted × actual chart: the same range on both axes (so the identity line is the diagonal) that
 *  holds every actual and predicted value, 4% wider on each side, and its round ticks.
 * @param {Array<[number, number]>} pairs The `[actual, predicted]` pairs, at least one.
 * @returns {{lo: number, hi: number, ticks: number[]}} The ends of the axis and its ticks.
 */
export function scatterAxis(pairs) {
  const all = pairs.flat();
  let lo = Math.min(...all);
  let hi = Math.max(...all);
  if (!(hi > lo)) { lo -= 1; hi += 1; }
  const pad = (hi - lo) * 0.04;
  lo -= pad;
  hi += pad;
  return { lo, hi, ticks: niceTicks(lo, hi, 5) };
}

/**
 * One predicted × actual chart (actual on x, predicted on y, as in the usual regression plots), or null without points.
 * @param {string} name The target.
 * @param {Array<[number, number]>} pairs The `[actual, predicted]` pairs to draw.
 * @param {number|undefined} r2 The R² of the target, for the text read by screen readers.
 * @returns {HTMLElement|null} The chart, or null without pairs.
 */
export function scatterChart(name, pairs, r2) {
  if (!pairs.length) return null;
  const tick = new Intl.NumberFormat(LOCALE, { maximumSignificantDigits: 4 });
  const W = 420;
  const H = 360;
  const m = { l: 52, r: 14, t: 12, b: 42 };
  const { lo, hi, ticks } = scatterAxis(pairs);
  const X = (v) => m.l + ((v - lo) / (hi - lo)) * (W - m.l - m.r);
  const Y = (v) => H - m.b - ((v - lo) / (hi - lo)) * (H - m.t - m.b);
  const kids = [];
  ticks.forEach((v) => {
    kids.push(svgEl('line', { class: 'tr-grid', x1: m.l, x2: W - m.r, y1: Y(v), y2: Y(v) }));
    kids.push(svgEl('line', { class: 'tr-grid', x1: X(v), x2: X(v), y1: m.t, y2: H - m.b }));
    kids.push(svgEl('text', { class: 'tr-axis', x: m.l - 6, y: Y(v) + 4, 'text-anchor': 'end' }, tick.format(v)));
    kids.push(svgEl('text', { class: 'tr-axis', x: X(v), y: H - m.b + 16, 'text-anchor': 'middle' }, tick.format(v)));
  });
  kids.push(svgEl('text', { class: 'tr-axis', x: (m.l + W - m.r) / 2, y: H - 6, 'text-anchor': 'middle' }, t('tr.reg_actual')));
  kids.push(svgEl('text', { class: 'tr-axis', transform: `translate(12 ${(m.t + H - m.b) / 2}) rotate(-90)`, 'text-anchor': 'middle' }, t('tr.reg_predicted')));
  kids.push(svgEl('line', { class: 'tr-ident', x1: X(lo), y1: Y(lo), x2: X(hi), y2: Y(hi) }));
  // each point names its two values on hover: which image is off, and by how much, without reading the axes
  const pointText = (a, p) => `${t('tr.reg_actual')} ${tick.format(a)} · ${t('tr.reg_predicted')} ${tick.format(p)}`;
  pairs.forEach(([a, p]) => kids.push(svgEl('circle', { class: 'tr-dot', cx: X(a).toFixed(1), cy: Y(p).toFixed(1), r: 3 }, svgEl('title', null, pointText(a, p)))));
  const title = `${t('tr.reg_scatter')}: ${name}`;
  const summary = tn('tr.reg_points', pairs.length);
  return el('figure', { class: 'tr-chart' },
    el('figcaption', null, el('strong', null, title)),
    svgEl('svg', { viewBox: `0 0 ${W} ${H}`, class: 'tr-svg', role: 'img', 'aria-label': `${title} (${summary}${Number.isFinite(r2) ? `, R² ${num(Math.round(r2 * 1000) / 1000)}` : ''})` }, ...kids),
    el('ul', { class: 'tr-legend' },
      el('li', null, el('span', { class: 'tr-swatch dot', 'aria-hidden': 'true' }), summary),
      el('li', null, el('span', { class: 'tr-swatch ident', 'aria-hidden': 'true' }), t('tr.reg_ident'))));
}

/**
 * A table cell with a number written by `format`, or a dash when it is not a finite number.
 * @param {any} v The value.
 * @param {Function} format Writes the number.
 * @returns {HTMLElement} The cell.
 */
const cell = (v, format) => el('td', null, Number.isFinite(v) ? format(v) : '–');

/**
 * The block of a part of a regression run: the table per target and the charts, or null for another task or an
 *  older run without `per_target`. `selection` is the value that chose the best epoch (`rmse_norm` or `mae_norm`
 *  when several targets are weighed alike, #885): a note then says so.
 * @param {any} part The part of the results.
 * @param {string} [selection] The value that chose the best epoch (`rmse_norm`, `mae_norm`...), empty when none.
 * @returns {HTMLElement|null} The block, or null for another task or an older run.
 */
export function regressionBlock(part, selection = '') {
  if (!hasTargets(part)) return null;
  const sig = new Intl.NumberFormat(LOCALE, { maximumSignificantDigits: 4 });
  const rows = targetRows(part);
  const range = (r) => (r.min == null ? '–' : `${sig.format(r.min)} – ${sig.format(r.max)}`);
  const heads = ['tr.reg_target', 'tr.metric.rmse', 'tr.metric.mae', 'tr.metric.r2', 'tr.metric.support', 'tr.reg_range'];
  const table = el('div', { class: 'tr-table-wrap' }, el('table', { class: 'tr-table' },
    el('caption', { class: 'sr-only' }, t('tr.reg_targets')),
    el('thead', null, el('tr', null, ...heads.map((k) => el('th', { scope: 'col' }, t(k))))),
    el('tbody', null, ...rows.map((r) => el('tr', null,
      el('th', { scope: 'row', title: r.name }, r.name),
      cell(r.rmse, sig.format), cell(r.mae, sig.format), cell(r.r2, (v) => sig.format(Math.round(v * 1000) / 1000)),
      cell(r.count, num), el('td', null, range(r)))))));
  const drawn = rows.slice(0, MAX_CHARTS).map((r) => scatterChart(r.name, pairsOf(part, r.name), r.r2)).filter(Boolean);
  return el('div', { class: 'tr-block tr-regression' },
    el('h4', null, t('tr.reg_targets')),
    el('p', { class: 'muted tr-note' }, t('tr.reg_help')),
    /_norm$/.test(selection || '') ? el('p', { class: 'muted tr-note', id: 'tr-reg-selection' }, t('tr.reg_selection_norm', { metric: t(`tr.metric.${selection.replace(/_norm$/, '')}`) })) : null,
    table,
    drawn.length ? el('div', { class: 'tr-charts tr-scatters' }, ...drawn) : null,
    rows.length > MAX_CHARTS && drawn.length ? el('p', { class: 'muted tr-note' }, t('tr.reg_shown', { n: MAX_CHARTS, total: num(rows.length) })) : null);
}
