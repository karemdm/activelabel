// @ts-check
/* The selection of the gallery of step 1 (#3569): one button at the top, "Select all (N)" while nothing is selected
 * and "Clear selection (n)" after, and the bar under it, at the top of the grid: how many images are selected, their
 * class, open them in the annotator, edit them in the FiftyOne App or exclude them. */
import { MAX_IDS, annotatorPath } from '../annotator/annotator_queue.js';
import { excludeIds } from './bulk_exclude.js';
import { menuButton, once } from '../../shell/dialogs.js';
import { el, fill } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';
import { toastError } from '../../shell/toast.js';

/** @typedef {import('./images.js').ImagesStep} ImagesStep */

/** Draws the selection bar, hidden while nothing is selected, and the Select all / Clear selection button.
 *  @param {ImagesStep} step */
export function drawSelection(step) {
  const n = step.grid.selected.size;
  drawToggle(step, n);
  step.selBar.hidden = !n;
  step.selCount.textContent = n ? tn('cur.selected', n) : '';
  if (!n) { fill(step.selActions); fill(step.selLead); return; }
  step.bulk.update();
  /* one 44 px line (#1395, #3569): the count on the left, the class in the middle, the primary action at the right and
     the others behind ⋯ (a single one stays a button) */
  fill(step.selLead, step.selCount);
  const rare = rareActions(step);
  const primary = step.canAnnotate() ? annotateAction(step, n) : step.canEditInApp() ? editAction(step, 'btn small primary') : null;
  fill(step.selActions,
    step.bulk.node,
    el('span', { class: 'sel-buttons' },
      rare.length === 1 ? el('button', { type: 'button', class: 'btn small', id: rare[0].id, onclick: once(rare[0].onclick) }, rare[0].label) : null,
      primary,
      rare.length > 1 ? moreMenu(rare) : null));
}
/** The one button of the top of the gallery: "Select all (N)", N the images of the filter on every page, while
 *  nothing is selected, else "Clear selection (n)"; hidden while the filter keeps no image.
 *  @param {ImagesStep} step
 *  @param {number} n The images selected. */
function drawToggle(step, n) {
  const button = step.selToggle;
  button.hidden = !n && !step.galleryTotal;
  button.textContent = n ? t('gal.clear_n', { n: num(n) }) : t('cur.select_all_n', { n: num(step.galleryTotal) });
  button.setAttribute('aria-pressed', String(n > 0));
}
/** What the button of the top does: clears the selection, or selects every image of the filter.
 *  @param {ImagesStep} step
 *  @returns {Promise<void>} Once done. */
export async function toggleSelection(step) {
  if (step.grid.selected.size) { step.grid.setSelected([]); return; }
  await selectAllImages(step);
}
/** The actions of the selection that are not the primary one: edit the images in the FiftyOne App (when opening them
 *  in the annotator is the primary one) and exclude them.
 *  @param {ImagesStep} step
 *  @returns {{id: string, label: string, onclick: () => void}[]} The actions, in the order of the menu. */
export function rareActions(step) {
  return [
    step.canAnnotate() && step.canEditInApp() ? { id: 'gallery-edit', label: t('tasks.menu_edit_fo'), onclick: () => step.editImages([...step.grid.selected]) } : null,
    { id: 'gallery-exclude', label: t('cur.exclude'), onclick: () => excludeSelected(step) },
  ].filter((a) => a !== null);
}
/** The ⋯ button of the bar with the actions that are not the primary one.
 *  @param {{id: string, label: string, onclick: () => void}[]} actions The actions.
 *  @returns {HTMLElement} The button and its menu. */
function moreMenu(actions) {
  const wrap = menuButton('more', t('gal.more_actions'), () => actions);
  /** @type {HTMLElement} */ (wrap.querySelector('button')).id = 'gallery-more';
  return wrap;
}
/** "Edit in FiftyOne" on the images selected.
 *  @param {ImagesStep} step
 *  @param {string} cls The class of the button.
 *  @returns {HTMLElement} The button. */
function editAction(step, cls) {
  return el('button', { type: 'button', class: cls, id: 'gallery-edit', onclick: once(() => step.editImages([...step.grid.selected])) }, t('tasks.menu_edit_fo'));
}
/** "Open in annotator" on the images selected: a link while they fit in the address, else a disabled button that says why.
 *  @param {ImagesStep} step
 *  @param {number} n The images selected. */
function annotateAction(step, n) {
  if (n > MAX_IDS) {
    return el('button', { type: 'button', class: 'btn small primary', id: 'gallery-annotate', disabled: true, title: t('cur.annotate_max', { max: MAX_IDS }) }, t('lightbox.annotate'));
  }
  return el('a', { class: 'btn small primary', id: 'gallery-annotate', href: annotatorPath(step.projectId, { ids: [...step.grid.selected] }, false, 'images/gallery', window.location.search) }, t('lightbox.annotate'));
}
/** Selects every image of the gallery filter, on every page (one request for the ids, #855).
 *  @param {ImagesStep} step */
async function selectAllImages(step) {
  try {
    const ids = await step.grid.allIds();
    if (ids) step.grid.setSelected(ids);
  } catch (err) { toastError(err); }
}
/** Excludes the images selected (the Excluded tab of Curation can restore them).
 *  @param {ImagesStep} step */
async function excludeSelected(step) {
  await excludeIds({ projectId: step.projectId, ids: [...step.grid.selected], reason: 'manual', done: () => {
    step.grid.reload();
    step.refreshCounts();
    refreshDataSteps(step);
  } });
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
