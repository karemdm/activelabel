// @ts-check
/* The geometry of polygon editing in the annotator (#1426), as plain functions over labels. A polygon label has
 * `polygons`: one or more rings, each a list of `[x, y]` points (relative, 0..1 of the image), and a `bbox` that is
 * the box around all its rings; that is what annotations/edit.py checks and what the CVAT sync, the exports and the
 * training read, so nothing here changes the format. Every change keeps the box in step with the rings, keeps every
 * other field of the label (track, attributes, tags, score, model) and every other label as it was, and never lets a
 * point leave the image. A ring needs at least 3 points: taking one away from a triangle takes the ring away, and a
 * label with no ring left goes with it. */
import { clamp } from './box_geometry.js';

/** The fewest points of a ring. */
export const MIN_POINTS = 3;
/** The smallest side of a drawn polygon's box, in image pixels (a smaller shape is a stray click). */
export const DRAW_PIXELS = 4;
/** How far a copy of a polygon is put from its original, in image pixels. */
export const COPY_PIXELS = 12;

/**
 * A point of a ring.
 * @typedef {number[]} Vertex
 */

/**
 * A ring.
 * @typedef {Vertex[]} Ring
 */

/**
 * A label that may be a polygon (any other field is kept as it is).
 * @typedef {{label: string, bbox?: number[]|null, polygons?: Ring[]|null, score?: number|null, model?: string|null}} PolygonLabel
 */

/**
 * Keeps a relative coordinate on the image, rounded like the server stores it.
 * @param {number} value The coordinate.
 * @returns {number} A number between 0 and 1.
 */
export const unit = (value) => Math.round(clamp(Number(value) || 0, 0, 1) * 1e6) / 1e6;

/**
 * Whether a list is a ring the editor can show.
 * @param {unknown} ring The value.
 * @returns {boolean} True for 3 or more points with finite numbers.
 */
export const isRing = (ring) => Array.isArray(ring) && ring.length >= MIN_POINTS && ring.every((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]));

/**
 * Whether a label is a polygon the editor can show.
 * @param {PolygonLabel} label The label.
 * @returns {boolean} True when it has at least one ring.
 */
export const hasRings = (label) => Array.isArray(label.polygons) && label.polygons.some(isRing);

/**
 * The box around every ring.
 * @param {Ring[]} rings The rings.
 * @returns {[number, number, number, number]} `[x, y, w, h]`, relative.
 */
export function ringsBox(rings) {
  const points = rings.flat();
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  const [left, top] = [Math.min(...xs), Math.min(...ys)];
  return [unit(left), unit(top), unit(Math.max(...xs) - left), unit(Math.max(...ys) - top)];
}

/**
 * The labels with the rings of one label replaced (its box follows them; every other field is kept).
 * @template {PolygonLabel} L
 * @param {L[]} labels The labels of the image.
 * @param {number} place The place of the label.
 * @param {Ring[]} rings The new rings.
 * @returns {L[]} The new list.
 */
export const withRings = (labels, place, rings) => labels.map((lb, i) => (i === place ? { ...lb, polygons: rings, bbox: ringsBox(rings) } : lb));

/**
 * The rings moved by a relative distance, kept whole on the image.
 * @param {Ring[]} rings The rings.
 * @param {number} dx How far to the right.
 * @param {number} dy How far down.
 * @returns {Ring[]} The moved rings (the same shape).
 */
export function moveRings(rings, dx, dy) {
  const [x, y, w, h] = ringsBox(rings);
  const mx = clamp(dx, -x, 1 - x - w);
  const my = clamp(dy, -y, 1 - y - h);
  return rings.map((ring) => ring.map((p) => [unit(p[0] + mx), unit(p[1] + my)]));
}

/**
 * The rings moved by whole image pixels (the arrow keys).
 * @param {Ring[]} rings The rings.
 * @param {number} px Pixels to the right (negative: left).
 * @param {number} py Pixels down (negative: up).
 * @param {{width?: number, height?: number}|null} size The image in pixels (unknown: 1000 × 1000).
 * @returns {Ring[]} The moved rings.
 */
export const nudgeRings = (rings, px, py, size) => moveRings(rings, px / (size?.width || 1000), py / (size?.height || 1000));

/**
 * The rings with one vertex put somewhere else.
 * @param {Ring[]} rings The rings.
 * @param {number} ring The place of the ring.
 * @param {number} index The place of the vertex.
 * @param {number} x The new x (relative).
 * @param {number} y The new y (relative).
 * @returns {Ring[]} The new rings.
 */
export const moveVertex = (rings, ring, index, x, y) => rings.map((r, i) => (i === ring ? r.map((p, j) => (j === index ? [unit(x), unit(y)] : p)) : r));

/**
 * The middle of the edge that starts at a vertex (the last vertex joins the first).
 * @param {Ring} ring The ring.
 * @param {number} index The place of the vertex the edge starts at.
 * @returns {Vertex} The middle point.
 */
export function edgeMiddle(ring, index) {
  const [a, b] = [ring[index], ring[(index + 1) % ring.length]];
  return [unit((a[0] + b[0]) / 2), unit((a[1] + b[1]) / 2)];
}

/**
 * The rings with a vertex added on the edge that starts at a vertex.
 * @param {Ring[]} rings The rings.
 * @param {number} ring The place of the ring.
 * @param {number} index The place of the vertex the edge starts at; the new vertex comes right after it.
 * @param {number} [x] Where the new vertex goes, relative (default: the middle of the edge).
 * @param {number} [y] Where it goes, relative.
 * @returns {Ring[]} The new rings.
 */
export function insertVertex(rings, ring, index, x, y) {
  const at = x === undefined || y === undefined ? edgeMiddle(rings[ring], index) : [unit(x), unit(y)];
  return rings.map((r, i) => (i === ring ? [...r.slice(0, index + 1), at, ...r.slice(index + 1)] : r));
}

/**
 * The rings without one vertex; a ring left with fewer than 3 points goes too.
 * @param {Ring[]} rings The rings.
 * @param {number} ring The place of the ring.
 * @param {number} index The place of the vertex.
 * @returns {Ring[]} The new rings (empty when none is left).
 */
export const removeVertex = (rings, ring, index) => rings.map((r, i) => (i === ring ? r.filter((_, j) => j !== index) : r)).filter((r) => r.length >= MIN_POINTS);

/**
 * The labels with one vertex of one polygon put somewhere else.
 * @template {PolygonLabel} L
 * @param {L[]} labels The labels of the image.
 * @param {number} place The place of the label.
 * @param {number} ring The place of the ring.
 * @param {number} index The place of the vertex.
 * @param {number} x The new x (relative).
 * @param {number} y The new y (relative).
 * @returns {L[]} The new list.
 */
export const withVertex = (labels, place, ring, index, x, y) => withRings(labels, place, moveVertex(/** @type {Ring[]} */ (labels[place].polygons), ring, index, x, y));

/**
 * The labels without one vertex of a polygon; the label goes when no ring is left.
 * @template {PolygonLabel} L
 * @param {L[]} labels The labels of the image.
 * @param {number} place The place of the label.
 * @param {number} ring The place of the ring.
 * @param {number} index The place of the vertex.
 * @returns {L[]} The new list.
 */
export function withoutVertex(labels, place, ring, index) {
  const rings = removeVertex(/** @type {Ring[]} */ (labels[place].polygons), ring, index);
  return rings.length ? withRings(labels, place, rings) : labels.filter((_, i) => i !== place);
}

/**
 * The labels with a vertex added to a polygon.
 * @template {PolygonLabel} L
 * @param {L[]} labels The labels of the image.
 * @param {number} place The place of the label.
 * @param {number} ring The place of the ring.
 * @param {number} index The place of the vertex the edge starts at.
 * @returns {L[]} The new list (the new vertex is at `index + 1`, in the middle of the edge).
 */
export const withInsertedVertex = (labels, place, ring, index) => withRings(labels, place, insertVertex(/** @type {Ring[]} */ (labels[place].polygons), ring, index));

/**
 * The labels with a new polygon of a class added at the end (a plain label: no track, score or model).
 * @template {PolygonLabel} L
 * @param {L[]} labels The labels of the image.
 * @param {string} name The class.
 * @param {Ring} ring The outline, relative.
 * @returns {L[]} The new list.
 */
export function withNewPolygon(labels, name, ring) {
  const rings = [ring.map((p) => /** @type {Vertex} */ ([unit(p[0]), unit(p[1])]))];
  return [...labels, /** @type {any} */ ({ label: name, bbox: ringsBox(rings), polygons: rings })];
}

/**
 * The labels with a copy of a polygon added at the end: the same class, moved a little, as a plain label.
 * @template {PolygonLabel} L
 * @param {L[]} labels The labels of the image.
 * @param {number} place The place of the label to copy.
 * @param {{width?: number, height?: number}|null} size The image in pixels.
 * @returns {L[]} The new list.
 */
export function withPolygonCopy(labels, place, size) {
  const source = labels[place];
  const rings = nudgeRings(/** @type {Ring[]} */ (source.polygons), COPY_PIXELS, COPY_PIXELS, size);
  return [...labels, /** @type {any} */ ({ label: source.label, bbox: ringsBox(rings), polygons: rings })];
}

/**
 * Whether a drawn outline is big enough to keep.
 * @param {Ring} ring The outline.
 * @param {{width?: number, height?: number}|null} size The image in pixels (unknown: 1000 × 1000).
 * @returns {boolean} True for 3 or more points whose box is at least {@link DRAW_PIXELS} image pixels on each side.
 */
export function isDrawable(ring, size) {
  if (!isRing(ring)) return false;
  const [, , w, h] = ringsBox([ring]);
  return w * (size?.width || 1000) >= DRAW_PIXELS && h * (size?.height || 1000) >= DRAW_PIXELS;
}

/**
 * The order polygons are drawn in: the largest box first, so a small polygon on top of a large one can still be picked.
 * @param {PolygonLabel[]} labels The labels of the image.
 * @returns {number[]} The places of the polygons, in drawing order (a tie keeps the order of the labels).
 */
export function paintOrder(labels) {
  const area = (/** @type {number} */ i) => { const [, , w, h] = ringsBox(/** @type {Ring[]} */ (labels[i].polygons).filter(isRing)); return w * h; };
  return labels.flatMap((lb, i) => (hasRings(lb) ? [i] : [])).sort((a, b) => area(b) - area(a) || a - b);
}
