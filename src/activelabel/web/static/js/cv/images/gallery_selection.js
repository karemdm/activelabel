// @ts-check
/* The selection bar of the gallery of step 1: how many images are selected, their class, select every image of the
 * filter, exclude them, open them in the annotator or edit them in the FiftyOne App. */
import { MAX_IDS, annotatorPath } from '../annotator/annotator_queue.js';
import { excludeIds } from './bulk_exclude.js';
import { menuButton, once } from '../../shell/dialogs.js';
import { el, fill, icon } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';
import { toastError } from '../../shell/toast.js';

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
  /* the buttons stay together on one line from 1024 px (#3569): the primary action shows, the others are behind ⋯ */
  const rare = rareActions(step, n);
  const primary = step.canAnnotate() ? annotateAction(step, n) : step.canEditInApp() ? editAction(step, 'btn small primary') : null;
  fill(step.selActions,
    step.bulk.node,
    el('span', { class: 'sel-buttons' },
      rare.length === 1 ? el('button', { type: 'button', class: 'btn small', id: rare[0].id, onclick: once(rare[0].onclick) }, rare[0].label) : null,
      primary,
      rare.length > 1 ? moreMenu(rare) : null));
}
/** The actions of the selection that are not the primary one: select every image of the filter, edit them in the
 *  FiftyOne App (when opening in the annotator is the primary one) and exclude them.
 *  @param {ImagesStep} step
 *  @param {number} n The images selected.
 *  @returns {{id: string, label: string, onclick: () => void}[]} The actions, in the order of the menu. */
export function rareActions(step, n) {
  return [
    n < step.galleryTotal ? { id: 'gallery-select-all', label: t('cur.select_all_n', { n: num(step.galleryTotal) }), onclick: () => selectAllImages(step) } : null,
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
