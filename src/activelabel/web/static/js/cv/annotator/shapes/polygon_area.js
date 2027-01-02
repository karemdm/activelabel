// @ts-check
/* The area a piece of a polygon covers (#4483): the rings that touch or overlap are counted once (their union), the
 * holes taken out. Exact: the x axis is cut where a vertex or a crossing of two rings lies, and between two cuts the
 * edges are straight and never cross, so the covered length at the middle of the slab times its width is its area. */

/** @typedef {import('./polygon_geometry.js').Ring} Ring */

/**
 * The x of the crossing of two edges, when they cross inside both.
 * @param {number[]} a The start of the first edge.
 * @param {number[]} b Its end.
 * @param {number[]} c The start of the second edge.
 * @param {number[]} d Its end.
 * @returns {number|null} The x, or null when they do not cross.
 */
function crossingX(a, b, c, d) {
  const rx = b[0] - a[0];
  const ry = b[1] - a[1];
  const sx = d[0] - c[0];
  const sy = d[1] - c[1];
  const den = rx * sy - ry * sx;
  if (den === 0) return null;
  const u = ((c[0] - a[0]) * sy - (c[1] - a[1]) * sx) / den;
  const v = ((c[0] - a[0]) * ry - (c[1] - a[1]) * rx) / den;
  return u >= 0 && u <= 1 && v >= 0 && v <= 1 ? a[0] + u * rx : null;
}

/**
 * The x values where the slabs are cut: every vertex, and every crossing of two edges of different rings.
 * @param {Ring[]} rings The rings.
 * @returns {number[]} The x values, sorted and without repeats.
 */
function cuts(rings) {
  const xs = new Set(rings.flatMap((r) => r.map((p) => p[0])));
  for (let i = 0; i < rings.length; i += 1) {
    for (let j = i + 1; j < rings.length; j += 1) {
      for (let p = 0; p < rings[i].length; p += 1) {
        for (let q = 0; q < rings[j].length; q += 1) {
          const x = crossingX(rings[i][p], rings[i][(p + 1) % rings[i].length], rings[j][q], rings[j][(q + 1) % rings[j].length]);
          if (x !== null) xs.add(x);
        }
      }
    }
  }
  return [...xs].sort((m, n) => m - n);
}

/**
 * The stretches of the vertical line at x that lie inside a ring.
 * @param {Ring} ring The ring.
 * @param {number} x The x.
 * @returns {number[][]} The [from, to] stretches.
 */
function stretches(ring, x) {
  const ys = [];
  for (let i = 0; i < ring.length; i += 1) {
    const [x1, y1] = ring[i];
    const [x2, y2] = ring[(i + 1) % ring.length];
    if ((x1 <= x) !== (x2 <= x)) ys.push(y1 + ((x - x1) / (x2 - x1)) * (y2 - y1));
  }
  ys.sort((m, n) => m - n);
  const found = [];
  for (let i = 0; i + 1 < ys.length; i += 2) found.push([ys[i], ys[i + 1]]);
  return found;
}

/**
 * The stretches joined: overlapping ones become one.
 * @param {number[][]} list The stretches.
 * @returns {number[][]} The stretches, sorted, none overlapping.
 */
function joined(list) {
  const out = /** @type {number[][]} */ ([]);
  for (const [from, to] of [...list].sort((m, n) => m[0] - n[0])) {
    const last = out[out.length - 1];
    if (last && from <= last[1]) last[1] = Math.max(last[1], to); else out.push([from, to]);
  }
  return out;
}

/**
 * The length of some stretches.
 * @param {number[][]} list The stretches, none overlapping.
 * @returns {number} Their length.
 */
const lengthOf = (list) => list.reduce((sum, [from, to]) => sum + (to - from), 0);

/**
 * The area covered by some outer rings, counted once where they overlap, less the holes in them.
 * @param {Ring[]} outer The outer rings.
 * @param {Ring[]} holes The holes (inside the outer rings).
 * @returns {number} The area, in the unit of the vertices squared.
 */
export function coveredArea(outer, holes) {
  const xs = cuts([...outer, ...holes]);
  let area = 0;
  for (let i = 0; i + 1 < xs.length; i += 1) {
    const mid = (xs[i] + xs[i + 1]) / 2;
    const covered = joined(outer.flatMap((r) => stretches(r, mid)));
    const hollow = joined(holes.flatMap((r) => stretches(r, mid)));
    area += Math.max(0, lengthOf(covered) - lengthOf(hollow)) * (xs[i + 1] - xs[i]);
  }
  return area;
}
