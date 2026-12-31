// @ts-check
/* The pure part of the brush and the eraser (#1664): the size of the brush, the grid a stroke is painted on, the
 * run-length mask sent to the server to be outlined (the same form as Segment by click, sam_mask.js) and the labels an
 * outlined stroke becomes. ActiveLabel keeps polygons (what CVAT, the exports and the training read): a stroke is painted
 * on a mask of the shape it changes, and the mask is outlined again into polygons with their holes, one object per
 * separate part; specks are left out by the outline. Nothing here touches the page. */
import { ringsBox } from './polygon_geometry.js';

/** The smallest and largest brush, in pixels of the image. */
export const SIZE_MIN = 1;
export const SIZE_MAX = 300;
/** The brush when none was chosen. */
export const SIZE_DEFAULT = 24;
/** One `[` or `]` makes the brush this much smaller or bigger (as in the Continuous Learning). */
export const SIZE_STEP = 1.25;
/** Where the size of the brush is kept in the browser. */
export const SIZE_KEY = 'al-annotator-brush-size';
/** Where "Smooth strokes" is kept in the browser (#4088). */
export const SMOOTH_KEY = 'al-annotator-brush-smooth';
/** The highest level of Smooth strokes, as in Continuous Learning (mask-pixels.js `SMOOTH_MAX`). */
export const SMOOTH_MAX = 10;
/** The level of Smooth strokes before one is chosen (mask-pixels.js `SMOOTH_DEFAULT`). */
export const SMOOTH_DEFAULT = 3;

/**
 * Moves the brush toward the pointer with Smooth strokes on: the higher the level, the slower it follows, so a shaky
 * hand paints a steadier line (Continuous Learning, mask-pixels.js `smoothPoint`).
 * @param {number[]} last Where the brush was, relative.
 * @param {number[]} pointer Where the pointer is, relative.
 * @param {number} level 0 (follows at once) to {@link SMOOTH_MAX}.
 * @returns {number[]} Where the brush goes, relative.
 */
export function smoothPoint(last, pointer, level) {
  const share = 1 / (1 + Math.max(0, level) / 2);
  return [last[0] + (pointer[0] - last[0]) * share, last[1] + (pointer[1] - last[1]) * share];
}

/**
 * A level of Smooth strokes kept or typed, as a whole number from 0 to {@link SMOOTH_MAX} (the default when unreadable).
 * @param {number} level The level.
 * @returns {number} The level used.
 */
export function clampSmooth(level) {
  return Number.isFinite(level) ? Math.min(SMOOTH_MAX, Math.max(0, Math.round(level))) : SMOOTH_DEFAULT;
}
/** The longest side of the grid a stroke is painted on (a bigger image is painted at a reduced scale). */
export const MAX_SIDE = 2048;

/**
 * A size kept between {@link SIZE_MIN} and {@link SIZE_MAX}, whole pixels.
 * @param {number} size The size asked for.
 * @returns {number} The size kept ({@link SIZE_DEFAULT} for anything that is not a number).
 */
export function clampSize(size) {
  const value = Math.round(Number(size));
  if (!Number.isFinite(value)) return SIZE_DEFAULT;
  return Math.min(SIZE_MAX, Math.max(SIZE_MIN, value));
}

/** The smallest and largest ring of the brush on screen, in screen pixels, as in Continuous Learning: a size picked by the
 * keys, or kept from another image, stays between them (#3697: 24 px of a 5120 px image are a hair at fit). */
export const RING_MIN_PX = 4;
export const RING_MAX_PX = 400;

/**
 * A size whose ring on screen is between {@link RING_MIN_PX} and {@link RING_MAX_PX} at the zoom now.
 * @param {number} size The size asked for, in pixels of the image.
 * @param {number|null} screenPerPixel Screen pixels per pixel of the image (null: not known, the size is only kept).
 * @returns {number} The size, whole pixels of the image.
 */
export function fitSize(size, screenPerPixel) {
  const kept = clampSize(size);
  if (!screenPerPixel || !Number.isFinite(screenPerPixel)) return kept;
  const high = Math.max(SIZE_MIN, Math.min(SIZE_MAX, Math.floor(RING_MAX_PX / screenPerPixel)));
  const low = Math.min(high, Math.max(SIZE_MIN, Math.ceil(RING_MIN_PX / screenPerPixel)));
  return Math.min(high, Math.max(low, kept));
}

/**
 * The size one `[` (smaller) or `]` (bigger) away; it always moves at least one pixel.
 * @param {number} size The size now.
 * @param {boolean} grow True for bigger.
 * @returns {number} The new size.
 */
export function stepSize(size, grow) {
  const next = grow ? Math.max(size + 1, Math.round(size * SIZE_STEP)) : Math.min(size - 1, Math.round(size / SIZE_STEP));
  return clampSize(next);
}

/**
 * The grid a stroke is painted on: the image itself, or scaled down so its longest side is {@link MAX_SIDE}.
 * @param {{width?: number, height?: number}|null} size The image in pixels.
 * @returns {{width: number, height: number, scale: number}} The grid and pixels of the grid per pixel of the image.
 */
export function gridOf(size) {
  const width = Math.max(1, Math.round(size?.width || 1000));
  const height = Math.max(1, Math.round(size?.height || 1000));
  const scale = Math.min(1, MAX_SIDE / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), scale };
}

/**
 * The run-length mask of painted pixels, row by row, zeros first (what POST .../sam/outline reads).
 * @param {Uint8ClampedArray|Uint8Array} rgba The pixels of the grid, four bytes each (painted: alpha above half).
 * @param {number} width The width of the grid.
 * @param {number} height The height of the grid.
 * @returns {{size: number[], counts: number[], painted: number}} The mask and how many pixels are painted.
 */
export function maskRuns(rgba, width, height) {
  const counts = [];
  let run = 0;
  let inside = false;
  let painted = 0;
  for (let k = 0; k < width * height; k += 1) {
    const on = rgba[k * 4 + 3] > 127;
    if (on !== inside) { counts.push(run); run = 0; inside = on; }
    run += 1;
    if (on) painted += 1;
  }
  counts.push(run);
  return { size: [height, width], counts, painted };
}

/**
 * The box of a stroke, relative to the image, grown by half the brush.
 * @param {number[][]} points The points of the stroke, relative.
 * @param {number} radius Half the brush, relative to the width.
 * @param {number} [ry] Half the brush relative to the height (the width's when left out).
 * @returns {number[]} `[x, y, w, h]`.
 */
export function strokeBox(points, radius, ry = radius) {
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  const x0 = Math.min(...xs) - radius;
  const y0 = Math.min(...ys) - ry;
  return [x0, y0, Math.max(...xs) + radius - x0, Math.max(...ys) + ry - y0];
}

/**
 * Whether two boxes `[x, y, w, h]` overlap.
 * @param {number[]} a One box.
 * @param {number[]} b The other.
 * @returns {boolean} True when they share some area.
 */
export const boxesMeet = (a, b) => a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];

/**
 * The shapes a stroke changes: the selected polygon; with nothing selected the brush makes a new one (none here) and
 * the eraser takes from every polygon under the stroke.
 * @param {Array<{polygons?: number[][][], bbox?: number[]|null}>} labels The labels of the image.
 * @param {number|null} selected The selected label.
 * @param {boolean} erase True for the eraser.
 * @param {number[]} box The box of the stroke, `[x, y, w, h]` relative.
 * @returns {number[]} The places of the labels the stroke changes.
 */
export function strokeTargets(labels, selected, erase, box) {
  if (selected !== null && labels[selected]?.polygons) return [selected];
  if (!erase) return [];
  return labels.flatMap((lb, i) => (Array.isArray(lb.polygons) && Array.isArray(lb.bbox) && boxesMeet(lb.bbox, box) ? [i] : []));
}

/**
 * The labels after a stroke: each shape changed is replaced by the objects of its outline (the first keeps the other
 * fields of the shape, as its attributes; a shape erased away is gone), and a stroke that made a new shape adds its
 * objects in the class given. One list, so one Ctrl+Z takes the whole stroke back. Only the eraser cuts a shape apart:
 * the brush keeps the parts of the shape it painted as the polygons of that one shape, so a stroke beside it does not
 * split it (#3697).
 * @param {object[]} labels The labels of the image.
 * @param {Array<{place: number|null, objects: Array<{polygons: number[][][], holes?: number[][][]}>}>} results For each
 *   shape changed (`place`; null for a new one) the objects its mask became.
 * @param {string} name The class of a new shape.
 * @param {boolean} [erase] Whether the stroke erased (it may cut a shape apart) or painted.
 * @returns {{labels: object[], last: number|null, parts: number}} The new list, the place of the last object of the
 *   stroke and how many objects the shapes cut apart became (0 when none was cut: an eraser that cuts a shape in
 *   two leaves two objects of its class, and the page says so, #3322).
 */
export function withStroke(labels, results, name, erase = true) {
  const changed = new Map(results.filter((r) => r.place !== null).map((r) => [r.place, erase ? r.objects : joined(r.objects)]));
  /** @type {object[]} */
  const out = [];
  let last = null;
  labels.forEach((lb, i) => {
    if (!changed.has(i)) { out.push(lb); return; }
    /** @type {any[]} */ (changed.get(i)).forEach((o, k) => {
      out.push(objectLabel(k === 0 ? lb : { label: /** @type {any} */ (lb).label }, o));
      last = out.length - 1;
    });
  });
  for (const r of results.filter((x) => x.place === null)) {
    for (const o of r.objects) { out.push(objectLabel({ label: name }, o)); last = out.length - 1; }
  }
  const parts = erase ? results.reduce((sum, r) => sum + (r.place !== null && r.objects.length > 1 ? r.objects.length : 0), 0) : 0;
  return { labels: out, last, parts };
}

/**
 * The objects of an outline as one: their polygons and their holes together (none for an empty outline).
 * @param {Array<{polygons: number[][][], holes?: number[][][]}>} objects The objects.
 * @returns {Array<{polygons: number[][][], holes?: number[][][]}>} One object, or none.
 */
function joined(objects) {
  if (objects.length < 2) return objects;
  return [{ polygons: objects.flatMap((o) => o.polygons), holes: objects.flatMap((o) => o.holes ?? []) }];
}

/**
 * A label with the rings of an outlined object (and its holes; none left means no `holes`).
 * @param {Record<string, any>} base The label it comes from.
 * @param {{polygons: number[][][], holes?: number[][][]}} o The object.
 * @returns {object} The label.
 */
function objectLabel(base, o) {
  const label = /** @type {Record<string, any>} */ ({ ...base, polygons: o.polygons, bbox: ringsBox(/** @type {any} */ (o.polygons)) });
  if (o.holes?.length) label.holes = o.holes;
  else delete label.holes;
  return label;
}
