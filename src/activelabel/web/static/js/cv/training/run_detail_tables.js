// @ts-check
/* The Training step, the tables of a run's detail: its results by part (numbers, curves, confusion matrix, per class)
 * and its configuration as YAML. They only build nodes and text from the data of a run. */
import { regressionBlock } from '../regression_results.js';
import { sizeBlock } from '../size_results.js';
import { curvesBlock, objectConfusion } from '../training_curves.js';
import { metricName } from '../names.js';
import { el } from '../../shell/dom.js';
import { fmtMetric, num, t, tn } from '../../shell/i18n.js';

// ---------------------------------------------------------------- charts and tables (no libraries)
export function confusionTable(matrix, classes) {
  const n = classes.length;
  const rowSum = matrix.map((row) => row.reduce((a, b) => a + b, 0));
  const colSum = classes.map((_, j) => matrix.reduce((a, row) => a + (row[j] || 0), 0));
  let keep = classes.map((_, i) => i).filter((i) => rowSum[i] > 0 || colSum[i] > 0);
  if (!keep.length) return null;
  const LIMIT = 40;
  const total = keep.length;
  if (total > LIMIT) keep = keep.sort((a, b) => rowSum[b] + colSum[b] - rowSum[a] - colSum[a]).slice(0, LIMIT).sort((a, b) => a - b);
  const cell = (i, j) => {
    const v = (matrix[i] || [])[j] || 0;
    const share = rowSum[i] ? v / rowSum[i] : 0;
    return el('td', { class: `tr-cell${i === j ? ' diag' : ''}${v === 0 ? ' zero' : ''}`, style: v ? `--share:${Math.round(share * 55)}%` : null, title: `${classes[i]} → ${classes[j]}: ${v}` }, v ? num(v) : '·');
  };
  return el('div', { class: 'tr-block' },
    el('h4', null, t('tr.confusion')),
    el('p', { class: 'muted tr-note' }, t('tr.confusion_help'), total > LIMIT ? ` ${t('tr.shown_of', { n: LIMIT, total: num(total) })}` : ''),
    el('div', { class: 'tr-table-wrap' }, el('table', { class: 'tr-table tr-confusion' },
      el('caption', { class: 'sr-only' }, t('tr.confusion')),
      el('thead', null, el('tr', null, el('th', { scope: 'col', class: 'corner' }, t('tr.actual_vs_pred')), ...keep.map((j) => el('th', { scope: 'col', title: classes[j] }, classes[j])))),
      el('tbody', null, ...keep.map((i) => el('tr', null, el('th', { scope: 'row', title: classes[i] }, classes[i]), ...keep.map((j) => cell(i, j))))))),
    n > keep.length && total <= LIMIT ? el('p', { class: 'muted tr-note' }, tn('tr.hidden_classes', n - keep.length)) : null);
}

export function perClassTable(per) {
  const rows = Object.entries(per || {}).filter(([, v]) => v && typeof v === 'object');
  if (!rows.length) return null;
  const order = ['precision', 'recall', 'f1', 'support'];
  const keys = [];
  rows.forEach(([, v]) => Object.keys(v).forEach((k) => { if (!keys.includes(k) && typeof v[k] === 'number') keys.push(k); }));
  keys.sort((a, b) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99));
  const shown = rows.filter(([, v]) => !('support' in v) || v.support > 0 || keys.some((k) => k !== 'support' && v[k] > 0));
  const fmtCell = (k, v) => (k === 'support' || (Number.isInteger(v) && v > 1) ? num(v) : fmtMetric(v));
  return el('div', { class: 'tr-block' },
    el('h4', null, t('tr.per_class')),
    el('div', { class: 'tr-table-wrap' }, el('table', { class: 'tr-table' },
      el('thead', null, el('tr', null, el('th', { scope: 'col' }, t('tr.class')), ...keys.map((k) => el('th', { scope: 'col' }, k === 'support' ? t(keys.includes('iou') ? 'tr.support.pixels' : keys.includes('ap50') ? 'tr.support.objects' : 'tr.metric.support') : metricName(k))))),
      el('tbody', null, ...shown.map(([name, v]) => el('tr', null, el('th', { scope: 'row', title: name }, name), ...keys.map((k) => el('td', null, v[k] == null ? '' : fmtCell(k, v[k])))))))));
}

export function partResults(part, selection = '') {
  const scalars = Object.entries(part).filter(([k, v]) => typeof v === 'number' && k !== 'suggested_threshold');   // in the curves
  const classes = part.classes || Object.keys(part.per_class || {});
  return el('div', { class: 'tr-part' },
    scalars.length ? el('dl', { class: 'tr-stats' }, ...scalars.map(([k, v]) => el('div', { class: 'tr-stat' }, el('dt', null, metricName(k)), el('dd', null, k === 'images' ? num(v) : fmtMetric(v))))) : null,
    regressionBlock(part, selection),
    curvesBlock(part),
    sizeBlock(part),
    objectConfusion(part),
    Array.isArray(part.confusion_matrix) ? confusionTable(part.confusion_matrix, classes) : null,
    perClassTable(part.per_class));
}

// ---------------------------------------------------------------- YAML (built here from the config object)
function yamlScalar(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  const s = String(v);
  return /^[A-Za-z][\w.-]*$/.test(s) && !/^(true|false|null|yes|no|on|off|y|n)$/i.test(s) ? s : JSON.stringify(s);
}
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
