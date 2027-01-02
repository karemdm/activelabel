// @ts-check
/* The dialog of Clean up (#4469), as in Continuous Learning (components/shapes/mask-clean.js `openCleanUp`): a size in
 * pixels of the image (50 to start, the last one applied next time) and, updated as it changes, how many holes and
 * loose pieces under it the selected polygons (or every polygon of the image when none is selected) would lose. Clean
 * up is off while there is nothing to remove; applying it is one change of the editor, so one Ctrl + Z undoes it. A
 * semantic project speaks of regions, and the count leaves out what is zero (#4492). */
import { el } from '../../../shell/dom.js';
import { openModal } from '../../../shell/dialogs.js';
import { num, t, tn } from '../../../shell/i18n.js';
import { readItem, writeItem } from '../../../shell/storage.js';
import { cleanPlan, cleanTargets, withClean } from './polygon_pieces.js';

/** Where the last size applied is kept in the browser. */
export const CLEAN_SIZE_KEY = 'activelabel.clean_size';
/** The size Clean up starts from, in pixels of the image. */
export const CLEAN_DEFAULT = 50;
/** The largest size accepted, in pixels of the image. */
export const CLEAN_MAX = 100000;
/** What the dialog works on, [selected, every one], for polygons and for the regions of a semantic project (#4492). */
const SCOPES = [['shapes.clean_scope_selected', 'shapes.clean_scope_all'], ['shapes.clean_scope_selected_regions', 'shapes.clean_scope_all_regions']];

/**
 * @typedef {object} CleanView The open dialog.
 * @property {HTMLDialogElement} dialog The dialog.
 * @property {HTMLInputElement} input The size.
 * @property {HTMLElement} status What the size would remove.
 * @property {HTMLButtonElement} confirm Clean up.
 */

/**
 * The size in the field.
 * @param {HTMLInputElement} input The field.
 * @returns {number|null} A whole number of pixels from 1 to {@link CLEAN_MAX}, or null when the field holds none.
 */
export function sizeOf(input) {
  const value = Number(input.value);
  return input.value.trim() !== '' && Number.isInteger(value) && value >= 1 && value <= CLEAN_MAX ? value : null;
}

/**
 * What the size would remove, in words: the holes and the loose pieces, leaving out the one that is zero.
 * @param {{changes: Map<number, any>, holes: number, specks: number}|null} plan The plan, or null for a size that is not valid.
 * @param {boolean} [regions] Whether the shapes are the regions of a semantic project.
 * @returns {string} The text.
 */
export function planText(plan, regions = false) {
  if (!plan) return t('shapes.clean_size_invalid', { max: num(CLEAN_MAX) });
  if (!plan.changes.size) return t('shapes.clean_nothing');
  const shapes = tn(regions ? 'shapes.clean_regions' : 'shapes.clean_shapes', plan.changes.size);
  const holes = tn('shapes.clean_holes', plan.holes);
  const specks = tn('shapes.clean_specks', plan.specks);
  if (plan.holes && plan.specks) return t('shapes.clean_found', { holes, specks, shapes });
  return t('shapes.clean_found_one', { what: plan.holes ? holes : specks, shapes });
}

/**
 * Opens Clean up on the selected polygons, or on every polygon of the image when none is selected.
 * @param {object} o What it works on.
 * @param {Record<string, any>[]} o.labels The labels of the image.
 * @param {number[]} o.selection The places selected.
 * @param {{width?: number, height?: number}|null} o.size The image in pixels.
 * @param {(labels: Record<string, any>[]) => void} o.apply Hands over the cleaned labels (one change).
 * @param {boolean} [o.regions] Whether the shapes are the regions of a semantic project: the texts say regions.
 * @param {import('../../../shell/storage.js').Store} [o.store] Where the size is kept (default: localStorage).
 * @returns {CleanView|null} The dialog, or null when the image has no polygon.
 */
export function openCleanUp({ labels, selection, size, apply, regions = false, store = undefined }) {
  const { places, selected } = cleanTargets(labels, selection);
  if (!places.length) return null;
  const stored = Number(readItem(CLEAN_SIZE_KEY, String(CLEAN_DEFAULT), store));
  const start = Number.isInteger(stored) && stored >= 1 && stored <= CLEAN_MAX ? stored : CLEAN_DEFAULT;
  const input = /** @type {HTMLInputElement} */ (el('input', { id: 'clean-size', class: 'input', type: 'number', inputmode: 'numeric', min: '1', max: String(CLEAN_MAX), step: '1', value: String(start) }));
  const status = el('p', { class: 'hint clean-count', role: 'status' });
  const confirm = /** @type {HTMLButtonElement} */ (el('button', { type: 'submit', class: 'btn primary' }, t('shapes.clean_apply')));
  const cancel = el('button', { type: 'button', class: 'btn', 'data-leave': 'cancel', onclick: () => dialog.close() }, t('common.cancel'));
  const title = regions ? 'shapes.clean_title_regions' : 'shapes.clean_title';
  const form = el('form', { method: 'dialog', class: 'dialog-body' },
    el('h2', null, t(title)),
    el('p', null, tn(SCOPES[regions ? 1 : 0][selected ? 0 : 1], places.length)),
    el('div', { class: 'field' }, el('label', { for: input.id }, t('shapes.clean_size')), input),
    status,
    el('div', { class: 'form-actions' }, cancel, confirm));
  const dialog = /** @type {HTMLDialogElement} */ (el('dialog', { class: 'dialog clean-dialog', 'aria-label': t(title) }, form));
  const recount = () => {
    const pixels = sizeOf(input);
    const plan = pixels === null ? null : cleanPlan(labels, places, pixels, size);
    status.textContent = planText(plan, regions);
    confirm.disabled = !plan || !plan.changes.size;
    return plan;
  };
  input.addEventListener('input', recount);
  form.addEventListener('submit', (event) => {
    const plan = recount();
    if (!plan || !plan.changes.size) { event.preventDefault(); return; }
    writeItem(CLEAN_SIZE_KEY, String(sizeOf(input)), store);
    apply(withClean(labels, plan));
  });
  dialog.addEventListener('close', () => dialog.remove());
  recount();
  document.body.append(dialog);
  openModal(dialog);
  input.focus();
  input.select?.();
  return { dialog, input, status, confirm };
}
