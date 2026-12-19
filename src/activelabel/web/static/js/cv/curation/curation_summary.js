// @ts-check
/* Step 3, Curation: what the summary of the analysis says (were the images measured, which ones have an issue). */

import { INFORMATIVE } from './curation_tiles.js';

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
 * The ids of every image with a problem (the union of the per-issue lists, informative checks left out).
 * @param {CurationState} state The step.
 * @returns {string[]|null} The ids, or null when there is none.
 */
export function flaggedIds(state) {
  const ids = new Set();
  Object.entries((state.summary && state.summary.issue_ids) || {}).forEach(([code, l]) => { if (!INFORMATIVE.includes(code)) l.forEach((x) => ids.add(x)); });
  return ids.size ? [...ids] : null;
}
