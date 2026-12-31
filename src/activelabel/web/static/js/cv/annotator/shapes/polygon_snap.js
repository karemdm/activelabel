// @ts-check
/* Snapping of a polygon being drawn (#1663), as in the Continuous Learning: a vertex put a few screen pixels from a
 * vertex of another polygon of the image lands exactly on it, so neighboring regions share their border without a gap.
 * Ctrl held turns it off for that click. With "Snap to edges" on (#4088, as Continuous Learning's polygon editor), a
 * vertex near no vertex lands on the nearest point of an edge of another polygon instead. Pure functions over relative
 * points and the size of the frame on screen. */

/** How near, in screen pixels, a click is to a vertex of another polygon for it to snap. */
export const SNAP = 8;

/**
 * The vertices a new vertex may snap to: every vertex of every polygon of the image, holes included.
 * @param {Array<{polygons?: number[][][], holes?: number[][][]}>} labels The labels of the image.
 * @returns {number[][]} The vertices, relative.
 */
export function snapTargets(labels) {
  return labels.flatMap((lb) => [...(lb.polygons ?? []), ...(lb.holes ?? [])].flat());
}

/**
 * Snaps a point to the nearest target within `near` screen pixels.
 * @param {{x: number, y: number}} at The point, relative.
 * @param {number[][]} targets The vertices it may snap to, relative.
 * @param {{width: number, height: number}} frame The image frame on screen, in pixels.
 * @param {number} [near] The distance, in screen pixels.
 * @returns {{x: number, y: number}} The nearest target, or the point itself when none is near enough.
 */
export function snapPoint(at, targets, frame, near = SNAP) {
  let best = at;
  let bestDistance = near;
  for (const [x, y] of targets) {
    const distance = Math.hypot((x - at.x) * frame.width, (y - at.y) * frame.height);
    if (distance <= bestDistance) { best = { x, y }; bestDistance = distance; }
  }
  return best;
}

/**
 * The edges a new vertex may snap to with "Snap to edges" on: every ring of every polygon of the image, holes included.
 * @param {Array<{polygons?: number[][][], holes?: number[][][]}>} labels The labels of the image.
 * @returns {number[][][]} The rings, relative (each closes on its first point).
 */
export function edgeTargets(labels) {
  return labels.flatMap((lb) => [...(lb.polygons ?? []), ...(lb.holes ?? [])]);
}

/**
 * Snaps a point to the nearest point of an edge within `near` screen pixels.
 * @param {{x: number, y: number}} at The point, relative.
 * @param {number[][][]} rings The rings whose edges it may snap to, relative.
 * @param {{width: number, height: number}} frame The image frame on screen, in pixels.
 * @param {number} [near] The distance, in screen pixels.
 * @returns {{x: number, y: number}} The nearest point of an edge, or the point itself when none is near enough.
 */
export function snapToEdge(at, rings, frame, near = SNAP) {
  let best = at;
  let bestDistance = near;
  for (const ring of rings) {
    ring.forEach((a, i) => {
      const b = ring[(i + 1) % ring.length];
      const point = nearestOnSegment(at, a, b, frame);
      const distance = Math.hypot((point.x - at.x) * frame.width, (point.y - at.y) * frame.height);
      if (distance <= bestDistance) { best = point; bestDistance = distance; }
    });
  }
  return best;
}

/**
 * The point of a segment nearest to a point, measured on screen (the frame may stretch x and y differently).
 * @param {{x: number, y: number}} at The point, relative.
 * @param {number[]} a The start of the segment, relative.
 * @param {number[]} b Its end, relative.
 * @param {{width: number, height: number}} frame The image frame on screen, in pixels.
 * @returns {{x: number, y: number}} The nearest point, relative.
 */
function nearestOnSegment(at, a, b, frame) {
  const dx = (b[0] - a[0]) * frame.width;
  const dy = (b[1] - a[1]) * frame.height;
  const length = dx * dx + dy * dy;
  const share = length ? Math.max(0, Math.min(1, (((at.x - a[0]) * frame.width) * dx + ((at.y - a[1]) * frame.height) * dy) / length)) : 0;
  return { x: a[0] + (b[0] - a[0]) * share, y: a[1] + (b[1] - a[1]) * share };
}
