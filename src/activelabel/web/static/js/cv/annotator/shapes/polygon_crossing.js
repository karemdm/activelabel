// @ts-check
/* Whether a polygon crosses itself (#1663): such an outline has no clear inside, so the drawing refuses to close it and
 * says why, instead of saving it. Pure functions over relative points (the test does not depend on the unit). */

/**
 * The side of `c` from the line `a`→`b`: positive on the left, negative on the right, zero on it.
 * @param {number[]} a A point.
 * @param {number[]} b A point.
 * @param {number[]} c A point.
 * @returns {number} The cross product.
 */
const side = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);

/**
 * Whether `c` lies on the segment `a`–`b` (given that the three points are on one line).
 * @param {number[]} a A point.
 * @param {number[]} b A point.
 * @param {number[]} c A point.
 * @returns {boolean} True inside the box of the segment.
 */
const within = (a, b, c) => Math.min(a[0], b[0]) <= c[0] && c[0] <= Math.max(a[0], b[0]) && Math.min(a[1], b[1]) <= c[1] && c[1] <= Math.max(a[1], b[1]);

/**
 * Whether two segments cut or touch each other.
 * @param {number[]} a The start of the first.
 * @param {number[]} b The end of the first.
 * @param {number[]} c The start of the second.
 * @param {number[]} d The end of the second.
 * @returns {boolean} True when they share a point.
 */
export function segmentsMeet(a, b, c, d) {
  const d1 = side(c, d, a);
  const d2 = side(c, d, b);
  const d3 = side(a, b, c);
  const d4 = side(a, b, d);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return true;
  return (d1 === 0 && within(c, d, a)) || (d2 === 0 && within(c, d, b)) || (d3 === 0 && within(a, b, c)) || (d4 === 0 && within(a, b, d));
}

/**
 * Whether a closed ring crosses itself: an edge meets another edge that does not follow or precede it.
 * @param {number[][]} ring The vertices, in order (the last joins the first).
 * @returns {boolean} True when two edges that are not neighbours meet.
 */
export function ringCrosses(ring) {
  const n = ring.length;
  if (n < 4) return false;
  for (let i = 0; i < n; i += 1) {
    for (let j = i + 2; j < n; j += 1) {
      if (i === 0 && j === n - 1) continue;   // the last edge follows the first
      if (segmentsMeet(ring[i], ring[(i + 1) % n], ring[j], ring[(j + 1) % n])) return true;
    }
  }
  return false;
}
