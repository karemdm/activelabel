// @ts-check
/* The 95 % confidence interval of the main test metric (#964): the worker draws the test images again 200 times
 * (fixed seed) and keeps the 2.5th and 97.5th percentiles of the metric as `test.ci` ({metric, level, low, high,
 * resamples, discarded, images}). It measures how much the value depends on which images are in the test part,
 * not the variation between seeds. Results made before it have no `ci` and show their values alone. */
import { fmtMetric, num, t, tn } from '../../shell/i18n.js';

/** The interval of a part's results for one metric, or null (another metric, or none recorded). */
export function ciOf(part, metric) {
  const ci = (part || {}).ci;
  return ci && ci.metric === metric && typeof ci.low === 'number' && typeof ci.high === 'number' ? ci : null;
}

/** "95 % CI: 0.780–0.840". */
export const ciText = (ci) => t('ci.range', { level: num(Math.round((ci.level || 0.95) * 100)), low: fmtMetric(ci.low), high: fmtMetric(ci.high) });

/** The line under a part's numbers: how the interval was made and what it measures. */
export function ciNote(ci) {
  const drawn = t('ci.note', { resamples: num(ci.resamples), total: num(ci.images) });
  return ci.discarded ? `${drawn} ${tn('ci.discarded', ci.discarded, { n: num(ci.discarded) })}` : drawn;
}

/**
 * Whether the best value of a row is within the interval of another column: the intervals of the best column
 * and of at least one other overlap, so the difference may come from the choice of test images alone.
 *
 * @param {Array<number|undefined>} values The values of the row.
 * @param {Array<{low: number, high: number}|null>} cis The interval of each column (null: none).
 * @param {number|null} best The best value of the row (see compare.bestOf), null when there is none.
 * @returns {boolean} True when the best column and another column both have an interval and they overlap.
 */
export function withinInterval(values, cis, best) {
  if (best == null) return false;
  const i = values.indexOf(best);
  const top = cis[i];
  if (!top) return false;
  return cis.some((ci, j) => j !== i && ci && values[j] !== best && ci.low <= top.high && top.low <= ci.high);
}
