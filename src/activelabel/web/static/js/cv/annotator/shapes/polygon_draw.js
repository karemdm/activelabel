// @ts-check
/* Drawing a new polygon on the shape layer (#1426): the Polygon tool. Each click puts a vertex; a click on the first
 * vertex (with 3 or more), a double click or Enter closes the polygon; Backspace takes the last vertex back and Esc
 * lets the polygon in progress go. The polygon in progress is a dashed outline with its vertices and a line to the
 * pointer on the `suggestions` layer, in image units, so it stays right at any zoom. A click that lands on the last
 * vertex (the second click of a double click) adds nothing. What is closed is handed to `done` as a ring, relative;
 * the pattern of shape_draw.js (down, move, cancel, active). A vertex near a vertex of another polygon snaps to it
 * unless Ctrl is held, and a polygon that crosses itself, or that `fits` turns down (a hole outside every polygon), is
 * not closed: it stays open, `refused` and `reason` say so (#1663). */
import { el, fill, SVG_NS } from '../../../shell/dom.js';
import { pointOnImage } from './shape_draw.js';
import { isDrawable } from './polygon_geometry.js';
import { ringCrosses } from './polygon_crossing.js';
import { snapPoint, snapToEdge } from './polygon_snap.js';

/** How near, in screen pixels, a click is to a vertex for it to count as on it. */
export const NEAR = 8;

/**
 * The drawing of polygons on a canvas.
 * @param {object} o What it works on.
 * @param {{layer: (name: string) => HTMLElement|undefined}} o.canvas The canvas.
 * @param {() => {width?: number, height?: number}|null} o.size The image in pixels.
 * @param {(ring: import('./polygon_geometry.js').Ring) => void} o.done Told the ring that was closed.
 * @param {(count: number) => void} [o.onChange] Told how many vertices the polygon in progress has.
 * @param {() => number[][]} [o.snapTo] The vertices of the other polygons, relative, a new vertex snaps to.
 * @param {() => number[][][]} [o.edgesTo] The rings whose edges a new vertex near no vertex snaps to (none: Snap to edges
 *   is off, #4088).
 * @param {(ring: import('./polygon_geometry.js').Ring) => boolean} [o.fits] Whether a closed ring may be handed over.
 * @param {(ring: import('./polygon_geometry.js').Ring) => number[]} [o.strays] The vertices to blame when `fits`
 *   says no, marked on the outline, which turns red (#3335).
 * @returns {{down: (event: PointerEvent) => boolean, move: (event: PointerEvent) => void, finish: () => boolean,
 *   back: () => boolean, cancel: () => boolean, active: () => boolean, count: () => number, refused: () => boolean,
 *   reason: () => 'crosses'|'outside'|null}}
 *   The drawing: `down` says whether it took the press; `finish` whether it closed a polygon (3 vertices at least, not
 *   crossing itself); `back` and `cancel` whether one was in progress; `refused` whether the last close was refused
 *   (until the next vertex is put or taken back) and `reason` why: the outline crosses itself or `fits` said no.
 */
export function createPolygonDrawer({ canvas, size, done, onChange = () => {}, snapTo = () => [], edgesTo = () => [], fits = () => true, strays = () => [] }) {
  /** @type {Array<[number, number]>} */
  let points = [];
  /** @type {{x: number, y: number}|null} */
  let cursor = null;
  /** @type {'crosses'|'outside'|null} */
  let refused = null;
  /** @type {Set<number>} */
  let blamed = new Set();
  const layer = () => canvas.layer('suggestions');
  const draw = () => {
    const host = layer();
    if (!host) return;
    if (!points.length) { fill(host); return; }
    const line = [...points, ...(cursor ? [[cursor.x, cursor.y]] : [])].map((p) => `${p[0] * 100},${p[1] * 100}`).join(' ');
    const svg = document.createElementNS(SVG_NS, 'svg');
    for (const [k, v] of Object.entries({ viewBox: '0 0 100 100', preserveAspectRatio: 'none', class: 'shape-polys', 'aria-hidden': 'true' })) svg.setAttribute(k, v);
    const outline = document.createElementNS(SVG_NS, points.length > 2 ? 'polygon' : 'polyline');
    for (const [k, v] of Object.entries({ class: `shape-draft-line${refused ? ' is-refused' : ''}`, points: line })) outline.setAttribute(k, v);
    svg.append(outline);
    fill(host, svg, ...points.map((p, i) => el('div', { class: `shape-draft-dot${i === 0 ? ' is-first' : ''}${blamed.has(i) ? ' is-stray' : ''}`, style: `left:${p[0] * 100}%;top:${p[1] * 100}%`, 'aria-hidden': 'true' })));
  };
  const reset = () => { points = []; cursor = null; refused = null; blamed = new Set(); draw(); onChange(0); };
  /** The point under the pointer, snapped to a near vertex of another polygon (or, with Snap to edges, to a near
   * edge) unless Ctrl is held. */
  const pointAt = (/** @type {PointerEvent} */ event) => {
    const at = pointOnImage(event, canvas.layer('labels'));
    const frame = canvas.layer('labels')?.getBoundingClientRect();
    if (!at || !frame || event.ctrlKey) return at;
    const vertex = snapPoint(at, snapTo(), frame);
    return vertex !== at ? vertex : snapToEdge(at, edgesTo(), frame);
  };
  /** Screen distance, in pixels, between a relative point and the pointer. */
  const away = (/** @type {number[]} */ p, /** @type {{x: number, y: number}} */ at) => {
    const frame = canvas.layer('labels')?.getBoundingClientRect();
    return frame ? Math.hypot((p[0] - at.x) * frame.width, (p[1] - at.y) * frame.height) : Infinity;
  };
  const finish = () => {
    if (points.length < 3) return false; // too few to close: the polygon goes on
    refused = ringCrosses(points) ? 'crosses' : isDrawable(points, size()) && !fits(points) ? 'outside' : null;
    blamed = new Set(refused === 'outside' ? strays(points) : []);
    if (refused) { draw(); onChange(points.length); return true; }   // stays open, to be fixed, its faults in red
    const ring = points;
    reset();
    if (isDrawable(ring, size())) done(ring);
    return true;
  };
  return {
    active: () => points.length > 0,
    count: () => points.length,
    refused: () => refused !== null,
    reason: () => refused,
    down(event) {
      if (event.button !== 0) return false;
      const at = pointAt(event);
      if (!at) return false;
      if (points.length >= 3 && away(points[0], at) <= NEAR) { finish(); return true; }
      if (points.length && away(points[points.length - 1], at) <= NEAR / 2) return true;
      points.push([at.x, at.y]);
      cursor = at;
      refused = null;
      blamed = new Set();
      draw();
      onChange(points.length);
      return true;
    },
    move(event) {
      if (!points.length) return;
      cursor = pointAt(event);
      draw();
    },
    finish,
    back() {
      if (!points.length) return false;
      points.pop();
      refused = null;
      blamed = new Set();
      draw();
      onChange(points.length);
      return true;
    },
    cancel() {
      const was = points.length > 0;
      if (was) reset();
      return was;
    },
  };
}
