// @ts-check
/* The geometry of box editing in the annotator (#1423), as plain functions over numbers. A box is `[x, y, w, h]` in
 * relative units (0..1 of the image, the `bbox` of a label, as annotations/edit.py checks it). Moving, resizing and
 * nudging keep a box on the image and never smaller than a minimum; the label helpers change one label and keep every
 * other field (track, attributes, tags, score, model) and every other label as they were, so what the editor does not
 * know (a CVAT track id, an attribute) is saved untouched. A box that interpolation filled between the keyframes of its
 * track (`interpolated`, #4362) and that a person moves, resizes or reclassifies is a keyframe from then on: it loses
 * the mark, as the server does when it saves (box_tracks.js). */
import { clamp } from '../../../shell/numbers.js';

/** The smallest side of a box, in image pixels. */
const MIN_PIXELS = 2;

/** The handles of a box: corners and middles of the sides, named by compass point. */
export const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

/**
 * A box.
 * @typedef {[number, number, number, number]} Box
 */

/**
 * A label as the editor needs it (any other field is kept as it is).
 * @typedef {{label: string, bbox?: number[]|null, score?: number|null, model?: string|null}} ShapeLabel
 */

/**
 * The smallest box side in relative units for an image size.
 * @param {{width?: number, height?: number}|null} size The image in pixels (unknown: a small default).
 * @returns {{w: number, h: number}} The smallest width and height.
 */
export function minSide(size) {
  const width = size?.width && size.width > 0 ? size.width : 1000;
  const height = size?.height && size.height > 0 ? size.height : 1000;
  return { w: Math.min(1, MIN_PIXELS / width), h: Math.min(1, MIN_PIXELS / height) };
}

/**
 * A box moved by a relative distance, kept whole on the image.
 * @param {Box} box The box.
 * @param {number} dx How far to the right (relative).
 * @param {number} dy How far down (relative).
 * @returns {Box} The moved box (the same size).
 */
export function moveBox(box, dx, dy) {
  const [x, y, w, h] = box;
  return [clamp(x + dx, 0, 1 - w), clamp(y + dy, 0, 1 - h), w, h];
}

/**
 * A box with one handle dragged by a relative distance: the sides of the handle follow, the opposite sides stay, the
 * box stays on the image and keeps its minimum size (a side is not dragged past the opposite one).
 * @param {Box} box The box.
 * @param {string} handle One of {@link HANDLES}.
 * @param {number} dx How far the handle went to the right (relative).
 * @param {number} dy How far it went down (relative).
 * @param {{w: number, h: number}} min The smallest width and height ({@link minSide}).
 * @returns {Box} The resized box.
 */
export function resizeBox(box, handle, dx, dy, min) {
  let [left, top] = box;
  let right = box[0] + box[2];
  let bottom = box[1] + box[3];
  if (handle.includes('w')) left = clamp(left + dx, 0, right - min.w);
  if (handle.includes('e')) right = clamp(right + dx, left + min.w, 1);
  if (handle.includes('n')) top = clamp(top + dy, 0, bottom - min.h);
  if (handle.includes('s')) bottom = clamp(bottom + dy, top + min.h, 1);
  return [left, top, right - left, bottom - top];
}

/**
 * A box moved by whole image pixels (the arrow keys).
 * @param {Box} box The box.
 * @param {number} px Pixels to the right (negative: to the left).
 * @param {number} py Pixels down (negative: up).
 * @param {{width?: number, height?: number}|null} size The image in pixels (unknown: 1/1000 of the image a pixel).
 * @returns {Box} The moved box.
 */
export function nudgeBox(box, px, py, size) {
  const width = size?.width && size.width > 0 ? size.width : 1000;
  const height = size?.height && size.height > 0 ? size.height : 1000;
  return moveBox(box, px / width, py / height);
}

/**
 * A box resized by whole image pixels from its bottom right corner (Ctrl + the arrow keys, #2059): the top left
 * corner stays, the box stays on the image and keeps its minimum size.
 * @param {Box} box The box.
 * @param {number} px Pixels wider (negative: narrower).
 * @param {number} py Pixels taller (negative: shorter).
 * @param {{width?: number, height?: number}|null} size The image in pixels (unknown: 1/1000 of the image a pixel).
 * @returns {Box} The resized box.
 */
export function growBox(box, px, py, size) {
  const width = size?.width && size.width > 0 ? size.width : 1000;
  const height = size?.height && size.height > 0 ? size.height : 1000;
  return resizeBox(box, 'se', px / width, py / height, minSide(size));
}

/**
 * Where the handles of a box are, in relative units.
 * @param {Box} box The box.
 * @returns {Array<{name: string, x: number, y: number}>} One point per handle, in the order of {@link HANDLES}.
 */
export function handlePoints(box) {
  const [x, y, w, h] = box;
  const xs = { w: x, e: x + w, '': x + w / 2 };
  const ys = { n: y, s: y + h, '': y + h / 2 };
  return HANDLES.map((name) => {
    const v = name.match(/[ns]/)?.[0] ?? '';
    const u = name.match(/[ew]/)?.[0] ?? '';
    return { name, x: xs[/** @type {'w'|'e'|''} */ (u)], y: ys[/** @type {'n'|'s'|''} */ (v)] };
  });
}

/**
 * Whether a label has a box the editor can show.
 * @param {ShapeLabel} label The label.
 * @returns {boolean} True when its `bbox` has four numbers.
 */
export const hasBox = (label) => Array.isArray(label.bbox) && label.bbox.length === 4 && label.bbox.every((v) => Number.isFinite(v));

/**
 * The order the boxes are drawn in: the largest first, so a small box on top of a large one can still be picked.
 * @param {ShapeLabel[]} labels The labels of the image.
 * @returns {number[]} The places of the labels with a box, in drawing order (a tie keeps the order of the labels).
 */
export function paintOrder(labels) {
  const area = (/** @type {number} */ i) => { const b = /** @type {number[]} */ (labels[i].bbox); return b[2] * b[3]; };
  return labels.flatMap((lb, i) => (hasBox(lb) ? [i] : [])).sort((a, b) => area(b) - area(a) || a - b);
}

/**
 * A label a person edited: a box filled between keyframes loses its mark (#4362), the other fields stay.
 * @template {ShapeLabel} L
 * @param {L} label The label, already edited.
 * @returns {L} The label without `interpolated`.
 */
export function keyframe(label) {
  const { interpolated: _filled, ...rest } = /** @type {L & {interpolated?: boolean}} */ (label);
  return /** @type {L} */ (rest);
}

/**
 * The labels with one box replaced; that label keeps every other field (a filled box becomes a keyframe) and the others are the same objects.
 * @template {ShapeLabel} L
 * @param {L[]} labels The labels of the image.
 * @param {number} place The place of the label.
 * @param {Box} box The new box.
 * @returns {L[]} The new list.
 */
export const withBox = (labels, place, box) => labels.map((lb, i) => (i === place ? keyframe({ ...lb, bbox: [...box] }) : lb));

/**
 * The labels with the class of one label changed (every other field kept; a filled box becomes a keyframe).
 * @template {ShapeLabel} L
 * @param {L[]} labels The labels of the image.
 * @param {number} place The place of the label.
 * @param {string} name The class.
 * @returns {L[]} The new list.
 */
export const withClass = (labels, place, name) => labels.map((lb, i) => (i === place ? keyframe({ ...lb, label: name }) : lb));

/**
 * The labels without one of them.
 * @template {ShapeLabel} L
 * @param {L[]} labels The labels of the image.
 * @param {number} place The place of the label to take away.
 * @returns {L[]} The new list (the others in their order).
 */
export const withoutLabel = (labels, place) => labels.filter((_, i) => i !== place);

/** The smallest side of a box that is drawn, in image pixels (a smaller drag is a click, not a box). */
export const DRAW_PIXELS = 4;

/** How far a duplicated box is moved from its original, in image pixels. */
export const DUPLICATE_PIXELS = 12;

/**
 * The box between two corners, whichever way they were dragged, kept on the image.
 * @param {{x: number, y: number}} a One corner (relative).
 * @param {{x: number, y: number}} b The opposite corner (relative).
 * @returns {Box} The box.
 */
export function boxBetween(a, b) {
  const left = clamp(Math.min(a.x, b.x), 0, 1);
  const top = clamp(Math.min(a.y, b.y), 0, 1);
  return [left, top, clamp(Math.max(a.x, b.x), 0, 1) - left, clamp(Math.max(a.y, b.y), 0, 1) - top];
}

/**
 * Whether a drawn box is big enough to keep.
 * @param {Box} box The box.
 * @param {{width?: number, height?: number}|null} size The image in pixels (unknown: 1000 × 1000).
 * @returns {boolean} True when both sides are at least {@link DRAW_PIXELS} image pixels.
 */
export const isDrawable = (box, size) => box[2] * (size?.width || 1000) >= DRAW_PIXELS && box[3] * (size?.height || 1000) >= DRAW_PIXELS;

/**
 * The labels with a new box of a class added at the end (a plain label: no track, score or model).
 * @template {ShapeLabel} L
 * @param {L[]} labels The labels of the image.
 * @param {string} name The class.
 * @param {Box} box The box.
 * @returns {L[]} The new list.
 */
export const withNewBox = (labels, name, box) => [...labels, /** @type {L} */ ({ label: name, bbox: [...box] })];

/**
 * The labels with a copy of one box added at the end: the same class, moved a little, as a plain ground-truth label.
 * @template {ShapeLabel} L
 * @param {L[]} labels The labels of the image.
 * @param {number} place The place of the label to copy.
 * @param {{width?: number, height?: number}|null} size The image in pixels.
 * @returns {L[]} The new list.
 */
export function withDuplicate(labels, place, size) {
  const source = labels[place];
  const box = nudgeBox(/** @type {Box} */ (source.bbox), DUPLICATE_PIXELS, DUPLICATE_PIXELS, size);
  return withNewBox(labels, source.label, box);
}
