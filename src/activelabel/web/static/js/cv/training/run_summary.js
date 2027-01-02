// @ts-check
/* The figures at the top of the detail of a run (#4105), as the run card of the CL shows them (run-detail.js, `tile`):
 * the epoch (x of y; "x of y done" while it trains), the loss, the best validation value with its epoch (its interval and n, #4102), and the examples with their split into
 * training and validation; under them, the examples of each class the training learned from. */
import { metricName } from '../common/names.js';
import { classColour } from '../common/class_colors.js';
import { el } from '../../shell/dom.js';
import { fmtMetric, num, t } from '../../shell/i18n.js';
import { readingNode, readingOf } from './metric_ci.js';
import { isActiveJob } from '../../shell/job_status.js';

/**
 * One figure: its value, its name and a line under it.
 * @param {string|HTMLElement} value The value, as text or as a reading with its interval.
 * @param {string} value The value.
 * @param {string} [note] The line under the value.
 * @returns {HTMLElement} The tile.
 */
export function tile(label, value, note = '') {
  return el('div', { class: 'stat-tile tr-sum-tile' }, el('dt', null, label), el('dd', null, value), note ? el('dd', { class: 'tr-sum-note' }, note) : null);
}

/**
 * The epochs the run was asked to train.
 * @param {any} r The run.
 * @returns {number|null} The epochs, or null when not known.
 */
export function plannedEpochs(r) {
  const asked = (((r.config || {}).params) || {}).epochs ?? ((r.applied_params || {}).epochs);
  const n = Number(asked);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * The key of the validation curve of the run's metric, else the first validation value besides the loss.
 * @param {any[]} rows The metrics of each epoch.
 * @param {string} metric The metric of the run.
 * @returns {string|undefined} The key (`val_<metric>`).
 */
export function scoreKey(rows, metric) {
  if (rows.some((x) => `val_${metric}` in x)) return `val_${metric}`;
  return Object.keys(rows[rows.length - 1] || {}).find((k) => k.startsWith('val_') && k !== 'val_loss');
}

/**
 * The parts a version gives the training: its training and validation images, or the images of its folds.
 * @param {any} version The dataset version (`sizes`).
 * @returns {{train: number, val: number}|null} The split, or null when the version is not known.
 */
export function splitOf(version) {
  const sizes = version && version.sizes;
  if (!sizes) return null;
  if (Array.isArray(sizes.folds)) {
    const all = sizes.folds.reduce((a, b) => a + Number(b || 0), 0);
    const one = Number(sizes.folds[0] || 0);
    return { train: all - one, val: one };   // each fold trains on the others and checks on itself
  }
  return { train: Number(sizes.train || 0), val: Number(sizes.val || 0) };
}

/**
 * The examples of each class the training learned from: the objects (or images) of each class of the training part,
 * or of every fold of a K-fold version.
 * @param {any} version The dataset version (`stats`, `classes`).
 * @returns {[string, number][]} Each class with its examples, in the order of the version's classes.
 */
export function classExamples(version) {
  const stats = (version && version.stats) || {};
  const parts = Array.isArray(stats.folds) ? stats.folds : [stats.train];
  /** @type {Record<string, number>} */
  const counts = {};
  for (const part of parts) for (const [name, n] of Object.entries((part && part.objects) || {})) counts[name] = (counts[name] || 0) + Number(n || 0);
  const order = [...((version && version.classes) || []), ...Object.keys(counts)];
  return [...new Set(order)].filter((name) => name in counts).map((name) => [name, counts[name]]);
}

/**
 * The four figures of the run and the examples of each class.
 * @param {any} r The run (or the training of a grid shown).
 * @param {string} metric The metric of the run.
 * @param {any} version The dataset version the run trained on (null while unknown).
 * @param {any} project The project (the colors of its classes).
 * @returns {HTMLElement|null} The block, or null for a run without epochs nor version.
 */
export function runSummary(r, metric, version, project) {
  const rows = r.metrics || [];
  const split = splitOf(version);
  if (!rows.length && !split) return null;
  const last = rows[rows.length - 1];
  const total = plannedEpochs(r);
  const key = scoreKey(rows, metric);
  const flagged = [...rows].reverse().find((x) => x.best);
  const bestEpoch = (r.results && r.results.best_epoch) || (r.best && r.best.epoch) || (flagged && flagged.epoch) || null;
  const marked = rows.find((x) => x.epoch === bestEpoch) || null;
  const done = last ? last.epoch : 0;
  const examples = classExamples(version);
  return el('div', { class: 'tr-summary', 'data-testid': 'trd-summary' },
    el('dl', { class: 'stat-tiles tr-sum-tiles' },
      tile(t('tr.sum_epoch'), total ? t(isActiveJob(r) ? 'tr.sum_epoch_done_of' : 'tr.sum_epoch_of', { done: num(done), total: num(total) }) : num(done)),   // while it trains, the epochs done: the status says the one under way (#4617)
      tile(t('tr.chart_loss'), last && last.val_loss != null ? fmtMetric(last.val_loss) : last && last.train_loss != null ? fmtMetric(last.train_loss) : '–'),
      tile(key ? `${metricName(key.slice(4))} (${t('tr.val').toLowerCase()})` : t('tr.val'), marked && key && marked[key] != null ? readingNode(readingOf(marked[key], split ? split.val : null, { metric: key.slice(4) })) : '–', marked && key && marked[key] != null ? t('tr.epoch_n', { n: marked.epoch }) : ''),
      tile(t('tr.sum_examples'), split ? num(split.train + split.val) : '–', split ? t('tr.sum_split', { train: num(split.train), val: num(split.val) }) : '')),
    examples.length ? el('div', { class: 'tr-sum-classes' },
      el('h4', { class: 'tr-subtitle', id: 'trd-classes' }, t('tr.sum_classes')),
      el('ul', { class: 'tr-sum-class-list', 'aria-labelledby': 'trd-classes' },
        ...examples.map(([name, n]) => el('li', null,
          el('span', { class: 'tr-sum-swatch', 'aria-hidden': 'true', style: `background:${classColour(project, name).color}` }),
          el('span', { class: 'tr-sum-class' }, name), el('span', { class: 'num' }, num(n)))))) : null);
}
