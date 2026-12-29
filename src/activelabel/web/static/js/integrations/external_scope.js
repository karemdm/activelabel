// @ts-check
/* Annotating in an external tool from the Annotations step: the choice of the images to send. */

import { readItem, writeItem } from '../shell/storage.js';

/** @typedef {import('./external.js').ExternalState} ExternalState */


/**
 * The counts of the project's images.
 * @param {ExternalState} block The step's state.
 * @returns {Record<string, number>} The counts (empty before the project is read).
 */
export function counts(block) {
  return (block.ctx.project && block.ctx.project.counts) || {};
}

/**
 * Whether a tool can be used: FiftyOne always, CVAT once its login is saved.
 * @param {ExternalState} block The step's state.
 * @param {string} tool The tool (`fiftyone` or `cvat`).
 * @returns {boolean} True when it can be used.
 */
export function isReady(block, tool) {
  return tool === 'fiftyone' || !!(block.state.tools[tool] && block.state.tools[tool].configured);
}

/**
 * The ids of the images selected in the curation step.
 * @param {ExternalState} block The step's state.
 * @returns {string[]} The ids.
 */
export function selectedIds(block) {
  return (block.ctx.curationSelected ? block.ctx.curationSelected() : []);
}

/**
 * How many images have no annotation yet.
 * @param {ExternalState} block The step's state.
 * @returns {number} The count.
 */
export function unlabeledCount(block) {
  const c = counts(block);   // `annotated` already holds the images marked empty; the images in progress are annotated in part (#3671)
  return Math.max(0, (c.active || 0) - (c.annotated || 0) - (c.in_progress || 0) - (c.preannotated || 0));
}

/**
 * The kinds of issue that have images, with their counts.
 * @param {ExternalState} block The step's state.
 * @returns {Array<[string, number]>} The `[kind, count]` pairs.
 */
export function issueEntries(block) {
  return Object.entries(block.state.issues).filter(([, n]) => n > 0);
}

/**
 * How many images a scope of FiftyOne has.
 * @param {ExternalState} block The step's state.
 * @param {string} scope The scope (`all`, `unlabeled`, `selected`, `preannotated` or `issue`).
 * @returns {number} The count.
 */
export function scopeCount(block, scope) {
  if (scope === 'all') return counts(block).active || 0;
  if (scope === 'unlabeled') return unlabeledCount(block);
  if (scope === 'selected') return selectedIds(block).length;
  if (scope === 'preannotated') return block.state.pre || 0;
  return Number(block.state.issues[block.state.issue]) || 0;
}

/**
 * Whether a scope of FiftyOne has any image to send.
 * @param {ExternalState} block The step's state.
 * @param {string} scope The scope.
 * @returns {boolean} True when it has some.
 */
export function scopeAvailable(block, scope) {
  return (scope === 'issue' ? issueEntries(block).length > 0 : scopeCount(block, scope) > 0);
}

/**
 * Remembers the scope chosen, for the next visit.
 * @param {ExternalState} block The step's state.
 * @param {string} scope The scope.
 */
export function rememberScope(block, scope) { writeItem(block.scopeKey, scope); }

/**
 * The scope to start with: the one chosen last when it still has images, else all the images.
 * @param {ExternalState} block The step's state.
 * @returns {string} The scope.
 */
export function defaultScope(block) {
  const last = readItem(block.scopeKey);
  return last && last !== 'issue' && scopeAvailable(block, last) ? last : 'all';
}
