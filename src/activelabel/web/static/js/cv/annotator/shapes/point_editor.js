// @ts-check
/* The keypoint layer of the annotator (#1425): the poses of an image on the `labels` layer of the canvas
 * (cv/annotator/label_canvas.js), as the dots of their points joined by the project's skeleton, in the color of the class (a
 * prediction a dashed diamond, #3324, a hidden point hollow); a point of the left side of the body is blue, one of the right side
 * orange and one of the middle white, so a left and a right point swapped show at a glance (the class keeps its color
 * on the lines and the box: the first two class colors are a blue and an orange too), and the mouse over a point shows
 * its name (#3325). The Select tool picks a point (a click, or Tab: each dot is focusable),
 * moves it by dragging or with the arrow keys, and Shift+H makes it hidden or visible again; Delete takes the point off the
 * image (not labeled: its place in the pose is kept) and Shift+Delete the whole pose. The Point tool places the points
 * of a pose in the order of the schema, one click each (N leaves the next one out): a click with no pose selected, or
 * with a complete one, starts a new pose of the current class. A status line over the canvas says which point comes
 * next. The selected pose shows its box, dashed: the box follows the points (point_geometry.js, #3300). With the Select
 * tool the box has the 8 handles of a detection box; a handle dragged fixes the box (drawn solid), the points no longer
 * move it, until Shift+B or the bar's "Fit to points" fits it to them again (#3373). Like the box editor (shape_editor.js), it keeps no copy of the labels beyond the image shown: every finished
 * change goes to `onChange` with the whole new list of the image, and the page saves it with the revision. The format
 * of a pose is in point_geometry.js. Below 768 px the points are read only, with a notice. */
import { SMALL_QUERY } from '../../../shell/breakpoints.js';
import { el, fill, setAttrs, SVG_NS } from '../../../shell/dom.js';
import { t } from '../../../shell/i18n.js';
import { classColour } from '../../common/class_colors.js';
import { pointSide } from '../../common/keypoints.js';
import { isPrediction } from '../../common/labels.js';
import { minSide, resizeBox, withClass } from './box_geometry.js';
import { HIDDEN, VISIBLE, isLabeled, isPose, nextMissing, nudgePoint, skeletonLines, withFittedBox, withNewPose, withPoint, withPoseBox, withPoseCopy, withVisibility, withoutPoint, withoutPose } from './point_geometry.js';
import { change, drawHandles, flush, leaveLayer, NUDGE_WAIT } from './shape_editor.js';
import { DRAG_SLOP } from './shape_drag.js';
import { pointOnImage } from './shape_draw.js';

/**
 * The name of a point: the project's name for it, or its number.
 * @param {string[]} names The project's point names.
 * @param {number} index The place of the point.
 * @returns {string} The name.
 */
const pointName = (names, index) => names[index] || t('kpedit.point_n', { n: index + 1 });

/** The color of the points of each side of the body and of the middle (#3325): roles of tokens.css. */
export const SIDE_COLORS = { left: 'var(--kp-left)', right: 'var(--kp-right)', middle: 'var(--kp-middle)' };

/**
 * The color of a point: its side's, or white for a point of the middle.
 * @param {string[]} names The project's point names.
 * @param {number} index The place of the point.
 * @returns {string} The color.
 */
const pointColor = (names, index) => SIDE_COLORS[pointSide(names[index]) ?? 'middle'];

/**
 * How many points a new pose has: the schema's, or that of a pose already on the image.
 * @param {any} s The state.
 * @returns {number} The count (0 when it is not known).
 */
const pointCount = (s) => s.names.length || s.labels.find(isPose)?.keypoints.length || 0;

/**
 * A line of the skeleton.
 * @param {number} place The place of the pose.
 * @param {object} bone The line (see {@link skeletonLines}).
 * @param {number[]} bone.ends The places of the two points it joins.
 * @param {import('./point_geometry.js').Point[]} bone.points Those two points.
 * @param {string} cls The classes of the line.
 * @param {string} color The color of the class.
 * @returns {SVGElement} The element.
 */
function lineElement(place, { ends, points }, cls, color) {
  const line = document.createElementNS(SVG_NS, 'line');
  const attrs = { class: cls, style: `--c:${color}`, 'data-place': place, 'data-a': ends[0], 'data-b': ends[1], 'vector-effect': 'non-scaling-stroke', x1: points[0][0] * 100, y1: points[0][1] * 100, x2: points[1][0] * 100, y2: points[1][1] * 100 };
  setAttrs(line, attrs);
  return line;
}

/**
 * The box of a pose, drawn only while the pose is selected (CSS); a box adjusted by hand is solid.
 * @param {number} place The place of the pose.
 * @param {number[]} box `[x, y, w, h]` relative.
 * @param {string} color The color of the class.
 * @param {boolean} fixed Whether the box was adjusted by hand.
 * @returns {SVGElement} The element.
 */
function boxElement(place, box, color, fixed) {
  const rect = document.createElementNS(SVG_NS, 'rect');
  setAttrs(rect, { class: `shape-pose-box${fixed ? ' is-fixed' : ''}`, style: `--c:${color}`, 'data-place': place, 'vector-effect': 'non-scaling-stroke', x: box[0] * 100, y: box[1] * 100, width: box[2] * 100, height: box[3] * 100 });
  return rect;
}

/**
 * Draws every pose of the image and keeps the focus on the dot that had it.
 * @param {any} s The state.
 */
function render(s) {
  const layer = s.canvas.layer('labels');
  if (!layer) return;
  const focused = /** @type {HTMLElement|null} */ (layer.querySelector(':focus'));
  const drawing = document.createElementNS(SVG_NS, 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 100 100', preserveAspectRatio: 'none', class: 'shape-skeleton', 'aria-hidden': 'true' })) drawing.setAttribute(k, v);
  const dots = [];
  s.labels.forEach((lb, place) => {
    if (!isPose(lb)) return;
    const { dim = false } = s.look(lb, place);
    const { color } = classColour({ classes: s.classes, class_colors: s.colors() }, lb.label, true);
    const state = `${isPrediction(lb) ? ' is-prediction' : ''}${dim ? ' is-dim' : ''}`;
    if (Array.isArray(lb.bbox) && lb.bbox.length === 4) drawing.append(boxElement(place, lb.bbox, color, Boolean(lb.box_fixed)));
    drawing.append(...skeletonLines(lb, s.skeleton).map((bone) => lineElement(place, bone, `shape-bone${state}`, color)));
    lb.keypoints.forEach((p, index) => {
      if (p[2] <= 0) return;
      const props = { class: `shape-point${p[2] === HIDDEN ? ' is-hidden' : ''}${state}`, style: `--c:${pointColor(s.names, index)};left:${p[0] * 100}%;top:${p[1] * 100}%`, title: pointName(s.names, index), 'data-place': String(place), 'data-point': String(index) };
      if (s.editable) Object.assign(props, { tabindex: '0', role: 'button', 'aria-label': t('shapes.point', { label: lb.label, name: pointName(s.names, index) }) });
      dots.push(el('div', props));
    });
  });
  fill(layer, drawing, ...dots);
  paint(s);
  if (focused?.dataset.point) {  // the dot drawn again keeps the focus, without that choosing it
    s.restoring = true;
    /** @type {HTMLElement|null} */ (layer.querySelector(`[data-place="${focused.dataset.place}"][data-point="${focused.dataset.point}"]`))?.focus({ preventScroll: true });
    s.restoring = false;
  }
  status(s);
}

/**
 * Marks the selected pose and point without drawing again (the focus and a drag in progress stay).
 * @param {any} s The state.
 */
function paint(s) {
  for (const node of s.canvas.layer('labels')?.querySelectorAll('[data-place]') || []) {
    const mine = Number(/** @type {HTMLElement} */ (node).dataset.place) === s.selected;
    node.classList.toggle('is-active-pose', mine);
    if (node.classList.contains('shape-point')) {
      const on = mine && Number(/** @type {HTMLElement} */ (node).dataset.point) === s.point;
      node.classList.toggle('is-selected', on);
      if (s.editable) node.setAttribute('aria-pressed', String(on));
    }
  }
  boxHandles(s);
}

/**
 * Draws the handles of the selected pose's box, with the Select tool only (a click of the Point tool places a point).
 * @param {any} s The state.
 * @param {number[]|null} [box] The box to draw them around (default: the selected pose's).
 */
function boxHandles(s, box = null) {
  const layer = s.canvas.layer('handles');
  if (layer && s.tool === 'point') fill(layer);
  else drawHandles(s, box);
}

/**
 * Writes the status line: what the Point tool does next, or the point selected.
 * @param {any} s The state.
 */
function status(s) {
  const label = s.selected === null ? null : s.labels[s.selected];
  const next = label && isPose(label) ? nextMissing(label, s.cursor) : -1;
  let text = '';
  if (!s.editable) text = '';
  else if (s.tool === 'point') {
    const count = pointCount(s);
    if (!count) text = t('shapes.point_no_schema');
    else if (next >= 0) text = t('shapes.point_next', { name: pointName(s.names, next), n: next + 1, total: count });
    else text = t('shapes.point_new', { label: s.currentClass() ?? s.classes[0] ?? '', name: pointName(s.names, 0) });
  } else if (label && s.point !== null && isLabeled(label, s.point)) {
    text = t('shapes.point_state', { name: pointName(s.names, s.point), state: t(label.keypoints[s.point][2] === HIDDEN ? 'kpedit.v1' : 'kpedit.v2') });
  }
  s.status.textContent = text;
  s.status.title = text;   // the line under the image is cut with an ellipsis when narrow (#3334)
  s.status.hidden = !text;
}

/**
 * Selects a pose and one of its points (or nothing).
 * @param {any} s The state.
 * @param {number|null} place The place of the pose, or null.
 * @param {number|null} [index] The place of the point.
 */
function select(s, place, index = null) {
  const ok = place !== null && s.labels[place] && isPose(s.labels[place]);
  const next = ok ? place : null;
  const point = next !== null && index !== null && isLabeled(s.labels[next], index) ? index : null;
  const moved = next !== s.selected;
  if (!moved && point === s.point) return;
  s.selected = next;
  s.point = point;
  if (moved) s.cursor = 0;
  paint(s);
  status(s);
  if (moved) s.onSelect(next);
}

/**
 * Shows the labels of an image. The same image while a nudge waits or a point is dragged keeps what is on screen.
 * @param {any} s The state.
 * @param {object[]} labels The labels.
 * @param {{key?: string|null, size?: {width?: number, height?: number}|null, selected?: number|null}} [o] The image
 *   (`key`, given back with each change), its size in pixels, and the pose to select (default: the same one on the
 *   same image, else none).
 */
function show(s, labels, o = {}) {
  const key = o.key ?? null;
  if ((s.pending !== null || s.drag || s.boxDrag) && key === s.key) return;
  flush(s);
  const same = key === s.key;
  s.labels = labels;
  s.key = key;
  s.size = o.size ?? null;
  s.drag = null;
  s.boxDrag = null;
  const wanted = o.selected !== undefined ? o.selected : same ? s.selected : null;
  render(s);
  select(s, wanted, same ? s.point : null);
}

/**
 * Moves the selected point by whole image pixels; the change is handed over after a pause.
 * @param {any} s The state.
 * @param {number} px Pixels to the right.
 * @param {number} py Pixels down.
 * @returns {boolean} Whether a point moved.
 */
function nudge(s, px, py) {
  if (!s.editable || s.selected === null || s.point === null) return false;
  const point = s.labels[s.selected].keypoints[s.point];
  const { x, y } = nudgePoint(point, px, py, s.size);
  s.labels = withPoint(s.labels, s.selected, s.point, x, y);
  render(s);
  clearTimeout(s.pending);
  s.pending = setTimeout(() => change(s, s.labels), NUDGE_WAIT);
  return true;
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
 * Fits the box of the selected pose to its points again, after it was adjusted by hand (#3373).
 * @param {any} s The state.
 * @returns {boolean} Whether the box changed.
 */
function fitBox(s) {
  if (!s.editable || s.selected === null) return false;
  flush(s);
  const next = withFittedBox(s.labels, s.selected);
  if (next === s.labels) return false;
  commit(s, next);
  return true;
}

/**
 * Takes the selected point off the image (the whole pose when it was the last one, or when no point is selected). A
 * focus on a dot goes to the canvas, so it does not land on the dot drawn in its place (#3162).
 * @param {any} s The state.
 * @returns {boolean} Whether something was taken away.
 */
function remove(s) {
  if (!s.editable || s.selected === null) return false;
  const place = s.selected;
  leaveLayer(s);
  const gone = s.point === null ? withoutPose(s.labels, place) : withoutPoint(s.labels, place, s.point);
  const wasPose = gone.length < s.labels.length;
  if (wasPose) { s.selected = null; s.point = null; }
  else s.point = null;
  commit(s, gone);
  if (wasPose) s.onSelect(null);
  return true;
}

/**
 * Takes the whole selected pose away; the focus goes to the canvas, as after {@link remove}.
 * @param {any} s The state.
 * @returns {boolean} Whether a pose was taken away.
 */
function removePose(s) {
  if (!s.editable || s.selected === null) return false;
  const place = s.selected;
  leaveLayer(s);
  s.selected = null;
  s.point = null;
  commit(s, withoutPose(s.labels, place));
  s.onSelect(null);
  return true;
}

/**
 * Makes the selected point hidden or visible again.
 * @param {any} s The state.
 * @returns {boolean} Whether a point changed.
 */
function toggleVisible(s) {
  if (!s.editable || s.selected === null || s.point === null || !isLabeled(s.labels[s.selected], s.point)) return false;
  const now = s.labels[s.selected].keypoints[s.point][2];
  commit(s, withVisibility(s.labels, s.selected, s.point, now === VISIBLE ? HIDDEN : VISIBLE));
  return true;
}

/**
 * Leaves the next point of the pose in progress out, going on to the one after it.
 * @param {any} s The state.
 * @returns {boolean} Whether there was a point to leave out.
 */
function skip(s) {
  const label = s.selected === null ? null : s.labels[s.selected];
  const next = s.editable && s.tool === 'point' && label ? nextMissing(label, s.cursor) : -1;
  if (next < 0) return false;
  s.cursor = next + 1;
  status(s);
  return true;
}

/**
 * Gives the selected pose another class.
 * @param {any} s The state.
 * @param {string} name The class.
 * @returns {boolean} Whether a pose was there to change.
 */
function setClass(s, name) {
  if (!s.editable || s.selected === null) return false;
  if (s.labels[s.selected].label !== name) commit(s, withClass(s.labels, s.selected, name));
  return true;
}

/**
 * Copies the selected pose a little apart and selects the copy.
 * @param {any} s The state.
 * @returns {boolean} Whether a pose was copied.
 */
function duplicate(s) {
  if (!s.editable || s.selected === null) return false;
  const labels = withPoseCopy(s.labels, s.selected, s.size);
  commit(s, labels);
  select(s, labels.length - 1);
  return true;
}

/**
 * The Point tool: puts the next missing point of the pose selected (or of a new pose) where the click was.
 * @param {any} s The state.
 * @param {{x: number, y: number}} at Where, relative.
 */
function placeAt(s, at) {
  let labels = s.labels;
  let place = s.selected;
  if (place === null || !isPose(labels[place]) || nextMissing(labels[place], s.cursor) < 0) {
    const name = s.currentClass() ?? s.classes[0];
    const count = pointCount(s);
    if (name === undefined || !count) return;
    labels = withNewPose(labels, name, count);
    place = labels.length - 1;
    s.cursor = 0;
  }
  const index = nextMissing(labels[place], s.cursor);
  commit(s, withPoint(labels, place, index, at.x, at.y));
  select(s, place, index);
  s.cursor = index + 1;
  status(s);
}

/**
 * Picks the tool in use (`select` or `point`).
 * @param {any} s The state.
 * @param {string} id The tool.
 */
function setTool(s, id) {
  s.tool = id;
  s.cursor = 0;
  s.canvas.element.classList.toggle('is-placing-point', id === 'point');
  boxHandles(s);
  status(s);
}

/**
 * Turns the editing on or off (off: the points are only drawn, the notice says why).
 * @param {any} s The state.
 * @param {boolean} on Whether the points can be edited.
 */
function setEditable(s, on) {
  flush(s);
  s.editable = on;
  s.notice.hidden = on;
  if (!on) select(s, null);
  render(s);
}

/**
 * A pointerdown on a dot: selects it and starts a drag (the canvas below does not pan).
 * @param {any} s The state.
 * @param {PointerEvent} event The pointerdown.
 */
function onDown(s, event) {
  const dot = /** @type {HTMLElement} */ (event.target).closest?.('.shape-point');
  const frame = s.canvas.layer('labels')?.getBoundingClientRect();
  if (!s.editable || event.button !== 0 || !dot || !frame || !(frame.width > 0 && frame.height > 0)) return;
  const place = Number(/** @type {HTMLElement} */ (dot).dataset.place);
  const index = Number(/** @type {HTMLElement} */ (dot).dataset.point);
  event.stopPropagation();
  select(s, place, index);
  /** @type {HTMLElement} */ (event.target).setPointerCapture?.(event.pointerId);
  const from = s.labels[place].keypoints[index];
  s.drag = { place, index, pointer: event.pointerId, x: event.clientX, y: event.clientY, width: frame.width, height: frame.height, from: [from[0], from[1]], now: [from[0], from[1]], moved: false, dot };
}

/**
 * A pointermove: the dragged dot and the lines at it follow.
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
  d.now = [Math.min(1, Math.max(0, d.from[0] + px / d.width)), Math.min(1, Math.max(0, d.from[1] + py / d.height))];
  Object.assign(d.dot.style, { left: `${d.now[0] * 100}%`, top: `${d.now[1] * 100}%` });
  for (const line of s.canvas.layer('labels').querySelectorAll(`.shape-bone[data-place="${d.place}"]`)) {
    const end = Number(line.dataset.a) === d.index ? '1' : Number(line.dataset.b) === d.index ? '2' : '';
    if (end) { line.setAttribute(`x${end}`, String(d.now[0] * 100)); line.setAttribute(`y${end}`, String(d.now[1] * 100)); }
  }
}

/**
 * The end of a drag: a moved point is handed over as one change; a canceled drag puts it back.
 * @param {any} s The state.
 * @param {PointerEvent} event The pointerup or pointercancel.
 * @param {boolean} keep Whether the drag ended normally.
 */
function onUp(s, event, keep) {
  const d = s.drag;
  if (!d || d.pointer !== event.pointerId) return;
  s.drag = null;
  if (!d.moved) return;
  if (keep) commit(s, withPoint(s.labels, d.place, d.index, d.now[0], d.now[1]));
  else render(s);
}

/**
 * A pointerdown on a handle of the selected pose's box: starts resizing it (the canvas below does not pan).
 * @param {any} s The state.
 * @param {PointerEvent} event The pointerdown.
 */
function onHandleDown(s, event) {
  const handle = /** @type {HTMLElement|null} */ ((/** @type {HTMLElement} */ (event.target)).closest?.('.shape-handle'));
  const frame = s.canvas.layer('labels')?.getBoundingClientRect();
  const from = s.selected === null ? null : s.labels[s.selected]?.bbox;
  if (!s.editable || event.button !== 0 || !handle || !from || !frame || !(frame.width > 0 && frame.height > 0)) return;
  event.stopPropagation();
  handle.setPointerCapture?.(event.pointerId);
  s.boxDrag = { place: s.selected, handle: handle.dataset.handle, pointer: event.pointerId, x: event.clientX, y: event.clientY, width: frame.width, height: frame.height, from: [...from], box: [...from], moved: false };
}

/**
 * A pointermove while a handle is dragged: the box and its handles follow.
 * @param {any} s The state.
 * @param {PointerEvent} event The pointermove.
 */
function onHandleMove(s, event) {
  const d = s.boxDrag;
  if (!d || d.pointer !== event.pointerId) return;
  const px = event.clientX - d.x;
  const py = event.clientY - d.y;
  d.moved = d.moved || Math.hypot(px, py) > DRAG_SLOP;
  if (!d.moved) return;
  d.box = resizeBox(d.from, d.handle, px / d.width, py / d.height, minSide(s.size));
  const rect = s.canvas.layer('labels')?.querySelector(`.shape-pose-box[data-place="${d.place}"]`);
  if (rect) setAttrs(rect, { x: d.box[0] * 100, y: d.box[1] * 100, width: d.box[2] * 100, height: d.box[3] * 100 });
  boxHandles(s, d.box);
}

/**
 * The end of a handle's drag: the box set by hand is one change; a canceled drag puts it back.
 * @param {any} s The state.
 * @param {PointerEvent} event The pointerup or pointercancel.
 * @param {boolean} keep Whether the drag ended normally.
 */
function onHandleUp(s, event, keep) {
  const d = s.boxDrag;
  if (!d || d.pointer !== event.pointerId) return;
  s.boxDrag = null;
  if (!d.moved) return;
  if (keep) commit(s, withPoseBox(s.labels, d.place, d.box));
  else render(s);
}

/**
 * Listens to the pointer and the focus on the canvas.
 * @param {any} s The state.
 */
function listen(s) {
  const { element } = s.canvas;
  const layer = s.canvas.layer('labels');
  layer?.addEventListener('pointerdown', (event) => onDown(s, event));
  layer?.addEventListener('pointermove', (event) => onMove(s, event));
  layer?.addEventListener('pointerup', (event) => onUp(s, event, true));
  layer?.addEventListener('pointercancel', (event) => onUp(s, event, false));
  const handles = s.canvas.layer('handles');
  handles?.addEventListener('pointerdown', (event) => onHandleDown(s, event));
  handles?.addEventListener('pointermove', (event) => onHandleMove(s, event));
  handles?.addEventListener('pointerup', (event) => onHandleUp(s, event, true));
  handles?.addEventListener('pointercancel', (event) => onHandleUp(s, event, false));
  element.addEventListener('pointerdown', (event) => {  // before the canvas pans: a click with the Point tool places a point
    const at = s.editable && s.tool === 'point' && event.button === 0 ? pointOnImage(event, layer) : null;
    if (at) { event.stopPropagation(); event.preventDefault(); placeAt(s, at); }
  }, true);
  element.addEventListener('pointerdown', (event) => { s.down = { x: event.clientX, y: event.clientY }; }, true);
  element.addEventListener('click', (event) => {
    const far = s.down && Math.hypot(event.clientX - s.down.x, event.clientY - s.down.y) > 4;
    if (!far && s.tool !== 'point' && !(/** @type {HTMLElement} */ (event.target)).closest?.('.shape-point, .shape-handle')) select(s, null);
  });
  layer?.addEventListener('focusin', (event) => {
    const dot = /** @type {HTMLElement} */ (event.target);
    if (!s.restoring && dot.dataset?.point !== undefined) select(s, Number(dot.dataset.place), Number(dot.dataset.point));
  });
  const narrow = typeof window !== 'undefined' ? window.matchMedia?.(SMALL_QUERY) : null;
  if (narrow) {
    s.editable = !narrow.matches;
    narrow.addEventListener?.('change', () => setEditable(s, !narrow.matches));
  }
}

/**
 * Makes the keypoint layer of a canvas. It answers to the same calls as the box editor (shape_editor.js), so the page
 * wires either one the same way.
 * @param {object} o What it draws on and what it tells.
 * @param {{element: HTMLElement, layer: (name: string) => HTMLElement|undefined}} o.canvas The canvas.
 * @param {string[]} o.classes The project's classes (their order gives the colors of those without one of their own).
 * @param {() => Record<string, string>} [o.colors] The project's `class_colors` now (the color each class was given).
 * @param {string[]} [o.names] The project's point names, in the order of a pose.
 * @param {number[][]} [o.skeleton] The project's skeleton, as pairs of point places.
 * @param {(labels: object[], key: string|null) => void} o.onChange Told each finished change, with the new labels and
 *   the image they belong to.
 * @param {(place: number|null) => void} [o.onSelect] Told when the selected pose changes.
 * @param {(label: any, place: number) => {dim?: boolean}} [o.look] Whether a pose is dimmed (a review under the threshold).
 * @param {() => string|null} [o.currentClass] The class a new pose gets (default: the first class).
 * @returns {{
 *   notice: HTMLElement, status: HTMLElement, show: (labels: object[], o?: object) => void, select: (place: number|null) => void,
 *   selected: () => number|null, selectedPoint: () => number|null, nudge: (px: number, py: number) => boolean,
 *   remove: () => boolean, removePose: () => boolean, toggleVisible: () => boolean, skip: () => boolean,
 *   setClass: (name: string) => boolean, setEditable: (on: boolean) => void, editable: () => boolean,
 *   setZoom: (zoom: number) => void, flush: () => void, labels: () => object[], setTool: (id: string) => void,
 *   tool: () => string, duplicate: () => boolean, cancel: () => boolean, replace: (labels: object[]) => boolean,
 *   fitBox: () => boolean, boxFixed: () => boolean,
 * }} The editor: `notice` and `status` (to place over the canvas) and its commands; those that act on the selection
 *   say whether they did anything.
 */
export function createPointEditor({ canvas, classes, colors = () => ({}), names = [], skeleton = [], onChange, onSelect = () => {}, look = () => ({}), currentClass = () => null }) {
  const s = {
    canvas, classes, colors, names, skeleton, onChange, onSelect, look, currentClass, tool: 'select', labels: /** @type {any[]} */ ([]), key: /** @type {string|null} */ (null), size: null,
    selected: /** @type {number|null} */ (null), point: /** @type {number|null} */ (null), cursor: 0, restoring: false, editable: true, pending: /** @type {any} */ (null), drag: /** @type {any} */ (null), boxDrag: /** @type {any} */ (null), down: null,
    notice: el('p', { class: 'shape-notice', role: 'status', hidden: true }, t('shapes.read_only')),
    status: el('p', { class: 'shape-status', role: 'status', 'aria-live': 'polite', hidden: true }),
  };
  listen(s);
  s.notice.hidden = s.editable;
  return {
    notice: s.notice,
    status: s.status,
    show: (labels, o) => show(s, labels, o),
    select: (place) => select(s, place),
    selected: () => s.selected,
    selectedPoint: () => s.point,
    nudge: (px, py) => nudge(s, px, py),
    remove: () => remove(s),
    removePose: () => removePose(s),
    toggleVisible: () => toggleVisible(s),
    skip: () => skip(s),
    setClass: (name) => setClass(s, name),
    setEditable: (on) => setEditable(s, on),
    editable: () => s.editable,
    setZoom: (zoom) => { canvas.element.style.setProperty('--shape-zoom', String(zoom || 1)); },
    flush: () => flush(s),
    labels: () => s.labels,
    replace: (labels) => { if (!s.editable) return false; flush(s); change(s, labels); render(s); return true; },
    setTool: (id) => setTool(s, id),
    tool: () => s.tool,
    duplicate: () => duplicate(s),
    cancel: () => false,
    fitBox: () => fitBox(s),
    boxFixed: () => s.selected !== null && Boolean(s.labels[s.selected]?.box_fixed),
  };
}
