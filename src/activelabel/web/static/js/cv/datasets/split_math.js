// @ts-check
/* The Data split step, the pure parts: shares of the parts as whole percentages, the texts of their sums, the limits of
 * the form and the counts of what changed in the labels since a version was made. */
import { t, tn } from '../../shell/i18n.js';

/**
 * Whole percentages of some counts that add up to 100 (largest remainder; equal remainders go to the smaller, then the
 * first parts), so the legend, the line under the fields and the warnings show the same numbers (#1771).
 * @param {number[]} counts The counts of the parts.
 * @returns {number[]} The percentages, in the same order (all zeros when the total is 0).
 */
export function sharesOf(counts) {
  const total = counts.reduce((a, n) => a + n, 0);
  if (!(total > 0)) return counts.map(() => 0);
  const raw = counts.map((n) => (n / total) * 100);
  const out = raw.map(Math.floor);
  const left = 100 - out.reduce((a, n) => a + n, 0);
  const order = raw.map((r, i) => ({ i, rest: Number((r - out[i]).toFixed(9)) })).sort((a, b) => b.rest - a.rest || counts[a.i] - counts[b.i] || a.i - b.i);
  order.slice(0, left).forEach(({ i }) => { out[i] += 1; });
  return out;
}
/** What a number field holds when it is a whole number, else NaN: "70.5", "1e2" and "" are not (parseInt would
 *  have cut them to 70, 1 and NaN while the field kept showing what was typed). */
export const wholeNumber = (text) => (/^\s*[+-]?\d+\s*$/.test(String(text)) ? parseInt(String(text), 10) : NaN);
/** The most folds of a K-fold version (the server takes 2 to 10). */
export const MAX_K = 10;
/** The largest share (%) of the test part with K-fold (`MAX_KFOLD_TEST` of the server). */
export const MAX_KFOLD_TEST = 90;
/** The widest safety gap around the val/test segments of a video, in seconds. */
export const MAX_GAP_SECONDS = 3600;
/** The deepest folder level that groups images. */
export const MAX_FOLDER_LEVEL = 10;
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
 *  K-fold version or one without sizes; groups of images can make it differ from what was asked (#544).
 *  @param {{sizes?: {train?: number, val?: number, test?: number, folds?: number[]}}} version The version.
 *  @returns {string} The text, or ''. */
export function realSplitText(version) {
  const sizes = version.sizes || {};
  if (Array.isArray(sizes.folds)) return '';
  const counts = ['train', 'val', 'test'].filter((p) => sizes[p] != null).map((p) => Number(sizes[p]) || 0);
  if (!(counts.length > 1 && counts.some((n) => n > 0))) return '';
  return `${sharesOf(counts).join('/')} %`;
}
/** The line under the fields once the preview shows a split that is not the one asked for (#1092): groups of images
 *  and rare classes can move more than two points, and so can the safety gap of short videos or the parts kept from
 *  another version. Empty when the split matches what was asked.
 *  @param {{train?: number, val?: number, test?: number, folds?: number[]}} sizes The parts of the preview, as counts.
 *  @param {number[]} asked The shares asked: `[train, val, test]`, or `[test]` for K-fold.
 *  @param {''|'gap'|'inherit'} [cause] What moved them: the frames left out by the safety gap of the videos, the parts
 *    of the version it starts from, or '' for groups and rare classes.
 *  @returns {string} The text to show instead of the asked shares, or ''. */
export function realSumText(sizes, asked, cause = '') {
  const kfold = asked.length === 1;
  if (kfold !== Array.isArray(sizes.folds)) return '';   // the preview does not describe the mode asked for
  const real = kfold
    ? sharesOf([...sizes.folds, Number(sizes.test) || 0]).slice(-1)
    : sharesOf([Number(sizes.train) || 0, Number(sizes.val) || 0, Number(sizes.test) || 0]);
  if (!asked.every(Number.isFinite) || !real.some((n) => n > 0) || real.every((n, i) => Math.abs(n - asked[i]) <= 2)) return '';
  const suffix = cause === 'gap' || cause === 'inherit' ? `_${cause}` : '';
  return kfold ? t(`ds.sum_real_kfold${suffix}`, { asked: asked[0], real: real[0] }) : t(`ds.sum_real_split${suffix}`, { asked: asked.join('/'), real: real.join('/') });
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
export const staleCount = (v) => { const s = v.stale || {}; return ['changed_images', 'added', 'removed', 'excluded', 'restored', 'outside'].reduce((n, k) => n + (s[k] || 0), 0); };
