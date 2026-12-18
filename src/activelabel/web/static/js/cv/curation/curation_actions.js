// @ts-check
/* Step 3, Curation: what the buttons of the grid do on the server: exclude, restore and delete images, and the
 * FiftyOne view of the problems. Each one asks the step to read itself again when it is done. */
import { suggestedIds } from '../explore/selection_line.js';
import { api } from '../../shell/api.js';
import { confirmDialog } from '../../shell/dialogs.js';
import { el } from '../../shell/dom.js';
import { fiftyoneError, sayFiftyoneMissing } from '../../shell/features.js';
import { t, tn } from '../../shell/i18n.js';
import { dropTab, reserveTab } from '../../shell/newtab.js';
import { toast, toastError } from '../../shell/toast.js';

/** @typedef {import('./curation.js').CurationState} CurationState */

/** The toast after excluding images, with the way to the Excluded tab. @param {CurationState} state The step. */
function excludedToast(state, n) {
  toast(el('span', null, tn('cur.excluded_n', n), ' ',
    el('button', { type: 'button', class: 'btn small', 'data-act': 'view-excluded', onclick: () => state.panel.showExcluded() }, t('cur.view_excluded'))), 'success', 8000);
}
/** Excludes every image the analysis suggests (#336): the same as "Select suggested" then "Exclude selected". @param {CurationState} state The step. */
export async function excludeSuggested(state) {
  try {
    const ids = suggestedIds(await api('GET', `/projects/${state.projectId}/curation/suggested`));
    if (!ids.length) { toast(t('cur.suggested_none'), 'info', 4000); return; }
    const r = await api('POST', `/projects/${state.projectId}/images/exclude`, { json: { ids, reason: 'suggested' } });
    excludedToast(state, (r && r.changed) ?? ids.length);
    await state.after();
  } catch (err) { toastError(err); }
}
/**
 * Excludes the images selected in the grid.
 * @param {CurationState} state The step.
 */
export async function exclude(state) {
  const ids = [...state.grid.selected];
  try {
    const r = await api('POST', `/projects/${state.projectId}/images/exclude`, { json: { ids, reason: state.issue || 'manual' } });
    excludedToast(state, (r && r.changed) ?? ids.length);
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
 * Deletes the images selected in the Excluded tab, after a confirmation.
 * @param {CurationState} state The step.
 */
export async function remove(state) {
  const ids = [...state.grid.selected];
  const ok = await confirmDialog({
    title: t('cur.delete_title'), text: tn('cur.delete_text', ids.length), confirmLabel: t('cur.delete_confirm'),
  });
  if (!ok) return;
  try {
    const r = await api('POST', `/projects/${state.projectId}/images/delete`, { json: { ids, confirm: true } });
    toast(tn('cur.deleted_n', (r && r.deleted) ?? ids.length), 'success', 5000);
    await state.after();
  } catch (err) { toastError(err); }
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
