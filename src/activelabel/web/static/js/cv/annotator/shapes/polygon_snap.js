// @ts-check
/* Snapping of a polygon being drawn (#1663), as in the Continuous Learning: a vertex put a few screen pixels from a
 * vertex of another polygon of the image lands exactly on it, so neighbouring regions share their border without a gap.
 * Ctrl held turns it off for that click. Pure functions over relative points and the size of the frame on screen. */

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
