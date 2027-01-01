// @ts-check
/* The polygon layer of the annotator (#1426): the polygons of an image on the `labels` layer of the canvas
 * (cv/annotator/label_canvas.js), outlined in the color of their class and lightly filled (a prediction dashed, dimmed under
 * the review threshold). The Select tool picks a polygon (a click, or Tab: each one is focusable) and shows its vertices
 * and, between them, a small dot on each edge; a drag on the polygon moves it, a drag on a vertex moves that vertex, a
 * press on an edge dot adds a vertex there (and drags it), the arrows nudge the selected vertex (the polygon when no
 * vertex is selected), I adds a vertex after the selected one, Delete takes the selected vertex away (the polygon
 * when no vertex is selected, and a triangle's last vertex takes the ring with it) and Shift+Delete the whole polygon.
 * The Polygon tool draws a new one of the current class: a click per vertex, Enter, a double click or a click on the
 * first vertex closes it, Backspace takes the last vertex back, Esc lets it go (polygon_draw.js). The Hole tool draws
 * the same way and cuts the ring out of the selected polygon, or of the top one it lies in (#1663, polygon_holes.js);
 * the vertices of a hole are handles like the others, and a hole moves and is copied with its polygon. Like the other
 * editors (shape_editor.js, point_editor.js) it keeps no copy of the labels beyond the image shown: every finished
 * change goes to `onChange` with the whole new list of the image, and the page saves it with the revision. The
 * format is in polygon_geometry.js. In a semantic project each polygon is a region of its class (no copy of it). Below
 * 768 px the polygons are read only, with a notice. */
import { SMALL_QUERY } from '../../../shell/breakpoints.js';
import { el } from '../../../shell/dom.js';
import { t } from '../../../shell/i18n.js';
import { withClass } from './box_geometry.js';
import { createPolygonDrawer } from './polygon_draw.js';
import { edgeTargets, snapTargets } from './polygon_snap.js';
import { hasRings, insertVertex, moveRings, moveVertex, nudgeRings, withNewPolygon, withPolygonCopy } from './polygon_geometry.js';
import { allRings, cutPath, cutTarget, strayPoints, withAllRings, withHole, withVertexAdded, withVertexRemoved } from './polygon_holes.js';
import { drawHandles, paint, pointsOf, render, status } from './polygon_layer.js';
import { DRAG_SLOP } from './shape_drag.js';
import { change, flush, leaveLayer, NUDGE_WAIT } from './shape_editor.js';
import { listenWhileConnected } from './window_listeners.js';

/** How many polygon layers were made (it numbers the ids of their clip paths). */
let editors = 0;

/**
 * The state of a polygon layer, shared by its helpers (and by polygon_layer.js, which draws it).
 * @typedef {object} PolygonEditorState
 * @property {{element: HTMLElement, layer: (name: string) => HTMLElement|undefined}} canvas The canvas.
 * @property {string[]} classes The project's classes.
 * @property {() => Record<string, string>} colors The project's `class_colors` now.
 * @property {(labels: object[], key: string|null) => void} onChange Told each finished change.
 * @property {(place: number|null) => void} onSelect Told when the selected polygon changes.
 * @property {() => void} onCut Told when a hole was cut: the screen goes back to the polygon tool (New shape).
 * @property {(label: any, place: number) => {dim?: boolean}} look Whether a polygon is dimmed.
 * @property {() => string|null} currentClass The class a new polygon gets.
 * @property {boolean} semantic Whether the project is semantic.
 * @property {string} tool The tool: `select`, `polygon` or `hole`.
 * @property {boolean} snapEdges Whether a new vertex near no vertex snaps to the nearest edge (#4088).
 * @property {string} uid What makes the ids of this layer's clip paths unique on the page.
 * @property {*} drawer The drawer of new polygons (polygon_draw.js).
 * @property {any[]} labels The labels of the image shown.
 * @property {string|null} key The image they belong to.
 * @property {*} size The size of the image.
 * @property {number|null} selected The place of the selected label.
 * @property {Set<number>} joined The other polygons selected with Shift + click, to merge with it (#3337).
 * @property {{ring: number, index: number}|null} vertex The selected vertex.
 * @property {boolean} restoring Whether the focus is being put back after a redraw (it selects nothing then).
 * @property {boolean} editable Whether the polygons can be changed (not below 768 px).
 * @property {*} pending A change waiting to be told (the nudges are told together).
 * @property {*} drag The drag in progress.
 * @property {*} down Where a press started, before it becomes a drag.
 * @property {HTMLElement} notice The notice that the shapes are read only.
 * @property {HTMLElement} status The status line.
 */

/**
 * Selects a polygon and one of its vertices (or nothing).
 * @param {PolygonEditorState} s The state.
 * @param {number|null} place The place of the label, or null.
 * @param {{ring: number, index: number}|null} [vertex] The vertex.
 */
function select(s, place, vertex = null) {
  const next = place !== null && s.labels[place] && hasRings(s.labels[place]) ? place : null;
  const ring = next !== null && vertex ? allRings(s.labels[next])[vertex.ring] : null;
  const picked = vertex && ring && ring[vertex.index] ? { ring: vertex.ring, index: vertex.index } : null;
  const moved = next !== s.selected;
  if (!moved && picked?.ring === s.vertex?.ring && picked?.index === s.vertex?.index) return;
  if (moved) s.joined.clear();
  s.selected = next;
  s.vertex = picked;
  paint(s);
  drawHandles(s);
  status(s);
  if (moved) s.onSelect(next);
}

/**
 * Adds a polygon to the selection with Shift + click, or takes it out (#3337): the selected polygon stays the one the
 * keys act on, the others only wait to be merged with it.
 * @param {PolygonEditorState} s The state.
 * @param {number} place The polygon clicked.
 */
function join(s, place) {
  if (s.joined.has(place)) s.joined.delete(place);
  else s.joined.add(place);
  paint(s);
  status(s);
  s.onSelect(s.selected);
}

/**
 * Lets a drag go without handing anything over, and takes its listeners off the window.
 * @param {PolygonEditorState} s The state.
 */
function dropDrag(s) {
  for (const [type, fn] of s.drag?.listeners ?? []) window.removeEventListener(type, fn);
  s.drag = null;
}

/**
 * Shows the labels of an image. The same image while a nudge waits or a polygon is dragged keeps what is on screen;
 * the same image shown again (a save answered) keeps the polygon in progress and the polygons joined to merge (#4365).
 * @param {PolygonEditorState} s The state.
 * @param {object[]} labels The labels.
 * @param {{key?: string|null, size?: {width?: number, height?: number}|null, selected?: number|null}} [o] The image
 *   (`key`, given back with each change), its size in pixels, and the polygon to select (default: the same one on the
 *   same image, else none).
 */
function show(s, labels, o = {}) {
  const key = o.key ?? null;
  if ((s.pending !== null || s.drag) && key === s.key) return;
  flush(s);
  const same = key === s.key;
  if (!same) s.drawer.cancel();
  dropDrag(s);
  s.labels = labels;
  s.key = key;
  s.size = o.size ?? null;
  const wanted = o.selected !== undefined ? o.selected : same ? s.selected : null;
  const before = s.selected;
  const vertex = same && wanted === s.selected ? s.vertex : null;
  s.selected = wanted !== null && labels[wanted] && hasRings(/** @type {any} */ (labels[wanted])) ? wanted : null;
  s.vertex = s.selected !== null && vertex && allRings(/** @type {any} */ (labels[s.selected]))[vertex.ring]?.[vertex.index] ? vertex : null;
  for (const place of [...s.joined]) if (!same || s.selected !== before || !labels[place] || !hasRings(/** @type {any} */ (labels[place]))) s.joined.delete(place);
  render(s);
  if (s.selected !== before || !same) s.onSelect(s.selected);
}

/**
 * Hands over new labels and draws them, keeping a selection.
 * @param {PolygonEditorState} s The state.
 * @param {object[]} labels The new labels.
 */
function commit(s, labels) {
  change(s, labels);
  render(s);
}

/**
 * Moves the selected vertex, or the whole polygon when no vertex is selected, by whole image pixels; the change is
 * handed over after a pause.
 * @param {PolygonEditorState} s The state.
 * @param {number} px Pixels to the right.
 * @param {number} py Pixels down.
 * @returns {boolean} Whether something moved.
 */
function nudge(s, px, py) {
  if (!s.editable || s.selected === null) return false;
  const rings = allRings(s.labels[s.selected]);
  let next;
  if (s.vertex) {
    const p = rings[s.vertex.ring][s.vertex.index];
    next = moveVertex(rings, s.vertex.ring, s.vertex.index, p[0] + px / (s.size?.width || 1000), p[1] + py / (s.size?.height || 1000));
  } else next = nudgeRings(rings, px, py, s.size);
  s.labels = withAllRings(s.labels, s.selected, next);
  render(s);
  clearTimeout(s.pending);
  s.pending = setTimeout(() => change(s, s.labels), NUDGE_WAIT);
  return true;
}

/**
 * Takes the whole selected polygon away. A focus on it goes to the canvas, so it does not land on the polygon drawn
 * in its place, which would look selected while nothing is (#3162).
 * @param {PolygonEditorState} s The state.
 * @returns {boolean} Whether a polygon was taken away.
 */
function removePolygon(s) {
  if (!s.editable || s.selected === null) return false;
  const place = s.selected;
  leaveLayer(s);
  s.selected = null;
  s.vertex = null;
  commit(s, s.labels.filter((/** @type {any} */ _, /** @type {number} */ i) => i !== place));
  s.onSelect(null);
  return true;
}

/**
 * Takes the selected vertex away (the whole polygon when no vertex is selected, or when it was its last ring's last
 * vertex but two). The focus goes to the canvas, as after {@link removePolygon}.
 * @param {PolygonEditorState} s The state.
 * @returns {boolean} Whether something was taken away.
 */
function remove(s) {
  if (!s.editable || s.selected === null) return false;
  if (!s.vertex) return removePolygon(s);
  const place = s.selected;
  leaveLayer(s);
  const gone = withVertexRemoved(s.labels, place, s.vertex.ring, s.vertex.index);
  s.vertex = null;
  if (gone.length < s.labels.length) { s.selected = null; commit(s, gone); s.onSelect(null); } else commit(s, gone);
  return true;
}

/**
 * Adds a vertex in the middle of the edge after the selected vertex, and selects it.
 * @param {PolygonEditorState} s The state.
 * @returns {boolean} Whether a vertex was added.
 */
function insertAfter(s) {
  if (!s.editable || s.selected === null || !s.vertex) return false;
  const { ring, index } = s.vertex;
  commit(s, withVertexAdded(s.labels, s.selected, ring, index));
  select(s, s.selected, { ring, index: index + 1 });
  return true;
}

/**
 * Gives the selected polygon another class.
 * @param {PolygonEditorState} s The state.
 * @param {string} name The class.
 * @returns {boolean} Whether a polygon was there to change.
 */
function setClass(s, name) {
  if (!s.editable || s.selected === null) return false;
  if (s.labels[s.selected].label !== name) commit(s, withClass(s.labels, s.selected, name));
  return true;
}

/**
 * Copies the selected polygon a little apart and selects the copy (not in a semantic project: a region is one).
 * @param {PolygonEditorState} s The state.
 * @returns {boolean} Whether a polygon was copied.
 */
function duplicate(s) {
  if (!s.editable || s.semantic || s.selected === null) return false;
  flush(s);
  commit(s, withPolygonCopy(s.labels, s.selected, s.size));
  select(s, s.labels.length - 1);
  s.onSelect(s.selected);
  return true;
}

/**
 * Adds a drawn polygon, in the current class, and selects it; with the Hole tool the ring is cut out of a polygon
 * instead, that polygon is selected and the tool goes back to New shape, as in Continuous Learning.
 * @param {PolygonEditorState} s The state.
 * @param {number[][]} ring The outline.
 */
function addPolygon(s, ring) {
  if (s.tool === 'hole') {
    const place = cutTarget(s.labels, /** @type {any} */ (ring), s.selected);
    if (place === null || !s.editable) return;
    commit(s, withHole(s.labels, place, /** @type {any} */ (ring)));
    select(s, place);
    s.onCut();
    return;
  }
  const name = s.currentClass() ?? s.classes[0];
  if (name === undefined || !s.editable) return;
  commit(s, withNewPolygon(s.labels, name, /** @type {any} */ (ring)));
  select(s, s.labels.length - 1);
}

/**
 * Picks the tool in use (`select`, `polygon` or `hole`); another tool lets a polygon in progress go, the same one keeps
 * it (#4369).
 * @param {PolygonEditorState} s The state.
 * @param {string} id The tool.
 */
function setTool(s, id) {
  if (id !== s.tool) s.drawer.cancel();
  s.tool = id;
  s.canvas.element.classList.toggle('is-drawing-polygon', id === 'polygon' || id === 'hole');
  status(s);
}

/**
 * Turns the editing on or off (off: the polygons are only drawn, the notice says why).
 * @param {PolygonEditorState} s The state.
 * @param {boolean} on Whether the polygons can be edited.
 */
function setEditable(s, on) {
  flush(s);
  s.editable = on;
  s.notice.hidden = on;
  if (!on) { select(s, null); s.drawer.cancel(); }
  render(s);
}

/**
 * Paints a drag in progress: the outline and the handles follow, nothing is drawn again.
 * @param {PolygonEditorState} s The state.
 * @param {number} place The place of the label.
 * @param {number[][][]} rings Where its rings are now.
 */
function paintLive(s, place, rings) {
  const layer = s.canvas.layer('labels');
  for (const node of layer?.querySelectorAll(`.shape-poly[data-place="${place}"], .shape-hole[data-place="${place}"]`) || []) {
    const ring = rings[Number(node.getAttribute('data-ring'))];
    if (ring) node.setAttribute('points', pointsOf(ring));
  }
  const outer = (s.labels[place]?.polygons ?? []).length;
  layer?.querySelector(`clipPath[data-place="${place}"] path`)?.setAttribute('d', cutPath(rings.slice(outer)));
  drawHandles(s, rings);
}

/**
 * Where the pointer of a drag is now: the vertex or the polygon follows.
 * @param {PolygonEditorState} s The state.
 * @param {PointerEvent} event The pointermove.
 */
function onMove(s, event) {
  const d = s.drag;
  if (!d || d.pointer !== event.pointerId) return;
  const px = event.clientX - d.x;
  const py = event.clientY - d.y;
  d.moved = d.moved || Math.hypot(px, py) > DRAG_SLOP;
  if (!d.moved) return;
  const [dx, dy] = [px / d.width, py / d.height];
  if (d.kind === 'vertex') { const p = d.from[d.ring][d.index]; d.now = moveVertex(d.from, d.ring, d.index, p[0] + dx, p[1] + dy); } else d.now = moveRings(d.from, dx, dy);
  paintLive(s, d.place, d.now);
}

/**
 * The end of a drag: a moved polygon or vertex (or an added one) is handed over as one change; a canceled drag puts
 * everything back.
 * @param {PolygonEditorState} s The state.
 * @param {PointerEvent} event The pointerup or pointercancel.
 * @param {boolean} keep Whether the drag ended normally.
 */
function onUp(s, event, keep) {
  const d = s.drag;
  if (!d || d.pointer !== event.pointerId) return;
  dropDrag(s);
  if (keep && (d.moved || d.inserted)) commit(s, withAllRings(s.labels, d.place, d.now));
  else if (d.moved || d.inserted) { if (d.inserted) s.vertex = null; render(s); }
}

/**
 * A pointerdown on a polygon, a vertex or an edge dot: selects it and starts a drag (the canvas below does not pan).
 * An edge dot adds a vertex there first, and the drag takes that vertex along.
 * @param {PolygonEditorState} s The state.
 * @param {PointerEvent} event The pointerdown.
 */
function onDown(s, event) {
  const target = /** @type {HTMLElement} */ (event.target);
  const handle = target.closest?.('.shape-vertex, .shape-midpoint');
  const poly = target.closest?.('.shape-poly');
  const frame = s.canvas.layer('labels')?.getBoundingClientRect();
  if (!s.editable || event.button !== 0 || (!handle && !poly) || !frame || !(frame.width > 0 && frame.height > 0)) return;
  event.stopPropagation();
  const place = handle ? s.selected : Number(poly?.getAttribute('data-place'));
  if (place === null || !s.labels[place]) return;
  if (!handle && event.shiftKey && !s.semantic && s.selected !== null && place !== s.selected) { join(s, place); event.preventDefault(); return; }   // the focus stays on the selected one
  const ring = handle ? Number(/** @type {HTMLElement} */ (handle).dataset.ring) : null;
  let index = handle ? Number(/** @type {HTMLElement} */ (handle).dataset.index) : null;
  let rings = allRings(s.labels[place]);
  const inserted = Boolean(handle?.classList.contains('shape-midpoint'));
  if (inserted && ring !== null && index !== null) {  // the new vertex is on the screen only until the drag ends
    rings = insertVertex(rings, ring, index);
    index += 1;
    s.vertex = { ring, index };
    paintLive(s, place, rings);
  } else select(s, place, handle && ring !== null && index !== null ? { ring, index } : null);
  const d = { kind: handle ? 'vertex' : 'polygon', place, ring, index, pointer: event.pointerId, x: event.clientX, y: event.clientY, width: frame.width, height: frame.height, from: rings, now: rings, moved: false, inserted, listeners: /** @type {Array<[string, any]>} */ ([]) };
  for (const [type, keep] of /** @type {Array<[string, boolean|null]>} */ ([['pointermove', null], ['pointerup', true], ['pointercancel', false]])) {
    const fn = (/** @type {PointerEvent} */ e) => (keep === null ? onMove(s, e) : onUp(s, e, keep));
    d.listeners.push([type, fn]);
    window.addEventListener(type, fn);
  }
  s.drag = d;
}

/**
 * The keys of a polygon in progress (Enter closes it, or Shift + Enter while drawing from the keyboard, Backspace takes the last vertex back, Esc lets it go), before
 * anything else takes them.
 * @param {PolygonEditorState} s The state.
 * @param {KeyboardEvent} event The keydown.
 */
function onKey(s, event) {
  const target = /** @type {HTMLElement|null} */ (event.target);
  if (!s.drawer.active() || target?.closest?.('input, textarea, select, [contenteditable="true"]')) return;
  if (event.key === 'Enter' && !event.shiftKey && s.canvas.element.classList.contains('is-key-drawing')) return;   // drawing from the keyboard: Enter adds a vertex (#2059)
  const did = { Escape: () => s.drawer.cancel(), Enter: () => s.drawer.finish(), Backspace: () => s.drawer.back(), Delete: () => s.drawer.back() }[/** @type {'Escape'} */ (event.key)]?.();
  if (did === undefined) return;
  event.stopImmediatePropagation();
  event.preventDefault();
  status(s);
}

/**
 * Listens to the pointer, the keys and the focus on the canvas.
 * @param {PolygonEditorState} s The state.
 */
function listen(s) {
  const { element } = s.canvas;
  for (const name of ['labels', 'handles']) s.canvas.layer(name)?.addEventListener('pointerdown', (/** @type {PointerEvent} */ event) => onDown(s, event));
  const drawing = () => s.editable && (s.tool === 'polygon' || s.tool === 'hole');
  element.addEventListener('pointerdown', (/** @type {PointerEvent} */ event) => {  // before the canvas pans and before a polygon below is grabbed
    if (drawing() && s.drawer.down(event)) { event.stopPropagation(); event.preventDefault(); status(s); }
  }, true);
  element.addEventListener('pointermove', (/** @type {PointerEvent} */ event) => { if (drawing()) s.drawer.move(event); });
  element.addEventListener('dblclick', (/** @type {Event} */ event) => { if (drawing() && s.drawer.finish()) { event.preventDefault(); status(s); } });
  listenWhileConnected(element, [['keydown', (/** @type {KeyboardEvent} */ event) => onKey(s, event), true]]);   // the canvas leaving the page: the editor goes with it
  element.addEventListener('pointerdown', (/** @type {PointerEvent} */ event) => { s.down = { x: event.clientX, y: event.clientY }; }, true);
  element.addEventListener('click', (/** @type {MouseEvent} */ event) => {
    const far = s.down && Math.hypot(event.clientX - s.down.x, event.clientY - s.down.y) > 4;
    if (!far && !drawing() && !(/** @type {HTMLElement} */ (event.target)).closest?.('.shape-poly, .shape-vertex, .shape-midpoint')) select(s, null);
  });
  element.addEventListener('focusin', (/** @type {FocusEvent} */ event) => {
    if (s.restoring) return;
    const node = /** @type {HTMLElement|SVGElement} */ (event.target);
    if (node.classList?.contains('shape-vertex')) select(s, s.selected, { ring: Number(/** @type {HTMLElement} */ (node).dataset.ring), index: Number(/** @type {HTMLElement} */ (node).dataset.index) });
    else if (node.classList?.contains('shape-poly')) select(s, Number(node.getAttribute('data-place')));
  });
  const narrow = typeof window !== 'undefined' ? window.matchMedia?.(SMALL_QUERY) : null;
  if (narrow) {
    s.editable = !narrow.matches;
    narrow.addEventListener?.('change', () => setEditable(s, !narrow.matches));
  }
}

/**
 * Makes the polygon layer of a canvas. It answers to the same calls as the box and keypoint editors, so the page
 * wires any of them the same way.
 * @param {object} o What it draws on and what it tells.
 * @param {{element: HTMLElement, layer: (name: string) => HTMLElement|undefined}} o.canvas The canvas.
 * @param {string[]} o.classes The project's classes (their order gives the colors of those without one of their own).
 * @param {() => Record<string, string>} [o.colors] The project's `class_colors` now (the color each class was given).
 * @param {(labels: object[], key: string|null) => void} o.onChange Told each finished change, with the new labels and
 *   the image they belong to.
 * @param {(place: number|null) => void} [o.onSelect] Told when the selected polygon changes.
 * @param {() => void} [o.onCut] Told when a hole was cut (default: the layer itself goes back to the polygon tool).
 * @param {(label: any, place: number) => {dim?: boolean}} [o.look] Whether a polygon is dimmed (a review under the threshold).
 * @param {() => string|null} [o.currentClass] The class a new polygon gets (default: the first class).
 * @param {boolean} [o.semantic] Whether the project is semantic (a region of a class: no copy of a polygon).
 * @returns {{
 *   notice: HTMLElement, status: HTMLElement, show: (labels: object[], o?: object) => void, select: (place: number|null) => void,
 *   selected: () => number|null, selectedVertex: () => {ring: number, index: number}|null, nudge: (px: number, py: number) => boolean,
 *   remove: () => boolean, removePose: () => boolean, insertVertex: () => boolean, setClass: (name: string) => boolean,
 *   setEditable: (on: boolean) => void, editable: () => boolean, setZoom: (zoom: number) => void, flush: () => void,
 *   selection: () => number[], labels: () => object[], setTool: (id: string) => void, tool: () => string, setSnapEdges: (on: boolean) => void, duplicate: () => boolean, cancel: () => boolean, replace: (labels: object[]) => boolean,
 *   add: (labels: object[]) => void,
 * }} The editor: `notice` and `status` (to place over the canvas) and its commands; those that act on the selection
 *   say whether they did anything; `add` hands over labels made elsewhere (Segment by click) as one change and selects the
 *   last one.
 */
export function createPolygonEditor({ canvas, classes, colors = () => ({}), onChange, onSelect = () => {}, onCut = null, look = () => ({}), currentClass = () => null, semantic = false }) {
  /** @type {PolygonEditorState} */
  const s = {
    canvas, classes, colors, onChange, onSelect, onCut: () => (onCut ? onCut() : setTool(s, 'polygon')), look, currentClass, semantic, tool: 'select', snapEdges: false, uid: `poly${editors += 1}`, drawer: /** @type {any} */ (null), labels: /** @type {any[]} */ ([]), key: /** @type {string|null} */ (null), size: /** @type {any} */ (null),
    selected: /** @type {number|null} */ (null), joined: new Set(), vertex: /** @type {{ring: number, index: number}|null} */ (null), restoring: false, editable: true, pending: /** @type {any} */ (null), drag: /** @type {any} */ (null), down: null,
    notice: el('p', { class: 'shape-notice', role: 'status', hidden: true }, t('shapes.read_only')),
    status: el('p', { class: 'shape-status', role: 'status', 'aria-live': 'polite', hidden: true }),
  };
  const fits = (/** @type {number[][]} */ ring) => s.tool !== 'hole' || cutTarget(s.labels, /** @type {any} */ (ring), s.selected) !== null;
  s.drawer = createPolygonDrawer({ canvas, size: () => s.size, done: (ring) => addPolygon(s, ring), onChange: () => status(s), snapTo: () => snapTargets(s.labels), edgesTo: () => (s.snapEdges ? edgeTargets(s.labels) : []), fits, strays: (ring) => strayPoints(s.labels, ring) });
  listen(s);
  s.notice.hidden = s.editable;
  return {
    notice: s.notice,
    status: s.status,
    show: (labels, o) => show(s, labels, o),
    select: (place) => select(s, place),
    selected: () => s.selected,
    selection: () => (s.selected === null ? [] : [s.selected, ...s.joined]),
    selectedVertex: () => s.vertex,
    nudge: (px, py) => nudge(s, px, py),
    remove: () => remove(s),
    removePose: () => removePolygon(s),
    insertVertex: () => insertAfter(s),
    setClass: (name) => setClass(s, name),
    setEditable: (on) => setEditable(s, on),
    editable: () => s.editable,
    setZoom: () => {},   // the points keep their size on screen at any zoom (#3562)
    flush: () => flush(s),
    labels: () => s.labels,
    replace: (labels) => { if (!s.editable) return false; flush(s); change(s, labels); render(s); return true; },
    setTool: (id) => setTool(s, id),
    tool: () => s.tool,
    setSnapEdges: (on) => { s.snapEdges = on; },
    duplicate: () => duplicate(s),
    cancel: () => s.drawer.cancel(),
    add: (labels) => { flush(s); commit(s, labels); select(s, labels.length - 1); },
  };
}
