// @ts-check
/* Holes of a polygon (#1663), as in the Continuous Learning: a label keeps `holes`, rings cut out of its `polygons`;
 * the training masks, the pixel statistics and the exports take them out. A label without holes has no `holes` key,
 * so it is stored as before. The editor works on all the rings of a label at once: its outer rings first, then its
 * holes, so a ring number past the last outer ring is a hole. A hole must lie inside one outer ring of its label and
 * apart from its other holes. An outer ring inside a hole is an island that hole is not cut out of (#4488, #4513,
 * `cuttingHoles`). */
import { insertVertex, isRing, paintOrder, removeVertex, ringsBox } from './polygon_geometry.js';
import { insidePolygon } from '../../../shell/geometry.js';
import { unit } from '../../../shell/numbers.js';
import { segmentsMeet } from './polygon_crossing.js';

/** @typedef {import('./polygon_geometry.js').Ring} Ring */

/**
 * The rings of a label the editor works on: its outer rings, then its holes.
 * @param {{polygons?: Ring[]|null, holes?: Ring[]|null}} label The label.
 * @returns {Ring[]} The rings.
 */
export const allRings = (label) => [...(label.polygons ?? []), ...(label.holes ?? [])];

/**
 * Whether a ring number of a label is one of its holes.
 * @param {{polygons?: Ring[]|null}} label The label.
 * @param {number} ring The ring number, over {@link allRings}.
 * @returns {boolean} True for a hole.
 */
export const isHole = (label, ring) => ring >= (label.polygons ?? []).length;

/**
 * The labels with all the rings of one label replaced: the first `outer` are its outline (the box follows them), the
 * rest its holes (no `holes` key when there are none); every other field is kept.
 * @template {{polygons?: Ring[]|null, holes?: Ring[]|null, bbox?: number[]|null}} L
 * @param {L[]} labels The labels of the image.
 * @param {number} place The place of the label.
 * @param {Ring[]} rings The new rings, outer rings first.
 * @param {number} [outer] How many of them are outer rings (default: as many as the label has now).
 * @returns {L[]} The new list.
 */
export function withAllRings(labels, place, rings, outer) {
  return labels.map((lb, i) => {
    if (i !== place) return lb;
    const count = outer ?? (lb.polygons ?? []).length;
    const polygons = rings.slice(0, count);
    const holes = rings.slice(count);
    const next = { ...lb, polygons, bbox: ringsBox(polygons) };
    delete next.holes;
    return holes.length ? { ...next, holes } : next;
  });
}

/**
 * The labels with the holes of one label filled (Fill holes, #3326): its holes go, and so do the outer rings left
 * inside another of its rings (an island painted in a hole, #4488), which add nothing once the hole is filled.
 * @template {{polygons?: Ring[]|null, holes?: Ring[]|null, bbox?: number[]|null}} L
 * @param {L[]} labels The labels of the image.
 * @param {number} place The place of the label.
 * @returns {L[]} The new list (the same one when the label has no hole).
 */
export function withoutHoles(labels, place) {
  if (!labels[place]?.holes?.length) return labels;
  const rings = labels[place].polygons ?? [];
  const kept = rings.filter((ring, i) => !isRing(ring) || !rings.some((other, k) => k !== i && isRing(other) && ringInside(ring, other)));
  return withAllRings(labels, place, kept);
}

/**
 * The holes of a label cut out of one of its outer rings: those that do not hold it. An outer ring inside a hole is an
 * island (painted there with the Brush, #4488, or read from a mask, #4513): that hole is not cut out of it, the holes
 * inside it are. The pixel masks of the server follow the same rule (`datasets/pixel_stats.py` `fill_window`,
 * `training/workers/common.py` `fill_rings`); the Continuous Learning keeps each hole with its own outer ring
 * (`shapes/polygon-geometry.js`), which has the same effect.
 * @param {{holes?: Ring[]|null}} label The label.
 * @param {Ring} ring One of its outer rings.
 * @returns {Ring[]} The holes cut out of it.
 */
export const cuttingHoles = (label, ring) => (label.holes ?? []).filter((hole) => isRing(hole) && !ring.every((p) => insideRing(hole, p)));

/**
 * Whether a point lies inside a ring (even-odd rule).
 * @param {Ring} ring The ring.
 * @param {number[]} point The point `[x, y]`.
 * @returns {boolean} True inside.
 */
export const insideRing = (ring, [x, y]) => insidePolygon(ring, x, y);

/**
 * Whether two rings have edges that meet.
 * @param {Ring} a The first ring.
 * @param {Ring} b The second ring.
 * @returns {boolean} True when an edge of one meets an edge of the other.
 */
export function edgesMeet(a, b) {
  return a.some((p, i) => b.some((q, j) => segmentsMeet(p, a[(i + 1) % a.length], q, b[(j + 1) % b.length])));
}

/**
 * Whether a ring lies inside another, without touching its edges.
 * @param {Ring} inner The ring that should be inside.
 * @param {Ring} outer The ring around it.
 * @returns {boolean} True when inside.
 */
export const ringInside = (inner, outer) => inner.every((p) => insideRing(outer, p)) && !edgesMeet(inner, outer);

/**
 * Whether a ring can be cut out of a label: inside one of its outer rings and apart from each of its holes.
 * @param {{polygons?: Ring[]|null, holes?: Ring[]|null}} label The label.
 * @param {Ring} hole The ring to cut out.
 * @returns {boolean} True when it fits.
 */
export function canCut(label, hole) {
  if (!isRing(hole) || !(label.polygons ?? []).some((ring) => isRing(ring) && ringInside(hole, ring))) return false;
  return (label.holes ?? []).every((other) => !edgesMeet(hole, other) && !hole.some((p) => insideRing(other, p)) && !other.some((p) => insideRing(hole, p)));
}

/**
 * The polygon a drawn hole is cut out of: the selected one when it fits there, else the top one it fits in.
 * @param {Array<{polygons?: Ring[]|null, holes?: Ring[]|null}>} labels The labels of the image.
 * @param {Ring} hole The ring drawn.
 * @param {number|null} selected The place of the selected label.
 * @returns {number|null} The place of the label, or null when it fits in none.
 */
export function cutTarget(labels, hole, selected) {
  if (selected !== null && labels[selected] && canCut(labels[selected], hole)) return selected;
  const order = paintOrder(/** @type {any} */ (labels)).reverse();   // the last drawn is on top
  return order.find((place) => canCut(labels[place], hole)) ?? null;
}

/**
 * The vertices of a drawn hole that no polygon can take: outside every polygon, or in a hole already cut (#3335).
 * @param {Array<{polygons?: Ring[]|null, holes?: Ring[]|null}>} labels The labels of the image.
 * @param {Ring} hole The ring drawn.
 * @returns {number[]} The places of those vertices in the ring.
 */
export function strayPoints(labels, hole) {
  const takes = (/** @type {{polygons?: Ring[]|null, holes?: Ring[]|null}} */ label, /** @type {number[]} */ p) => (label.polygons ?? []).some((ring) => isRing(ring) && insideRing(ring, p)) && !(label.holes ?? []).some((ring) => isRing(ring) && insideRing(ring, p));
  return hole.flatMap((p, i) => (labels.some((label) => takes(label, p)) ? [] : [i]));
}

/**
 * The labels with a hole added to one label.
 * @template {{polygons?: Ring[]|null, holes?: Ring[]|null}} L
 * @param {L[]} labels The labels of the image.
 * @param {number} place The place of the label.
 * @param {Ring} hole The ring to cut out, relative.
 * @returns {L[]} The new list.
 */
export const withHole = (labels, place, hole) => withAllRings(labels, place, [...allRings(labels[place]), hole.map((p) => [unit(p[0]), unit(p[1])])]);

/**
 * The labels with a vertex added on an edge of any ring of a label (outer ring or hole).
 * @template {{polygons?: Ring[]|null, holes?: Ring[]|null}} L
 * @param {L[]} labels The labels of the image.
 * @param {number} place The place of the label.
 * @param {number} ring The ring number, over {@link allRings}.
 * @param {number} index The place of the vertex the edge starts at.
 * @returns {L[]} The new list.
 */
export const withVertexAdded = (labels, place, ring, index) => withAllRings(labels, place, insertVertex(allRings(labels[place]), ring, index));

/**
 * The labels without one vertex of a ring of a label. A hole left with fewer than 3 points goes; an outer ring too,
 * with the holes it held, and the label goes when no outer ring is left.
 * @template {{polygons?: Ring[]|null, holes?: Ring[]|null}} L
 * @param {L[]} labels The labels of the image.
 * @param {number} place The place of the label.
 * @param {number} ring The ring number, over {@link allRings}.
 * @param {number} index The place of the vertex.
 * @returns {L[]} The new list.
 */
export function withVertexRemoved(labels, place, ring, index) {
  const polygons = labels[place].polygons ?? [];
  const holes = labels[place].holes ?? [];
  if (isHole(labels[place], ring)) return withAllRings(labels, place, [...polygons, ...removeVertex(holes, ring - polygons.length, index)]);
  const outer = removeVertex(polygons, ring, index);
  if (!outer.length) return labels.filter((_, i) => i !== place);
  const kept = holes.filter((hole) => outer.some((r) => isRing(hole) && insideRing(r, hole[0])));
  return withAllRings(labels, place, [...outer, ...kept], outer.length);
}

/**
 * The clip path that cuts holes out of a drawing in the units of the layer (0..100): the whole layer, then each hole,
 * filled by the even-odd rule.
 * @param {Ring[]} holes The holes.
 * @returns {string} The `d` of the path.
 */
export const cutPath = (holes) => `M0 0H100V100H0Z${holes.filter(isRing).map((ring) => `M${ring.map((p) => `${p[0] * 100} ${p[1] * 100}`).join('L')}Z`).join('')}`;
