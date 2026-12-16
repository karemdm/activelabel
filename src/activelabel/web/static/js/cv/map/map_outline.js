// @ts-check
/* The outlines of the groups drawn on the similarity map (#1290), on an SVG laid over its canvas: the geometry (which
 * images are inside an outline, by the even-odd rule the server uses too) and the drawing of the outlines. */
import { groupColour, mapPoint, mapPosition } from './map_canvas.js';

export const MIN_POINTS = 3;     // corners of an outline
export const LABELS_UP_TO = 3;   // more groups than this: only the picked one has its name on the map
export const LABEL_CHAR = 3.6;  // half the width of a character of a name on the map, in overlay units
export const VIEW = 400;         // the side of the overlay, as the square the map is laid out on
const SVG_NS = 'http://www.w3.org/2000/svg';

/** @typedef {import('./cluster_scope.js').DrawnInfo} DrawnGroup */

/**
 * Whether a point is inside an outline, by the even-odd rule (where the outline crosses itself, the area crossed
 * twice is outside), as the server works it out.
 * @param {number[][]} polygon The corners of the outline.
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

/**
 * The images of the map inside an outline (every point, not the sample drawn).
 * @param {{ids?: string[], xy?: number[][]}|null} points The points of the map.
 * @param {number[][]} polygon The corners of the outline.
 * @returns {string[]} Their ids, in the order of the map (none below MIN_POINTS corners).
 */
export function idsInside(points, polygon) {
  if (polygon.length < MIN_POINTS) return [];
  const xs = polygon.map((p) => p[0]);
  const ys = polygon.map((p) => p[1]);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const xy = (points && points.xy) || [];
  return ((points && points.ids) || []).filter((_, i) => {
    const p = xy[i];
    return !!p && p[0] >= x0 && p[0] <= x1 && p[1] >= y0 && p[1] <= y1 && insidePolygon(polygon, p[0], p[1]);
  });
}

/**
 * An SVG element.
 * @param {string} tag Its tag.
 * @param {Object<string, *>} [attrs] Its attributes (left out when null).
 * @param {...(Node|string|null)} kids Its children (null ones left out).
 * @returns {SVGElement} The element.
 */
export function svg(tag, attrs = {}, ...kids) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) node.setAttribute(k, String(v));
  node.append(...kids.filter((k) => k != null));
  return node;
}

/** A point of the map on the overlay. */
export const onView = (p) => mapPosition(p, VIEW);

/** The `points` attribute of a polygon or polyline. */
export const pathOf = (pts) => pts.map((p) => onView(p).map((v) => v.toFixed(1)).join(',')).join(' ');

/**
 * Where the name of a group is centred: over its outline, but never past the edge of the map.
 * @param {number} x The centre wanted.
 * @param {string} name The name.
 * @returns {number} The centre, so that the whole name stays inside the overlay.
 */
export function labelX(x, name) {
  const half = Math.min(VIEW / 2, name.length * LABEL_CHAR + 2);
  return Math.min(Math.max(x, half), VIEW - half);
}

/**
 * The outlines of the groups drawn, for the overlay: every group with an outline (the one drawn, or the one of its images on this map), each in its colour,
 * the picked one stronger; every name when there are a few groups, else only the picked one's.
 * @param {DrawnGroup[]} groups The groups of the project.
 * @param {string} pickedId The group picked ('' for none).
 * @returns {SVGElement} The outlines.
 */
export function groupOutlines(groups, pickedId) {
  const named = groups.length <= LABELS_UP_TO;
  const shown = groups.filter((g) => (g.polygon || []).length >= MIN_POINTS);
  return svg('g', { class: 'sim-outlines' }, ...shown.map((g) => {
    const picked = g.id === pickedId;
    const [px, y] = onView(/** @type {number[][]} */ (g.polygon).reduce((top, p) => (p[1] > top[1] ? p : top)));
    return svg('g', { class: `sim-outline${picked ? ' is-picked' : ''}`, style: `--c:${groupColour(g.color_index)}`, 'data-group': g.id },
      svg('polygon', { points: pathOf(/** @type {number[][]} */ (g.polygon)) }),
      named || picked ? svg('text', { x: labelX(px, g.name).toFixed(1), y: Math.max(14, y - 6).toFixed(1), 'text-anchor': 'middle' }, g.name) : null);
  }));
}

/**
 * The point of the map under a pointer event on the overlay.
 * @param {Element} overlay The overlay.
 * @param {{clientX: number, clientY: number}} e The event.
 * @returns {number[]} The point, `[x, y]`.
 */
export function pointerOn(overlay, e) {
  const box = overlay.getBoundingClientRect();
  return mapPoint([e.clientX - box.left, e.clientY - box.top], box.width || VIEW);
}
