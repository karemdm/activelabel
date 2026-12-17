// @ts-check
/* How the polygon layer of the annotator looks (polygon_editor.js holds what it does): the polygons of the image in
 * the colour of their class (a prediction dashed, dimmed under the review threshold), the handles of the selected one
 * (its vertices and a dot on each edge) and the status line. */
import { el, fill } from '../../../shell/dom.js';
import { t } from '../../../shell/i18n.js';
import { classColour } from '../../common/class_colors.js';
import { edgeMiddle, hasRings, isRing, paintOrder } from './polygon_geometry.js';

/** @typedef {import('./polygon_editor.js').PolygonEditorState} PolygonEditorState */

const SVG_NS = 'http://www.w3.org/2000/svg';
/** Above this many vertices a polygon shows no dots on its edges (they would be too many to use). */
export const MAX_MIDPOINTS = 150;

/** Whether a label is a model's guess (drawn dashed). */
const isPrediction = (/** @type {{score?: number|null, model?: string|null}} */ lb) => lb.score != null || lb.model != null;

/** The text of a polygon's points, in the units of the drawing (0..100). */
export const pointsOf = (/** @type {number[][]} */ ring) => ring.map((p) => `${p[0] * 100},${p[1] * 100}`).join(' ');

/**
 * Draws every polygon of the image and keeps the focus on the one that had it.
 * @param {PolygonEditorState} s The state.
 */
export function render(s) {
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
 * @param {PolygonEditorState} s The state.
 */
export function paint(s) {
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
 * @param {PolygonEditorState} s The state.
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
 * @param {PolygonEditorState} s The state.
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
 * @param {PolygonEditorState} s The state.
 */
export function status(s) {
  const label = s.selected === null ? null : s.labels[s.selected];
  let text = '';
  if (!s.editable) text = '';
  else if (s.tool === 'polygon') text = s.drawer.active() ? t('shapes.poly_drawing', { n: s.drawer.count() }) : t('shapes.poly_start', { label: s.currentClass() ?? s.classes[0] ?? '' });
  else if (label && s.vertex) text = t('shapes.poly_vertex', { n: s.vertex.index + 1, total: label.polygons[s.vertex.ring].length });
  s.status.textContent = text;
  s.status.hidden = !text;
}
