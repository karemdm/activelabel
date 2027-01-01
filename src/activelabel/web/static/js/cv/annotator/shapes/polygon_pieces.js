// @ts-check
/* Split and Clean up of a polygon (#4469), as in Continuous Learning (components/shapes/mask-tools.js `splitBits` and
 * `cleanBits`, mask-actions.js `splitSelected`, `cleanPlan` and `applyClean`). ActiveLabel keeps polygons, so a piece
 * of a label is one of its outer rings with the holes inside it: outer rings whose edges meet, or one inside another
 * and out of every hole, are one piece. The size of a piece is its area, its holes taken out; the size of a hole is the
 * area of its ring. Split makes one label per piece, the largest first: it keeps the place and the other fields of the
 * label but not its track (the parts are separate objects now), the other parts keep only the class. Clean up takes
 * out the loose pieces and fills the holes under a size in pixels of the image; the largest piece always stays, and a
 * cleaned label keeps its track but is a keyframe from then on. Pure: nothing here touches the page. */
import { isRing, ringsBox } from './polygon_geometry.js';
import { edgesMeet, insideRing } from './polygon_holes.js';

/** @typedef {import('./polygon_geometry.js').Ring} Ring */
/** @typedef {{polygons: Ring[], holes: Ring[], area: number}} Piece One piece: its outer rings, its holes and its area, relative. */

/**
 * The area of a ring, relative to the image (shoelace).
 * @param {Ring} ring The ring.
 * @returns {number} The share of the image it covers.
 */
export function ringArea(ring) {
  let sum = 0;
  ring.forEach((p, i) => {
    const q = ring[(i + 1) % ring.length];
    sum += p[0] * q[1] - q[0] * p[1];
  });
  return Math.abs(sum) / 2;
}

/**
 * Whether the boxes of two rings overlap or touch (a cheap test before {@link edgesMeet}).
 * @param {Ring} a One ring.
 * @param {Ring} b The other.
 * @returns {boolean} True when they may meet.
 */
function boxesTouch(a, b) {
  const [ax, ay, aw, ah] = ringsBox([a]);
  const [bx, by, bw, bh] = ringsBox([b]);
  return ax <= bx + bw && bx <= ax + aw && ay <= by + bh && by <= ay + ah;
}

/**
 * Whether two outer rings of a label are one piece: their edges meet, or one lies inside the other out of every hole.
 * @param {Ring} a One ring.
 * @param {Ring} b The other.
 * @param {Ring[]} holes The holes of the label.
 * @returns {boolean} True for one piece.
 */
function samePiece(a, b, holes) {
  if (!boxesTouch(a, b)) return false;
  const within = (/** @type {Ring} */ inner, /** @type {Ring} */ outer) => insideRing(outer, inner[0]) && !holes.some((h) => insideRing(h, inner[0]));
  return edgesMeet(a, b) || within(a, b) || within(b, a);
}

/**
 * The groups of the outer rings that are one piece (union of the pairs found by {@link samePiece}).
 * @param {Ring[]} outer The outer rings.
 * @param {Ring[]} holes The holes of the label.
 * @returns {number[][]} The rings of each piece, by their number.
 */
function groups(outer, holes) {
  const root = outer.map((_, i) => i);
  const find = (/** @type {number} */ i) => { while (root[i] !== i) i = root[i]; return i; };
  for (let i = 0; i < outer.length; i += 1) {
    for (let j = i + 1; j < outer.length; j += 1) {
      if (find(i) !== find(j) && samePiece(outer[i], outer[j], holes)) root[find(j)] = find(i);
    }
  }
  /** @type {Map<number, number[]>} */
  const byRoot = new Map();
  outer.forEach((_, i) => byRoot.set(find(i), [...(byRoot.get(find(i)) ?? []), i]));
  return [...byRoot.values()];
}

/**
 * The pieces of a label, the largest first: each with its outer rings and the holes inside them (a hole goes to the
 * smallest outer ring around it; one around none stays with the largest piece).
 * @param {{polygons?: Ring[]|null, holes?: Ring[]|null}} label The label.
 * @returns {Piece[]} The pieces (none for a label without rings).
 */
export function piecesOf(label) {
  const outer = (label.polygons ?? []).filter(isRing);
  const holes = (label.holes ?? []).filter(isRing);
  const areas = outer.map(ringArea);
  const found = groups(outer, holes).map((rings) => ({ rings, holes: /** @type {Ring[]} */ ([]) }));
  const homeless = /** @type {Ring[]} */ ([]);
  for (const hole of holes) {
    const around = outer.map((_, i) => i).filter((i) => insideRing(outer[i], hole[0])).sort((x, y) => areas[x] - areas[y])[0];
    const home = around === undefined ? undefined : found.find((g) => g.rings.includes(around));
    if (home) home.holes.push(hole); else homeless.push(hole);
  }
  const pieces = found.map((g) => ({
    polygons: g.rings.map((i) => outer[i]),
    holes: g.holes,
    area: Math.max(0, Math.max(...g.rings.map((i) => areas[i])) - g.holes.reduce((sum, h) => sum + ringArea(h), 0)),
  })).sort((x, y) => y.area - x.area);
  if (pieces.length && homeless.length) pieces[0].holes.push(...homeless);
  return pieces;
}

/**
 * Whether a label is in more than one piece, so Split can take it.
 * @param {{polygons?: Ring[]|null, holes?: Ring[]|null}|null|undefined} label The label.
 * @returns {boolean} True when it can be split.
 */
export const canSplit = (label) => Boolean(label && Array.isArray(label.polygons) && label.polygons.filter(isRing).length > 1 && piecesOf(label).length > 1);

/**
 * A label with the rings of some pieces: the box follows them, no `holes` key when there are none.
 * @param {Record<string, any>} base The fields it keeps.
 * @param {Piece[]} pieces The pieces.
 * @returns {Record<string, any>} The label.
 */
function withPieces(base, pieces) {
  const polygons = pieces.flatMap((p) => p.polygons);
  const holes = pieces.flatMap((p) => p.holes);
  const { holes: _old, ...rest } = base;
  return holes.length ? { ...rest, polygons, holes, bbox: ringsBox(polygons) } : { ...rest, polygons, bbox: ringsBox(polygons) };
}

/**
 * A label a person edited: a shape filled between keyframes loses its mark (as box_geometry.js does).
 * @param {Record<string, any>} label The label.
 * @returns {Record<string, any>} The label without `interpolated`.
 */
function keyframe(label) {
  const { interpolated: _filled, ...rest } = label;
  return rest;
}

/**
 * The labels with one label split into its pieces (Split, Shift + J): the largest keeps the place and the other fields
 * of the label without its track, the others follow it with only the class. One list, so one Ctrl + Z undoes it.
 * @param {Record<string, any>[]} labels The labels of the image.
 * @param {number} place The place of the label.
 * @returns {{labels: Record<string, any>[], parts: number}|null} The new list and how many labels the pieces became,
 *   or null when the label is in one piece.
 */
export function withSplit(labels, place) {
  const label = labels[place];
  if (!canSplit(label)) return null;
  const pieces = piecesOf(label);
  const { track: _track, ...kept } = keyframe(label);
  const parts = pieces.map((piece, k) => withPieces(k === 0 ? kept : { label: label.label }, [piece]));
  return { labels: [...labels.slice(0, place), ...parts, ...labels.slice(place + 1)], parts: parts.length };
}

/**
 * A label cleaned up: the pieces other than the largest under a size go, and so do the holes under it of the pieces
 * that stay (a hole around a piece that stays is kept, or filling it would swallow that piece).
 * @param {Record<string, any>} label The label.
 * @param {number} least The size, relative to the image: smaller holes and pieces go.
 * @returns {{label: Record<string, any>, holes: number, specks: number}} The label (the same one when nothing goes),
 *   how many holes were filled and how many pieces removed.
 */
export function cleanLabel(label, least) {
  const pieces = piecesOf(label);
  const kept = pieces.filter((p, k) => k === 0 || p.area >= least);
  const specks = pieces.length - kept.length;
  let filled = 0;
  const cleaned = kept.map((piece) => {
    const holes = piece.holes.filter((hole) => {
      const keep = ringArea(hole) >= least || kept.some((other) => other !== piece && other.polygons.some((ring) => insideRing(hole, ring[0])));
      if (!keep) filled += 1;
      return keep;
    });
    return { ...piece, holes };
  });
  if (!specks && !filled) return { label, holes: 0, specks: 0 };
  return { label: keyframe(withPieces(label, cleaned)), holes: filled, specks };
}

/**
 * The labels Clean up works on: the selected polygons, or every polygon of the image when none is selected.
 * @param {Record<string, any>[]} labels The labels of the image.
 * @param {number[]} selection The places selected.
 * @returns {{places: number[], selected: boolean}} The places and whether they are the selected ones.
 */
export function cleanTargets(labels, selection) {
  const polygons = labels.flatMap((lb, i) => (Array.isArray(lb?.polygons) && lb.polygons.some(isRing) ? [i] : []));
  const picked = polygons.filter((i) => selection.includes(i));
  return picked.length ? { places: picked, selected: true } : { places: polygons, selected: false };
}

/**
 * What Clean up would change, without changing anything: the count shows before it is applied.
 * @param {Record<string, any>[]} labels The labels of the image.
 * @param {number[]} places The labels it works on ({@link cleanTargets}).
 * @param {number} pixels The size in pixels of the image: smaller holes and pieces go.
 * @param {{width?: number, height?: number}|null} size The image in pixels.
 * @returns {{changes: Map<number, Record<string, any>>, holes: number, specks: number}} The new label of each place
 *   that changes, and the holes filled and pieces removed in all.
 */
export function cleanPlan(labels, places, pixels, size) {
  const least = pixels / (Math.max(1, size?.width || 1000) * Math.max(1, size?.height || 1000));
  const plan = { changes: new Map(), holes: 0, specks: 0 };
  for (const place of places) {
    const done = cleanLabel(labels[place], least);
    if (done.label === labels[place]) continue;
    plan.changes.set(place, done.label);
    plan.holes += done.holes;
    plan.specks += done.specks;
  }
  return plan;
}

/**
 * The labels once a Clean up is applied (one list, so one Ctrl + Z undoes it).
 * @param {Record<string, any>[]} labels The labels of the image.
 * @param {{changes: Map<number, Record<string, any>>}} plan What {@link cleanPlan} found.
 * @returns {Record<string, any>[]} The new list.
 */
export const withClean = (labels, plan) => labels.map((lb, i) => plan.changes.get(i) ?? lb);
