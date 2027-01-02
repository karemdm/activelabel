// @ts-check
/* The Training step, the tables of a run's detail: its results by part (numbers, curves, confusion matrix, per class)
 * and its configuration as YAML. They only build nodes and text from the data of a run. */
import { classPicker, confusedList, GRID_LIMIT } from './confusion_choice.js';
import { confusionGrid } from './confusion_grid.js';
import { regressionBlock } from './regression_results.js';
import { sizeBlock } from './size_results.js';
import { curvesBlock, objectConfusion } from './training_curves.js';
import { FLOOR, ciNote, ciOf, classReading, partReading, readingNode, shortMark } from './metric_ci.js';
import { metricName } from '../common/names.js';
import { el } from '../../shell/dom.js';
import { fmtMetric, num, t, tn } from '../../shell/i18n.js';

// ---------------------------------------------------------------- charts and tables (no libraries)
/**
 * The confusion matrix of a part: the grid (with a picker of its classes when they do not all fit, #2304) and the
 * pairs of classes the model mixes up most.
 * @param {number[][]} matrix The counts: `matrix[i][j]` is how many of class i were taken for class j.
 * @param {string[]} classes The name of each class, in the order of the matrix.
 * @returns {HTMLElement|null} The block, or null when no class has images or predictions.
 */
export function confusionTable(matrix, classes) {
  const n = classes.length;
  const rowSum = matrix.map((row) => row.reduce((a, b) => a + b, 0));
  const colSum = classes.map((_, j) => matrix.reduce((a, row) => a + (row[j] || 0), 0));
  const keep = classes.map((_, i) => i).filter((i) => rowSum[i] > 0 || colSum[i] > 0);
  if (!keep.length) return null;
  const many = keep.length > GRID_LIMIT;
  return el('div', { class: 'tr-block' },
    el('h4', null, t('tr.confusion')),
    el('p', { class: 'muted tr-note' }, t('tr.confusion_help')),
    ...(many ? classPicker(classes, matrix, keep) : [confusionGrid(classes, matrix, keep)]),
    n > keep.length ? el('p', { class: 'muted tr-note' }, tn('tr.hidden_classes', n - keep.length)) : null,
    confusedList(matrix, classes));
}

/**
 * The table of the metrics per class, or null when there are none.
 * @param {any} per The metrics, by class name.
 * @returns {HTMLElement|null} The table.
 */
export function perClassTable(per) {
  const rows = Object.entries(per || {}).filter(([, v]) => v && typeof v === 'object');
  if (!rows.length) return null;
  const order = ['precision', 'recall', 'f1', 'support'];
  const keys = [];
  rows.forEach(([, v]) => Object.keys(v).forEach((k) => { if (!keys.includes(k) && typeof v[k] === 'number') keys.push(k); }));
  keys.sort((a, b) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99));
  const shown = rows.filter(([, v]) => !('support' in v) || v.support > 0 || keys.some((k) => k !== 'support' && v[k] > 0));
  const pixels = keys.includes('iou');   // a support in pixels: no floor of images, no share (#4102)
  const fmtCell = (k, v, row) => (k === 'support' || (Number.isInteger(v) && v > 1) ? num(v) : pixels ? fmtMetric(v) : readingNode(classReading(row, k), { n: false }));
  const short = (v) => !pixels && Number.isInteger(v.support) && v.support < FLOOR;
  return el('div', { class: 'tr-block' },
    el('h4', null, t('tr.per_class')),
    el('div', { class: 'tr-table-wrap' }, el('table', { class: 'tr-table' },
      el('thead', null, el('tr', null, el('th', { scope: 'col' }, t('tr.class')), ...keys.map((k) => el('th', { scope: 'col' }, k === 'support' ? t(keys.includes('iou') ? 'tr.support.pixels' : keys.includes('ap50') ? 'tr.support.objects' : 'tr.metric.support') : metricName(k))))),
      el('tbody', null, ...shown.map(([name, v]) => el('tr', { class: short(v) ? 'is-short' : null }, el('th', { scope: 'row' }, name, short(v) ? shortMark(v.support) : null), ...keys.map((k) => el('td', null, v[k] == null ? '' : fmtCell(k, v[k], v)))))))));
}

/** The numbers of a part that are no metric measured on its images: they show as they are. */
const PLAIN = ['images', 'loss', 'threshold'];

/**
 * One number of a part's results: a metric with its 95 % interval and n (#4102), a count or a loss as it is.
 * @param {any} part The results of the part.
 * @param {string} k The key.
 * @param {number} v The value.
 * @returns {Node|string} The content of its `dd`.
 */
export function statValue(part, k, v) {
  if (k === 'images') return num(v);
  return PLAIN.includes(k) || /loss/.test(k) ? fmtMetric(v) : readingNode(partReading(part, k));
}

/**
 * The results of one part (validation or test): the metrics, their intervals, the per-class table and the matrix. A
 * regression of several targets (`selection` `rmse_norm` or `mae_norm`) leaves out its RMSE and MAE means: each
 * target's are in their units in the table of targets, a mean of mixed units means nothing (#2598).
 * @param {any} part The results of the part.
 * @param {string} [selection] The metric that chose the best epoch.
 * @returns {HTMLElement} The block.
 */
export function partResults(part, selection = '') {
  const mixed = /_norm$/.test(selection) ? ['rmse', 'mae'] : [];
  const scalars = Object.entries(part).filter(([k, v]) => typeof v === 'number' && k !== 'suggested_threshold' && !mixed.includes(k));   // in the curves
  const classes = part.classes || Object.keys(part.per_class || {});
  const ci = scalars.map(([k]) => ciOf(part, k)).find((c) => c && c.bound !== 'wilson' && c.resamples) || null;   // how the intervals were drawn (#964, #4235)
  return el('div', { class: 'tr-part' },
    scalars.length ? el('dl', { class: 'tr-stats' }, ...scalars.map(([k, v]) => el('div', { class: 'tr-stat' }, el('dt', null, metricName(k)), el('dd', null, statValue(part, k, v))))) : null,
    ci ? el('p', { class: 'muted tr-note tr-ci-note' }, ciNote(ci)) : null,
    regressionBlock(part, selection),
    curvesBlock(part),
    sizeBlock(part),
    objectConfusion(part),
    Array.isArray(part.confusion_matrix) ? confusionTable(part.confusion_matrix, classes) : null,
    perClassTable(part.per_class));
}

/**
 * The mean of each metric over the seeds of replicas (#965), with its 95 % interval, deviation and value per seed.
 * @param {object|null|undefined} rep The `replicas` of the run's results: `seeds`, `incomplete` (the seeds left out
 *   of the mean: a fold of theirs did not finish), and `val` and `test` by metric.
 * @returns {HTMLElement|null} The section, or null when the run has no replicas summary.
 */
export function replicasTable(rep) {
  if (!rep || !(rep.seeds || []).length) return null;
  const rows = ['val', 'test'].flatMap((part) => Object.entries(rep[part] || {}).map(([k, s]) => [part, k, s]));
  if (!rows.length) return null;
  const cols = ['tr.replicas_part', 'tr.replicas_metric', 'tr.replicas_mean', 'tr.replicas_ci', 'tr.replicas_sd', 'tr.replicas_values'];
  return el('section', { class: 'tr-section', 'aria-labelledby': 'trd-replicas', 'data-testid': 'tr-replicas' },
    el('h3', { id: 'trd-replicas', class: 'section-title' }, t('tr.replicas_title')),
    el('p', { class: 'muted tr-note' }, t('tr.replicas_help', { seeds: rep.seeds.join(', ') })),
    (rep.incomplete || []).length   // a seed that lost a fold is out of the mean (#4525): said, so no seed goes missing unseen (#4615)
      ? el('p', { class: 'tr-note', 'data-testid': 'tr-replicas-incomplete' }, tn('tr.replicas_incomplete', rep.incomplete.length, { seeds: rep.incomplete.join(', ') }))
      : null,
    el('div', { class: 'tr-table-wrap' }, el('table', { class: 'tr-table' },
      el('caption', { class: 'sr-only' }, t('tr.replicas_title')),
      el('thead', null, el('tr', null, ...cols.map((k) => el('th', { scope: 'col' }, t(k))))),
      el('tbody', null, ...rows.map(([part, k, s]) => el('tr', null,
        el('td', null, t(`tr.${part}`)),
        el('th', { scope: 'row' }, metricName(k)),
        el('td', { class: 'num' }, el('strong', null, s.mean == null ? '—' : fmtMetric(s.mean))),
        el('td', { class: 'num' }, s.low == null ? '—' : `${fmtMetric(s.low)} – ${fmtMetric(s.high)}`),
        el('td', { class: 'num' }, s.sd == null ? '—' : fmtMetric(s.sd)),
        el('td', { class: 'muted' }, (s.values || []).map((v) => fmtMetric(v)).join(' · '))))))));
}

// ---------------------------------------------------------------- YAML (built here from the config object)
/**
 * One value as it is written in YAML.
 * @param {any} v The value.
 * @returns {string} The text.
 */
function yamlScalar(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  const s = String(v);
  return /^[A-Za-z][\w.-]*$/.test(s) && !/^(true|false|null|yes|no|on|off|y|n)$/i.test(s) ? s : JSON.stringify(s);
}
/**
 * An object as YAML text, as the config of a run is shown.
 * @param {object} obj The object.
 * @param {string} [pad] The indent.
 * @returns {string} The text.
 */
export function toYaml(obj, pad = '') {
  const lines = [];
  for (const [k, v] of Object.entries(obj)) {
    if (Array.isArray(v)) lines.push(`${pad}${k}: [${v.map(yamlScalar).join(', ')}]`);
    else if (v && typeof v === 'object') {
      if (Object.keys(v).length) { lines.push(`${pad}${k}:`); lines.push(toYaml(v, `${pad}  `)); } else lines.push(`${pad}${k}: {}`);
    } else lines.push(`${pad}${k}: ${yamlScalar(v)}`);
  }
  return lines.join('\n');
}
