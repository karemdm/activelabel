// @ts-check
/* The Brush (R) and the Eraser (E) of a segmentation project (#1664), as in the Continuous Learning. A stroke paints on
 * the selected polygon (or, with nothing selected, the brush makes a new one in the current class and the eraser takes
 * from every polygon under the stroke); the right button erases with the brush too. Shift + click paints a straight line
 * from where the last stroke ended. `[` and `]` make the brush smaller and bigger (1 to 300 pixels of the image, also on
 * the slider of the panel); Esc lets a stroke in progress go. While painting, the shapes changed are shown as a mask at
 * half opacity; when the button is let go each mask is outlined again by the server (POST .../sam/outline, the same
 * outline as Segment by click: one object per separate part, its holes, specks left out) and the labels change once,
 * so one Ctrl+Z takes the stroke back. A shape the eraser cuts apart becomes one object of its class per part (specks
 * left out), and a short message says so (#3322); the brush never cuts: parts it paints beside a shape stay that shape's
 * polygons (#3697). The ring stays between 4 and 400 screen pixels when the keys move it, the tool is picked or the
 * image changes (#3697). Fill holes (the button of the panel, Shift+F) takes the holes out of
 * the selected polygon, as in the Continuous Learning (#3326). "Smooth strokes" (0–10, default 3, #4088) makes the brush
 * trail the pointer, the ring where it paints, and catch up when the button is let go. The options (size, Smooth
 * strokes, Fill holes) sit in the line over the image (tool_options.js) and what a stroke does in the line under it.
 * The pure part is brush_mask.js. */
import { el, fill } from '../../../shell/dom.js';
import { t } from '../../../shell/i18n.js';
import { readItem, writeItem } from '../../../shell/storage.js';
import { toast, toastError } from '../../../shell/toast.js';
import { cuttingHoles, withoutHoles } from './polygon_holes.js';
import { pointOnImage } from './shape_draw.js';
import { clampSize, clampSmooth, fitSize, gridOf, maskRuns, SIZE_KEY, SIZE_MAX, SIZE_MIN, SMOOTH_KEY, SMOOTH_MAX, smoothPoint, stepSize, strokeBox, strokeTargets, withStroke } from './brush_mask.js';
import { listenWhileConnected } from './window_listeners.js';

/** The simplification of the outlines, as a share of their perimeter (the default of Segment by click): a finer one
 * gave a short stroke some 55 vertices, and an erased shape grew to almost a hundred. */
export const SIMPLIFY = 0.004;
/** The color the strokes are painted in on the grids (the preview shows it at half opacity). */
const PAINT = 'royalblue';

/**
 * A stroke in progress: the grids of the shapes it changes (`place` null: a new shape) and where it went.
 * `shapes`: what each changed shape was when the stroke started, to check it is still there once outlined (#4368).
 * @typedef {{pointer: number, erase: boolean, points: number[][], grids: Array<{place: number|null, canvas: HTMLCanvasElement}>, grid: {width: number, height: number, scale: number}, shapes: string[]}} Stroke
 */

/**
 * The state of the tool.
 * @typedef {object} BrushState
 * @property {*} o What the tool was made with.
 * @property {'brush'|'eraser'|null} tool The tool in use (null: neither).
 * @property {number} size The brush, in pixels of the image.
 * @property {number} smooth The level of Smooth strokes (0: the brush is on the pointer).
 * @property {Stroke|null} stroke The stroke in progress.
 * @property {boolean} busy Whether the last stroke is still being outlined.
 * @property {number[]|null} last Where the last stroke ended (Shift + click starts there).
 * @property {number[]|null} at Where the pointer is, relative (for the ring).
 * @property {HTMLElement} host What the tool draws in, on the `suggestions` layer.
 * @property {Record<string, any>} ui The panel.
 */

/**
 * Half the brush relative to the image, across and down.
 * @param {BrushState} s The state.
 * @returns {number[]} `[rx, ry]`.
 */
function radius(s) {
  const size = s.o.size() || {};
  return [s.size / 2 / (size.width || 1000), s.size / 2 / (size.height || 1000)];
}

/**
 * Draws the ring of the brush and the grids of the stroke on the canvas.
 * @param {BrushState} s The state.
 */
function paint(s) {
  const layer = s.o.canvas.layer('suggestions');
  if (!layer) return;
  if (!s.host.isConnected) layer.append(s.host);
  const [rx, ry] = radius(s);
  const ring = s.tool && s.at ? [el('div', { class: `brush-ring${s.tool === 'eraser' ? ' is-eraser' : ''}`, 'aria-hidden': 'true', style: `left:${(s.at[0] - rx) * 100}%;top:${(s.at[1] - ry) * 100}%;width:${rx * 200}%;height:${ry * 200}%` })] : [];
  fill(s.host, ...(s.stroke ? s.stroke.grids.map((g) => g.canvas) : []), ...ring);
}

/**
 * A grid with a shape painted on it, or empty for a new shape. Its rings are painted from the outermost in, each with
 * the holes that do not hold it taken out, so an island in a hole shows (#4488) and keeps the holes inside it (#4513).
 * @param {{width: number, height: number}} grid The grid.
 * @param {any} label The shape, or null.
 * @returns {HTMLCanvasElement} The grid.
 */
export function shapeGrid(grid, label) {
  const canvas = /** @type {HTMLCanvasElement} */ (el('canvas', { class: 'brush-preview', width: String(grid.width), height: String(grid.height), 'aria-hidden': 'true' }));
  const ctx = canvas.getContext?.('2d');
  if (!ctx || !label) return canvas;
  ctx.fillStyle = PAINT;
  const rings = (label.polygons || []).map((/** @type {number[][]} */ ring) => ({ ring, cut: cuttingHoles(label, ring) }));
  rings.sort((a, b) => b.cut.length - a.cut.length);   // a ring fewer holes hold lies further out
  for (const { ring, cut } of rings) {
    paintRings(ctx, grid, [ring], false);
    if (cut.length) paintRings(ctx, grid, cut, true);
  }
  ctx.globalCompositeOperation = 'source-over';
  return canvas;
}

/**
 * Fills rings on a grid, or cuts them out of it.
 * @param {CanvasRenderingContext2D} ctx The grid's context.
 * @param {{width: number, height: number}} grid The grid.
 * @param {number[][][]} rings The rings, relative.
 * @param {boolean} cut True to cut them out.
 */
function paintRings(ctx, grid, rings, cut) {
  ctx.globalCompositeOperation = cut ? 'destination-out' : 'source-over';
  ctx.beginPath();
  for (const ring of rings) {
    ring.forEach((p, i) => (i ? ctx.lineTo(p[0] * grid.width, p[1] * grid.height) : ctx.moveTo(p[0] * grid.width, p[1] * grid.height)));
    ctx.closePath();
  }
  ctx.fill('nonzero');
}

/**
 * Paints one piece of the stroke (from the point before to the last one, or a dot) on every grid.
 * @param {Stroke} k The stroke.
 * @param {number} size The brush, in pixels of the image.
 */
function paintPiece(k, size) {
  const { width, height, scale } = k.grid;
  const to = k.points[k.points.length - 1];
  const from = k.points[k.points.length - 2] ?? to;
  for (const g of k.grids) {
    const ctx = g.canvas.getContext?.('2d');
    if (!ctx) continue;
    ctx.globalCompositeOperation = k.erase ? 'destination-out' : 'source-over';
    ctx.strokeStyle = PAINT;
    ctx.fillStyle = PAINT;
    ctx.lineWidth = Math.max(1, size * scale);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(from[0] * width, from[1] * height);
    ctx.lineTo(to[0] * width, to[1] * height);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(to[0] * width, to[1] * height, ctx.lineWidth / 2, 0, Math.PI * 2);
    ctx.fill();
  }
}

/**
 * A press on the canvas: a stroke starts (Shift: a straight line from where the last one ended).
 * @param {BrushState} s The state.
 * @param {PointerEvent} event The press.
 * @returns {boolean} Whether the tool took it.
 */
function down(s, event) {
  if (!s.tool || (event.button !== 0 && event.button !== 2) || s.busy || !s.o.editable()) return false;
  const at = pointOnImage(event, s.o.canvas.layer('labels'));
  if (!at) return false;
  const erase = s.tool === 'eraser' || event.button === 2;
  const here = [at.x, at.y];
  const points = event.shiftKey && s.last ? [s.last, here] : [here];
  const [rx, ry] = radius(s);
  const labels = s.o.labels();
  const places = strokeTargets(labels, s.o.selected(), erase, strokeBox(points, rx, ry));
  if (erase && !places.length) return true;   // nothing under the eraser: the press is still the tool's
  const grid = gridOf(s.o.size());
  const grids = places.length ? places.map((place) => ({ place: /** @type {number|null} */ (place), canvas: shapeGrid(grid, labels[place]) })) : [{ place: null, canvas: shapeGrid(grid, null) }];
  s.stroke = { pointer: event.pointerId, erase, points: [points[0]], grids, grid, shapes: grids.map((g) => shapeKey(labels, g.place)) };
  paintPiece(s.stroke, s.size);
  if (points.length > 1) { s.stroke.points.push(here); paintPiece(s.stroke, s.size); }
  s.at = here;
  paint(s);
  return true;
}

/**
 * The pointer moves: the ring follows and a stroke in progress paints.
 * @param {BrushState} s The state.
 * @param {PointerEvent} event The move.
 */
function move(s, event) {
  if (!s.tool) return;
  const at = pointOnImage(event, s.o.canvas.layer('labels'));
  if (!at) return;
  s.at = [at.x, at.y];
  const k = s.stroke;
  if (k && k.pointer === event.pointerId) {
    k.points.push(s.smooth ? smoothPoint(k.points[k.points.length - 1], s.at, s.smooth) : s.at);
    paintPiece(k, s.size);
    s.at = k.points[k.points.length - 1];   // the ring stays where the brush paints while it trails the pointer
  }
  paint(s);
}

/**
 * What a shape of the image is, to tell whether it changed: its class and its polygons (null: a new shape).
 * @param {any[]} labels The labels.
 * @param {number|null} place The place of the shape.
 * @returns {string} Its key.
 */
function shapeKey(labels, place) {
  if (place === null) return '';
  const label = labels[place];
  return label ? JSON.stringify([label.label, label.polygons ?? null, label.holes ?? null]) : '-';
}

/**
 * Whether the stroke still applies once outlined: the same image, and each shape it changes still where it was, as
 * it was (a save answered with the same polygons keeps it; an undo, a delete or another image drops it, #4368).
 * @param {BrushState} s The state.
 * @param {Stroke} k The stroke.
 * @param {string|null} image The image it was painted on.
 * @returns {boolean} Whether it applies.
 */
function stillApplies(s, k, image) {
  if (image !== s.o.image()) return false;
  const labels = s.o.labels();
  return k.grids.every((g, i) => shapeKey(labels, g.place) === k.shapes[i]);
}

/**
 * The button is let go: each grid is outlined and the labels change once.
 * @param {BrushState} s The state.
 * @param {PointerEvent} event The release.
 * @returns {Promise<void>} Resolves when the stroke is saved (or failed).
 */
async function up(s, event) {
  const k = s.stroke;
  if (!k || k.pointer !== event.pointerId) return;
  const end = s.smooth ? pointOnImage(event, s.o.canvas.layer('labels')) : null;
  if (end) { k.points.push([end.x, end.y]); paintPiece(k, s.size); }   // a smoothed stroke catches up with where the button was let go
  s.stroke = null;
  s.last = k.points[k.points.length - 1];
  s.busy = true;
  const image = s.o.image();
  try {
    const results = [];
    for (const g of k.grids) {
      const ctx = g.canvas.getContext?.('2d');
      if (!ctx) continue;
      const mask = maskRuns(ctx.getImageData(0, 0, k.grid.width, k.grid.height).data, k.grid.width, k.grid.height);
      const objects = mask.painted ? (await s.o.api.outline({ size: mask.size, counts: mask.counts }, SIMPLIFY)).objects : [];
      results.push({ place: g.place, objects });
    }
    if (!stillApplies(s, k, image)) { toast(t('shapes.brush_dropped'), 'warning', 5000); return; }   // never a silent loss
    const changed = withStroke(s.o.labels(), results, s.o.currentClass() ?? '', k.erase);
    if (results.some((r) => r.place !== null || r.objects.length)) s.o.commit(changed.labels, changed.last);
    if (changed.parts) toast(t('shapes.eraser_split', { n: changed.parts }), 'info', 4000);
  } catch (err) {
    toastError(err);
  } finally {
    s.busy = false;
    paint(s);
  }
}

/**
 * The keys of the tool, before the page's: `[` and `]` change the brush, Esc lets a stroke go.
 * @param {BrushState} s The state.
 * @param {KeyboardEvent} event The key.
 * @returns {boolean} Whether the tool took it.
 */
function key(s, event) {
  const target = /** @type {HTMLElement|null} */ (event.target);
  if (!s.tool || event.ctrlKey || event.metaKey || event.altKey || target?.closest?.('input, textarea, select, [contenteditable="true"], dialog')) return false;
  if (event.code === 'BracketLeft' || event.code === 'BracketRight') { setSize(s, fitSize(stepSize(s.size, event.code === 'BracketRight'), screenPerPixel(s))); return true; }
  if (event.key === 'Escape' && s.stroke) { s.stroke = null; paint(s); return true; }
  return false;
}

/**
 * Fills the holes of the selected polygon, as one change (one Ctrl+Z gives them back); says why when nothing changed.
 * @param {BrushState} s The state.
 * @returns {boolean} Whether holes were filled.
 */
function fillHoles(s) {
  const place = s.o.selected();
  const labels = s.o.labels();
  const label = place === null ? null : /** @type {any} */ (labels[place]);
  if (!s.o.editable() || place === null || !label?.polygons) { toast(t('shapes.holes_pick'), 'warning', 4000); return false; }
  const filled = withoutHoles(labels, place);
  if (filled === labels) { toast(t('shapes.holes_none'), 'info', 4000); return false; }
  s.o.commit(filled, place);
  return true;
}

/**
 * How many screen pixels one pixel of the image is now (the image on the canvas over its width).
 * @param {BrushState} s The state.
 * @returns {number|null} The ratio, or null before the image is laid out.
 */
function screenPerPixel(s) {
  const frame = s.o.canvas.element.querySelector?.('.canvas-frame');
  const width = s.o.size()?.width;
  const shown = frame?.getBoundingClientRect().width;
  return width && shown ? shown / width : null;
}

/**
 * Makes the ring of the brush big enough to see at the zoom now, when the tool is picked or the image changes
 * (#3697: the size is in pixels of the image, and 24 of a 5120 px image are a hair at fit), as the keys do.
 * @param {BrushState} s The state.
 */
function fitRing(s) {
  if (!s.tool) return;
  const size = fitSize(s.size, screenPerPixel(s));
  if (size !== s.size) setSize(s, size);
}

/**
 * Sets the brush, keeps it for the next visit and shows it on the panel and the ring.
 * @param {BrushState} s The state.
 * @param {number} size The size asked for.
 */
function setSize(s, size) {
  s.size = clampSize(size);
  writeItem(SIZE_KEY, String(s.size));
  s.ui.slider.value = String(s.size);
  s.ui.value.textContent = `${s.size} px`;
  paint(s);
}

/**
 * Sets Smooth strokes and keeps it for the next visit.
 * @param {BrushState} s The state.
 * @param {number} level The level asked for.
 */
function setSmooth(s, level) {
  s.smooth = clampSmooth(level);
  writeItem(SMOOTH_KEY, String(s.smooth));
  s.ui.smooth.value = String(s.smooth);
  s.ui.smoothValue.textContent = String(s.smooth);
}

/**
 * The options of the tool, one row (as Continuous Learning's brush-dom.js): the size of the brush with its value,
 * Smooth strokes with its value, and Fill holes.
 * @param {BrushState} s The state.
 * @returns {Record<string, any>} Its parts.
 */
function panel(s) {
  const ui = /** @type {Record<string, any>} */ ({});
  ui.slider = el('input', { type: 'range', min: String(SIZE_MIN), max: String(SIZE_MAX), step: '1', value: String(s.size), 'aria-keyshortcuts': '[ ]', oninput: () => setSize(s, Number(ui.slider.value)) });
  ui.value = el('output', { class: 'brush-size-value' }, `${s.size} px`);
  ui.name = el('span');
  ui.sizeLabel = el('label', { class: 'brush-field brush-size' }, ui.name, ui.slider, ui.value);
  ui.smooth = el('input', { type: 'range', class: 'brush-smooth-slider', min: '0', max: String(SMOOTH_MAX), step: '1', value: String(s.smooth), oninput: () => setSmooth(s, Number(ui.smooth.value)) });
  ui.smoothValue = el('output', { class: 'brush-smooth-value' }, String(s.smooth));
  ui.smoothName = el('span');
  ui.smoothLabel = el('label', { class: 'brush-field' }, ui.smoothName, ui.smooth, ui.smoothValue);
  ui.holes = el('button', { type: 'button', class: 'btn btn-sm brush-holes', 'aria-keyshortcuts': 'Shift+F', onclick: () => fillHoles(s) });
  ui.panel = el('div', { class: 'brush-panel', role: 'group', hidden: true },
    ui.sizeLabel, ui.smoothLabel, ui.holes);
  return ui;
}

/**
 * The texts of the panel for the tool in use.
 * @param {BrushState} s The state.
 */
function render(s) {
  s.ui.panel.hidden = !s.tool;
  if (!s.tool) return;
  s.ui.panel.setAttribute('aria-label', t(s.tool === 'eraser' ? 'shapes.tool_eraser' : 'shapes.tool_brush'));
  s.ui.name.textContent = t('shapes.brush_size');
  s.ui.sizeLabel.title = t('shapes.brush_size_hint');   // the keys in the tooltip, as Continuous Learning: the strip keeps one line (#4491)
  s.ui.smoothName.textContent = t('shapes.brush_smooth');
  s.ui.smoothLabel.title = t('shapes.brush_smooth_hint');
  s.ui.holes.textContent = t('shapes.holes_fill');
  s.ui.holes.title = t('shapes.holes_named');
}

/**
 * Listens to the pointer and the keys on the canvas (before the canvas pans and the polygons take the press).
 * @param {BrushState} s The state.
 */
function listen(s) {
  const { element } = s.o.canvas;
  element.addEventListener('pointerdown', (/** @type {PointerEvent} */ e) => { if (down(s, e)) { e.stopPropagation(); e.preventDefault(); } }, true);
  element.addEventListener('pointerleave', () => { if (!s.stroke) { s.at = null; paint(s); } });
  element.addEventListener('contextmenu', (/** @type {Event} */ e) => { if (s.tool) e.preventDefault(); });
  listenWhileConnected(element, [   // the canvas leaving the page takes them off the window
    ['pointermove', (/** @type {PointerEvent} */ e) => move(s, e)],
    ['pointerup', (/** @type {PointerEvent} */ e) => { up(s, e); }],
    ['pointercancel', () => { s.stroke = null; paint(s); }],
    ['keydown', (/** @type {KeyboardEvent} */ e) => { if (key(s, e)) { e.stopImmediatePropagation(); e.preventDefault(); } }, true],
  ]);
}

/**
 * Makes the tool.
 * @param {object} o What it works with.
 * @param {{element: HTMLElement, layer: (name: string) => HTMLElement|undefined}} o.canvas The canvas.
 * @param {{outline: (mask: object, simplify: number) => Promise<{objects: any[]}>}} o.api The outline request of the project.
 * @param {() => string|null} o.image The image on screen.
 * @param {() => {width?: number, height?: number}|null} o.size The image in pixels.
 * @param {() => object[]} o.labels The labels of the image on screen.
 * @param {() => number|null} o.selected The selected shape.
 * @param {() => boolean} o.editable Whether the shapes can be changed.
 * @param {() => string|null} o.currentClass The class of a new shape.
 * @param {(labels: object[], last: number|null) => void} o.commit Hands over the new labels (one change) and the shape to select.
 * @returns {{panel: HTMLElement, setTool: (id: string) => void, imageChanged: () => void, size: () => number, fillHoles: () => boolean, state: BrushState}}
 *   The tool: its options (placed in the line over the image, tool_options.js) and its commands.
 */
export function createBrushTool(o) {
  /** @type {BrushState} */
  const s = { o, tool: null, size: clampSize(Number(readItem(SIZE_KEY) ?? NaN)), smooth: clampSmooth(Number(readItem(SMOOTH_KEY) ?? NaN)), stroke: null, busy: false, last: null, at: null, host: el('div', { class: 'brush-layer' }), ui: {} };
  s.ui = panel(s);
  listen(s);
  return {
    panel: s.ui.panel,
    state: s,
    setTool(id) {
      const next = id === 'brush' || id === 'eraser' ? id : null;
      if (next !== s.tool) s.stroke = null;   // the same tool picked again keeps the stroke (#4369)
      s.tool = next;
      o.canvas.element.classList.toggle('is-brush', Boolean(s.tool));
      render(s);
      fitRing(s);
      paint(s);
    },
    imageChanged() { s.stroke = null; s.last = null; fitRing(s); paint(s); },
    size: () => s.size,
    fillHoles: () => fillHoles(s),
  };
}
