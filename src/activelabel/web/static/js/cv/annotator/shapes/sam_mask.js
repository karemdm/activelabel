// @ts-check
/* The pure part of click-to-segment (#1666): the run-length masks SAM answers with, the box of a drag, the names of the
 * candidates and the labels a chosen mask becomes. The masks are `{size: [h, w], counts: [...]}`, the runs of the
 * flattened mask row by row, zeros first (training/workers/predict_labels.py). */
import { ringsBox } from './polygon_geometry.js';

/** How far, in screen pixels, the pointer moves before a press becomes a box. */
export const DRAG_PX = 4;
/** A candidate that covers more than this share of the image gets a warning (the click probably missed). */
export const MOST_OF_IMAGE = 0.9;
/** The names of the candidates, smallest first (keys of the translations). */
export const CANDIDATE_NAMES = ['shapes.sam_part', 'shapes.sam_piece', 'shapes.sam_whole'];

/**
 * The pixels of a run-length mask, row by row.
 * @param {{size: number[], counts: number[]}} mask The mask.
 * @returns {Uint8Array} One byte per pixel, 1 inside.
 */
export function maskPixels(mask) {
  const [height, width] = mask.size;
  const out = new Uint8Array(height * width);
  let at = 0;
  mask.counts.forEach((run, k) => {
    if (k % 2 === 1) out.fill(1, at, Math.min(at + run, out.length));
    at += run;
  });
  return out;
}

/**
 * The part of the image the candidates' thumbnails show: a square around every candidate, with a margin, so a small
 * object fills its thumbnail instead of being a dot in the whole image.
 * @param {Array<{size: number[], counts: number[]}>} masks The masks of the candidates (same size).
 * @returns {{x: number, y: number, side: number}|null} The square, in image pixels (clamped to the image when it can);
 *   null without a pixel on.
 */
export function thumbCrop(masks) {
  if (!masks.length) return null;
  const [height, width] = masks[0].size;
  let [x0, y0, x1, y1] = [width, height, -1, -1];
  for (const mask of masks) {
    maskPixels(mask).forEach((on, k) => {
      if (!on) return;
      const x = k % width;
      const y = (k - x) / width;
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
    });
  }
  if (x1 < 0) return null;
  const side = Math.min(Math.max(x1 - x0 + 1, y1 - y0 + 1) * 1.2, Math.max(width, height));
  const clamp = (start, length) => Math.max(0, Math.min(start, length - side));
  return { x: Math.round(clamp((x0 + x1 + 1 - side) / 2, width)), y: Math.round(clamp((y0 + y1 + 1 - side) / 2, height)), side: Math.round(side) };
}

/**
 * Whether a press moved far enough to be a drag.
 * @param {number[]} from Where it started, on screen.
 * @param {number[]} to Where the pointer is.
 * @returns {boolean} True past {@link DRAG_PX}.
 */
export const isDrag = (from, to) => Math.hypot(to[0] - from[0], to[1] - from[1]) > DRAG_PX;

/**
 * The box of a drag between two relative points, inside the image.
 * @param {{x: number, y: number}} a One corner.
 * @param {{x: number, y: number}} b The other.
 * @returns {number[]} `[x0, y0, x1, y1]`.
 */
export function dragBox(a, b) {
  const clamp = (/** @type {number} */ v) => Math.min(1, Math.max(0, v));
  return [clamp(Math.min(a.x, b.x)), clamp(Math.min(a.y, b.y)), clamp(Math.max(a.x, b.x)), clamp(Math.max(a.y, b.y))];
}

/**
 * The name of a candidate: part, piece and whole when there are three, else the mask alone.
 * @param {number} index Its place, smallest first.
 * @param {number} count How many there are.
 * @returns {string} The key of its name.
 */
export const candidateName = (index, count) => (count === CANDIDATE_NAMES.length ? CANDIDATE_NAMES[index] : 'shapes.sam_mask');

/**
 * One label of a class for the whole mask: the separate parts of the outline are its polygons (with their holes), so
 * one click is one object, as a mask is one object in CVAT, and not one object per speck the mask left apart.
 * @param {string} name The class.
 * @param {Array<{polygons: number[][][], holes?: number[][][]}>} objects The objects of the outline.
 * @returns {Record<string, any>} The label (no `holes` when there are none).
 */
function samLabel(name, objects) {
  const polygons = objects.flatMap((o) => o.polygons);
  const holes = objects.flatMap((o) => o.holes ?? []);
  const label = /** @type {Record<string, any>} */ ({ label: name, bbox: ringsBox(/** @type {any} */ (polygons)), polygons });
  if (holes.length) label.holes = holes;
  return label;
}

/**
 * The labels with the mask added as one label of a class.
 * @param {object[]} labels The labels of the image.
 * @param {string} name The class.
 * @param {Array<{polygons: number[][][], holes?: number[][][]}>} objects The objects of the outline.
 * @returns {object[]} The new list (one change: one undo takes it back); the mask is its last label.
 */
export function withSamObjects(labels, name, objects) {
  return [...labels, samLabel(name, objects)];
}

/**
 * The labels with a model's suggestion replaced by the mask (#1674: SAM refines a pre-annotated shape). The new
 * label keeps the class and the attributes of the suggestion and loses its `model` and `score`: a person made it, so
 * it counts as reviewed.
 * @param {object[]} labels The labels of the image.
 * @param {number} place The place of the suggestion.
 * @param {Array<{polygons: number[][][], holes?: number[][][]}>} objects The objects of the outline.
 * @returns {object[]} The new list (one change), the mask in the place of the suggestion.
 */
export function withRefined(labels, place, objects) {
  const { score: _score, model: _model, polygons: _rings, holes: _holes, bbox: _box, ...kept } = /** @type {Record<string, any>} */ (labels[place]);
  return [...labels.slice(0, place), { ...kept, ...samLabel(kept.label, objects) }, ...labels.slice(place + 1)];
}

/**
 * The SAM box of a label: its `bbox` (x, y, width, height, 0..1) as two corners.
 * @param {{bbox?: number[]|null}} label The label.
 * @returns {number[]|null} `[x0, y0, x1, y1]`, or null without a box.
 */
export const boxOf = (label) => (label.bbox?.length === 4 ? [label.bbox[0], label.bbox[1], label.bbox[0] + label.bbox[2], label.bbox[1] + label.bbox[3]] : null);
