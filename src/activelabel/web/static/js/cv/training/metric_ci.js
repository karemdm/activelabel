// @ts-check
/* The 95 % confidence interval of the main test metric (#964): the worker draws the test images again 200 times
 * (fixed seed) and keeps the 2.5th and 97.5th percentiles of the metric as `test.ci` ({metric, level, low, high,
 * resamples, discarded, images}). It measures how much the value depends on which images are in the test part,
 * not the variation between seeds. Results made before it have no `ci` and show their values alone. */
import { el } from '../../shell/dom.js';
import { explained } from '../../shell/explained.js';
import { fmtMetric, num, t, tn } from '../../shell/i18n.js';

/** The interval of a part's results for one metric, or null (none recorded): its entry in `cis` (an interval per
 *  metric, #4235: the server adds the macro F1 of a classification from its confusion matrix), else `ci`.
 *  @param {object|null|undefined} part The results of a part (`val` or `test`).
 *  @param {string} metric The metric key.
 *  @returns {object|null} The interval. */
export function ciOf(part, metric) {
  const p = /** @type {any} */ (part || {});
  const both = (ci) => ci && typeof ci.low === 'number' && typeof ci.high === 'number';
  const own = (p.cis || {})[metric];
  if (both(own)) return own;
  return both(p.ci) && p.ci.metric === metric ? p.ci : null;
}

/** "95 % CI: 0.780–0.840". */
export const ciText = (ci) => t('ci.range', { level: num(Math.round((ci.level || 0.95) * 100)), low: fmtMetric(ci.low), high: fmtMetric(ci.high) });

/** The line under a part's numbers: how the interval was made and what it measures.
 *  @param {{resamples: number, images: number, discarded?: number, part?: string}} ci The interval (`part: 'val'`: drawn
 *    from the validation images).
 *  @returns {string} The line. */
export function ciNote(ci) {
  const val = ci.part === 'val';
  const drawn = t(val ? 'ci.note_val' : 'ci.note', { resamples: num(ci.resamples), total: num(ci.images) });
  return ci.discarded ? `${drawn} ${tn(val ? 'ci.discarded_val' : 'ci.discarded', ci.discarded, { n: num(ci.discarded) })}` : drawn;
}

/* Every metric with its 95 % interval and n (#4102), as the CL writes them ("0.78 (0.61 to 0.90), 24 images",
 * version-card.js and shell/measure.js `rangeText`): the bootstrap interval the worker recorded, else, for an
 * accuracy, the Wilson interval of the share of images right (ported from the CL's ml/measure/measure.py
 * `wilson_interval`; the server has the same in training/runs/reading.py). Below the floor of images the reading
 * says "Not enough data (n 8)" first and keeps the value and its interval beside it, in grey: a 0.000 on 8 images
 * points at a class or split error. */

/** Fewer images than this and a value changes a lot with one image more or less (training/runs/reading.py FLOOR). */
export const FLOOR = 10;
/** The metrics that are a share of the images measured, so a Wilson interval fits them. */
const SHARES = ['accuracy'];
const Z95 = 1.959963984540054;

/**
 * The Wilson 95 % interval of a share.
 * @param {number} share The share (0 to 1).
 * @param {number} n How many items it was measured on (at least 1).
 * @returns {{low: number, high: number}} The interval, inside 0 to 1.
 */
export function wilson(share, n) {
  const z2 = Z95 * Z95;
  const centre = (share + z2 / (2 * n)) / (1 + z2 / n);
  const half = (Z95 * Math.sqrt((share * (1 - share)) / n + z2 / (4 * n * n))) / (1 + z2 / n);
  return { low: Math.max(0, centre - half), high: Math.min(1, centre + half) };
}

/**
 * The images a part was measured on: `images`, else the sum of its confusion matrix (not the one of a semantic
 * segmentation, which counts pixels).
 * @param {any} part The results of a part.
 * @returns {number|null} The count, or null.
 */
export function partImages(part) {
  if (!part) return null;
  if (Number.isInteger(part.images)) return part.images;
  if ('pixel_accuracy' in part) return null;
  const m = part.confusion_matrix;
  return Array.isArray(m) && m.every(Array.isArray) ? m.flat().reduce((a, v) => a + (Number(v) || 0), 0) : null;
}

/**
 * @typedef {object} Reading
 * @property {number} value The value.
 * @property {number|null} n What it was measured on.
 * @property {number|null} low The low end of the interval (null: none).
 * @property {number|null} high The high end.
 * @property {string|null} interval `bootstrap`, `wilson` or null.
 * @property {boolean} short Under the floor.
 * @property {number} floor The floor.
 * @property {object|null} [ci] The bootstrap interval, for its note.
 */

/**
 * How a value reads with its interval and n.
 * @param {number|null|undefined} value The value.
 * @param {number|null|undefined} n What it was measured on.
 * @param {{metric?: string, ci?: object|null, share?: number|null}} [o] The metric (an accuracy gets a Wilson interval
 *   over n), the bootstrap interval when one was recorded, or `share`: what another share was counted over (the
 *   objects of a class for its recall, the predictions of a class for its precision).
 * @returns {Reading|null} The reading, or null without a value.
 */
export function readingOf(value, n, o = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const count = Number.isInteger(n) ? /** @type {number} */ (n) : null;
  const ci = /** @type {any} */ (o.ci);
  const over = Number.isInteger(o.share) ? o.share : SHARES.includes(o.metric || '') ? count : null;
  const share = !(ci && typeof ci.low === 'number') && over ? wilson(Math.min(1, Math.max(0, value)), /** @type {number} */ (over)) : null;
  const interval = ci && typeof ci.low === 'number' ? (ci.bound === 'wilson' ? 'wilson' : 'bootstrap') : share ? 'wilson' : null;
  const drawn = ci && typeof ci.low === 'number';
  const low = drawn ? ci.low : share ? share.low : null;
  const high = drawn ? ci.high : share ? share.high : null;
  return { value, n: count, low, high, interval, short: count != null && count < FLOOR, floor: FLOOR, ci: interval === 'bootstrap' ? ci : null };
}

/**
 * How one metric of a part reads.
 * @param {any} part The results of a part (`val` or `test`).
 * @param {string} metric The metric key.
 * @returns {Reading|null} The reading, or null when the part has no number for it.
 */
export function partReading(part, metric) {
  return readingOf((part || {})[metric], partImages(part), { metric, ci: ciOf(part, metric) });
}

/**
 * How one metric of a class reads (#4102): n is its support (images, or objects of a detector); a recall is a share
 * of that support and a precision a share of what the model gave the class, so both get a Wilson interval.
 * @param {Record<string, any>} row The metrics of the class (`precision`, `recall`, `f1`, `support`...).
 * @param {string} k The metric key.
 * @returns {Reading|null} The reading, or null without a value.
 */
export function classReading(row, k) {
  const support = Number.isInteger(row.support) ? row.support : null;
  const given = row.precision > 0 && row.recall > 0 && support ? Math.round((row.recall * support) / row.precision) : null;
  const share = k === 'recall' ? support : k === 'precision' ? given : null;
  return readingOf(row[k], support, { share });
}

/**
 * The reading as one line: "0.780 (0.610 to 0.900), n 24", or "Not enough data (n 8) · 0.000 (0.000 to 0.370)".
 * @param {Reading} r The reading.
 * @returns {string} The text.
 */
export function readingText(r) {
  const value = valueText(r);
  if (r.short) return `${t('ci.short', { n: num(r.n || 0) })} · ${value}`;
  return r.n == null ? value : t('ci.with_n', { value, n: num(r.n) });
}

/** The value with its interval: "0.780 (0.610 to 0.900)". */
const valueText = (r) => (r.low == null ? fmtMetric(r.value) : t('ci.value', { value: fmtMetric(r.value), low: fmtMetric(r.low), high: fmtMetric(r.high) }));

/**
 * What the tooltip of a reading says: how its interval was made and, under the floor, the floor.
 * @param {Reading} r The reading.
 * @returns {string} The text ('' when there is nothing to add).
 */
export function readingTip(r) {
  const how = r.interval === 'bootstrap' ? (r.ci ? ciNote(r.ci) : '') : r.interval === 'wilson' ? tn('ci.wilson', r.n || 0, { n: num(r.n || 0) }) : '';
  return [r.short ? t('ci.floor', { floor: num(r.floor) }) : '', how].filter(Boolean).join(' ');
}

/**
 * A reading drawn in a cell or a card: the value, its interval and n; under the floor, "Not enough data (n 8)"
 * first and the value with its interval beside it in grey. The tooltip says how the interval was made and the floor.
 * @param {Reading|null} r The reading.
 * @param {{n?: boolean}} [o] `n: false` leaves the n out (a table with a column of n already): its row carries the
 *   mark of a short reading ({@link shortMark}), so a cell under the floor shows only the value and its interval, in grey.
 * @returns {HTMLElement|string} The node, or an en dash without a reading.
 */
export function readingNode(r, o = {}) {
  if (!r) return '—';
  const value = valueText(r);
  if (r.short && o.n === false) {
    return explained(el('span', { class: 'ci-reading is-short', 'data-short': 'true' }, el('span', { class: 'ci-value ci-grey muted' }, fmtMetric(r.value)),
      r.low == null ? null : el('span', { class: 'ci-range muted' }, ` ${t('ci.range_only', { low: fmtMetric(r.low), high: fmtMetric(r.high) })}`)), readingTip(r));
  }
  const node = r.short
    ? el('span', { class: 'ci-reading is-short', 'data-short': 'true' },
      el('strong', { class: 'ci-short' }, t('ci.short', { n: num(r.n || 0) })), ' ', el('span', { class: 'ci-grey muted' }, value))
    : el('span', { class: 'ci-reading' }, el('span', { class: 'ci-value' }, fmtMetric(r.value)),
      r.low == null ? null : el('span', { class: 'ci-range muted' }, ` ${t('ci.range_only', { low: fmtMetric(r.low), high: fmtMetric(r.high) })}`),
      o.n === false || r.n == null ? null : el('span', { class: 'ci-n muted' }, ` ${t('ci.n', { n: num(r.n) })}`));
  return explained(node, readingTip(r));
}

/**
 * The mark of a table row measured on too few images (#4102): "Not enough data (n 4)" under its name, the floor in
 * its tooltip. The row also gets the class `is-short`.
 * @param {number} n What the row was measured on.
 * @returns {HTMLElement} The mark.
 */
export function shortMark(n) {
  return explained(el('span', { class: 'ci-short ci-mark' }, t('ci.short', { n: num(n) })), t('ci.floor', { floor: num(FLOOR) }));
}
