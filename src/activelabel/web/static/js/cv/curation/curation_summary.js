// @ts-check
/* Step 3, Curation: what the summary of the analysis says (were the images measured, which ones have an issue). */

/** @typedef {import('./curation.js').CurationState} CurationState */

/**
 * Whether the images were measured.
 * @param {CurationState} state The step.
 * @returns {boolean} True when the summary has measured images.
 */
export function analyzed(state) {
  return !!state.summary && ((state.summary.totals || {}).measured || 0) > 0;
}
/**
 * The ids of every image with an issue (the union of the per-issue lists).
 * @param {CurationState} state The step.
 * @returns {string[]|null} The ids, or null when there is none.
 */
export function flaggedIds(state) {
  const ids = new Set();
  Object.values((state.summary && state.summary.issue_ids) || {}).forEach((l) => l.forEach((x) => ids.add(x)));
  return ids.size ? [...ids] : null;
}
