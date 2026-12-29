// @ts-check
/* The counts of Datasets, Training and Models for the step bar and the overview. The page reads them at its start
 * without loading the modules of those steps (#2463); each step's `count` reads them through the same functions, and
 * the first read of each list is shared with the step's own first read (#2112). */
import { DEFAULT_SORT, listQuery } from '../training/runs_query.js';
import { api, readOnce } from '../../shell/api.js';

/**
 * What a count needs of the page: the project, the shared state and the redraw of the step bar.
 * @typedef {object} CountPage
 * @property {number|string} projectId The project.
 * @property {*} ctx What the steps share (the counts are written there).
 * @property {() => void} renderStepper Redraws the step bar.
 */

/**
 * Where the first read of a list is kept for the other asker of the same list (the count and the step).
 * @param {*} ctx What the steps share.
 * @param {'runs'|'models'} list The list.
 * @returns {{firstRead?: *}} The holder of that list.
 */
export function firstRead(ctx, list) {
  if (!ctx.firstReads) ctx.firstReads = { runs: {}, models: {} };
  return ctx.firstReads[list];
}

/**
 * Notes whether a list could be read: a list that failed and has no count shows "could not be read" in its step, not "none".
 * @param {CountPage} page The page.
 * @param {'versions'|'runs'|'models'} list The list.
 * @param {boolean} failed Whether the read failed.
 */
function noteRead(page, list, failed) {
  page.ctx.unread = { ...page.ctx.unread, [list]: failed };
}

/** How many of the newest dataset versions the page keeps for the overview and the step bar (#3688). */
export const VERSIONS_PAGE = 50;

/**
 * Reads the dataset versions into `ctx.versions` and `ctx.datasetCount`; a failure leaves the count as it was and
 * marks the list as unread.
 * @param {CountPage} page The page.
 * @returns {Promise<void>} Resolves when read.
 */
export async function countVersions(page) {
  try {
    const d = await api('GET', `/projects/${page.projectId}/datasets?limit=${VERSIONS_PAGE}`);   // the newest ones: the overview lists them (#3688)
    page.ctx.versions = d.versions || [];
    page.ctx.datasetCount = d.total ?? page.ctx.versions.length;
    noteRead(page, 'versions', false);
  } catch (err) { noteRead(page, 'versions', true); }
  page.renderStepper();
}

/**
 * Reads the first page of runs into `ctx.runs`, `ctx.runCount` and `ctx.runActive`; a failure leaves the counts as they were and
 * marks the list as unread.
 * @param {CountPage} page The page.
 * @param {{canShare?: boolean, query?: string}} [how] Whether the read may be shared with the step's own (true
 *   until the step has read its list) and the query of the list (the newest runs first, unfiltered, by default).
 * @returns {Promise<void>} Resolves when read.
 */
export async function countRuns(page, { canShare = true, query = listQuery({}, DEFAULT_SORT, 0) } = {}) {
  try {
    const d = await readOnce(firstRead(page.ctx, 'runs'), canShare, () => api('GET', `/projects/${page.projectId}/runs?${query}`));
    page.ctx.runs = d.runs || [];
    page.ctx.runCount = d.total ?? page.ctx.runs.length;
    page.ctx.runActive = (d.active || []).length;
    noteRead(page, 'runs', false);
  } catch (err) { noteRead(page, 'runs', true); }
  page.renderStepper();
}

/**
 * Reads the models into `ctx.models`, `ctx.modelCount` and `ctx.currentModel`; a failure leaves the counts as they were and
 * marks the list as unread.
 * @param {CountPage} page The page.
 * @param {boolean} [canShare] Whether the read may be shared with the step's own (until the step has read its list).
 * @returns {Promise<void>} Resolves when read.
 */
export async function countModels(page, canShare = true) {
  try {
    const d = await readOnce(firstRead(page.ctx, 'models'), canShare, () => api('GET', `/projects/${page.projectId}/models`));
    page.ctx.models = d.models || [];
    page.ctx.modelCount = page.ctx.models.length;
    page.ctx.currentModel = d.current;
    noteRead(page, 'models', false);
  } catch (err) { noteRead(page, 'models', true); }
  page.renderStepper();
}
