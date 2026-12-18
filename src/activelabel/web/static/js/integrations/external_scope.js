// @ts-check
/* Annotating in an external tool from the Annotations step: the choice of the images to send. */

/** @typedef {import('./external.js').ExternalState} ExternalState */


/**
 * The counts of the project's images.
 * @param {ExternalState} block The step's state.
 */
export function counts(block) {
  return (block.ctx.project && block.ctx.project.counts) || {};
}

/**
 * Whether a tool can be used: FiftyOne always, CVAT once its login is saved.
 * @param {ExternalState} block The step's state.
 */
export function isReady(block, tool) {
  return tool === 'fiftyone' || !!(block.state.tools[tool] && block.state.tools[tool].configured);
}

/**
 * The ids of the images selected in the curation step.
 * @param {ExternalState} block The step's state.
 */
export function selectedIds(block) {
  return (block.ctx.curationSelected ? block.ctx.curationSelected() : []);
}

/**
 * How many images have no annotation yet.
 * @param {ExternalState} block The step's state.
 */
export function unlabeledCount(block) {
  return Math.max(0, (counts(block).active || 0) - (counts(block).annotated || 0) - (counts(block).empty || 0) - (counts(block).preannotated || 0));
}

/**
 * The kinds of issue that have images, with their counts.
 * @param {ExternalState} block The step's state.
 */
export function issueEntries(block) {
  return Object.entries(block.state.issues).filter(([, n]) => n > 0);
}

/**
 * How many images a scope of FiftyOne has.
 * @param {ExternalState} block The step's state.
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
 */
export function scopeAvailable(block, scope) {
  return (scope === 'issue' ? issueEntries(block).length > 0 : scopeCount(block, scope) > 0);
}

/**
 * Remembers the scope chosen, for the next visit.
 * @param {ExternalState} block The step's state.
 */
export function rememberScope(block, scope) { try { localStorage.setItem(block.scopeKey, scope); } catch (err) { /* not remembered */ } }

/**
 * The scope to start with: the one chosen last when it still has images, else all the images.
 * @param {ExternalState} block The step's state.
 */
export function defaultScope(block) {
  let last = null;
  try { last = localStorage.getItem(block.scopeKey); } catch (err) { /* not remembered */ }
  return last && last !== 'issue' && scopeAvailable(block, last) ? last : 'all';
}
