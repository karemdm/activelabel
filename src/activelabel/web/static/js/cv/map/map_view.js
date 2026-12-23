// @ts-check
/* The zoom and the pan of the similarity map (#2251), all pure. A view is `{zoom, x, y}`: how much the map is
 * enlarged and the point of the square it is laid out on (0..1 across, y downwards) shown in the middle of the
 * canvas. The canvas, the outlines over it and the pointer all go through `toView` and `fromView`. */

/** @typedef {{zoom: number, x: number, y: number}} MapView */

/** The view of the whole map. @type {MapView} */
export const HOME = Object.freeze({ zoom: 1, x: 0.5, y: 0.5 });
export const MAX_ZOOM = 20;
export const ZOOM_STEP = 1.25;   // one press of + or −, one notch of the wheel

/**
 * Keeps a view inside the map: never smaller than the whole map, and never panned past its edges.
 * @param {MapView} view The view wanted.
 * @returns {MapView} The view kept.
 */
export function clampView(view) {
  const zoom = Math.min(MAX_ZOOM, Math.max(1, view.zoom));
  const half = 0.5 / zoom;
  const keep = (v) => Math.min(1 - half, Math.max(half, v));
  return { zoom, x: keep(view.x), y: keep(view.y) };
}

/**
 * Where a point of the square of the map (0..1, y downwards) shows on the canvas, as a fraction of its side.
 * @param {number[]} at The point, `[x, y]`.
 * @param {MapView} [view] The view (the whole map by default).
 * @returns {number[]} The fraction of the canvas, `[x, y]` (outside 0..1 when the point is out of sight).
 */
export function toView([x, y], view = HOME) {
  return [(x - view.x) * view.zoom + 0.5, (y - view.y) * view.zoom + 0.5];
}

/**
 * The point of the square of the map under a fraction of the canvas (the inverse of `toView`).
 * @param {number[]} at The fraction of the canvas, `[x, y]`.
 * @param {MapView} [view] The view (the whole map by default).
 * @returns {number[]} The point of the square, `[x, y]`.
 */
export function fromView([u, v], view = HOME) {
  return [(u - 0.5) / view.zoom + view.x, (v - 0.5) / view.zoom + view.y];
}

/**
 * Zooms by `factor` keeping the point under `at` (a fraction of the canvas) where it is: the wheel zooms where
 * the pointer is, the buttons and the keys on the middle.
 * @param {MapView} view The view now.
 * @param {number} factor More than 1 zooms in.
 * @param {number[]} [at] The fraction of the canvas that stays put.
 * @returns {MapView} The new view.
 */
export function zoomView(view, factor, at = [0.5, 0.5]) {
  const [px, py] = fromView(at, view);
  const zoom = Math.min(MAX_ZOOM, Math.max(1, view.zoom * factor));
  return clampView({ zoom, x: px - (at[0] - 0.5) / zoom, y: py - (at[1] - 0.5) / zoom });
}

/**
 * Pans by a move of the pointer, a fraction of the canvas (the map follows the pointer).
 * @param {MapView} view The view now.
 * @param {number} du The move across.
 * @param {number} dv The move down.
 * @returns {MapView} The new view.
 */
export function panView(view, du, dv) {
  return clampView({ zoom: view.zoom, x: view.x - du / view.zoom, y: view.y - dv / view.zoom });
}

/** Whether two views show the same. @param {MapView} a @param {MapView} b @returns {boolean} */
export const sameView = (a, b) => a.zoom === b.zoom && a.x === b.x && a.y === b.y;
