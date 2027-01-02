// @ts-check
/* How the polygon layer of the annotator looks (polygon_editor.js holds what it does): the polygons of the image in
 * the color of their class (a prediction dashed, dimmed under the review threshold), their holes cut out of them and
 * outlined (#1663; an island in a hole keeps only the holes inside it, #4488, #4513), the handles of the selected one (its vertices and a dot on each edge, holes included) and the
 * status line. */
import { el, fill, setAttrs, SVG_NS } from '../../../shell/dom.js';
import { t, tn } from '../../../shell/i18n.js';
import { classColour } from '../../common/class_colors.js';
import { isPrediction } from '../../common/labels.js';
import { edgeMiddle, hasRings, isRing, paintOrder } from './polygon_geometry.js';
import { allRings, cutPath, cuttingHoles } from './polygon_holes.js';

/** @typedef {import('./polygon_editor.js').PolygonEditorState} PolygonEditorState */

/** Above this many vertices a polygon shows no dots on its edges (they would be too many to use). */
export const MAX_MIDPOINTS = 150;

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
    const all = (lb.holes ?? []).filter(isRing);
    const clip = all.length ? holesOf(svg, `${s.uid}-cut-${place}`, place, all) : null;
    lb.polygons.forEach((ring, index) => {
      if (!isRing(ring)) return;
      const cut = cuttingHoles(lb, ring);
      let own = clip;
      if (cut.length < all.length) own = cut.length ? holesOf(svg, `${s.uid}-cut-${place}-${index}`, place, cut) : null;   // an island keeps the holes inside it
      const attrs = { class: `shape-poly${isPrediction(lb) ? ' is-prediction' : ''}${dim ? ' is-dim' : ''}`, style: `--c:${color}`, points: pointsOf(ring), 'data-place': String(place), 'data-ring': String(index), ...(own ? { 'clip-path': own } : {}) };
      if (s.editable) Object.assign(attrs, { tabindex: '0', role: 'button', 'aria-label': t(s.semantic ? 'shapes.region' : 'shapes.polygon', { label: lb.label, n: place + 1 }) });
      const node = document.createElementNS(SVG_NS, 'polygon');
      setAttrs(node, attrs);
      svg.append(node);
    });
    allRings(lb).forEach((ring, index) => {
      if (index < lb.polygons.length || !isRing(ring)) return;
      const node = document.createElementNS(SVG_NS, 'polygon');
      setAttrs(node, { class: `shape-hole${dim ? ' is-dim' : ''}`, style: `--c:${color}`, points: pointsOf(ring), 'data-place': String(place), 'data-ring': String(index), 'aria-hidden': 'true' });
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
 * Adds a clip path that cuts holes of a label out of the fill and outline of its rings (the label's own, or the ones
 * an island in a hole keeps, #4488, #4513).
 * @param {SVGElement} svg The drawing.
 * @param {string} id The id of the clip path.
 * @param {number} place The place of the label.
 * @param {number[][][]} holes The holes to cut out.
 * @returns {string} The `clip-path` of the rings.
 */
function holesOf(svg, id, place, holes) {
  const clip = document.createElementNS(SVG_NS, 'clipPath');
  setAttrs(clip, { id, clipPathUnits: 'userSpaceOnUse', 'data-place': String(place) });
  const path = document.createElementNS(SVG_NS, 'path');
  setAttrs(path, { d: cutPath(holes), 'clip-rule': 'evenodd' });
  clip.append(path);
  svg.append(clip);
  return `url(#${id})`;
}

/**
 * Marks the selected polygon (without drawing again, so the focus and a drag in progress stay).
 * @param {PolygonEditorState} s The state.
 */
export function paint(s) {
  for (const node of s.canvas.layer('labels')?.querySelectorAll('.shape-poly') || []) {
    const place = Number(node.getAttribute('data-place'));
    const mine = place === s.selected;
    node.classList.toggle('is-selected', mine);
    node.classList.toggle('is-joined', s.joined?.has(place) ?? false);   // added with Shift + click, to merge (#3337)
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
  const around = rings || (lb && hasRings(lb) ? allRings(lb) : null);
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
  else if (s.drawer.refused?.()) text = t(s.drawer.reason?.() === 'outside' ? 'shapes.hole_outside' : 'shapes.poly_crosses');
  else if (s.tool === 'hole' && !s.drawer.active()) text = t('shapes.hole_start');
  else if (s.tool === 'brush' || s.tool === 'eraser') text = t(s.tool === 'eraser' ? 'shapes.eraser_hint' : 'shapes.brush_hint');   // what a stroke does, under the image (#4088)
  else if (s.tool === 'polygon' || s.tool === 'hole') text = s.drawer.active() ? tn('shapes.poly_drawing', s.drawer.count()) : t('shapes.poly_start', { label: s.currentClass() ?? s.classes[0] ?? '' });
  else if (label && s.joined?.size) text = t('shapes.merge_status', { n: s.joined.size + 1 });
  else if (label && s.vertex) text = t('shapes.poly_vertex', { n: s.vertex.index + 1, total: allRings(label)[s.vertex.ring].length });
  s.status.textContent = text;
  s.status.title = text;   // the line under the image is cut with an ellipsis when narrow (#3334)
  s.status.hidden = !text;
}
