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
 * The labels with the objects of a mask added, one polygon (and its holes) each, in a class.
 * @param {object[]} labels The labels of the image.
 * @param {string} name The class.
 * @param {Array<{polygons: number[][][], holes?: number[][][]}>} objects The objects of the outline.
 * @returns {object[]} The new list (one change: one undo takes them all back).
 */
export function withSamObjects(labels, name, objects) {
  const added = objects.map((o) => {
    const label = /** @type {Record<string, any>} */ ({ label: name, bbox: ringsBox(/** @type {any} */ (o.polygons)), polygons: o.polygons });
    if (o.holes?.length) label.holes = o.holes;
    return label;
  });
  return [...labels, ...added];
}

/**
 * The labels with a model's suggestion replaced by the objects of a mask (#1674: SAM refines a pre-annotated shape).
 * The new polygons keep the class and the attributes of the suggestion and lose its `model` and `score`: a person
 * made them, so they count as reviewed.
 * @param {object[]} labels The labels of the image.
 * @param {number} place The place of the suggestion.
 * @param {Array<{polygons: number[][][], holes?: number[][][]}>} objects The objects of the outline.
 * @returns {object[]} The new list (one change), the objects in the place of the suggestion.
 */
export function withRefined(labels, place, objects) {
  const { score: _score, model: _model, polygons: _rings, holes: _holes, bbox: _box, ...kept } = /** @type {Record<string, any>} */ (labels[place]);
  const made = withSamObjects([], kept.label, objects).map((lb) => ({ ...kept, ...lb }));
  return [...labels.slice(0, place), ...made, ...labels.slice(place + 1)];
}

/**
 * The SAM box of a label: its `bbox` (x, y, width, height, 0..1) as two corners.
 * @param {{bbox?: number[]|null}} label The label.
 * @returns {number[]|null} `[x0, y0, x1, y1]`, or null without a box.
 */
export const boxOf = (label) => (label.bbox?.length === 4 ? [label.bbox[0], label.bbox[1], label.bbox[0] + label.bbox[2], label.bbox[1] + label.bbox[3]] : null);
