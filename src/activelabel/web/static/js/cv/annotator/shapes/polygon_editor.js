// @ts-check
/* The polygon layer of the annotator (#1426): the polygons of an image on the `labels` layer of the canvas
 * (cv/annotator/label_canvas.js), outlined in the colour of their class and lightly filled (a prediction dashed, dimmed under
 * the review threshold). The Select tool picks a polygon (a click, or Tab: each one is focusable) and shows its vertices
 * and, between them, a small dot on each edge; a drag on the polygon moves it, a drag on a vertex moves that vertex, a
 * press on an edge dot adds a vertex there (and drags it), the arrows nudge the selected vertex (the polygon when no
 * vertex is selected), I adds a vertex after the selected one, Delete takes the selected vertex away (the polygon
 * when no vertex is selected, and a triangle's last vertex takes the ring with it) and Shift+Delete the whole polygon.
 * The Polygon tool draws a new one of the current class: a click per vertex, Enter, a double click or a click on the
 * first vertex closes it, Backspace takes the last vertex back, Esc lets it go (polygon_draw.js). Like the other
 * editors (shape_editor.js, point_editor.js) it keeps no copy of the labels beyond the image shown: every finished
 * change goes to `onChange` with the whole new list of the image, and the page saves it with the revision. The
 * format is in polygon_geometry.js. In a semantic project each polygon is a region of its class (no copy of it). Below
 * 768 px the polygons are read only, with a notice. */
import { el, fill } from '../../../shell/dom.js';
import { t } from '../../../shell/i18n.js';
import { classColour } from '../../common/class_colors.js';
import { withClass } from './box_geometry.js';
import { createPolygonDrawer } from './polygon_draw.js';
import { edgeMiddle, hasRings, isRing, insertVertex, moveRings, moveVertex, nudgeRings, paintOrder, withInsertedVertex, withNewPolygon, withPolygonCopy, withRings, withoutVertex } from './polygon_geometry.js';
import { DRAG_SLOP } from './shape_drag.js';
import { change, flush, NARROW, NUDGE_WAIT } from './shape_editor.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
/** Above this many vertices a polygon shows no dots on its edges (they would be too many to use). */
export const MAX_MIDPOINTS = 150;

/** Whether a label is a model's guess (drawn dashed). */
const isPrediction = (/** @type {{score?: number|null, model?: string|null}} */ lb) => lb.score != null || lb.model != null;

/** The text of a polygon's points, in the units of the drawing (0..100). */
const pointsOf = (/** @type {number[][]} */ ring) => ring.map((p) => `${p[0] * 100},${p[1] * 100}`).join(' ');

/**
 * Draws every polygon of the image and keeps the focus on the one that had it.
 * @param {any} s The state.
 */
function render(s) {
  const layer = s.canvas.layer('labels');
  if (!layer) return;
  const focused = /** @type {HTMLElement|SVGElement|null} */ (s.canvas.element.querySelector(':focus'));
  const svg = document.createElementNS(SVG_NS, 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 100 100', preserveAspectRatio: 'none', class: 'shape-polys', 'aria-hidden': 'false' })) svg.setAttribute(k, v);
  for (const place of paintOrder(s.labels)) {
    const lb = s.labels[place];
    const { dim = false } = s.look(lb, place);
    const { color } = classColour({ classes: s.classes, class_colors: s.colors() }, lb.label, true);
    lb.polygons.forEach((ring, index) => {
      if (!isRing(ring)) return;
      const attrs = { class: `shape-poly${isPrediction(lb) ? ' is-prediction' : ''}${dim ? ' is-dim' : ''}`, style: `--c:${color}`, points: pointsOf(ring), 'data-place': String(place), 'data-ring': String(index) };
      if (s.editable) Object.assign(attrs, { tabindex: '0', role: 'button', 'aria-label': t(s.semantic ? 'shapes.region' : 'shapes.polygon', { label: lb.label, n: place + 1 }) });
      const node = document.createElementNS(SVG_NS, 'polygon');
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
      svg.append(node);
    });
  }
  fill(layer, svg);
  paint(s);
  drawHandles(s);
  status(s);
  if (focused?.classList?.contains('shape-vertex') || focused?.classList?.contains('shape-poly')) {  // what was drawn again keeps the focus, without that choosing it
    s.restoring = true;
    const find = focused.classList.contains('shape-vertex') ? `.shape-vertex[data-ring="${focused.getAttribute('data-ring')}"][data-index="${focused.getAttribute('data-index')}"]` : `.shape-poly[data-place="${focused.getAttribute('data-place')}"][data-ring="${focused.getAttribute('data-ring')}"]`;
    /** @type {HTMLElement|null} */ (s.canvas.element.querySelector(find))?.focus({ preventScroll: true });
    s.restoring = false;
  }
}

/**
 * Marks the selected polygon (without drawing again, so the focus and a drag in progress stay).
 * @param {any} s The state.
 */
function paint(s) {
  for (const node of s.canvas.layer('labels')?.querySelectorAll('.shape-poly') || []) {
    const mine = Number(node.getAttribute('data-place')) === s.selected;
    node.classList.toggle('is-selected', mine);
    if (s.editable) node.setAttribute('aria-pressed', String(mine));
  }
}

/**
 * The handles of a set of rings: their vertices, then (while they are not too many) a dot in the middle of each edge.
 * @param {number[][][]} rings The rings.
 * @returns {Array<{kind: 'vertex'|'midpoint', ring: number, index: number, x: number, y: number}>} The handles.
 */
function handlesOf(rings) {
  const vertices = rings.flatMap((ring, r) => (isRing(ring) ? ring.map((p, index) => ({ kind: /** @type {'vertex'} */ ('vertex'), ring: r, index, x: p[0], y: p[1] })) : []));
  if (vertices.length > MAX_MIDPOINTS) return vertices;
  const middles = rings.flatMap((ring, r) => (isRing(ring) ? ring.map((_, index) => { const m = edgeMiddle(/** @type {any} */ (ring), index); return { kind: /** @type {'midpoint'} */ ('midpoint'), ring: r, index, x: m[0], y: m[1] }; }) : []));
  return [...vertices, ...middles];
}

/**
 * Draws the handles of the selected polygon (none when nothing is selected or the shapes are read only).
 * @param {any} s The state.
 * @param {number[][][]|null} [rings] The rings to draw them for (default: the selected label's).
 */
export function drawHandles(s, rings = null) {
  const layer = s.canvas.layer('handles');
  if (!layer) return;
  const lb = s.selected === null ? null : s.labels[s.selected];
  const around = rings || (lb && hasRings(lb) ? lb.polygons : null);
  if (!s.editable || !around) { fill(layer); return; }
  const list = handlesOf(around);
  const drawn = /** @type {HTMLElement[]} */ ([...layer.children]);
  const same = drawn.length === list.length && drawn.every((node, i) => node.dataset.kind === list[i].kind && Number(node.dataset.ring) === list[i].ring && Number(node.dataset.index) === list[i].index);
  if (same) {  // moved in place: the handle being dragged stays
    drawn.forEach((node, i) => Object.assign(node.style, { left: `${list[i].x * 100}%`, top: `${list[i].y * 100}%` }));
    markVertex(s);
    return;
  }
  fill(layer, ...list.map((h) => {
    const props = { class: `shape-${h.kind}`, 'data-kind': h.kind, 'data-ring': String(h.ring), 'data-index': String(h.index), style: `left:${h.x * 100}%;top:${h.y * 100}%` };
    if (h.kind === 'vertex') Object.assign(props, { tabindex: '0', role: 'button', 'aria-label': t('shapes.vertex', { n: h.index + 1 }) });
    else Object.assign(props, { 'aria-hidden': 'true' });
    return el('div', props);
  }));
  markVertex(s);
}

/**
 * Marks the selected vertex among the handles.
 * @param {any} s The state.
 */
function markVertex(s) {
  for (const node of /** @type {NodeListOf<HTMLElement>} */ (s.canvas.layer('handles')?.querySelectorAll('.shape-vertex') || [])) {
    const on = s.vertex !== null && Number(node.dataset.ring) === s.vertex.ring && Number(node.dataset.index) === s.vertex.index;
    node.classList.toggle('is-selected', on);
    node.setAttribute('aria-pressed', String(on));
  }
}

/**
 * Writes the status line: what the Polygon tool does next, or the vertex selected.
 * @param {any} s The state.
 */
function status(s) {
  const label = s.selected === null ? null : s.labels[s.selected];
  let text = '';
  if (!s.editable) text = '';
  else if (s.tool === 'polygon') text = s.drawer.active() ? t('shapes.poly_drawing', { n: s.drawer.count() }) : t('shapes.poly_start', { label: s.currentClass() ?? s.classes[0] ?? '' });
  else if (label && s.vertex) text = t('shapes.poly_vertex', { n: s.vertex.index + 1, total: label.polygons[s.vertex.ring].length });
  s.status.textContent = text;
  s.status.hidden = !text;
}

/**
 * Selects a polygon and one of its vertices (or nothing).
 * @param {any} s The state.
 * @param {number|null} place The place of the label, or null.
 * @param {{ring: number, index: number}|null} [vertex] The vertex.
 */
function select(s, place, vertex = null) {
  const next = place !== null && s.labels[place] && hasRings(s.labels[place]) ? place : null;
  const ring = next !== null && vertex ? s.labels[next].polygons[vertex.ring] : null;
  const picked = vertex && ring && ring[vertex.index] ? { ring: vertex.ring, index: vertex.index } : null;
  const moved = next !== s.selected;
  if (!moved && picked?.ring === s.vertex?.ring && picked?.index === s.vertex?.index) return;
  s.selected = next;
  s.vertex = picked;
  paint(s);
  drawHandles(s);
  status(s);
  if (moved) s.onSelect(next);
}

/**
 * Shows the labels of an image. The same image while a nudge waits or a polygon is dragged keeps what is on screen.
 * @param {any} s The state.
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
  s.drawer.cancel();
  s.labels = labels;
  s.key = key;
  s.size = o.size ?? null;
  s.drag = null;
  const wanted = o.selected !== undefined ? o.selected : same ? s.selected : null;
  const before = s.selected;
  const vertex = same && wanted === s.selected ? s.vertex : null;
  s.selected = wanted !== null && labels[wanted] && hasRings(/** @type {any} */ (labels[wanted])) ? wanted : null;
  s.vertex = s.selected !== null && vertex && /** @type {any} */ (labels[s.selected]).polygons[vertex.ring]?.[vertex.index] ? vertex : null;
  render(s);
  if (s.selected !== before || !same) s.onSelect(s.selected);
}

/**
 * Hands over new labels and draws them, keeping a selection.
 * @param {any} s The state.
 * @param {object[]} labels The new labels.
 */
function commit(s, labels) {
  change(s, labels);
  render(s);
}

/**
 * Moves the selected vertex, or the whole polygon when no vertex is selected, by whole image pixels; the change is
 * handed over after a pause.
 * @param {any} s The state.
 * @param {number} px Pixels to the right.
 * @param {number} py Pixels down.
 * @returns {boolean} Whether something moved.
 */
function nudge(s, px, py) {
  if (!s.editable || s.selected === null) return false;
  const rings = s.labels[s.selected].polygons;
  let next;
  if (s.vertex) {
    const p = rings[s.vertex.ring][s.vertex.index];
    next = moveVertex(rings, s.vertex.ring, s.vertex.index, p[0] + px / (s.size?.width || 1000), p[1] + py / (s.size?.height || 1000));
  } else next = nudgeRings(rings, px, py, s.size);
  s.labels = withRings(s.labels, s.selected, next);
  render(s);
  clearTimeout(s.pending);
  s.pending = setTimeout(() => change(s, s.labels), NUDGE_WAIT);
  return true;
}

/**
 * Takes the whole selected polygon away.
 * @param {any} s The state.
 * @returns {boolean} Whether a polygon was taken away.
 */
function removePolygon(s) {
  if (!s.editable || s.selected === null) return false;
  const place = s.selected;
  s.selected = null;
  s.vertex = null;
  commit(s, s.labels.filter((/** @type {any} */ _, /** @type {number} */ i) => i !== place));
  s.onSelect(null);
  return true;
}

/**
 * Takes the selected vertex away (the whole polygon when no vertex is selected, or when it was its last ring's last
 * vertex but two).
 * @param {any} s The state.
 * @returns {boolean} Whether something was taken away.
 */
function remove(s) {
  if (!s.editable || s.selected === null) return false;
  if (!s.vertex) return removePolygon(s);
  const place = s.selected;
  const gone = withoutVertex(s.labels, place, s.vertex.ring, s.vertex.index);
  s.vertex = null;
  if (gone.length < s.labels.length) { s.selected = null; commit(s, gone); s.onSelect(null); } else commit(s, gone);
  return true;
}

/**
 * Adds a vertex in the middle of the edge after the selected vertex, and selects it.
 * @param {any} s The state.
 * @returns {boolean} Whether a vertex was added.
 */
function insertAfter(s) {
  if (!s.editable || s.selected === null || !s.vertex) return false;
  const { ring, index } = s.vertex;
  commit(s, withInsertedVertex(s.labels, s.selected, ring, index));
  select(s, s.selected, { ring, index: index + 1 });
  return true;
}

/**
 * Gives the selected polygon another class.
 * @param {any} s The state.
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
 * @param {any} s The state.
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
 * Adds a drawn polygon, in the current class, and selects it.
 * @param {any} s The state.
 * @param {number[][]} ring The outline.
 */
function addPolygon(s, ring) {
  const name = s.currentClass() ?? s.classes[0];
  if (name === undefined || !s.editable) return;
  commit(s, withNewPolygon(s.labels, name, /** @type {any} */ (ring)));
  select(s, s.labels.length - 1);
}

/**
 * Picks the tool in use (`select` or `polygon`); a polygon in progress is let go.
 * @param {any} s The state.
 * @param {string} id The tool.
 */
function setTool(s, id) {
  s.drawer.cancel();
  s.tool = id;
  s.canvas.element.classList.toggle('is-drawing-polygon', id === 'polygon');
  status(s);
}

/**
 * Turns the editing on or off (off: the polygons are only drawn, the notice says why).
 * @param {any} s The state.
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
 * @param {any} s The state.
 * @param {number} place The place of the label.
 * @param {number[][][]} rings Where its rings are now.
 */
function paintLive(s, place, rings) {
  for (const node of s.canvas.layer('labels')?.querySelectorAll(`.shape-poly[data-place="${place}"]`) || []) {
    const ring = rings[Number(node.getAttribute('data-ring'))];
    if (ring) node.setAttribute('points', pointsOf(ring));
  }
  drawHandles(s, rings);
}

/**
 * Where the pointer of a drag is now: the vertex or the polygon follows.
 * @param {any} s The state.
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
 * The end of a drag: a moved polygon or vertex (or an added one) is handed over as one change; a cancelled drag puts
 * everything back.
 * @param {any} s The state.
 * @param {PointerEvent} event The pointerup or pointercancel.
 * @param {boolean} keep Whether the drag ended normally.
 */
function onUp(s, event, keep) {
  const d = s.drag;
  if (!d || d.pointer !== event.pointerId) return;
  s.drag = null;
  for (const [type, fn] of d.listeners) window.removeEventListener(type, fn);
  if (keep && (d.moved || d.inserted)) commit(s, withRings(s.labels, d.place, d.now));
  else if (d.moved || d.inserted) { if (d.inserted) s.vertex = null; render(s); }
}

/**
 * A pointerdown on a polygon, a vertex or an edge dot: selects it and starts a drag (the canvas below does not pan).
 * An edge dot adds a vertex there first, and the drag takes that vertex along.
 * @param {any} s The state.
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
  const ring = handle ? Number(/** @type {HTMLElement} */ (handle).dataset.ring) : null;
  let index = handle ? Number(/** @type {HTMLElement} */ (handle).dataset.index) : null;
  let rings = s.labels[place].polygons;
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
 * The keys of a polygon in progress (Enter closes it, Backspace takes the last vertex back, Esc lets it go), before
 * anything else takes them.
 * @param {any} s The state.
 * @param {KeyboardEvent} event The keydown.
 */
function onKey(s, event) {
  const target = /** @type {HTMLElement|null} */ (event.target);
  if (!s.drawer.active() || target?.closest?.('input, textarea, select, [contenteditable="true"]')) return;
  const did = { Escape: () => s.drawer.cancel(), Enter: () => s.drawer.finish(), Backspace: () => s.drawer.back(), Delete: () => s.drawer.back() }[/** @type {'Escape'} */ (event.key)]?.();
  if (did === undefined) return;
  event.stopImmediatePropagation();
  event.preventDefault();
  status(s);
}

/**
 * Listens to the pointer, the keys and the focus on the canvas.
 * @param {any} s The state.
 */
function listen(s) {
  const { element } = s.canvas;
  for (const name of ['labels', 'handles']) s.canvas.layer(name)?.addEventListener('pointerdown', (/** @type {PointerEvent} */ event) => onDown(s, event));
  const drawing = () => s.editable && s.tool === 'polygon';
  element.addEventListener('pointerdown', (/** @type {PointerEvent} */ event) => {  // before the canvas pans and before a polygon below is grabbed
    if (drawing() && s.drawer.down(event)) { event.stopPropagation(); event.preventDefault(); status(s); }
  }, true);
  element.addEventListener('pointermove', (/** @type {PointerEvent} */ event) => { if (drawing()) s.drawer.move(event); });
  element.addEventListener('dblclick', (/** @type {Event} */ event) => { if (drawing() && s.drawer.finish()) { event.preventDefault(); status(s); } });
  window.addEventListener('keydown', (event) => onKey(s, event), true);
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
  const narrow = typeof window !== 'undefined' ? window.matchMedia?.(NARROW) : null;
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
 * @param {string[]} o.classes The project's classes (their order gives the colours of those without one of their own).
 * @param {() => Record<string, string>} [o.colors] The project's `class_colors` now (the colour each class was given).
 * @param {(labels: object[], key: string|null) => void} o.onChange Told each finished change, with the new labels and
 *   the image they belong to.
 * @param {(place: number|null) => void} [o.onSelect] Told when the selected polygon changes.
 * @param {(label: any, place: number) => {dim?: boolean}} [o.look] Whether a polygon is dimmed (a review under the threshold).
 * @param {() => string|null} [o.currentClass] The class a new polygon gets (default: the first class).
 * @param {boolean} [o.semantic] Whether the project is semantic (a region of a class: no copy of a polygon).
 * @returns {{
 *   notice: HTMLElement, status: HTMLElement, show: (labels: object[], o?: object) => void, select: (place: number|null) => void,
 *   selected: () => number|null, selectedVertex: () => {ring: number, index: number}|null, nudge: (px: number, py: number) => boolean,
 *   remove: () => boolean, removePose: () => boolean, insertVertex: () => boolean, setClass: (name: string) => boolean,
 *   setEditable: (on: boolean) => void, editable: () => boolean, setZoom: (zoom: number) => void, flush: () => void,
 *   labels: () => object[], setTool: (id: string) => void, tool: () => string, duplicate: () => boolean, cancel: () => boolean,
 * }} The editor: `notice` and `status` (to place over the canvas) and its commands; those that act on the selection
 *   say whether they did anything.
 */
export function createPolygonEditor({ canvas, classes, colors = () => ({}), onChange, onSelect = () => {}, look = () => ({}), currentClass = () => null, semantic = false }) {
  const s = {
    canvas, classes, colors, onChange, onSelect, look, currentClass, semantic, tool: 'select', drawer: /** @type {any} */ (null), labels: /** @type {any[]} */ ([]), key: /** @type {string|null} */ (null), size: /** @type {any} */ (null),
    selected: /** @type {number|null} */ (null), vertex: /** @type {{ring: number, index: number}|null} */ (null), restoring: false, editable: true, pending: /** @type {any} */ (null), drag: /** @type {any} */ (null), down: null,
    notice: el('p', { class: 'shape-notice', role: 'status', hidden: true }, t('shapes.read_only')),
    status: el('p', { class: 'shape-status', role: 'status', 'aria-live': 'polite', hidden: true }),
  };
  s.drawer = createPolygonDrawer({ canvas, size: () => s.size, done: (ring) => addPolygon(s, ring), onChange: () => status(s) });
  listen(s);
  s.notice.hidden = s.editable;
  return {
    notice: s.notice,
    status: s.status,
    show: (labels, o) => show(s, labels, o),
    select: (place) => select(s, place),
    selected: () => s.selected,
    selectedVertex: () => s.vertex,
    nudge: (px, py) => nudge(s, px, py),
    remove: () => remove(s),
    removePose: () => removePolygon(s),
    insertVertex: () => insertAfter(s),
    setClass: (name) => setClass(s, name),
    setEditable: (on) => setEditable(s, on),
    editable: () => s.editable,
    setZoom: (zoom) => { canvas.element.style.setProperty('--shape-zoom', String(zoom || 1)); },
    flush: () => flush(s),
    labels: () => s.labels,
    setTool: (id) => setTool(s, id),
    tool: () => s.tool,
    duplicate: () => duplicate(s),
    cancel: () => s.drawer.cancel(),
  };
}
