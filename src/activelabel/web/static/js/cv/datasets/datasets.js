// @ts-check
/* Step 4, Data split: the frozen dataset versions (train / validation / test or k folds), making a new one
 * with its checks, and what changed in the labels since a version was made. */
import { downloadFinished, markExporting } from './export.js';
import { api, errorParams } from '../../shell/api.js';
import { confirmDialog, once, returnFocus } from '../../shell/dialogs.js';
import { add, el, fill, icon } from '../../shell/dom.js';
import { t, tn } from '../../shell/i18n.js';
import { onLanguage } from '../../shell/language.js';
import { toast, toastError } from '../../shell/toast.js';
import { emptyState, errorState, nextStep } from '../../shell/widgets.js';
import { openNewVersion } from './new_version.js';
import { pager } from '../../shell/pager.js';
import { VERSIONS_PAGE, countVersions } from '../project/step_counts.js';
import { normSizes, trainBlockReason } from './version_card.js';
import { editVersionNote } from './version_note.js';
import { versionsTable } from './versions_table.js';

/** How often the list is read again while the leaks of a version are checked in the background (#3124). */
const LEAK_POLL_MS = 3000;

/**
 * What the project page gives this step.
 * @typedef {object} DatasetsPage
 * @property {Record<string, any>} ctx The context the steps share (`jobs`, `watchers`, `panels`, `versions`, ...).
 * @property {number} projectId The project.
 * @property {() => void} renderStepper Draws the step bar again.
 * @property {(tab: string, scroll?: boolean) => void} showTab Opens another step.
 * @property {() => Promise<void>} [refreshCounts] Reads the project again for the counts at the top of the page.
 */

/**
 * What the step keeps: the page's fields, its nodes, the versions read and how the list is drawn.
 * @typedef {object} DatasetsState
 * @property {DatasetsPage} page What the project page gives the step.
 * @property {Record<string, any>} ctx The context the steps share.
 * @property {number} projectId The project.
 * @property {() => void} renderStepper Draws the step bar again.
 * @property {(tab: string, scroll?: boolean) => void} showTab Opens another step.
 * @property {HTMLElement} node The step's section.
 * @property {{node: HTMLElement, mounted: boolean, [fn: string]: any}} panel What the page calls (`mount`, `refresh`, `count`, ...).
 * @property {HTMLElement} listBox Where the list of versions is drawn.
 * @property {boolean} loaded Whether the list was read at least once.
 * @property {ReturnType<typeof setTimeout>} [leakTimer] The wait before the list is read again while leaks are checked.
 * @property {{version: number, [field: string]: any}[]} versions The versions of the page shown, newest first.
 * @property {number} total How many versions the project has, on every page.
 * @property {number} pageNo The page of versions shown (0-based).
 * @property {Set<number>} open The versions unfolded.
 * @property {{key: string, dir: 'ascending'|'descending'}} sort The column the whole list is sorted by (the server does it, a page at a time).
 * @property {HTMLButtonElement} newBtn The "New version" button of the header.
 * @property {(trigger: HTMLElement|null, from?: {version: number}|null) => Promise<void>} openNew Opens the dialog of a new version.
 * @property {() => Promise<void>} reload Reads the list again.
 * @property {() => unknown} refreshCounts Reads the counts at the top of the page again.
 * @property {(v: {version: number}) => Promise<void>} remove Deletes a version after asking.
 * @property {(v: {version: number}) => Promise<void>} editNote Edits the note of a version (#1771).
 */

/**
 * The Data split step: the list of dataset versions and the dialog that makes a new one.
 * @param {DatasetsPage} page What the project page gives each step.
 * @returns {object} The panel: its `node` and the functions the page calls (`mount`, `refresh`, `count`, ...).
 */
export function datasetsPanel(page) {
  const state = /** @type {DatasetsState} */ ({
    page, ctx: page.ctx, projectId: page.projectId, renderStepper: page.renderStepper, showTab: page.showTab,
  });
  buildPanel(state);
  return state.panel;
}

/**
 * Makes the step's nodes and the functions the page calls.
 * @param {DatasetsState} state The step.
 */
function buildPanel(state) {
  state.node = el('section', { class: 'panel', id: 'panel-datasets', 'aria-labelledby': 'h-datasets' });
  state.panel = { node: state.node, mounted: false };
  onLanguage(state.node, () => draw(state));   // the cards join names, numbers and dates in their labels
  state.listBox = el('div', { class: 'ds-list' }, el('p', { class: 'sr-only', role: 'status' }, t('common.loading')));   // read aloud only: the panel shows its skeleton meanwhile (#4571)
  state.loaded = false; // until the list is read the box says so, instead of showing "no version" or nothing
  state.versions = [];
  state.total = 0;
  state.pageNo = 0;
  state.open = new Set();   // the versions unfolded (the newest at first)
  state.sort = { key: 'version', dir: 'descending' };
  state.ctx.watchers.push(() => { downloadFinished(state.projectId, state.ctx.jobs); markExporting(state.node, state.ctx.jobs); });
  /* warnings go into a few groups: one line says how many, the list opens on demand */
  state.newBtn = el('button', { type: 'button', class: 'btn primary', id: 'ds-new', onclick: once(() => openNewVersion(state, state.newBtn)) }, icon('plus', 16), t('ds.new'));
  add(state.node,
    el('div', { class: 'ds-head' },
      el('div', null, el('span', { id: 'h-datasets', class: 'sr-only' }, t('step.datasets')), el('p', { class: 'muted' }, t('ds.intro'))),
      state.newBtn),
    state.listBox);
  state.panel.mount = () => load(state);
  state.panel.refresh = () => load(state);
  state.panel.show = () => draw(state); // coming back after a run started: the primary moves from the newest version to "New version"
  /** Number of versions for the step's status line, before the panel is opened. */
  state.panel.count = () => countVersions(state);
  state.openNew = (trigger, from) => openNewVersion(state, trigger, from);
  state.reload = () => load(state);
  state.refreshCounts = () => state.page.refreshCounts && state.page.refreshCounts();   // the top of the page, after a revert
  state.remove = (v) => remove(state, v);
  state.editNote = async (v) => { if (await editVersionNote(state.projectId, v)) await load(state); };
}

/** @param {DatasetsState} state The step.
 *  @returns {{version: number, [field: string]: any}|null} The newest version when it is on the screen: the first row of the first
 *  page in the order newest first (another order, or another page, may not hold it). */
function newestShown(state) {
  return state.pageNo || state.sort.key !== 'version' || state.sort.dir !== 'descending' ? null : state.versions[0] || null;
}

/** @param {DatasetsState} state The step.
 * @returns {number|null} The newest version when training should start from it, else null. */
function leadVersion(state) {
  const v = newestShown(state);
  return v && !state.ctx.runCount && !v.incomplete && !trainBlockReason(normSizes(v)) ? v.version : null;
}

/** The way on after a version: the line stays while no run has trained on a version (the toast of "Version created" is gone in seconds).
 *  Not while "Train with this version" leads the table: two ways to the same place (#2966).
 *  @param {DatasetsState} state The step.
 *  @returns {HTMLElement|null} The line, or null once the project has a run, the table has its lead button or the newest version cannot train yet. */
function nextTraining(state) {
  const v = newestShown(state);
  if (!v || state.ctx.runCount || v.incomplete || leadVersion(state) != null) return null;
  return nextStep(t('step.training'), () => state.showTab('training', true));
}

/** @param {DatasetsState} state The step. */
function draw(state) {
  if (!state.loaded) return;
  const lead = leadVersion(state);
  state.newBtn.hidden = !state.versions.length;
  state.newBtn.classList.toggle('primary', lead == null);
  fill(state.listBox, state.versions.length
    ? el('div', null, versionsTable(state, state.versions, {
      open: state.open, sort: state.sort, lead,
      toggle: (n) => { if (state.open.has(n)) state.open.delete(n); else state.open.add(n); draw(state); returnFocus(state.listBox.querySelector(`.ds-toggle[data-n="${n}"]`)); },
      onSort: (sort) => { state.sort = sort; state.pageNo = 0; load(state); },   // the server orders the whole list (#3763)
      presorted: true,
    }), versionsPager(state), nextTraining(state))
    : emptyState('images', { title: t('ds.empty_title'), text: t('ds.empty') },
      el('button', { type: 'button', class: 'btn primary', onclick: once(() => openNewVersion(state, state.newBtn)) }, icon('plus', 16), t('ds.new'))));
}

/**
 * The pager under the table (shell/pager.js, #3688): none while the versions fit in one page (#3772).
 * @param {DatasetsState} state The step.
 * @returns {HTMLElement} The pager.
 */
function versionsPager(state) {
  return pager({ page: state.pageNo, size: VERSIONS_PAGE, total: state.total, id: 'ds-pager', onGo: (p) => { state.pageNo = p; load(state); } });
}

/** @param {DatasetsState} state The step. */
async function load(state) {
  try {
    const order = `sort=${state.sort.key}&desc=${state.sort.dir === 'descending'}`;
    const read = () => api('GET', `/projects/${state.projectId}/datasets?limit=${VERSIONS_PAGE}&offset=${state.pageNo * VERSIONS_PAGE}&${order}`);
    let d = await read();
    if (!(d.versions || []).length && state.pageNo && d.total) {   // the last versions of the page were deleted: the last page that is left
      state.pageNo = Math.ceil(d.total / VERSIONS_PAGE) - 1;
      d = await read();
    }
    state.versions = d.versions || [];
    state.total = d.total ?? state.versions.length;
    /* the primary depends on whether the project has a run: opened first, this step asks for the count itself */
    if (state.ctx.runCount == null && state.ctx.panels.training) await state.ctx.panels.training.count();
  } catch (err) {
    toastError(err);
    if (!state.loaded) fill(state.listBox, errorState(err.message, el('button', { type: 'button', class: 'btn', onclick: once(() => load(state)) }, t('ovc.retry'))));
    return;
  }
  state.ctx.datasetCount = state.total;
  if (!state.pageNo) state.ctx.versions = state.versions;   // the overview lists the newest (#861)
  if (!state.loaded && state.versions.length) state.open.add(state.versions[0].version);   // the newest shows its details at first
  state.loaded = true;
  draw(state);
  state.renderStepper();
  watchLeakChecks(state);
}

/** While a version's leaks are checked again, or its stale counts counted again, in the background (#3124,
 *  #3245), reads the list again every few seconds until every check is done; one wait at a time, and none once the step is no longer on the page.
 *  @param {DatasetsState} state The step. */
function watchLeakChecks(state) {
  clearTimeout(state.leakTimer);
  if (!state.versions.some((v) => v.leaks_checking || v.stale_checking)) return;
  state.leakTimer = setTimeout(() => { if (state.node.isConnected) load(state); }, LEAK_POLL_MS);
}

/**
 * Deletes a version after one dialog, which already says which finished runs used it (they cannot be repeated
 * afterwards); a version that queued or running runs or exports use is not offered for deletion.
 *
 * @param {DatasetsState} state The step.
 * @param {{version: number}} v The version to delete.
 */
async function remove(state, v) {
  const base = `/projects/${state.projectId}/datasets/${v.version}`;
  try {
    const { active, finished, models, exports } = await api('GET', `${base}/runs`);
    if (exports && exports.count) { toast(t('error.dataset_exporting'), 'error', 10000); return; }   // said before the dialog, not after (#4570)
    if (active.count) { toast(t('error.dataset_in_use', errorParams(active)), 'error', 10000); return; }
    const ok = await confirmDialog({
      title: t('ds.delete_title', { n: v.version }),
      text: [t('ds.delete_text'), finished.count ? tn('ds.delete_used_text', finished.count, { runs: errorParams(finished).runs }) : '',
        models && models.count ? tn('ds.delete_models_stay', models.count, { models: errorParams(models).models }) : ''].filter(Boolean).join(' '),
      confirmLabel: t(finished.count ? 'ds.delete_used_confirm' : 'ds.delete'),
      work: () => api('DELETE', base, { json: { confirm: true, confirm_runs: finished.count > 0 } }),
    });
    if (!ok) return;
    state.ctx.panels.images.forgetDataset(v.version);
    await load(state);   // the version is gone from the list before the toast says so
    toast(t('ds.deleted', { n: v.version }), 'success', 3000);
    return;
  } catch (err) {
    toastError(err);
  }
  await load(state);
}
