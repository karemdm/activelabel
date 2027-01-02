// @ts-check
/* Step 3, Curation: what the buttons of the grid do on the server: exclude, restore and delete images, and the
 * FiftyOne view of the problems. Each one asks the step to read itself again when it is done. */
import { excludeIds } from '../images/bulk_exclude.js';
import { deleteImpact } from '../images/id_lists.js';
import { api, errorParams } from '../../shell/api.js';
import { confirmDialog, once } from '../../shell/dialogs.js';
import { el } from '../../shell/dom.js';
import { fiftyoneError, sayFiftyoneMissing } from '../../shell/features.js';
import { num, t, tn } from '../../shell/i18n.js';
import { dropTab, reserveTab } from '../../shell/newtab.js';
import { closeToast, closeToastsWith, toast, toastError } from '../../shell/toast.js';
import { ANY } from './curation_address.js';
import { chipName } from './check_tiles.js';
import { KEPT, PANEL_TILES } from './curation_tiles.js';
import { withTask } from './curation_scope.js';

/** @typedef {import('./curation.js').CurationState} CurationState */

/** How many images one request deletes: the button counts the parts. */
const DELETE_CHUNK = 200;

/** The button of the toast that opens the Excluded tab. @param {CurationState} state The step. */
const viewExcluded = (state) => el('button', { type: 'button', class: 'btn small', 'data-act': 'view-excluded', onclick: () => state.panel.showExcluded() }, t('cur.view_excluded'));
/**
 * The images the actions on the selection touch (#3975, as in the Continuous Learning): the ones ticked in the grid,
 * else the whole selection of the map the grid shows (a cluster, a drawn group, the images picked with the Box).
 * @param {CurationState} state The step.
 * @returns {string[]} Their ids (none: nothing is selected).
 */
export function actionIds(state) {
  if (state.grid.selected.size) return [...state.grid.selected];
  return state.view === 'active' && state.explore.query() ? state.explore.picked() : [];
}
/**
 * The images of the selection were excluded or kept: no image stays selected, neither in the grid nor on the map.
 * @param {CurationState} state The step.
 */
function dropSelection(state) {
  state.grid.setSelected([]);
  state.explore.dropPicks();
}
/** The reasons "Exclude N" offers, as in the Continuous Learning (#3977); "manual" is the one with no name (Other). */
export const REASONS = ['near_duplicate', 'blurry', 'unusable', 'off_topic', 'manual'];
/**
 * The name of a reason of {@link REASONS}.
 * @param {string} key The reason.
 * @returns {string} Its name in the language of the page.
 */
export function reasonName(key) {
  const names = {
    near_duplicate: t('cur.reason_near_duplicate'), blurry: t('cur.reason_blurry'), unusable: t('cur.reason_unusable'),
    off_topic: t('cur.reason_off_topic'), manual: t('cur.reason_manual'),
  };
  return names[key] || key;
}
/** The item of the cluster or drawn group of the map: excluded by the server with its name as the reason (#1742). */
export const MAP_REASON = 'map';
/**
 * Excludes the images of the selection (with more than one, after a confirmation), with the reason chosen in the menu.
 * @param {CurationState} state The step.
 * @param {string} reason Why: one of {@link REASONS}, the problem of the tile shown, or {@link MAP_REASON}.
 */
export async function exclude(state, reason) {
  if (reason === MAP_REASON && !state.grid.selected.size && await state.explore.excludeScope()) return;   // a cluster or a drawn group of the map (#1742)
  await excludeIds({ projectId: state.projectId, ids: actionIds(state), reason: reason === MAP_REASON ? 'manual' : reason, done: () => { dropSelection(state); return state.after(); }, extra: viewExcluded(state), text: 'cur.excluded_n' });
}
/**
 * The items of "Exclude N" (#3977): the cluster or drawn group of the map when it is the selection, the problem of the
 * tile shown when it is not one of the reasons, then the reasons; each excludes with its reason, kept for the Excluded tab.
 * @param {CurationState} state The step.
 * @returns {object[]} The items, as `menuButton` takes them.
 */
export function exclusionItems(state) {
  const scope = state.grid.selected.size ? '' : state.explore.mapScope();
  const issue = state.issue && ![ANY, KEPT, ...PANEL_TILES, ...REASONS].includes(state.issue) ? state.issue : '';   // a problem of the analysis
  const item = (key, label) => ({ id: `cur-exclude-${key}`, label, danger: true, onclick: () => exclude(state, key) });
  return [
    scope ? item(MAP_REASON, t('cur.exclude_scope', { name: scope })) : null,
    issue ? item(issue, chipName(issue, false)) : null,
    ...REASONS.map((key) => item(key, reasonName(key))),
  ].filter(Boolean);
}
/**
 * Keeps the flagged images of the selection as they are (#2939): they are reviewed, so they no longer count as
 * problems; the toast can undo it.
 * @param {CurationState} state The step.
 */
export async function keep(state) {
  const ids = actionIds(state);
  const url = withTask(`/projects/${state.projectId}/curation/review`, state.task);
  try {
    const r = await api('POST', url, { json: { ids, kept: true } });
    const n = (r && r.changed) || 0;
    if (!n) { toast(t('cur.kept_none'), 'info', 5000); return; }
    const undo = el('button', { type: 'button', class: 'btn small', 'data-act': 'undo-keep', onclick: once(async (button) => {
      closeToast(button);
      try { await api('POST', url, { json: { ids, kept: false } }); } catch (err) { toastError(err); }
      await state.after();
    }) }, t('bulk.undo'));
    toast(el('span', null, tn('cur.kept_n', n, { n: num(n) }), ' ', undo), 'success', 12000);
    dropSelection(state);
    await state.after();
  } catch (err) { toastError(err); }
}

/**
 * "Keep N" (#2939): N is the images of the selection with a problem it keeps, as the server counts them (#4574); it
 * shows once they are counted and when there is one.
 * @param {CurationState} state The step.
 * @returns {HTMLElement} The button.
 */
export function keepButton(state) {
  const n = state.toKeep || 0;
  return el('button', { type: 'button', class: 'btn', 'data-act': 'keep', title: t('cur.keep_hint'), hidden: !n, onclick: once(() => keep(state)) }, tn('cur.keep_n', n, { n: num(n) }));
}
/**
 * Takes the summary of the selection (#4574): "Keep N" counts what it keeps.
 * @param {CurationState} state The step.
 * @param {{to_keep?: number}|null} data The summary, null while it is read.
 */
export function keepCount(state, data) {
  state.toKeep = data && typeof data.to_keep === 'number' ? data.to_keep : null;
  const old = state.toolbar.querySelector('[data-act="keep"]');
  if (old) old.replaceWith(keepButton(state));
}
/**
 * Counts the kept images of the selection as problems again (#2939): the way back from "Keep selected" once its
 * toast is gone.
 * @param {CurationState} state The step.
 */
export async function unkeep(state) {
  const ids = actionIds(state);
  const url = withTask(`/projects/${state.projectId}/curation/review`, state.task);
  try {
    const r = await api('POST', url, { json: { ids, kept: false } });
    const n = (r && r.changed) || 0;
    toast(tn('cur.unkept_n', n, { n: num(n) }), 'success', 5000);
    dropSelection(state);
    await state.after();
  } catch (err) { toastError(err); }
}
/**
 * Restores the images selected in the Excluded tab.
 * @param {CurationState} state The step.
 */
export async function restore(state) {
  const ids = [...state.grid.selected];
  try {
    const r = await api('POST', `/projects/${state.projectId}/images/restore`, { json: { ids } });
    toast(tn('cur.restored_n', (r && r.changed) ?? ids.length), 'success', 5000);
    await state.after();
  } catch (err) { toastError(err); }
}
/**
 * What the confirmation of "Delete permanently" says: the files that go and, when split versions hold some of the
 * images, which versions are left incomplete and which runs and models that touches (#1826).
 * @param {number} count How many images.
 * @param {{versions?: number[], images?: number, runs?: number[], models?: number[]}} impact The answer of the server.
 * @returns {string} The text.
 */
export function deleteText(count, impact) {
  const versions = impact.versions || [];
  const runs = impact.runs || [];
  const models = impact.models || [];
  return [
    tn('cur.delete_text', count),
    versions.length ? tn('cur.delete_versions', versions.length, { n: num(impact.images || 0), ...errorParams({ versions }) }) : null,
    runs.length ? tn('tasks.delete_versions_runs', runs.length, errorParams({ runs })) : null,
    models.length ? tn('tasks.delete_versions_models', models.length, errorParams({ models })) : null,
    t('cur.delete_undo'),
  ].filter(Boolean).join(' ');
}
/**
 * Deletes the images selected in the Excluded tab, after a confirmation that names the split versions they leave
 * incomplete.
 * @param {CurationState} state The step.
 */
export async function remove(state) {
  const ids = [...state.grid.selected];
  let deleted = 0;
  try {
    const impact = await deleteImpact(state.projectId, ids);   // in parts for a long selection (#4533)
    const ok = await confirmDialog({
      title: t('cur.delete_title'), text: deleteText(ids.length, impact || {}), confirmLabel: t('cur.delete_confirm'),
      /* in parts, so that the button says how far it went instead of only "Working…" */
      work: async (report) => {
        for (let at = 0; at < ids.length; at += DELETE_CHUNK) {
          report(t('cur.deleting', { done: num(at), total: num(ids.length) }));
          const r = await api('POST', `/projects/${state.projectId}/images/delete`, { json: { ids: ids.slice(at, at + DELETE_CHUNK), confirm: true } });
          deleted += (r && r.deleted) ?? 0;
        }
      },
    });
    if (!ok) return;
    closeToastsWith('[data-act="undo-exclude"]');   // the Undo of images that are now gone for good
    await state.after();
    toast(tn('cur.deleted_n', deleted), 'success', 5000);
  } catch (err) {
    toastError(err);
    if (deleted) await state.after();   // some parts went before the error: the grid shows what is left
  }
}
/**
 * Opens the images of the chosen problem in FiftyOne.
 * @param {CurationState} state The step.
 */
export async function openFiftyOne(state) {
  if (sayFiftyoneMissing()) return;   // #658: the toast says how to add it
  const view_ = state.issue ? `curation - ${state.issue}` : 'curation - quality issues';
  const tab = reserveTab(t('cur.fo_waiting'));
  try {
    const job = await api('POST', `/projects/${state.projectId}/fiftyone`, { json: { view: view_ } });
    if (job && job.id) state.ctx.openWhenDone.set(job.id, tab); else dropTab(tab);
    toast(t('cur.fo_starting'), 'info', 4000);
    await state.jobStarted(job);
  } catch (err) { dropTab(tab); if (!fiftyoneError(err)) toastError(err); }
}
/**
 * Excludes the images that were tagged as excluded in FiftyOne.
 * @param {CurationState} state The step.
 */
export async function pullExclusions(state) {
  try {
    if (sayFiftyoneMissing()) return;
    const r = await api('POST', `/projects/${state.projectId}/fiftyone/pull-exclusions`);
    toast(tn('cur.pulled_n', (r && r.excluded) || 0), 'success', 5000);
    await state.after();
  } catch (err) { toastError(err); }
}
