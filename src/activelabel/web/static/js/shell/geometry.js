// @ts-check
/* Plane geometry shared by the screens that work with polygons (the annotator's holes, the outlines of the map). */

/**
 * Whether a point is inside a polygon, by the even-odd rule (where the outline crosses itself, the area crossed
 * twice is outside), as the server works it out.
 * @param {number[][]} polygon The corners, each `[x, y]`.
 * @param {number} x The point.
 * @param {number} y The point.
 * @returns {boolean} True inside.
 */
export function insidePolygon(polygon, x, y) {
  let found = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
    const [xi, yi] = polygon[i];
    const [xj, yj] = polygon[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) found = !found;
  }
  return found;
}
