// @ts-check
/* The selection of the gallery of step 1 (#3569): one button at the top, "Select all (N)" until everything is selected
 * and "Clear selection (n)" then (#4399), and the bar after the grid, held at the foot of the window as in the Continuous
 * Learning so the thumbnails never move (#4118): the × that clears it (off while the top button does), how many images are selected, their class, their
 * tags, open them in the annotator, edit them in the FiftyOne App, export them (#4178), keep one frame in N of each
 * video (#4295), exclude them or delete them (#4119). */
import { MAX_IDS, annotatorPath } from '../annotator/annotator_queue.js';
import { remove } from '../curation/curation_actions.js';
import { escapeTaken } from '../curation/clear_key.js';
import { excludeIds } from './bulk_exclude.js';
import { mayHoldFrames, openKeepOneIn } from './keep_one_in.js';
import { openSelectionExport } from './selection_export.js';
import { renamedTags } from './gallery_stale.js';
import { inParts } from './id_lists.js';
import { createTagEditor } from './tag_editor.js';
import { api } from '../../shell/api.js';
import { menuButton, once, openModal } from '../../shell/dialogs.js';
import { el, fill, icon } from '../../shell/dom.js';
import { toastError } from '../../shell/toast.js';
import { setUnavailable, whenOn } from '../../shell/unavailable.js';
import { allSelected, selectToggle } from '../../shell/select_toggle.js';
import { t, tn } from '../../shell/i18n.js';

/** @typedef {import('./images.js').ImagesStep} ImagesStep */

/** Draws the selection bar, hidden while nothing is selected, and the Select all / Clear selection button.
 *  @param {ImagesStep} step */
export function drawSelection(step) {
  const n = step.grid.selected.size;
  const everything = allSelected(step.grid, step.galleryTotal);   // the top button clears then: one Clear at a time (#4399)
  fill(step.selToggle, selectToggle(step.grid, null, step.galleryTotal, step.selToggle.firstElementChild));
  step.selBar.hidden = !n;
  step.selCount.textContent = n ? tn('cur.selected', n) : '';
  if (!n) { fill(step.selActions); fill(step.selLead); return; }
  step.bulk.update();
  /* one 44 px line (#1395, #3569): the × and the count on the left, the class in the middle, Tags, the primary action
     and the others behind ⋯ (a single one stays a button) at the right, Export (#4178) and Delete last, in red (#4119) */
  fill(step.selLead, everything ? null : clearButton(step), step.selCount);
  const rare = rareActions(step);
  const primary = step.canAnnotate() ? annotateAction(step, n) : step.canEditInApp() ? editAction(step, 'btn small primary') : null;
  fill(step.selActions,
    step.bulk.node,
    el('span', { class: 'sel-buttons' },
      el('button', { type: 'button', class: 'btn small', id: 'gallery-tags', title: t('tags.tooltip'), onclick: once(() => openSelectionTags(step)) }, t('tags.button')),
      rare.length === 1 ? el('button', { type: 'button', class: 'btn small', id: rare[0].id, onclick: once(rare[0].onclick) }, rare[0].label) : null,
      primary,
      rare.length > 1 ? moreMenu(rare) : null,
      /* before Delete, as Export of the selection bar of the Continuous Learning (#4178): the word alone, the count is in the
         bar and the title says the whole (#4339) */
      el('button', { type: 'button', class: 'btn small', id: 'gallery-export', title: tn('gal.export_n', n), onclick: () => openSelectionExport(step) }, icon('download', 14), el('span', { class: 'sel-export-word' }, t('gal.export_go'))),
      el('button', { type: 'button', class: 'btn small danger-outline sel-delete', id: 'gallery-delete', 'aria-label': tn('gal.delete_n', n), title: tn('gal.delete_n', n), onclick: once(() => deleteSelected(step)) }, icon('trash', 16))));
}
/** The × at the start of the bar: it clears the selection, as Esc does.
 *  @param {ImagesStep} step
 *  @returns {HTMLElement} The button. */
function clearButton(step) {
  return el('button', { type: 'button', class: 'icon-btn sel-clear', id: 'gallery-clear', 'aria-label': t('cur.clear_selection'), title: t('cur.clear_selection'), 'aria-keyshortcuts': 'Escape', onclick: () => clearSelection(step) }, icon('close', 16));
}
/** The dialog with the tags of the selected images (#4119): add one, take one off them, rename one in the project.
 *  @param {ImagesStep} step
 *  @returns {Promise<void>} Resolves once the dialog is open (or the tags could not be read). */
export async function openSelectionTags(step) {
  const ids = [...step.grid.selected];
  let found;
  try {
    found = { images: {} };
    for (const part of inParts(ids)) Object.assign(found.images, (await api('POST', `/projects/${step.projectId}/images/tags/of`, { json: { ids: part } })).images || {});   // in parts (#4533)
  } catch (err) { toastError(err); return; }
  const images = ids.map((id) => ({ id, tags: [...((found.images || {})[id] || [])] }));
  let changed = false;
  const editor = createTagEditor({ projectId: step.projectId, known: () => knownTags(step), onChange: (change) => { changed = true; followRename(step, change); } });
  editor.show(images);
  const dlg = /** @type {HTMLDialogElement} */ (el('dialog', { class: 'dialog tags-dialog', 'aria-label': tn('tags.dialog_title', ids.length) },
    el('div', { class: 'dialog-body' },
      el('h2', null, tn('tags.dialog_title', ids.length)),
      el('p', { class: 'muted' }, t('tags.help')),
      editor.node,
      el('div', { class: 'form-actions' }, el('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, t('common.close'))))));
  dlg.addEventListener('close', () => {
    dlg.remove();
    if (!changed) return;
    // the chips of the thumbnails and the Tags filter show the change; the page stays, and the selection keeps only the
    // images the filter still shows (#4531)
    step.grid.refresh();
    step.refreshCounts();
  });
  document.body.appendChild(dlg);
  openModal(dlg);
  editor.focus();
}
/** A tag renamed while the Tags filter uses it: the filter follows the new name (#4532).
 *  @param {ImagesStep} step
 *  @param {{kind: string, name: string, to?: string}} change What the tag editor changed. */
export function followRename(step, change) {
  if (change.kind !== 'rename' || !change.to) return;
  step.saved.renameTag(change.name, change.to);   // the saved filters follow too, so the one applied stays (#4585)
  const f = step.side.state();
  const tags = renamedTags(f.tags || [], change.name, change.to);
  if (tags) step.side.restore({ ...f, tags });
}
/** Deletes the images selected for good, after the confirmation of Curation that names the versions they leave
 *  incomplete (#4119).
 *  @param {ImagesStep} step */
async function deleteSelected(step) {
  await remove(/** @type {any} */ ({ projectId: step.projectId, grid: step.grid, after: async () => {
    step.grid.refresh();   // the same page (#4531); the deleted images leave the selection
    step.refreshCounts();
    refreshDataSteps(step);
  } }));
}
/** The actions of the selection that are not the primary one: edit the images in the FiftyOne App (when opening them
 *  in the annotator is the primary one), keep one frame in N while the selection may hold frames of a video (#4295)
 *  and exclude them.
 *  @param {ImagesStep} step
 *  @returns {{id: string, label: string, onclick: () => void}[]} The actions, in the order of the menu. */
export function rareActions(step) {
  return [
    step.canAnnotate() && step.canEditInApp() ? { id: 'gallery-edit', label: t('tasks.menu_edit_fo'), onclick: () => step.editImages([...step.grid.selected]) } : null,
    mayHoldFrames([...step.grid.selected], step.grid.items()) ? { id: 'gallery-keep-one-in', label: t('thin.button'), onclick: () => keepOneIn(step) } : null,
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
/** "Open in annotator" on the images selected: a link while they fit in the address, else a button that is off and says why.
 *  @param {ImagesStep} step
 *  @param {number} n The images selected. */
function annotateAction(step, n) {
  if (n > MAX_IDS) {
    return setUnavailable(el('button', { type: 'button', class: 'btn small primary', id: 'gallery-annotate' }, t('lightbox.annotate')), true, t('cur.annotate_max', { max: MAX_IDS }));
  }
  return el('a', { class: 'btn small primary', id: 'gallery-annotate', href: annotatorPath(step.projectId, { ids: [...step.grid.selected] }, false, 'images/gallery', window.location.search) }, t('lightbox.annotate'));
}
/** Excludes the images selected; the toast points to View excluded of the gallery, which opens the Excluded tab of
 *  Curation where they are restored (#4597).
 *  @param {ImagesStep} step */
async function excludeSelected(step) {
  await excludeIds({ projectId: step.projectId, ids: [...step.grid.selected], reason: 'manual', text: 'images.excluded_n', done: () => {
    step.grid.refresh();   // the same page (#4531); the excluded images leave the selection
    step.refreshCounts();
    refreshDataSteps(step);
  } });
}
/** Keeps one frame in N of each video among the images selected; the others are excluded (Undo in the toast).
 *  @param {ImagesStep} step */
function keepOneIn(step) {
  openKeepOneIn({ projectId: step.projectId, ids: [...step.grid.selected], done: () => {
    step.grid.refresh();   // the same page (#4531); the frames left out leave the selection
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
/** The galleries Esc clears: one listener on the page serves them all (#4465).
 *  @type {Set<ImagesStep>} */
const galleries = new Set();
/** Makes Esc clear the selection from anywhere on the page while the gallery is shown (#4426), not only with the focus in the
 *  grid: the × is gone when everything is marked (#4399), so Esc is the way out. It leaves alone a text field, an open
 *  dialog or menu (Esc closes that first) and a key the grid already took. One listener on the page serves every gallery; a
 *  gallery that left the page is dropped when another one comes and at the next key, so none adds a listener (#4465).
 *  @param {ImagesStep} step */
export function clearOnPageEscape(step) {
  for (const shown of [...galleries]) if (!shown.grid.node.isConnected) galleries.delete(shown);
  galleries.add(step);
  document.addEventListener('keydown', onPageKey);   // the same function: added once
}
/** Esc on the page: the gallery on it clears its selection.
 *  @param {KeyboardEvent} e The key press. */
function onPageKey(e) {
  for (const step of [...galleries]) {
    if (!step.grid.node.isConnected) { galleries.delete(step); continue; }
    if (e.key !== 'Escape' || e.defaultPrevented || !step.grid.selected.size || step.grid.node.closest('[hidden]') || escapeTaken(e)) continue;
    e.preventDefault();
    clearSelection(step);
  }
  if (!galleries.size) document.removeEventListener('keydown', onPageKey);
}
/** The steps that show the images (Explore, Curation) read them again once the images changed
 *  @param {ImagesStep} step */
export function refreshDataSteps(step) {
  const curation = step.ctx.panels.curation;
  if (curation && curation.mounted) curation.refresh();   // the map and the checks are one step (#3973)
}
/** The tags of the project the box of the tag editor offers: the ones the grid counted.
 *  @param {ImagesStep} step
 *  @returns {string[]} The tags. */
export function knownTags(step) {
  return Object.keys((step.facets && step.facets.tags) || {}).sort((a, b) => a.localeCompare(b));
}
