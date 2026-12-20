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
 * How many images have a problem (an informative check alone is not one): the server counts them (#1743).
 * @param {CurationState} state The step.
 * @returns {number} The count, 0 when there is none.
 */
export function flaggedCount(state) {
  return (state.summary && state.summary.flagged) || 0;
}
