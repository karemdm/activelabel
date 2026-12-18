// @ts-check
/* The selection bar of the gallery of step 1: how many images are selected, their class, select every image of the
 * filter, exclude them or edit them in the FiftyOne App. */
import { api } from '../../shell/api.js';
import { menuButton, once } from '../../shell/dialogs.js';
import { el, fill, icon } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';
import { toast, toastError } from '../../shell/toast.js';

/** @typedef {import('./images.js').ImagesStep} ImagesStep */

/** Draws the selection bar, hidden while nothing is selected.
 *  @param {ImagesStep} step */
export function drawSelection(step) {
  const n = step.grid.selected.size;
  step.selBar.hidden = !n;
  step.selCount.textContent = n ? tn('cur.selected', n) : '';
  if (!n) { fill(step.selActions); fill(step.selLead); return; }
  step.bulk.update();
  /* one 44 px line (#1395): clear and count on the left, the class in the middle, the rare actions behind the menu and
     the one primary action at the right */
  fill(step.selLead,
    el('button', { type: 'button', class: 'icon-btn small', id: 'gallery-clear-selection', 'aria-label': t('cur.clear'), title: t('cur.clear'), onclick: () => clearSelection(step) }, icon('close', 16)),
    step.selCount);
  fill(step.selActions,
    step.bulk.node,
    n < step.galleryTotal
      ? el('button', { type: 'button', class: 'btn small', id: 'gallery-select-all', onclick: once(() => selectAllImages(step)) }, t('cur.select_all_n', { n: num(step.galleryTotal) }))
      : null,
    menuButton('more', t('gal.more_actions'), () => [{ label: t('cur.exclude'), onclick: () => excludeSelected(step) }], 'sel-menu'),
    step.canEditInApp()
      ? el('button', { type: 'button', class: 'btn small primary', id: 'gallery-edit', onclick: once(() => step.editImages([...step.grid.selected])) }, t('tasks.menu_edit_fo'))
      : null);
}
/** Selects every image of the gallery filter, on every page (one request for the ids, #855).
 *  @param {ImagesStep} step */
export async function selectAllImages(step) {
  try {
    const ids = await step.grid.allIds();
    if (ids) step.grid.setSelected(ids);
  } catch (err) { toastError(err); }
}
/** Excludes the images selected (the Excluded tab of Curation can restore them).
 *  @param {ImagesStep} step */
export async function excludeSelected(step) {
  const ids = [...step.grid.selected];
  try {
    const r = await api('POST', `/projects/${step.projectId}/images/exclude`, { json: { ids, reason: 'manual' } });
    toast(tn('cur.excluded_n', (r && r.changed) ?? ids.length), 'success', 8000);
  } catch (err) {
    toastError(err);
    return;
  }
  step.grid.reload();
  step.refreshCounts();
  refreshDataSteps(step);
}
/** Clears the selection; the bar goes away, so the focus goes to the title of the grid.
 *  @param {ImagesStep} step */
export function clearSelection(step) {
  step.grid.setSelected([]);
  step.gridTitle.focus();
}
/** The steps that show the images (Explore, Curation) read them again once the images changed
 *  @param {ImagesStep} step */
export function refreshDataSteps(step) {
  for (const name of ['explore', 'curation']) { const panel = step.ctx.panels[name]; if (panel && panel.mounted) panel.refresh(); }
}
