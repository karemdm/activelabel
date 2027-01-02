// @ts-check
/* Step 4, Data split: the images that changed after a dataset version was made (#4134). The warning of a stale
 * version opens a dialog that lists them, each with its thumbnail, its name and what changed (annotation edited,
 * added or removed, image excluded, restored or new); each one, or all, can go back as the version froze them
 * (see stale_revert.js), and "Show in Images" opens the gallery with only those images. */
import { thumb } from './leaks.js';
import { revertable, revertImages } from './stale_revert.js';
import { breakableName } from '../common/names.js';
import { api } from '../../shell/api.js';
import { once, openModal } from '../../shell/dialogs.js';
import { el, fill, icon } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';
import { toastError } from '../../shell/toast.js';

/** The kinds of change, in the order the server lists them (the keys of the `stale` counts). */
export const KINDS = ['changed_images', 'added', 'removed', 'excluded', 'restored', 'outside'];
/** The most rows the dialog draws: a large project lists the first ones and says how many there are. */
export const MAX_ROWS = 200;
/** The most classes a side of the comparison names; the others are counted ("+2"). */
export const MAX_CLASSES = 4;

/**
 * @typedef {object} ChangedImage
 * @property {string} id The image.
 * @property {string} name Its file name.
 * @property {string} kind How it changed: one of {@link KINDS}.
 * @property {string} revision The revision of its labels now.
 * @property {ClassCount[]} [version] The classes of its labels in the version (only when its labels changed).
 * @property {ClassCount[]} [now] The classes of its labels now (suggestions left out).
 */
/** @typedef {{label: string, count: number}} ClassCount */
/** @typedef {{count: number, kinds: Record<string, number>, images: ChangedImage[]}} ChangedList */
/** @typedef {{projectId: number, ctx: Record<string, any>, showTab: (tab: string, focus?: boolean) => void, reload?: () => unknown, refreshCounts?: () => unknown}} StaleStep */

/**
 * What changed in an image, in words.
 * @param {string} kind One of {@link KINDS}.
 * @returns {string} The text.
 */
export const kindText = (kind) => t(`ds.changes_kind_${kind}`);

/**
 * How many images changed in each way, as one line ("2 annotations edited · 1 excluded"), the kinds without images left out.
 * @param {Record<string, number>} kinds The count of each kind.
 * @returns {string} The line.
 */
export function kindsLine(kinds) {
  return KINDS.filter((k) => (kinds[k] || 0) > 0).map((k) => `${kindText(k)}: ${num(kinds[k])}`).join(' · ');
}

/**
 * The images Images can show: an excluded image is not in the gallery.
 * @param {ChangedImage[]} images The images that changed.
 * @returns {string[]} Their ids, the excluded ones left out.
 */
export const shownIds = (images) => images.filter((x) => x.kind !== 'excluded').map((x) => x.id);

/**
 * The classes of one side of the comparison, as words ("2 person, 1 car", "no annotation").
 * @param {ClassCount[]} counts How many labels of each class.
 * @returns {string} The text.
 */
export function classesText(counts) {
  if (!counts.length) return t('ds.compare_none');
  const named = counts.slice(0, MAX_CLASSES).map((c) => `${num(c.count)} ${c.label}`);
  if (counts.length > MAX_CLASSES) named.push(t('ds.compare_more', { n: num(counts.length - MAX_CLASSES) }));
  return named.join(', ');
}

/**
 * The labels of an image in the version next to the ones it has now; the same classes say that only the shapes
 * or values changed.
 * @param {ChangedImage} image The image.
 * @returns {HTMLElement|null} The comparison; none for an image whose labels did not change.
 */
export function compareLine(image) {
  if (!image.version || !image.now) return null;
  const same = image.version.length > 0 && JSON.stringify(image.version) === JSON.stringify(image.now);
  return el('span', { class: 'muted stale-compare' },
    el('span', { translate: 'no' }, t('ds.compare_version', { list: classesText(image.version) })),
    el('span', { translate: 'no' }, same ? t('ds.compare_same') : t('ds.compare_now', { list: classesText(image.now) })));
}

/**
 * One image of the list: its thumbnail, its name, what changed, its classes in the version and now, and "Revert to the version" (a new image has nothing
 * to go back to).
 * @param {number} projectId The project.
 * @param {ChangedImage} image The image.
 * @param {((images: ChangedImage[]) => unknown)|null} [onRevert] Reverts images; none: the row has no button.
 * @returns {HTMLElement} The row.
 */
export function changeRow(projectId, image, onRevert = null) {
  const action = !onRevert ? null : image.kind === 'outside'
    ? el('span', { class: 'muted ds-help' }, t('ds.revert_none'))
    : el('button', { type: 'button', class: 'btn small stale-revert', onclick: once(() => onRevert([image])) }, icon('undo', 14), t('ds.revert_one'));
  return el('li', { class: 'stale-image', 'data-id': image.id, 'data-kind': image.kind },
    thumb(projectId, image.id),
    el('div', { class: 'stale-image-text' },
      el('span', { class: 'stale-image-name', translate: 'no' }, ...breakableName(image.name)),
      el('span', { class: `ds-badge stale-kind stale-kind-${image.kind}` }, kindText(image.kind)),
      compareLine(image),
      action));
}

/**
 * What the dialog shows for a list: the count, the images, "Revert all", "Show in Images" and Close.
 * @param {StaleStep} step The step.
 * @param {number} version The version.
 * @param {ChangedList} found The list.
 * @param {HTMLDialogElement} dlg The dialog.
 * @param {() => unknown} done Reads the list again after a revert or its undo.
 * @returns {HTMLElement[]} The children of the body of the dialog.
 */
export function dialogContent(step, version, found, dlg, done) {
  const images = found.images || [];
  const ids = shownIds(images);
  const going = revertable(images);
  const onRevert = (list) => revertImages(step, version, list, done);
  const close = el('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, t('common.close'));
  const revertAll = going.length ? el('button', { type: 'button', class: 'btn stale-revert-all', onclick: once(() => onRevert(going)) }, icon('undo', 14), tn('ds.revert_all', going.length, { n: num(going.length) })) : null;
  const inImages = ids.length ? el('button', { type: 'button', class: 'btn primary stale-in-images', onclick: () => {
    dlg.close();
    step.ctx.panels.images.showIds(ids, null, tn('ds.changes_chip', ids.length, { n: num(ids.length), version: num(version) }));
    step.showTab('images', true);
  } }, icon('images', 14), t('ds.changes_in_images')) : null;
  return [
    el('h2', null, t('ds.changes_title', { n: num(version) })),
    found.count ? el('p', null, el('strong', null, tn('ds.changes_count', found.count, { n: num(found.count) })), ' ', el('span', { class: 'muted' }, kindsLine(found.kinds || {})))
      : el('p', { class: 'stale-none', role: 'status' }, t('ds.changes_none')),
    images.length > MAX_ROWS ? el('p', { class: 'muted' }, t('ds.changes_more', { shown: num(MAX_ROWS), n: num(images.length) })) : null,
    images.length ? el('ul', { class: 'stale-images' }, ...images.slice(0, MAX_ROWS).map((x) => changeRow(step.projectId, x, onRevert))) : null,
    ids.length < images.length ? el('p', { class: 'muted ds-help stale-hidden' }, t('ds.changes_not_in_gallery')) : null,
    el('div', { class: 'form-actions' }, close, revertAll, inImages),
  ].filter((x) => x !== null);
}

/**
 * Reads the list again and draws it in the open dialog; the versions and the counts at the top of the page are read
 * again too (a reverted image can come back from "ignored").
 * @param {StaleStep} step The step.
 * @param {number} version The version.
 * @param {HTMLDialogElement} dlg The dialog.
 * @returns {Promise<void>}
 */
export async function refreshDialog(step, version, dlg) {
  if (step.reload) step.reload();
  if (step.refreshCounts) step.refreshCounts();
  try {
    const found = await api('GET', `/projects/${step.projectId}/datasets/${version}/changes`);
    if (dlg.isConnected) drawDialog(step, version, found, dlg);
  } catch (err) { toastError(err); }
}

/**
 * Draws a list in the dialog. Drawn again after a revert, it keeps the head that `openModal` made around the title
 * (the title with its X) instead of a bare title.
 * @param {StaleStep} step The step.
 * @param {number} version The version.
 * @param {ChangedList} found The list.
 * @param {HTMLDialogElement} dlg The dialog.
 */
function drawDialog(step, version, found, dlg) {
  const body = /** @type {HTMLElement} */ (dlg.querySelector('.dialog-body'));
  const head = body.querySelector('.dlg-head');
  const content = dialogContent(step, version, found, dlg, () => refreshDialog(step, version, dlg));
  fill(body, ...(head ? [head, ...content.slice(1)] : content));
}

/**
 * The dialog with the images that changed after a version.
 * @param {StaleStep} step The step.
 * @param {number} version The version.
 * @param {ChangedList} found What the server answered.
 * @returns {HTMLDialogElement} The dialog (already open).
 */
export function staleDialog(step, version, found) {
  const dlg = /** @type {HTMLDialogElement} */ (el('dialog', { class: 'dialog wide stale-dialog', 'aria-label': t('ds.changes_title', { n: num(version) }) },
    el('div', { class: 'dialog-body' })));
  drawDialog(step, version, found, dlg);
  dlg.addEventListener('close', () => dlg.remove());
  document.body.appendChild(dlg);
  openModal(dlg);
  /** @type {HTMLElement} */ (dlg.querySelector('.stale-in-images') || dlg.querySelector('.form-actions .btn')).focus();
  return dlg;
}

/**
 * Reads the images that changed after a version and opens their dialog.
 * @param {StaleStep} step The step.
 * @param {number} version The version.
 * @returns {Promise<HTMLDialogElement|null>} The dialog, or null when the server refused.
 */
export async function openStaleImages(step, version) {
  try {
    const found = await api('GET', `/projects/${step.projectId}/datasets/${version}/changes`);
    return staleDialog(step, version, found);
  } catch (err) {
    toastError(err);
    return null;
  }
}
