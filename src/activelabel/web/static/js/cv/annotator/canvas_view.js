// @ts-check
/* The geometry of the annotator canvas (#1418): zoom, pan, fit and pinch as plain functions over numbers, so the
   DOM part (label_canvas.js) only places the results. A "view" is `{zoom, x, y}`: the stage is scaled by `zoom`
   (1 is "fit") and moved by `x, y` pixels inside the panel; a "box" is the panel's `{width, height}`. The highest
   zoom lets one pixel of the image take MAX_PIXEL pixels of the screen, whatever the size of the image (#3562). */
import { clamp } from '../../shell/numbers.js';

const MIN_ZOOM = 1;
/** The highest zoom while the size of the image is not known. */
export const MAX_ZOOM = 12;
/** How many pixels of the screen one pixel of the image takes at the highest zoom (#3562). */
export const MAX_PIXEL = 8;
/** Zoom change per pixel of wheel. */
const WHEEL_SPEED = 0.0018;
/** What the zoom buttons multiply the zoom by. */
export const BUTTON_STEP = 1.4;
/** The zoom a double click goes to from "fit". */
export const DOUBLE_CLICK_ZOOM = 2.5;
const LINE_PX = 16;

/**
 * Keeps a zoom inside its limits.
 * @param {number} zoom The wanted zoom.
 * @param {number} [max] The highest zoom (see `maxZoom`).
 * @returns {number} The zoom, between MIN_ZOOM and `max`.
 */
export const clampZoom = (zoom, max = MAX_ZOOM) => clamp(zoom, MIN_ZOOM, max);

/**
 * The highest zoom of an image in a panel: one pixel of the image takes MAX_PIXEL pixels of the screen (#3562), so
 * a large image can be zoomed in further than a small one; never below "fit".
 * @param {{width: number, height: number}} box The panel.
 * @param {{width: number, height: number}|null} size The image in pixels, or null when it is not known.
 * @returns {number} The highest zoom (MAX_ZOOM without a size).
 */
export function maxZoom(box, size) {
  const frame = fitFrame(box, size);
  return frame && size ? Math.max(MIN_ZOOM, (MAX_PIXEL * size.width) / frame.width) : MAX_ZOOM;
}

/**
 * The rectangle that the image covers when it is fitted in the panel (centered, same ratio, never cropped).
 * @param {{width: number, height: number}} box The panel.
 * @param {{width: number, height: number}|null} size The image in pixels, or null when it is not known.
 * @returns {{left: number, top: number, width: number, height: number}|null} The frame, or null without a size.
 */
export function fitFrame(box, size) {
  if (!size || !(size.width > 0 && size.height > 0) || !(box.width > 0 && box.height > 0)) return null;
  const scale = Math.min(box.width / size.width, box.height / size.height);
  const width = size.width * scale;
  const height = size.height * scale;
  return { left: (box.width - width) / 2, top: (box.height - height) / 2, width, height };
}

/**
 * Keeps the zoomed stage from being dragged out of the panel; at "fit" it is centered at 0, 0.
 * @param {{width: number, height: number}} box The panel.
 * @param {{zoom: number, x: number, y: number}} view The view.
 * @returns {{zoom: number, x: number, y: number}} The view with x and y inside the limits.
 */
export function clampView(box, view) {
  if (view.zoom <= MIN_ZOOM) return { zoom: MIN_ZOOM, x: 0, y: 0 };
  return {
    zoom: view.zoom,
    x: Math.min(0, Math.max(box.width * (1 - view.zoom), view.x)),
    y: Math.min(0, Math.max(box.height * (1 - view.zoom), view.y)),
  };
}

/**
 * Zooms keeping the point `px, py` of the panel where it is (the pointer under the wheel, or the center).
 * @param {{width: number, height: number}} box The panel.
 * @param {{zoom: number, x: number, y: number}} view The view now.
 * @param {number} factor What to multiply the zoom by.
 * @param {number} [px] X of the point in the panel (default: the center).
 * @param {number} [py] Y of the point in the panel (default: the center).
 * @param {number} [max] The highest zoom (see `maxZoom`).
 * @returns {{zoom: number, x: number, y: number}} The new view, clamped.
 */
export function zoomAround(box, view, factor, px, py, max = MAX_ZOOM) {
  const cx = px ?? box.width / 2;
  const cy = py ?? box.height / 2;
  const zoom = clampZoom(view.zoom * factor, max);
  return clampView(box, { zoom, x: cx - ((cx - view.x) * zoom) / view.zoom, y: cy - ((cy - view.y) * zoom) / view.zoom });
}

/**
 * The factor of a wheel event: scrolling up (negative delta) zooms in.
 * @param {number} deltaY The wheel delta.
 * @param {number} [deltaMode] 1 when the delta is in lines, else pixels.
 * @returns {number} What to multiply the zoom by.
 */
export const wheelFactor = (deltaY, deltaMode = 0) => Math.exp(-deltaY * WHEEL_SPEED * (deltaMode === 1 ? LINE_PX : 1));

/**
 * The distance and the middle of two fingers.
 * @param {{x: number, y: number}} a One finger in the panel.
 * @param {{x: number, y: number}} b The other.
 * @returns {{distance: number, x: number, y: number}} The pinch.
 */
export const pinchOf = (a, b) => ({ distance: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

/**
 * The view while two fingers move: the zoom follows the distance, relative to where the pinch started.
 * @param {{width: number, height: number}} box The panel.
 * @param {{zoom: number, x: number, y: number}} view The view now.
 * @param {{distance: number, zoom: number}} start The distance and zoom when the second finger touched.
 * @param {{distance: number, x: number, y: number}} now The pinch now.
 * @param {number} [max] The highest zoom (see `maxZoom`).
 * @returns {{zoom: number, x: number, y: number}} The new view, clamped.
 */
export function pinchView(box, view, start, now, max = MAX_ZOOM) {
  const target = clampZoom(start.zoom * (now.distance / start.distance), max);
  return zoomAround(box, view, target / view.zoom, now.x, now.y, max);
}

/**
 * The view while one pointer drags a zoomed stage.
 * @param {{width: number, height: number}} box The panel.
 * @param {{zoom: number, x: number, y: number}} view The view now.
 * @param {{x: number, y: number}} from The view position when the drag started.
 * @param {{dx: number, dy: number}} moved How far the pointer went since then.
 * @returns {{zoom: number, x: number, y: number}} The moved view, clamped.
 */
export const panView = (box, view, from, moved) => clampView(box, { zoom: view.zoom, x: from.x + moved.dx, y: from.y + moved.dy });
