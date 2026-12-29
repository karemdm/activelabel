// @ts-check
/* The layered canvas of the annotator (#1418): the image fitted in its panel, zoom with the wheel (towards the
   pointer), with two fingers and with the buttons, pan by dragging when zoomed, and "fit" with a double click. The
   thumbnail shows at once and the original replaces it when it has loaded; until one of them is drawn the shapes wait
   and a spinner turns (#3167). The image sits in a stack of layers that
   share one frame (the rectangle the fitted image covers): `image`, `labels`, `suggestions`, `errors`, `heatmap` and
   `handles`, bottom to top. Zoom sizes the frame and pan moves the stage, so every layer follows together and a tool draws in image
   coordinates, never into the picture. The numbers come from canvas_view.js; this file places them. */
import { el } from '../../shell/dom.js';
import { BUTTON_STEP, DOUBLE_CLICK_ZOOM, clampView, clampZoom, fitFrame, maxZoom, panView, pinchOf, pinchView, wheelFactor, zoomAround } from './canvas_view.js';

/** The layers of the stack, bottom to top. */
export const LAYERS = ['image', 'labels', 'suggestions', 'errors', 'heatmap', 'handles'];

/** How long after the last zoom or pan step the stage is drawn again, sharp, at its zoom (#3515). */
const SHARP_MS = 160;

/**
 * Makes the state of a canvas and its elements.
 * @param {(zoom: number, max: number) => void} onZoom Called with the zoom and the highest zoom whenever it changes.
 * @param {() => void} onFail Called when the original could not be read.
 * @returns {object} The state: the elements, the view `{zoom, x, y}`, the fingers on the screen and the gesture.
 */
function createState(onZoom, onFail) {
  const picture = el('img', { class: 'canvas-img', alt: '', decoding: 'async', draggable: 'false' });
  const layers = new Map(LAYERS.map((name) => [name, el('div', { class: 'canvas-layer', 'data-layer': name })]));
  layers.get('image')?.append(picture);
  const frame = el('div', { class: 'canvas-frame' }, ...layers.values());
  const stage = el('div', { class: 'canvas-stage' }, frame);
  const element = el('div', { class: 'canvas', tabindex: '-1' }, stage);
  picture.addEventListener('load', () => drawn(element));   // the thumbnail or the original is on screen
  return { onZoom, onFail, picture, layers, frame, stage, element, size: null, view: { zoom: 1, x: 0, y: 0 }, token: 0, pointers: new Map(), gesture: null, panning: false, held: false, panTool: false };
}

/**
 * Reads the size of the panel.
 * @param {object} s The state.
 * @returns {{width: number, height: number}} The panel.
 */
function panel(s) {
  const { width, height } = s.element.getBoundingClientRect();
  return { width, height };
}

/**
 * Puts the frame over the rectangle that the image covers at the current zoom (the fitted rectangle, or the whole panel
 * until the size is known, times the zoom). The frame is laid out at its size on the screen instead of being scaled:
 * a scaled frame rounds every shape to a whole pixel before the zoom, so at 60x a box was drawn 30 px away from its
 * handles and with a border 50 px wide (#3562).
 * @param {object} s The state.
 */
function placeFrame(s) {
  const box = panel(s);
  const spot = fitFrame(box, s.size) ?? { left: 0, top: 0, ...box };
  const zoom = s.view.zoom;
  Object.assign(s.frame.style, { inset: 'auto', insetInlineStart: `${spot.left * zoom}px`, insetBlockStart: `${spot.top * zoom}px`, inlineSize: `${spot.width * zoom}px`, blockSize: `${spot.height * zoom}px` });
}

/**
 * Draws the current view and tells the caller.
 * @param {object} s The state.
 */
function apply(s) {
  const top = maxZoom(panel(s), s.size);   // one pixel of the image takes at most MAX_PIXEL of the screen (#3562)
  s.view = clampView(panel(s), { ...s.view, zoom: clampZoom(s.view.zoom, top) });
  placeFrame(s);
  const transform = `translate(${s.view.x}px, ${s.view.y}px)`;
  if (transform !== s.stage.style.transform) moving(s);
  s.stage.style.transform = transform;
  s.element.classList.toggle('is-zoomed', s.view.zoom > 1);
  s.onZoom(s.view.zoom, top);
}

/**
 * Makes the stage a moving layer while the zoom or the position changes, and a still one a moment after: a moving
 * layer keeps the pixels it was drawn with and only scales them (smooth, but blurred when zoomed in), so the still
 * stage is drawn again at its zoom, as in Continuous Learning (#3515).
 * @param {object} s The state.
 */
function moving(s) {
  s.stage.classList.add('is-moving');
  clearTimeout(s.sharpen);
  s.sharpen = setTimeout(() => s.stage.classList.remove('is-moving'), SHARP_MS);
}

/**
 * Goes back to the image fitted in the panel.
 * @param {object} s The state.
 */
function fit(s) {
  s.view = { zoom: 1, x: 0, y: 0 };
  apply(s);
}

/**
 * Zooms keeping a point of the panel where it is.
 * @param {object} s The state.
 * @param {number} factor What to multiply the zoom by.
 * @param {{x: number, y: number}} [at] The point (default: the center).
 */
function zoomAt(s, factor, at) {
  s.view = zoomAround(panel(s), s.view, factor, at?.x, at?.y, maxZoom(panel(s), s.size));
  apply(s);
}

/**
 * The place of an event inside the panel.
 * @param {object} s The state.
 * @param {MouseEvent} event The event.
 * @returns {{x: number, y: number}} The place.
 */
function local(s, event) {
  const box = s.element.getBoundingClientRect();
  return { x: event.clientX - box.left, y: event.clientY - box.top };
}

/**
 * A press on the image takes the keyboard focus from outside the canvas (the tools stop the press, so the browser
 * leaves it where it was): Space then pans instead of pressing again the tool button clicked last, which let the
 * polygon being drawn go (#3336). A shape inside the canvas keeps its focus.
 * @param {object} s The state.
 */
function claimFocus(s) {
  const active = s.element.ownerDocument.activeElement;
  if (active && active !== s.element && !s.element.contains(active)) s.element.focus({ preventScroll: true });
}

/**
 * Counts a finger (capture phase, so a tool above that keeps the event still sees two fingers): the second one
 * starts a pinch.
 * @param {object} s The state.
 * @param {PointerEvent} event The pointerdown.
 */
function onFingerDown(s, event) {
  s.pointers.set(event.pointerId, local(s, event));
  if (s.pointers.size === 2) {
    const [a, b] = [...s.pointers.values()];
    s.gesture = { kind: 'pinch', distance: pinchOf(a, b).distance, zoom: s.view.zoom };
  }
}

/**
 * Starts a drag with one pointer.
 * @param {object} s The state.
 * @param {PointerEvent} event The pointerdown.
 */
function onPointerDown(s, event) {
  s.element.setPointerCapture?.(event.pointerId);
  if (s.pointers.size === 1) {
    s.gesture = { kind: 'drag', startX: event.clientX, startY: event.clientY, x: s.view.x, y: s.view.y };
  }
}

/**
 * While Space is held (#1662) a press drags the image whatever the tool: it starts the drag here, in the capture phase,
 * and stops the press before it reaches the shapes (their own capture listeners on the canvas come after this one).
 * @param {object} s The state.
 * @param {PointerEvent} event The pointerdown.
 */
function onPanDown(s, event) {
  if (!s.panning) return;
  event.stopImmediatePropagation();
  event.preventDefault();
  onPointerDown(s, event);
}

/**
 * Turns the pan mode on or off: while Space is held (`held`) or while the Pan tool is in use (`tool`); the canvas
 * shows a hand while either is on, so letting Space go keeps the Pan tool.
 * @param {object} s The state.
 * @param {boolean} on Whether a press drags the image.
 * @param {'held'|'panTool'} [source] Space held (default) or the Pan tool.
 */
function setPan(s, on, source = 'held') {
  s[source] = on;
  s.panning = s.held || s.panTool;
  s.element.classList.toggle('is-panning', s.panning);
}

/**
 * Pinches to zoom, or drags a zoomed image.
 * @param {object} s The state.
 * @param {PointerEvent} event The pointermove.
 */
function onPointerMove(s, event) {
  const { gesture } = s;
  if (!s.pointers.has(event.pointerId)) return;
  s.pointers.set(event.pointerId, local(s, event));
  if (gesture?.kind === 'pinch' && s.pointers.size === 2) {
    const [a, b] = [...s.pointers.values()];
    s.view = pinchView(panel(s), s.view, gesture, pinchOf(a, b), maxZoom(panel(s), s.size));
    apply(s);
  } else if (gesture?.kind === 'drag' && s.view.zoom > 1) {
    s.view = panView(panel(s), s.view, gesture, { dx: event.clientX - gesture.startX, dy: event.clientY - gesture.startY });
    apply(s);
  }
}

/**
 * Ends a pointer; a finger left on the screen carries on as a pan from where it is.
 * @param {object} s The state.
 * @param {PointerEvent} event The pointerup or pointercancel.
 */
function release(s, event) {
  s.pointers.delete(event.pointerId);
  const [left] = [...s.pointers.values()];
  const box = s.element.getBoundingClientRect();
  s.gesture = left && s.pointers.size === 1 ? { kind: 'drag', startX: left.x + box.left, startY: left.y + box.top, x: s.view.x, y: s.view.y } : null;
}

/**
 * Zooms in on a double click, or goes back to fit when zoomed.
 * @param {object} s The state.
 * @param {MouseEvent} event The double click.
 */
function onDoubleClick(s, event) {
  if (s.view.zoom > 1) fit(s);
  else zoomAt(s, DOUBLE_CLICK_ZOOM, local(s, event));
}

/**
 * Shows the original once it loaded, or tells that it failed (unless another image was shown in the meantime).
 * @param {object} s The state.
 * @param {number} mine The token of the image.
 * @param {string} src The address of the original.
 * @param {boolean} ok Whether it loaded.
 */
function settle(s, mine, src, ok) {
  if (mine !== s.token) return;
  s.picture.classList.remove('is-loading');
  if (ok) s.picture.src = src;
  else { drawn(s.element); s.onFail(); }
}

/**
 * Ends the wait of a canvas: its shapes show and the spinner goes.
 * @param {HTMLElement} element The canvas.
 */
function drawn(element) {
  element.classList.remove('is-waiting');
  element.removeAttribute('aria-busy');
}

/**
 * Shows an image: the thumbnail first, then the original.
 * @param {object} s The state.
 * @param {object} image The image; the pixel size fits the layer frame to it.
 * @param {string} image.thumb The address of the thumbnail, shown first.
 * @param {string} image.src The address of the original.
 * @param {string} image.alt The text that describes the image.
 * @param {number} [image.width] The width in pixels (0 when unknown).
 * @param {number} [image.height] The height in pixels (0 when unknown).
 */
function show(s, { thumb, src, alt, width = 0, height = 0 }) {
  s.token += 1;
  const mine = s.token;
  s.size = width > 0 && height > 0 ? { width, height } : null;
  fit(s);
  s.picture.alt = alt;
  s.picture.classList.remove('is-empty');
  s.picture.classList.add('is-loading');
  s.element.classList.add('is-waiting');   // no shape over an empty frame while nothing of the image is drawn (#3167)
  s.element.setAttribute('aria-busy', 'true');
  s.picture.src = thumb;
  if (s.picture.complete && s.picture.naturalWidth > 0) drawn(s.element);   // a thumbnail already in the cache
  const original = new Image();
  original.addEventListener('load', () => settle(s, mine, src, true));
  original.addEventListener('error', () => settle(s, mine, src, false));
  original.src = src;
}

/**
 * Takes the image away, so nothing is left on screen that could be mistaken for the current one.
 * @param {object} s The state.
 */
function clear(s) {
  s.token += 1;
  s.size = null;
  fit(s);
  s.picture.removeAttribute('src');
  s.picture.alt = '';
  s.picture.classList.add('is-empty');   // an <img> without a source draws the broken-picture icon
  drawn(s.element);
}

/**
 * Makes the canvas.
 * @param {{onZoom?: (zoom: number, max: number) => void, onFail?: () => void}} [options] `onZoom` gets the zoom (1
 *   is "fit") and the highest zoom of the image (#3562) whenever it changes; `onFail` is called when the original could not be read.
 * @returns {{element: HTMLElement, show: Function, clear: Function, preload: Function, zoomBy: Function, fit: Function,
 *   zoom: () => number, layer: (name: string) => HTMLElement|undefined, setPan: (on: boolean) => void,
 *   setPanTool: (on: boolean) => void}} The canvas (`setPan`: while Space is held, a press drags the image instead of
 *   reaching a tool; `setPanTool`: the same while the Pan tool is in use).
 */
export function createLabelCanvas({ onZoom = () => {}, onFail = () => {} } = {}) {
  const s = createState(onZoom, onFail);
  const { element } = s;
  element.addEventListener('wheel', (event) => {
    event.preventDefault();
    zoomAt(s, wheelFactor(event.deltaY, event.deltaMode), local(s, event));
  }, { passive: false });
  element.addEventListener('pointerdown', () => claimFocus(s), true);
  element.addEventListener('pointerdown', (event) => onFingerDown(s, event), true);
  element.addEventListener('pointerdown', (event) => onPanDown(s, event), true);
  element.addEventListener('pointerdown', (event) => onPointerDown(s, event));
  element.addEventListener('pointermove', (event) => onPointerMove(s, event));
  element.addEventListener('pointerup', (event) => release(s, event));
  element.addEventListener('pointercancel', (event) => release(s, event));
  element.addEventListener('dblclick', (event) => onDoubleClick(s, event));
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => apply(s)).observe(element);
  return {
    element,
    show: (image) => show(s, image),
    clear: () => clear(s),
    preload: (src) => { new Image().src = src; },
    zoomBy: (direction) => zoomAt(s, direction > 0 ? BUTTON_STEP : 1 / BUTTON_STEP),
    fit: () => fit(s),
    zoom: () => s.view.zoom,
    layer: (name) => s.layers.get(name),
    setPan: (on) => setPan(s, on),
    setPanTool: (on) => setPan(s, on, 'panTool'),
  };
}
