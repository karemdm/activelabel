// @ts-check
/* The statistics of a paired comparison of two replicas runs (#965): the same seeds trained with two
 * configurations, compared seed by seed. The paired t test with the 95 % interval of the mean difference, the
 * exact Wilcoxon signed-rank test (no normality assumed) and Holm's correction when several metrics are
 * compared at once. */

/** Student's t two-sided 95 % quantiles by degrees of freedom 1 to 30 (as `training/runs/replicas.py`). */
const T95 = [12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228,
  2.201, 2.179, 2.160, 2.145, 2.131, 2.120, 2.110, 2.101, 2.093, 2.086,
  2.080, 2.074, 2.069, 2.064, 2.060, 2.056, 2.052, 2.048, 2.045, 2.042];

/** The significance level of the comparison. */
export const ALPHA = 0.05;

/**
 * The two-sided 95 % quantile of Student's t.
 * @param {number} df Degrees of freedom (at least 1).
 * @returns {number} The quantile (1.96 beyond 30).
 */
export function t95(df) {
  return df <= T95.length ? T95[df - 1] : 1.96;
}

/**
 * Natural logarithm of the gamma function (Lanczos approximation).
 * @param {number} x A positive number.
 * @returns {number} ln Γ(x).
 */
export function logGamma(x) {
  const c = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  let y = x;
  const tmp = x + 5.5 - (x + 0.5) * Math.log(x + 5.5);
  let ser = 1.000000000190015;
  for (const k of c) { y += 1; ser += k / y; }
  return -tmp + Math.log((2.5066282746310005 * ser) / x);
}

/**
 * The continued fraction of the incomplete beta function (modified Lentz).
 * @param {number} a First shape.
 * @param {number} b Second shape.
 * @param {number} x Point in [0, 1].
 * @returns {number} The value of the fraction.
 */
export function betaFraction(a, b, x) {
  const tiny = 1e-300;
  let c = 1;
  let d = 1 - ((a + b) * x) / (a + 1);
  d = 1 / (Math.abs(d) < tiny ? tiny : d);
  let h = d;
  for (let m = 1; m <= 200; m += 1) {
    const m2 = 2 * m;
    for (const num of [(m * (b - m) * x) / ((a + m2 - 1) * (a + m2)), (-(a + m) * (a + b + m) * x) / ((a + m2) * (a + m2 + 1))]) {
      d = 1 + num * d;
      d = 1 / (Math.abs(d) < tiny ? tiny : d);
      c = 1 + num / c;
      if (Math.abs(c) < tiny) c = tiny;
      h *= d * c;
    }
    if (Math.abs(d * c - 1) < 1e-12) break;
  }
  return h;
}

/**
 * The regularized incomplete beta function I_x(a, b).
 * @param {number} x Point in [0, 1].
 * @param {number} a First shape.
 * @param {number} b Second shape.
 * @returns {number} The value, from 0 to 1.
 */
export function incompleteBeta(x, a, b) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const front = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  return x < (a + 1) / (a + b + 2) ? (front * betaFraction(a, b, x)) / a : 1 - (front * betaFraction(b, a, 1 - x)) / b;
}

/**
 * The two-sided p-value of a t statistic.
 * @param {number} tValue The statistic.
 * @param {number} df Degrees of freedom.
 * @returns {number} The p-value.
 */
export function tPValue(tValue, df) {
  if (!Number.isFinite(tValue)) return 0;
  return incompleteBeta(df / (df + tValue * tValue), df / 2, 0.5);
}

/**
 * The paired t test of differences.
 * @param {number[]} diffs One difference per seed (B − A).
 * @returns {{n: number, mean: number|null, low: number|null, high: number|null, p: number|null}} The mean
 *   difference, its 95 % interval and the two-sided p-value (null below two seeds; p 1 for no spread at 0).
 */
export function pairedT(diffs) {
  const n = diffs.length;
  const mean = n ? diffs.reduce((s, d) => s + d, 0) / n : null;
  if (n < 2 || mean == null) return { n, mean, low: null, high: null, p: null };
  const sd = Math.sqrt(diffs.reduce((s, d) => s + (d - mean) ** 2, 0) / (n - 1));
  const half = (t95(n - 1) * sd) / Math.sqrt(n);
  if (sd === 0) return { n, mean, low: mean, high: mean, p: mean === 0 ? 1 : 0 };
  return { n, mean, low: mean - half, high: mean + half, p: tPValue(mean / (sd / Math.sqrt(n)), n - 1) };
}

/**
 * The ranks of values from 1, ties given their mean rank.
 * @param {number[]} values The values.
 * @returns {number[]} The rank of each value, in the order of the values.
 */
export function ranks(values) {
  const order = values.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
  const out = new Array(values.length);
  let i = 0;
  while (i < order.length) {
    let j = i;
    while (j + 1 < order.length && order[j + 1][0] === order[i][0]) j += 1;
    for (let k = i; k <= j; k += 1) out[order[k][1]] = (i + j) / 2 + 1;
    i = j + 1;
  }
  return out;
}

/**
 * The exact two-sided Wilcoxon signed-rank test; zero differences are left out, ties take their mean rank.
 * @param {number[]} diffs One difference per seed.
 * @returns {{n: number, p: number|null, minP: number|null}} The differences used, the p-value and the smallest
 *   p-value that many differences can give (null without any).
 */
export function wilcoxon(diffs) {
  const used = diffs.filter((d) => d !== 0);
  const n = used.length;
  if (!n) return { n, p: null, minP: null };
  const doubled = ranks(used.map(Math.abs)).map((r) => Math.round(r * 2));
  const total = doubled.reduce((s, r) => s + r, 0);
  let ways = new Array(total + 1).fill(0);
  ways[0] = 1;
  for (const r of doubled) {
    const next = ways.slice();
    for (let s = r; s <= total; s += 1) next[s] += ways[s - r];
    ways = next;
  }
  const plus = used.reduce((s, d, i) => s + (d > 0 ? doubled[i] : 0), 0);
  const all = 2 ** n;
  const below = ways.slice(0, plus + 1).reduce((s, w) => s + w, 0) / all;
  const above = ways.slice(plus).reduce((s, w) => s + w, 0) / all;
  return { n, p: Math.min(1, 2 * Math.min(below, above)), minP: Math.min(1, 2 / all) };
}

/**
 * Holm's step-down correction of several p-values.
 * @param {Array<number|null>} ps The p-values (null ones are kept null and not counted).
 * @returns {Array<number|null>} The adjusted p-values, in the same order.
 */
export function holm(ps) {
  const known = ps.map((p, i) => [p, i]).filter(([p]) => p != null).sort((a, b) => Number(a[0]) - Number(b[0]));
  const out = ps.map(() => /** @type {number|null} */ (null));
  let running = 0;
  known.forEach(([p, i], k) => {
    running = Math.max(running, Math.min(1, (known.length - k) * Number(p)));
    out[Number(i)] = running;
  });
  return out;
}
