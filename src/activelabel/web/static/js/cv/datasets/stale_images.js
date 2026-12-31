// @ts-check
/* Step 4, Data split: the images that changed after a dataset version was made (#4134). The warning of a stale
 * version opens a dialog that lists them, each with its thumbnail, its name and what changed (annotation edited,
 * added or removed, image excluded, restored or new), and sends the person to Images with only those images. */
import { thumb } from './leaks.js';
import { breakableName } from '../common/names.js';
import { api } from '../../shell/api.js';
import { openModal } from '../../shell/dialogs.js';
import { el, icon } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';
import { toastError } from '../../shell/toast.js';

/** The kinds of change, in the order the server lists them (the keys of the `stale` counts). */
export const KINDS = ['changed_images', 'added', 'removed', 'excluded', 'restored', 'outside'];
/** The most rows the dialog draws: a large project lists the first ones and says how many there are. */
export const MAX_ROWS = 200;

/**
 * @typedef {object} ChangedImage
 * @property {string} id The image.
 * @property {string} name Its file name.
 * @property {string} kind How it changed: one of {@link KINDS}.
 * @property {string} revision The revision of its labels now.
 */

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
 * One image of the list: its thumbnail, its name and what changed.
 * @param {number} projectId The project.
 * @param {ChangedImage} image The image.
 * @returns {HTMLElement} The row.
 */
export function changeRow(projectId, image) {
  return el('li', { class: 'stale-image', 'data-id': image.id, 'data-kind': image.kind },
    thumb(projectId, image.id),
    el('div', { class: 'stale-image-text' },
      el('span', { class: 'stale-image-name', translate: 'no' }, ...breakableName(image.name)),
      el('span', { class: `ds-badge stale-kind stale-kind-${image.kind}` }, kindText(image.kind))));
}

/**
 * The dialog with the images that changed after a version.
 * @param {{projectId: number, ctx: Record<string, any>, showTab: (tab: string, focus?: boolean) => void}} step The step.
 * @param {number} version The version.
 * @param {{count: number, kinds: Record<string, number>, images: ChangedImage[]}} found What the server answered.
 * @returns {HTMLDialogElement} The dialog (already open).
 */
export function staleDialog(step, version, found) {
  const images = found.images || [];
  const ids = shownIds(images);
  const close = el('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, t('common.close'));
  const inImages = ids.length ? el('button', { type: 'button', class: 'btn primary stale-in-images', onclick: () => {
    dlg.close();
    step.ctx.panels.images.showIds(ids, null, tn('ds.changes_chip', ids.length, { n: num(ids.length), version: num(version) }));
    step.showTab('images', true);
  } }, icon('images', 14), t('ds.changes_in_images')) : null;
  const dlg = /** @type {HTMLDialogElement} */ (el('dialog', { class: 'dialog wide stale-dialog', 'aria-label': t('ds.changes_title', { n: num(version) }) },
    el('div', { class: 'dialog-body' },
      el('h2', null, t('ds.changes_title', { n: num(version) })),
      el('p', null, el('strong', null, tn('ds.changes_count', found.count, { n: num(found.count) })), ' ', el('span', { class: 'muted' }, kindsLine(found.kinds || {}))),
      images.length > MAX_ROWS ? el('p', { class: 'muted' }, t('ds.changes_more', { shown: num(MAX_ROWS), n: num(images.length) })) : null,
      el('ul', { class: 'stale-images' }, ...images.slice(0, MAX_ROWS).map((x) => changeRow(step.projectId, x))),
      ids.length < images.length ? el('p', { class: 'muted ds-help stale-hidden' }, t('ds.changes_not_in_gallery')) : null,
      el('div', { class: 'form-actions' }, close, inImages))));
  dlg.addEventListener('close', () => dlg.remove());
  document.body.appendChild(dlg);
  openModal(dlg);
  (inImages || close).focus();
  return dlg;
}

/**
 * Reads the images that changed after a version and opens their dialog.
 * @param {{projectId: number, ctx: Record<string, any>, showTab: (tab: string, focus?: boolean) => void}} step The step.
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
