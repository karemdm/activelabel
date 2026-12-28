// @ts-check
/* Merging polygons (#3337): a polygon selected and others added with Shift + click become one object, their
 * geometric union. Each shape is painted on a grid of the image (its holes taken out), the grids are laid on one
 * another and the server outlines the result, as it does for the brush (POST .../sam/outline). The polygons must touch
 * or overlap: an outline in more than one part merges nothing and says so. Polygons of different classes ask which
 * class stays. One change, so one Ctrl + Z gives the polygons back. */
import { el } from '../../../shell/dom.js';
import { t } from '../../../shell/i18n.js';
import { openModal } from '../../../shell/dialogs.js';
import { gridOf, maskRuns, withStroke } from './brush_mask.js';
import { shapeGrid, SIMPLIFY } from './brush_tool.js';

/**
 * The mask of the union of some shapes, on a grid of the image.
 * @param {any[]} labels The shapes.
 * @param {{width?: number, height?: number}|null} size The image in pixels.
 * @returns {{size: number[], counts: number[], painted: number}} The mask.
 */
export function unionMask(labels, size) {
  const grid = gridOf(size);
  const union = /** @type {HTMLCanvasElement} */ (el('canvas', { width: String(grid.width), height: String(grid.height) }));
  const ctx = union.getContext?.('2d');
  if (!ctx) return { size: [grid.height, grid.width], counts: [grid.width * grid.height], painted: 0 };
  for (const label of labels) ctx.drawImage(shapeGrid(grid, label), 0, 0);   // each on its own grid: a hole of one never cuts the other
  return maskRuns(ctx.getImageData(0, 0, grid.width, grid.height).data, grid.width, grid.height);
}

/**
 * The labels once some are merged: the first place takes the object of the union (keeping its other fields) in the
 * class given, the others are taken away.
 * @param {any[]} labels The labels of the image.
 * @param {number[]} places The places merged.
 * @param {{polygons: number[][][], holes?: number[][][]}} object The outline of the union.
 * @param {string} name The class it keeps.
 * @returns {{labels: any[], place: number}} The new list and the place of the merged polygon.
 */
export function withMerged(labels, places, object, name) {
  const first = Math.min(...places);
  const gone = new Set(places.filter((p) => p !== first));
  const merged = /** @type {any[]} */ (withStroke(labels, [{ place: first, objects: [object] }], name).labels);
  merged[first] = { ...merged[first], label: name };
  return { labels: merged.filter((_, i) => !gone.has(i)), place: first };
}

/**
 * Asks which class a merge keeps, when the polygons have different ones.
 * @param {string[]} classes The classes of the polygons, the selected one's first.
 * @returns {Promise<string|null>} The class picked, or null when the dialog was closed.
 */
export function askClass(classes) {
  return new Promise((resolve) => {
    let choice = /** @type {string|null} */ (null);
    const dlg = /** @type {HTMLDialogElement} */ (el('dialog', { class: 'dialog merge-class', 'aria-label': t('shapes.merge_class_title') }));
    const buttons = classes.map((name, i) => el('button', { type: 'button', class: `btn${i ? '' : ' primary'}`, translate: 'no', onclick: () => { choice = name; dlg.close(); } }, name));
    dlg.append(el('div', { class: 'dialog-body' }, el('h2', null, t('shapes.merge_class_title')), el('p', null, t('shapes.merge_class_text')), el('div', { class: 'form-actions' }, ...buttons)));
    dlg.addEventListener('close', () => { dlg.remove(); resolve(choice); });
    document.body.append(dlg);
    openModal(dlg);
    buttons[0]?.focus();
  });
}

/**
 * Merges the polygons selected on the canvas.
 * @param {object} o What it works on.
 * @param {{labels: () => any[], selection: () => number[], add: (labels: any[]) => void, select: (place: number|null) => void}} o.editor The polygon editor.
 * @param {{outline: (mask: object, simplify: number) => Promise<{objects: any[]}>}} o.api The outline request of the project.
 * @param {() => {width?: number, height?: number}|null} o.size The image in pixels.
 * @param {() => string|null} o.image The image on screen (a merge that ends on another image is dropped).
 * @param {(message: string) => void} o.warn Shows why nothing was merged.
 * @param {(classes: string[]) => Promise<string|null>} [o.ask] Asks the class (default: {@link askClass}).
 * @returns {Promise<boolean>} Whether the polygons were merged.
 */
export async function mergeSelected({ editor, api, size, image, warn, ask = askClass }) {
  const places = editor.selection();
  if (places.length < 2) { warn(t('shapes.merge_pick')); return false; }
  const labels = editor.labels();
  const classes = [...new Set(places.map((p) => String(labels[p]?.label ?? '')))];
  const name = classes.length > 1 ? await ask(classes) : classes[0];
  if (name === null || name === undefined) return false;
  const shown = image();
  const mask = unionMask(places.map((p) => labels[p]), size());
  const { objects } = await api.outline({ size: mask.size, counts: mask.counts }, SIMPLIFY);
  if (shown !== image() || editor.labels() !== labels) return false;   // the image or its shapes changed meanwhile
  if (objects.length !== 1) { warn(t('shapes.merge_apart')); return false; }
  const merged = withMerged(labels, places, objects[0], name);
  editor.add(merged.labels);
  editor.select(merged.place);
  return true;
}
