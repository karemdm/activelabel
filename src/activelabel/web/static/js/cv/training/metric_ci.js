// @ts-check
/* The 95 % confidence interval of the main test metric (#964): the worker draws the test images again 200 times
 * (fixed seed) and keeps the 2.5th and 97.5th percentiles of the metric as `test.ci` ({metric, level, low, high,
 * resamples, discarded, images}). It measures how much the value depends on which images are in the test part,
 * not the variation between seeds. Results made before it have no `ci` and show their values alone. */
import { fmtMetric, num, t, tn } from '../../shell/i18n.js';

/** The interval of a part's results for one metric, or null (another metric, or none recorded).
 *  @param {object|null|undefined} part The results of a part (`val` or `test`).
 *  @param {string} metric The metric key.
 *  @returns {object|null} The interval. */
export function ciOf(part, metric) {
  const ci = (part || {}).ci;
  return ci && ci.metric === metric && typeof ci.low === 'number' && typeof ci.high === 'number' ? ci : null;
}

/** "95 % CI: 0.780–0.840". */
export const ciText = (ci) => t('ci.range', { level: num(Math.round((ci.level || 0.95) * 100)), low: fmtMetric(ci.low), high: fmtMetric(ci.high) });

/** The line under a part's numbers: how the interval was made and what it measures.
 *  @param {{resamples: number, images: number, discarded?: number}} ci The interval.
 *  @returns {string} The line. */
export function ciNote(ci) {
  const drawn = t('ci.note', { resamples: num(ci.resamples), total: num(ci.images) });
  return ci.discarded ? `${drawn} ${tn('ci.discarded', ci.discarded, { n: num(ci.discarded) })}` : drawn;
}
