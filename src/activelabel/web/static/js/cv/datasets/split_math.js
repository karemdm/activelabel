// @ts-check
/* The Data split step, the pure parts: shares of the parts as whole percentages, the texts of their sums, the limits of
 * the form and the counts of what changed in the labels since a version was made. */
import { t, tn } from '../../shell/i18n.js';

/**
 * Whole percentages of some counts that add up to 100 (largest remainder). Equal counts always show the same
 * percentage, so a group of equal counts gets the extra points together or not at all: when the leftover points
 * cannot cover a group, it keeps its rounded-down share and the sum can then fall short of 100.
 * @param {number[]} counts The counts of the parts.
 * @returns {number[]} The percentages, in the same order (all zeros when the total is 0).
 */
export function sharesOf(counts) {
  const total = counts.reduce((a, n) => a + n, 0);
  if (!(total > 0)) return counts.map(() => 0);
  const out = counts.map((n) => Math.floor((n / total) * 100));
  let left = 100 - out.reduce((a, n) => a + n, 0);
  /* the remainders, largest first (then the bigger groups of equal counts); a group that does not fit is left out */
  const groups = [...new Set(counts)].map((n) => {
    const share = (n / total) * 100;
    return { n, at: counts.flatMap((c, i) => (c === n ? [i] : [])), rest: Number((share - Math.floor(share)).toFixed(9)) };
  }).sort((a, b) => b.rest - a.rest || b.at.length - a.at.length || b.n - a.n);
  for (const g of groups) {
    if (g.rest > 0 && g.at.length <= left) { g.at.forEach((i) => { out[i] += 1; }); left -= g.at.length; }
  }
  return out;
}
/** Whether the shares of some counts do not add up to 100, so that they are said to be rounded (#1050). */
export const sharesRounded = (counts) => counts.some((n) => n > 0) && sharesOf(counts).reduce((a, n) => a + n, 0) !== 100;
/** What a number field holds when it is a whole number, else NaN: "70.5", "1e2" and "" are not (parseInt would
 *  have cut them to 70, 1 and NaN while the field kept showing what was typed). */
export const wholeNumber = (text) => (/^\s*[+-]?\d+\s*$/.test(String(text)) ? parseInt(String(text), 10) : NaN);
/** The seeds the server accepts (numpy's generators take 32-bit unsigned integers). */
export const MAX_SEED = 4294967295;
/** The longest note the server stores (characters). */
export const MAX_NOTE = 1000;
/**
 * The line under the K-fold fields: how many folds share the training part ("1 fold", "5 folds"; no K yet gets its own text).
 * @param {number} k The number of folds (not finite while the field holds no number).
 * @param {number} train The images of the training part.
 * @param {number} test The images of the test part.
 * @returns {string} The text.
 */
export function kfoldSumText(k, train, test) {
  return Number.isFinite(k) ? tn('ds.kfold_sum', k, { train, test }) : t('ds.kfold_sum_nok', { train, test });
}
/** The split a version really got, as shares of its images ("60/28/12 %": train / validation / test), or '' for a
 *  K-fold version or one without sizes; groups of images can make it differ from what was asked (#544). */
export function realSplitText(version) {
  const sizes = version.sizes || {};
  if (Array.isArray(sizes.folds)) return '';
  const counts = ['train', 'val', 'test'].filter((p) => sizes[p] != null).map((p) => Number(sizes[p]) || 0);
  if (!(counts.length > 1 && counts.some((n) => n > 0))) return '';
  return `${sharesOf(counts).join('/')} %${sharesRounded(counts) ? ` · ${t('ds.shares_rounded')}` : ''}`;
}
/** The line under the fields once the preview shows a split that is not the one asked for (#1092): groups of images
 *  and rare classes can move more than two points. Empty when the split matches what was asked.
 *  @param {{train?: number, val?: number, test?: number, folds?: number[]}} sizes The parts of the preview, as counts.
 *  @param {number[]} asked The shares asked: `[train, val, test]`, or `[test]` for K-fold.
 *  @returns {string} The text to show instead of the asked shares, or ''. */
export function realSumText(sizes, asked) {
  const kfold = asked.length === 1;
  if (kfold !== Array.isArray(sizes.folds)) return '';   // the preview does not describe the mode asked for
  const real = kfold
    ? sharesOf([...sizes.folds, Number(sizes.test) || 0]).slice(-1)
    : sharesOf([Number(sizes.train) || 0, Number(sizes.val) || 0, Number(sizes.test) || 0]);
  if (!asked.every(Number.isFinite) || !real.some((n) => n > 0) || real.every((n, i) => Math.abs(n - asked[i]) <= 2)) return '';
  return kfold ? t('ds.sum_real_kfold', { asked: asked[0], real: real[0] }) : t('ds.sum_real_split', { asked: asked.join('/'), real: real.join('/') });
}
/** What keeps images together (#609): only videos and near duplicates, the images of one Task, one group of the
 *  similarity map, one folder of the original names or one group of a CSV (#976). */
export const GROUP_MODES = ['none', 'task', 'cluster', 'folder', 'csv'];
/** The largest CSV of groups the dialog reads (bytes). */
export const MAX_GROUP_CSV = 20 * 1024 * 1024;
/** Why the real split differs from the one asked for, as the suffix of its text: a cut-free video says nothing more. */
export const driftReason = (cause) => (cause === 'video' ? '' : ['duplicates', 'task', 'cluster', 'folder', 'csv'].includes(cause) ? `_${cause}` : '_generic');
/**
 * The images whose labels changed, or that were excluded or put back, since the version was made (0 when none); the
 * version keeps the old ones (#636).
 * @param {{stale?: Record<string, number>}} v The version.
 * @returns {number} The images that differ now.
 */
export const staleCount = (v) => { const s = v.stale || {}; return ['changed_images', 'added', 'removed', 'excluded', 'restored'].reduce((n, k) => n + (s[k] || 0), 0); };
