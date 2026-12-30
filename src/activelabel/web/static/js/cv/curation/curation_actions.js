// @ts-check
/* Step 3, Curation: what the buttons of the grid do on the server: exclude, restore and delete images, and the
 * FiftyOne view of the problems. Each one asks the step to read itself again when it is done. */
import { askExclusion, excludeIds, excludeWithUndo } from '../images/bulk_exclude.js';
import { api, errorParams } from '../../shell/api.js';
import { confirmDialog, once } from '../../shell/dialogs.js';
import { el } from '../../shell/dom.js';
import { fiftyoneError, sayFiftyoneMissing } from '../../shell/features.js';
import { num, t, tn } from '../../shell/i18n.js';
import { dropTab, reserveTab } from '../../shell/newtab.js';
import { closeToast, closeToastsWith, toast, toastError } from '../../shell/toast.js';
import { ANY } from './curation_address.js';
import { withTask } from './curation_scope.js';

/** @typedef {import('./curation.js').CurationState} CurationState */

/** How many images one request deletes: the button counts the parts. */
const DELETE_CHUNK = 200;

/** The button of the toast that opens the Excluded tab. @param {CurationState} state The step. */
const viewExcluded = (state) => el('button', { type: 'button', class: 'btn small', 'data-act': 'view-excluded', onclick: () => state.panel.showExcluded() }, t('cur.view_excluded'));
/**
 * The kinds of the suggestions of the analysis (#1735), each with its images, as the confirmation shows them.
 * @param {{kinds?: Record<string, string[]>}} data The answer of the suggestions.
 * @returns {import('../images/bulk_exclude.js').ExcludeKind[]} The kinds, in the order of the server.
 */
export function suggestionKinds(data) {
  return Object.entries((data && data.kinds) || {}).map(([key, ids]) => ({ key, label: t(`cur.suggest_kind.${key}`), n: ids.length, ids }));
}
/** Excludes the suggestions of the analysis (#336) the person keeps in the confirmation: per kind, with a preview
 *  and an undo (#1735). @param {CurationState} state The step. */
export async function excludeSuggested(state) {
  let kinds;
  try { kinds = suggestionKinds(await api('GET', withTask(`/projects/${state.projectId}/curation/suggested`, state.task))); } catch (err) { toastError(err); return; }
  const total = kinds.reduce((sum, k) => sum + k.n, 0);
  if (!total) { toast(t('cur.suggested_none'), 'info', 4000); return; }
  const chosen = await askExclusion({ projectId: state.projectId, title: tn('cur.suggested_title', total, { n: num(total) }), kinds });
  if (!chosen) return;
  const ids = kinds.filter((k) => chosen.includes(k.key)).flatMap((k) => k.ids);
  await excludeWithUndo({
    projectId: state.projectId, done: () => state.after(), extra: viewExcluded(state), text: 'cur.excluded_n',
    send: () => api('POST', `/projects/${state.projectId}/images/exclude`, { json: { ids, reason: 'suggested' } }),
  });
}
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
/**
 * Excludes the images of the selection (with more than one, after a confirmation).
 * @param {CurationState} state The step.
 */
export async function exclude(state) {
  await excludeIds({ projectId: state.projectId, ids: actionIds(state), reason: state.issue && state.issue !== ANY ? state.issue : 'manual', done: () => { dropSelection(state); return state.after(); }, extra: viewExcluded(state), text: 'cur.excluded_n' });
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
    const impact = await api('POST', `/projects/${state.projectId}/images/delete-impact`, { json: { ids } });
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
