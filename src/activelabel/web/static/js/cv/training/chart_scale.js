// @ts-check
/* Scales of the training charts (#713): the top of an axis that is not stretched by a few huge first values (the
   first epoch of a run from scratch can have an RMSE a hundred times the later ones and would flatten the curve),
   and round tick values for an axis. Pure functions, no DOM. */

/** A value this many times above the median of the curve is far off the rest of it. */
const OUTLIER_FACTOR = 5;
/** Fewer values than this have no outlier worth leaving out. */
const MIN_VALUES = 4;

/** The top of the axis of a chart of non-negative values and the positions (in the order given) of the values
 *  above it. The values more than `OUTLIER_FACTOR` times the median are left out of the scale, fewer than half of
 *  them, the largest first, so a first epoch of 900 over later ones of 10 does not flatten the curve. Values that
 *  are not finite are ignored; fewer than `MIN_VALUES` values are never clipped.
 *  @param {number[]} values
 *  @returns {{top: number, clipped: number[]}} `top` is the largest value kept (0 without values). */
export function axisTop(values) {
  const known = values.map((v, i) => [v, i]).filter(([v]) => Number.isFinite(v));
  const sorted = known.map(([v]) => v).sort((a, b) => b - a);
  if (sorted.length < MIN_VALUES) return { top: sorted[0] || 0, clipped: [] };
  const limit = OUTLIER_FACTOR * sorted[Math.floor(sorted.length / 2)];
  let drop = 0;
  while (drop < Math.ceil(sorted.length / 2) - 1 && sorted[drop] > limit) drop += 1;
  const top = sorted[drop];
  return { top, clipped: known.filter(([v]) => v > top).map(([, i]) => i) };
}

/** The round step between the ticks of [lo, hi]: the smallest of 1, 2 or 5 times a power of ten that gives at most
 *  `count` intervals.
 *  @param {number} lo The bottom of the range.
 *  @param {number} hi The top of the range.
 *  @param {number} [count] About how many intervals.
 *  @returns {number} The step; NaN when the range is empty or not finite. */
export function niceStep(lo, hi, count = 4) {
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) return Number.NaN;
  const raw = (hi - lo) / count;
  const power = 10 ** Math.floor(Math.log10(raw));
  return /** @type {number} */ ([1, 2, 5, 10].map((m) => m * power).find((s) => s >= raw));
}

/** Round tick values inside [lo, hi]: about `count` of them, spaced 1, 2 or 5 times a power of ten.
 *  @param {number} lo The bottom of the range.
 *  @param {number} hi The top of the range.
 *  @param {number} [count] About how many intervals.
 *  @returns {number[]} Ascending; empty when the range is empty or not finite. */
export function niceTicks(lo, hi, count = 4) {
  const step = niceStep(lo, hi, count);
  if (Number.isNaN(step)) return [];
  const ticks = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) ticks.push(Number(v.toPrecision(12)));
  return ticks;
}
