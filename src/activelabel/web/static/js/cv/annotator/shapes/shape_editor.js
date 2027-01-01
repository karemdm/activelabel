// @ts-check
/* The shape layer of the annotator (#1423): draws the boxes of an image on the `labels` layer of the canvas
 * (cv/annotator/label_canvas.js) and lets a person select one (a click, or Tab: each box is focusable), move it by dragging,
 * resize it by its 8 handles (on the `handles` layer), nudge it with the arrow keys, delete it and change its class.
 * The editor keeps no copy of the labels beyond the image shown: every finished change goes to `onChange` with the
 * whole new list of the image (the page saves it with the revision, so Undo is the saving's). A run of arrow keys
 * becomes one change after a short pause. Labels without a box are kept and not drawn; a label keeps every field the
 * editor does not change. On a narrow screen (below 768 px) the shapes are read only, with a notice. The pointer
 * work is in shape_drag.js; the tools (Select and Box) in tools.js. With the Box tool a drag (or two clicks) draws a new box
 * of the current class (shape_draw.js), which is selected at once; Esc lets a box in progress go. A box of a track shows
 * its ID by its name, and a box filled between keyframes (#4362) is drawn with a dashed line inside its outline. */
import { SMALL_QUERY } from '../../../shell/breakpoints.js';
import { el, fill } from '../../../shell/dom.js';
import { t } from '../../../shell/i18n.js';
import { classColour } from '../../common/class_colors.js';
import { isPrediction } from '../../common/labels.js';
import { isFilled, trackMark, trackText } from '../box_tracks.js';
import { growBox, handlePoints, hasBox, minSide, nudgeBox, paintOrder, withBox, withClass, withDuplicate, withNewBox, withoutLabel } from './box_geometry.js';
import { createDrawer } from './shape_draw.js';
import { dragTo, startDrag } from './shape_drag.js';
import { fitTags, fitTagsOnResize } from './shape_tags.js';
import { listenWhileConnected } from './window_listeners.js';

/** How long after the last arrow key the nudged box is handed over as one change, in ms. */
export const NUDGE_WAIT = 600;

/**
 * How a label looks: its tag and whether it is dimmed (a review below the threshold).
 * @typedef {(label: import('./box_geometry.js').ShapeLabel, place: number) => {tag: string, dim?: boolean}} Look
 */

/**
 * The style of a box element: its place on the image (percent) and its color.
 * @param {number[]} box The box.
 * @param {string} color The color of its class.
 * @returns {string} The inline style.
 */
const boxStyle = (box, color) => `left:${box[0] * 100}%;top:${box[1] * 100}%;width:${box[2] * 100}%;height:${box[3] * 100}%;--c:${color}`;

/**
 * Draws one box.
 * @param {object} s The state.
 * @param {number} place The place of its label.
 * @returns {HTMLElement} The element.
 */
function boxElement(s, place) {
  const lb = s.labels[place];
  const { tag, dim = false } = s.look(lb, place);
  const { color } = classColour({ classes: s.classes, class_colors: s.colors() }, lb.label, true);
  const selected = place === s.selected;
  const filled = isFilled(lb);   // filled between keyframes of its track, until a person edits or confirms it (#4362)
  const cls = `shape-box${isPrediction(lb) ? ' is-prediction' : ''}${filled ? ' is-interpolated' : ''}${dim ? ' is-dim' : ''}${selected ? ' is-selected' : ''}`;
  const said = [t('shapes.box', { label: lb.label, n: place + 1 }), trackText(lb)].filter(Boolean).join(', ');
  const props = { class: cls, style: boxStyle(lb.bbox, color), 'data-place': String(place), title: filled ? `${said}. ${t('tracks.filled_note')}` : null };
  if (s.editable) Object.assign(props, { tabindex: '0', role: 'button', 'aria-pressed': String(selected), 'aria-label': said });
  const mark = trackMark(lb);
  return el('div', props, el('span', { class: 'shape-tag', translate: 'no' }, tag, mark ? el('span', { class: 'shape-tag-track' }, ` ${mark}`) : null));
}

/**
 * Draws the handles of the selected box (none when nothing is selected or the shapes are read only).
 * @param {object} s The state.
 * @param {number[]|null} [box] The box to draw them around (default: the selected label's).
 */
export function drawHandles(s, box = null) {
  const layer = s.canvas.layer('handles');
  if (!layer) return;
  const lb = s.selected === null ? null : s.labels[s.selected];
  const around = box || (lb && hasBox(lb) ? lb.bbox : null);
  if (!s.editable || !around) { fill(layer); return; }
  const points = handlePoints(around);
  const drawn = /** @type {NodeListOf<HTMLElement>} */ (layer.querySelectorAll('.shape-handle'));
  if (drawn.length === points.length) {  // moved in place: the handle being dragged keeps its pointer capture
    drawn.forEach((node, i) => Object.assign(node.style, { left: `${points[i].x * 100}%`, top: `${points[i].y * 100}%` }));
    return;
  }
  fill(layer, ...points.map((p) => el('div', { class: `shape-handle is-${p.name}`, 'data-handle': p.name, style: `left:${p.x * 100}%;top:${p.y * 100}%`, 'aria-hidden': 'true' })));
}

/**
 * Moves the element of a box to a new place while it is dragged or nudged.
 * @param {object} s The state.
 * @param {number} place The place of the label.
 * @param {number[]} box Where the box is now.
 */
export function placeBox(s, place, box) {
  const node = s.canvas.layer('labels')?.querySelector(`[data-place="${place}"]`);
  if (node) Object.assign(node.style, { left: `${box[0] * 100}%`, top: `${box[1] * 100}%`, width: `${box[2] * 100}%`, height: `${box[3] * 100}%` });
  drawHandles(s, box);
}

/**
 * Draws every box of the image, the largest first, and keeps the focus on the box that had it.
 * @param {object} s The state.
 */
function render(s) {
  const layer = s.canvas.layer('labels');
  if (!layer) return;
  const focused = /** @type {HTMLElement|null} */ (layer.querySelector(':focus'));
  fill(layer, ...paintOrder(s.labels).map((place) => boxElement(s, place)));
  if (focused?.dataset.place) /** @type {HTMLElement|null} */ (layer.querySelector(`[data-place="${focused.dataset.place}"]`))?.focus({ preventScroll: true });
  drawHandles(s);
  fitTags(layer, s.canvas.element);   // the names stay inside the image and do not cover each other (#3360)
}

/**
 * Takes the zoom of the canvas: the names keep their size on screen while the boxes grow, so a new zoom changes which
 * names cover each other and they are laid out again. Panning calls it with the same zoom and costs nothing.
 * @param {object} s The state.
 * @param {number} zoom The zoom of the canvas.
 */
function setZoom(s, zoom) {
  if (s.zoom === zoom) return;
  s.zoom = zoom;
  const layer = s.canvas.layer('labels');
  if (layer) fitTags(layer, s.canvas.element);
}

/**
 * Selects a label (or nothing) without drawing the boxes again, so the focus stays where it is.
 * @param {object} s The state.
 * @param {number|null} place The place of the label, or null.
 */
export function select(s, place) {
  const next = place !== null && s.labels[place] && hasBox(s.labels[place]) ? place : null;
  if (next === s.selected) return;
  s.selected = next;
  for (const node of s.canvas.layer('labels')?.querySelectorAll('.shape-box') || []) {
    const mine = Number(/** @type {HTMLElement} */ (node).dataset.place) === next;
    node.classList.toggle('is-selected', mine);
    if (s.editable) node.setAttribute('aria-pressed', String(mine));
  }
  drawHandles(s);
  const layer = s.canvas.layer('labels');
  if (layer) fitTags(layer, s.canvas.element);   // the name of the selected box never folds
  s.onSelect(next);
}

/**
 * Hands the labels over as one change (any nudge waiting is part of it).
 * @param {object} s The state.
 * @param {import('./box_geometry.js').ShapeLabel[]} labels The new labels of the image.
 */
export function change(s, labels) {
  clearTimeout(s.pending);
  s.pending = null;
  s.labels = labels;
  s.onChange(labels, s.key);
}

/**
 * Hands over a nudge that waits for its pause, at once.
 * @param {object} s The state.
 */
export function flush(s) {
  if (s.pending !== null) change(s, s.labels);
}

/**
 * Shows the labels of an image. The same image while a nudge waits or a box is dragged keeps that box on screen (its
 * change follows); another image hands the nudge over first, to its own image, and lets a box in progress go (#4366).
 * @param {object} s The state.
 * @param {import('./box_geometry.js').ShapeLabel[]} labels The labels.
 * @param {{key?: string|null, size?: {width?: number, height?: number}|null, selected?: number|null}} [o] The image
 *   (`key`, given back with each change), its size in pixels, and the label to select (default: the same one on the
 *   same image, else none).
 */
function show(s, labels, o = {}) {
  const key = o.key ?? null;
  if ((s.pending !== null || s.drag) && key === s.key) return;
  flush(s);
  const same = key === s.key;
  if (!same) s.drawer.cancel();   // a corner placed on the image before does not end a box on this one
  s.labels = labels;
  s.key = key;
  s.size = o.size ?? null;
  s.drag = null;
  const wanted = o.selected !== undefined ? o.selected : same ? s.selected : null;
  s.selected = wanted !== null && labels[wanted] && hasBox(labels[wanted]) ? wanted : null;
  render(s);
  if (wanted !== s.selected || !same) s.onSelect(s.selected);
}

/**
 * Moves the selected box by whole image pixels; the change is handed over after a pause.
 * @param {object} s The state.
 * @param {number} px Pixels to the right.
 * @param {number} py Pixels down.
 * @returns {boolean} Whether a box moved.
 */
function nudge(s, px, py) {
  return reshape(s, (box) => nudgeBox(box, px, py, s.size));
}

/**
 * Resizes the selected box by whole image pixels from its bottom right corner (Ctrl + the arrows, #2059); the change
 * is handed over after a pause.
 * @param {object} s The state.
 * @param {number} px Pixels wider.
 * @param {number} py Pixels taller.
 * @returns {boolean} Whether a box changed.
 */
function resize(s, px, py) {
  return reshape(s, (box) => growBox(box, px, py, s.size));
}

/**
 * Changes the selected box in place and hands the change over after a pause (the arrow keys).
 * @param {object} s The state.
 * @param {(box: any) => import('./box_geometry.js').Box} how The new box from the current one.
 * @returns {boolean} Whether a box changed.
 */
function reshape(s, how) {
  if (!s.editable || s.selected === null) return false;
  const place = s.selected;
  const box = how(/** @type {any} */ (s.labels[place].bbox));
  s.labels = withBox(s.labels, place, box);
  placeBox(s, place, box);
  clearTimeout(s.pending);
  s.pending = setTimeout(() => change(s, s.labels), NUDGE_WAIT);
  return true;
}

/**
 * Takes the selected label away; nothing is selected after it, as in Continuous Learning. A focus on the box goes to
 * the canvas: kept on the layer, it would land on the box that takes the place and select it while the page is told
 * that nothing is selected, so the keys of a selected shape would not follow it.
 * @param {object} s The state.
 * @returns {boolean} Whether a label was taken away.
 */
function remove(s) {
  if (!s.editable || s.selected === null) return false;
  const place = s.selected;
  leaveLayer(s);
  s.selected = null;
  change(s, withoutLabel(s.labels, place));
  render(s);
  s.onSelect(null);
  return true;
}

/**
 * Moves a focus that is on a shape of the canvas (a box, a polygon, a vertex, a point) to the canvas itself, or lets
 * it go when the canvas takes none. The box, polygon and keypoint editors call it before a shape leaves: kept there,
 * the focus would land on the shape drawn in its place, which looks selected while nothing is (#3143, #3162).
 * @param {{canvas: {element: HTMLElement}}} s The state of an editor.
 */
export function leaveLayer(s) {
  const root = s.canvas.element;
  const active = /** @type {HTMLElement|null} */ (root.ownerDocument.activeElement);
  if (!active || active === root || !root.contains(active)) return;
  root.focus?.({ preventScroll: true });
  if (root.ownerDocument.activeElement === active) active.blur();
}

/**
 * Gives the selected label another class.
 * @param {object} s The state.
 * @param {string} name The class.
 * @returns {boolean} Whether a label changed.
 */
function setClass(s, name) {
  if (!s.editable || s.selected === null) return false;
  if (s.labels[s.selected].label !== name) {
    change(s, withClass(s.labels, s.selected, name));
    render(s);
  }
  return true;
}

/**
 * Adds a label at the end and selects it.
 * @param {object} s The state.
 * @param {import('./box_geometry.js').ShapeLabel[]} labels The new labels (the new one last).
 */
function addLast(s, labels) {
  change(s, labels);
  s.selected = labels.length - 1;
  render(s);
  s.onSelect(s.selected);
}

/**
 * Adds a drawn box, in the current class, and selects it.
 * @param {object} s The state.
 * @param {number[]} box The box.
 */
function addBox(s, box) {
  const name = s.currentClass() ?? s.classes[0];
  if (name === undefined || !s.editable) return;
  addLast(s, withNewBox(s.labels, name, /** @type {any} */ (box)));
}

/**
 * Copies the selected box (the same class, a little apart) and selects the copy.
 * @param {object} s The state.
 * @returns {boolean} Whether a box was copied.
 */
function duplicate(s) {
  if (!s.editable || s.selected === null) return false;
  flush(s);
  addLast(s, withDuplicate(s.labels, s.selected, s.size));
  return true;
}

/**
 * Picks the tool in use; another tool lets a box in progress go, the same one keeps it (#4369).
 * @param {object} s The state.
 * @param {string} id The tool (`select` or `box`).
 */
function setTool(s, id) {
  if (id !== s.tool) s.drawer.cancel();
  s.tool = id;
  s.canvas.element.classList.toggle('is-drawing-box', id === 'box');
}

/**
 * Turns the editing on or off (off: the boxes are only drawn, the notice says why).
 * @param {object} s The state.
 * @param {boolean} on Whether the shapes can be edited.
 */
function setEditable(s, on) {
  flush(s);
  s.editable = on;
  s.notice.hidden = on;
  if (!on) { select(s, null); s.drawer.cancel(); }
  render(s);
}

/**
 * A pointerdown on the shapes: selects the box it is on and starts a drag (the canvas below does not pan).
 * @param {object} s The state.
 * @param {PointerEvent} event The pointerdown.
 */
function onDown(s, event) {
  const drag = startDrag(s, event);
  if (!drag) return;
  event.stopPropagation();
  select(s, drag.place);
  /** @type {HTMLElement} */ (event.target).setPointerCapture?.(event.pointerId);
  s.drag = drag;
}

/**
 * A pointermove: the dragged box follows.
 * @param {object} s The state.
 * @param {PointerEvent} event The pointermove.
 */
function onMove(s, event) {
  if (!s.drag || s.drag.pointer !== event.pointerId) return;
  s.drag = dragTo(s.drag, event, minSide(s.size));
  if (s.drag.moved) placeBox(s, s.drag.place, s.drag.box);
}

/**
 * The end of a drag: a moved box is handed over as one change; a canceled drag puts the box back.
 * @param {object} s The state.
 * @param {PointerEvent} event The pointerup or pointercancel.
 * @param {boolean} keep Whether the drag ended normally.
 */
function onUp(s, event, keep) {
  const { drag } = s;
  if (!drag || drag.pointer !== event.pointerId) return;
  s.drag = null;
  if (!drag.moved) return;
  if (keep) { change(s, withBox(s.labels, drag.place, drag.box)); render(s); } else placeBox(s, drag.place, drag.from);
}

/**
 * Listens to the pointer and the focus on the layers.
 * @param {object} s The state.
 */
function listen(s) {
  const { element } = s.canvas;
  for (const name of ['labels', 'handles']) {  // below the canvas, which pans on its own pointerdown
    const layer = s.canvas.layer(name);
    layer?.addEventListener('pointerdown', (event) => onDown(s, event));
    layer?.addEventListener('pointermove', (event) => onMove(s, event));
    layer?.addEventListener('pointerup', (event) => onUp(s, event, true));
    layer?.addEventListener('pointercancel', (event) => onUp(s, event, false));
  }
  const drawing = () => s.editable && s.tool === 'box';
  element.addEventListener('pointerdown', (event) => {  // before the canvas pans and before a box below is grabbed
    if (drawing() && s.drawer.down(event)) { event.stopPropagation(); event.preventDefault(); }
  }, true);
  element.addEventListener('pointermove', (event) => s.drawer.move(event));
  element.addEventListener('pointerup', (event) => s.drawer.up(event));
  element.addEventListener('pointercancel', () => s.drawer.cancel());
  listenWhileConnected(element, [['keydown', (event) => {  // Esc lets the box in progress go, before anything else takes it
    if (event.key === 'Escape' && s.drawer.cancel()) { event.stopImmediatePropagation(); event.preventDefault(); }
  }, true]]);   // the canvas leaving the page: the editor goes with it
  element.addEventListener('pointerdown', (event) => { s.down = { x: event.clientX, y: event.clientY }; }, true);
  element.addEventListener('click', (event) => {
    const far = s.down && Math.hypot(event.clientX - s.down.x, event.clientY - s.down.y) > 4;
    if (!far && !(/** @type {HTMLElement} */ (event.target)).closest?.('.shape-box, .shape-handle')) select(s, null);
  });
  s.canvas.layer('labels')?.addEventListener('focusin', (event) => {
    const place = /** @type {HTMLElement} */ (event.target).dataset?.place;
    if (place !== undefined) select(s, Number(place));
  });
  const narrow = typeof window !== 'undefined' ? window.matchMedia?.(SMALL_QUERY) : null;
  if (narrow) {
    s.editable = !narrow.matches;
    narrow.addEventListener?.('change', () => setEditable(s, !narrow.matches));
  }
}

/**
 * Makes the shape layer of a canvas.
 * @param {object} o What it draws on and what it tells.
 * @param {{element: HTMLElement, layer: (name: string) => HTMLElement|undefined}} o.canvas The canvas.
 * @param {string[]} o.classes The project's classes (their order gives the colors of those without one of their own; the list may grow).
 * @param {() => Record<string, string>} [o.colors] The project's `class_colors` now (the color each class was given).
 * @param {(labels: import('./box_geometry.js').ShapeLabel[], key: string|null) => void} o.onChange Told each finished
 *   change, with the new labels and the image they belong to.
 * @param {(place: number|null) => void} [o.onSelect] Told when the selection changes.
 * @param {Look} [o.look] The tag and dimming of a label (default: its class).
 * @param {() => string|null} [o.currentClass] The class a new box gets (default: the first class).
 * @returns {{
 *   notice: HTMLElement, show: (labels: object[], o?: object) => void, select: (place: number|null) => void,
 *   selected: () => number|null, nudge: (px: number, py: number) => boolean, resize: (px: number, py: number) => boolean, remove: () => boolean,
 *   setClass: (name: string) => boolean, setEditable: (on: boolean) => void, editable: () => boolean,
 *   setZoom: (zoom: number) => void, flush: () => void, labels: () => object[], setTool: (id: string) => void,
 *   tool: () => string, duplicate: () => boolean, cancel: () => boolean, replace: (labels: object[]) => boolean,
 * }} The editor: `notice` (to place over the canvas, shown when read only) and its commands; the commands that act
 *   on the selection say whether they did anything.
 */
export function createShapeEditor({ canvas, classes, colors = () => ({}), onChange, onSelect = () => {}, look = (lb) => ({ tag: lb.label }), currentClass = () => null }) {
  const s = {
    canvas, classes, colors, onChange, onSelect, look, currentClass, tool: 'select', drawer: /** @type {any} */ (null), labels: /** @type {any[]} */ ([]), key: /** @type {string|null} */ (null), size: null,
    selected: /** @type {number|null} */ (null), editable: true, pending: /** @type {any} */ (null), drag: null, down: null,
    notice: el('p', { class: 'shape-notice', role: 'status', hidden: true }, t('shapes.read_only')),
  };
  s.drawer = createDrawer({ canvas, size: () => s.size, done: (box) => addBox(s, box) });
  listen(s);
  const names = canvas.layer('labels');
  if (names) fitTagsOnResize(names, canvas.element);
  s.notice.hidden = s.editable;
  return {
    notice: s.notice,
    show: (labels, o) => show(s, /** @type {any} */ (labels), o),
    select: (place) => select(s, place),
    selected: () => s.selected,
    nudge: (px, py) => nudge(s, px, py),
    resize: (px, py) => resize(s, px, py),
    remove: () => remove(s),
    setClass: (name) => setClass(s, name),
    setEditable: (on) => setEditable(s, on),
    editable: () => s.editable,
    setZoom: (zoom) => setZoom(s, zoom),
    flush: () => flush(s),
    labels: () => s.labels,
    replace: (labels) => { if (!s.editable) return false; flush(s); change(s, labels); render(s); return true; },
    setTool: (id) => setTool(s, id),
    tool: () => s.tool,
    duplicate: () => duplicate(s),
    cancel: () => s.drawer.cancel(),
  };
}
