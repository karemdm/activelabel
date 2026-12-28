// @ts-check
/* The geometry of keypoint editing in the annotator (#1425), as plain functions over labels. A pose is a label with
 * `keypoints`: one `[x, y, visibility]` per point of the project's schema, in the schema's order, x and y relative
 * (0..1 of the image) and visibility as in COCO (2 visible, 1 hidden, 0 not labeled, stored as `[0, 0, 0]`). That is
 * the format annotations/edit.py checks and the CVAT sync and the exports read, so nothing here changes it: a point
 * keeps its place in the list for good (a point taken away becomes "not labeled", it is never removed from the
 * list), and every other field of a label (track, score, model, tags, attributes) and every other label is kept. The
 * box of a pose (`bbox`, what YOLO-pose trains the person box on and what gives the OKS scale) follows its labeled
 * points: the tight box grown by {@link BOX_MARGIN} on each side, kept on the image, made again at every change of a
 * point (#3300). A box adjusted by hand (`box_fixed`, #3373) stays as it is until it is fitted to the points again. */
import { unit } from '../../../shell/numbers.js';

/** The visibility of a point. */
export const VISIBLE = 2;
export const HIDDEN = 1;
export const MISSING = 0;

/** The distance, in image pixels, that a copy of a pose is put from its original. */
export const COPY_PIXELS = 12;

/** The margin of the box of a pose on each side, as a share of the tight box of its points (#3300). */
export const BOX_MARGIN = 0.1;
/** The least margin, as a share of the image, so a pose of one point or of points in a line has a box. */
export const BOX_MIN_MARGIN = 0.01;

/**
 * A point: x, y and visibility.
 * @typedef {[number, number, number]} Point
 */

/**
 * A label that may be a pose.
 * @typedef {{label: string, keypoints?: Point[]|null, bbox?: number[]|null, box_fixed?: boolean|null, score?: number|null, model?: string|null}} PoseLabel
 */

/**
 * The box of the labeled points of a pose: the tight box grown by {@link BOX_MARGIN} of its size on each side (at
 * least {@link BOX_MIN_MARGIN} of the image), kept on the image.
 * @param {Point[]} points The points of the pose.
 * @returns {number[]|null} `[x, y, w, h]` relative, or null when no point is labeled.
 */
export function poseBox(points) {
  const placed = points.filter((p) => p[2] > 0);
  if (!placed.length) return null;
  const xs = placed.map((p) => p[0]);
  const ys = placed.map((p) => p[1]);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const mx = Math.max((x1 - x0) * BOX_MARGIN, BOX_MIN_MARGIN);
  const my = Math.max((y1 - y0) * BOX_MARGIN, BOX_MIN_MARGIN);
  const left = unit(x0 - mx);
  const top = unit(y0 - my);
  return [left, top, unit(unit(x1 + mx) - left), unit(unit(y1 + my) - top)];
}

/**
 * A pose with the box of its points (none when no point is labeled); a box adjusted by hand stays.
 * @template {PoseLabel} L
 * @param {L} label The pose, with its new points.
 * @returns {L} A new label.
 */
function withBox(label) {
  if (label.box_fixed && label.bbox) return { ...label };
  const box = poseBox(label.keypoints ?? []);
  const out = { ...label };
  delete out.box_fixed;
  if (box) out.bbox = box;
  else delete out.bbox;
  return out;
}

/**
 * Whether a label is a pose the editor can show.
 * @param {PoseLabel} label The label.
 * @returns {boolean} True when it has a list of points.
 */
export const isPose = (label) => Array.isArray(label.keypoints) && label.keypoints.length > 0;

/**
 * Whether a point of a pose is on the image (visible or hidden).
 * @param {PoseLabel} label The label.
 * @param {number} index The place of the point.
 * @returns {boolean} True when its visibility is above 0.
 */
export const isLabeled = (label, index) => Number(label.keypoints?.[index]?.[2]) > 0;

/**
 * The labels with one point of one pose replaced (and the box of the pose made again).
 * @template {PoseLabel} L
 * @param {L[]} labels The labels of the image.
 * @param {number} place The place of the label.
 * @param {number} index The place of the point.
 * @param {Point} point The new point.
 * @returns {L[]} The new list (the pose has a new list of points; the other labels are the same objects).
 */
function replacePoint(labels, place, index, point) {
  return labels.map((lb, i) => (i === place ? withBox({ ...lb, keypoints: /** @type {Point[]} */ (lb.keypoints).map((p, j) => (j === index ? point : [...p])) }) : lb));
}

/**
 * The labels with a point put at a place; a point that was not labeled becomes visible, one that was hidden stays so.
 * @template {PoseLabel} L
 * @param {L[]} labels The labels of the image.
 * @param {number} place The place of the label.
 * @param {number} index The place of the point.
 * @param {number} x The new x (relative).
 * @param {number} y The new y (relative).
 * @returns {L[]} The new list.
 */
export function withPoint(labels, place, index, x, y) {
  const was = Number(labels[place].keypoints?.[index]?.[2]) || 0;
  return replacePoint(labels, place, index, [unit(x), unit(y), was > 0 ? was : VISIBLE]);
}

/**
 * The labels with a labeled point made visible or hidden (a point not labeled is left as it is).
 * @template {PoseLabel} L
 * @param {L[]} labels The labels of the image.
 * @param {number} place The place of the label.
 * @param {number} index The place of the point.
 * @param {number} visibility {@link VISIBLE} or {@link HIDDEN}.
 * @returns {L[]} The new list.
 */
export function withVisibility(labels, place, index, visibility) {
  const point = labels[place].keypoints?.[index];
  return point && point[2] > 0 ? replacePoint(labels, place, index, [point[0], point[1], visibility]) : labels;
}

/**
 * The labels with one point taken off the image (not labeled: `[0, 0, 0]`); a pose left with no labeled point goes too.
 * @template {PoseLabel} L
 * @param {L[]} labels The labels of the image.
 * @param {number} place The place of the label.
 * @param {number} index The place of the point.
 * @returns {L[]} The new list.
 */
export function withoutPoint(labels, place, index) {
  const next = replacePoint(labels, place, index, [0, 0, MISSING]);
  return next[place].keypoints?.some((_, i) => isLabeled(next[place], i)) ? next : next.filter((_, i) => i !== place);
}

/**
 * The labels without one pose.
 * @template {PoseLabel} L
 * @param {L[]} labels The labels of the image.
 * @param {number} place The place of the pose.
 * @returns {L[]} The new list.
 */
export const withoutPose = (labels, place) => labels.filter((_, i) => i !== place);

/**
 * The labels with a new pose at the end: a plain label with every point not labeled (no track, score or model).
 * @template {PoseLabel} L
 * @param {L[]} labels The labels of the image.
 * @param {string} name The class.
 * @param {number} count How many points a pose has.
 * @returns {L[]} The new list.
 */
export const withNewPose = (labels, name, count) => [...labels, /** @type {L} */ ({ label: name, keypoints: Array.from({ length: count }, () => [0, 0, MISSING]) })];

/**
 * The labels with the box of one pose set by hand: it stops following the points (#3373).
 * @template {PoseLabel} L
 * @param {L[]} labels The labels of the image.
 * @param {number} place The place of the pose.
 * @param {number[]} box `[x, y, w, h]` relative.
 * @returns {L[]} The new list.
 */
export const withPoseBox = (labels, place, box) => labels.map((lb, i) => (i === place ? { ...lb, bbox: box.map(unit), box_fixed: true } : lb));

/**
 * The labels with the box of one pose fitted to its points again ("Fit to points", #3373).
 * @template {PoseLabel} L
 * @param {L[]} labels The labels of the image.
 * @param {number} place The place of the pose.
 * @returns {L[]} The new list (the same list when the box already follows the points).
 */
export function withFittedBox(labels, place) {
  if (!labels[place]?.box_fixed) return labels;
  return labels.map((lb, i) => (i === place ? withBox({ ...lb, box_fixed: false }) : lb));
}

/**
 * The next point to place in a pose, in the order of the schema.
 * @param {PoseLabel} label The pose.
 * @param {number} [from] Where to start looking (the places before it are tried last).
 * @returns {number} The place of the first point not labeled from there on (then from the start), or -1 when all are.
 */
export function nextMissing(label, from = 0) {
  const count = label.keypoints?.length ?? 0;
  for (let step = 0; step < count; step += 1) {
    const index = (from + step) % count;
    if (!isLabeled(label, index)) return index;
  }
  return -1;
}

/**
 * A point moved by whole image pixels (the arrow keys), kept on the image.
 * @param {Point} point The point.
 * @param {number} px Pixels to the right (negative: to the left).
 * @param {number} py Pixels down (negative: up).
 * @param {{width?: number, height?: number}|null} size The image in pixels (unknown: 1/1000 of the image a pixel).
 * @returns {{x: number, y: number}} The new place.
 */
export function nudgePoint(point, px, py, size) {
  const width = size?.width && size.width > 0 ? size.width : 1000;
  const height = size?.height && size.height > 0 ? size.height : 1000;
  return { x: unit(point[0] + px / width), y: unit(point[1] + py / height) };
}

/**
 * The labels with a copy of a pose added at the end: the same class, every labeled point moved a little (and its box
 * made from them), as a plain ground-truth label.
 * @template {PoseLabel} L
 * @param {L[]} labels The labels of the image.
 * @param {number} place The place of the pose to copy.
 * @param {{width?: number, height?: number}|null} size The image in pixels.
 * @returns {L[]} The new list.
 */
export function withPoseCopy(labels, place, size) {
  const source = labels[place];
  const points = /** @type {Point[]} */ (source.keypoints).map((p) => {
    if (p[2] <= 0) return /** @type {Point} */ ([0, 0, MISSING]);
    const { x, y } = nudgePoint(p, COPY_PIXELS, COPY_PIXELS, size);
    return /** @type {Point} */ ([x, y, p[2]]);
  });
  return [...labels, withBox(/** @type {L} */ ({ label: source.label, keypoints: points }))];
}

/**
 * The lines of the skeleton to draw for a pose: those whose two ends are labeled.
 * @param {PoseLabel} label The pose.
 * @param {number[][]} skeleton The project's skeleton, as pairs of point places.
 * @returns {Array<{ends: number[], points: [Point, Point]}>} Each line: the places of its two points and the points.
 */
export function skeletonLines(label, skeleton) {
  const points = label.keypoints ?? [];
  return skeleton.flatMap(([a, b]) => (points[a] && points[b] && points[a][2] > 0 && points[b][2] > 0 ? [{ ends: [a, b], points: [points[a], points[b]] }] : []));
}
