import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../../src/activelabel/web/static/js/shell/i18n.js');
const { createPointEditor, SIDE_COLORS } = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/point_editor.js');
const { NUDGE_WAIT } = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/shape_editor.js');

setMessages({
  'shapes.point': '{label}, point {name}', 'shapes.read_only': 'Read only here', 'shapes.point_next': 'Place {name} ({n} of {total})',
  'shapes.point_new': 'New {label} from {name}', 'shapes.point_state': '{name}: {state}', 'shapes.point_no_schema': 'No names',
  'kpedit.v1': 'Hidden', 'kpedit.v2': 'Visible', 'kpedit.point_n': 'Point {n}',
}, 'en');

/** A stand-in canvas: the image is 200 × 100 px on screen. */
function fakeCanvas() {
  const element = document.createElement('div');
  const layers = { labels: document.createElement('div'), suggestions: document.createElement('div'), handles: document.createElement('div') };
  element.append(layers.labels, layers.suggestions, layers.handles);
  document.body.replaceChildren(element);
  for (const layer of Object.values(layers)) layer.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 100 });
  return { element, layer: (name) => layers[name], layers };
}

/** A pointer event (jsdom has no PointerEvent). */
function pointer(type, target, x, y) {
  const event = new window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 });
  Object.defineProperty(event, 'pointerId', { value: 1 });
  target.dispatchEvent(event);
}

const LABELS = [
  { label: 'person', keypoints: [[0.1, 0.2, 2], [0.5, 0.5, 2], [0, 0, 0]], track: 3 },
  { label: 'person', keypoints: [[0.7, 0.7, 1], [0.8, 0.8, 2], [0.9, 0.9, 2]], score: 0.8, model: 'm' },
];

function make(o = {}) {
  const canvas = fakeCanvas();
  const changes = [];
  const selections = [];
  const editor = createPointEditor({ canvas, classes: ['person'], names: ['nose', 'eye', 'ear'], skeleton: [[0, 1], [1, 2]], onChange: (labels, key) => changes.push({ labels, key }), onSelect: (p) => selections.push(p), ...o });
  editor.show(LABELS, { key: 'a', size: { width: 200, height: 100 } });
  return { canvas, editor, changes, selections };
}

const dots = (canvas) => [...canvas.layers.labels.querySelectorAll('.shape-point')];

test('#1425: the poses are drawn with the skeleton, each labeled point focusable and named, a hidden one hollow, a prediction dashed', () => {
  const { canvas } = make();
  assert.equal(dots(canvas).length, 5, 'the point not labeled is not drawn');
  assert.equal(dots(canvas)[0].getAttribute('aria-label'), 'person, point nose');
  assert.equal(dots(canvas)[0].style.left, '10%');
  assert.equal(canvas.layers.labels.querySelectorAll('.shape-bone').length, 3, 'a line needs both its points labeled');
  assert.ok(dots(canvas)[2].classList.contains('is-hidden'));
  assert.ok(dots(canvas)[2].classList.contains('is-prediction'));
});

test('#1425: the focus selects a point and says its state; a click beside the points lets it go', () => {
  const { canvas, editor, selections } = make();
  dots(canvas)[1].focus();
  assert.equal(editor.selected(), 0);
  assert.equal(editor.selectedPoint(), 1);
  assert.equal(canvas.layers.labels.querySelector('.is-selected').dataset.point, '1');
  assert.equal(editor.status.textContent, 'eye: Visible');
  canvas.element.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.equal(editor.selected(), null);
  assert.equal(editor.status.hidden, true);
  assert.deepEqual(selections, [0, null]);
});

test('#1425: dragging a point moves it with the lines at it and hands over one change with every other field kept', () => {
  const { canvas, changes } = make();
  const dot = dots(canvas)[1];
  pointer('pointerdown', dot, 100, 50);
  pointer('pointermove', dot, 120, 60);
  assert.equal(dot.style.left, '60%');
  assert.equal(canvas.layers.labels.querySelector('.shape-bone[data-a="0"][data-b="1"]').getAttribute('x2'), '60');
  pointer('pointerup', dot, 120, 60);
  assert.equal(changes.length, 1);
  const [moved, other] = changes[0].labels;
  assert.deepEqual(moved.keypoints.map((p) => p.map((v) => Math.round(v * 1000) / 1000)), [[0.1, 0.2, 2], [0.6, 0.6, 2], [0, 0, 0]]);
  assert.equal(moved.track, 3);
  assert.equal(other, LABELS[1]);
});

test('#1425: a click without a move only selects; the arrows nudge by a pixel after a pause as one change', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { canvas, editor, changes } = make();
  assert.equal(editor.nudge(1, 0), false, 'no point selected');
  const dot = dots(canvas)[0];
  pointer('pointerdown', dot, 20, 20);
  pointer('pointerup', dot, 20, 20);
  assert.equal(changes.length, 0);
  assert.equal(editor.selectedPoint(), 0);
  assert.equal(editor.nudge(10, 0), true);
  assert.equal(editor.nudge(10, 0), true);
  assert.equal(changes.length, 0);
  t.mock.timers.tick(NUDGE_WAIT);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].labels[0].keypoints[0][0], 0.2);
});

test('#1425: H toggles visible and hidden; Delete takes the point off and Shift+Delete the pose; the last point takes its pose along', () => {
  const { canvas, editor, changes } = make();
  dots(canvas)[0].focus();
  assert.equal(editor.toggleVisible(), true);
  assert.deepEqual(changes[0].labels[0].keypoints[0], [0.1, 0.2, 1]);
  assert.equal(editor.remove(), true);
  assert.deepEqual(changes[1].labels[0].keypoints[0], [0, 0, 0]);
  assert.equal(editor.selectedPoint(), null);
  assert.equal(editor.removePose(), true);
  assert.equal(changes[2].labels.length, 1);
  assert.equal(editor.selected(), null);
  const only = make();
  only.editor.show([{ label: 'person', keypoints: [[0.5, 0.5, 2], [0, 0, 0], [0, 0, 0]] }], { key: 'b' });
  only.editor.select(0);
  dots(only.canvas)[0].focus();
  only.editor.remove();
  assert.deepEqual(only.changes.at(-1).labels, []);
});

test('#3162: Delete or Shift+Delete on a focused dot: the focus goes to the canvas, not to the dot drawn in its place', () => {
  const { canvas, editor } = make();
  canvas.element.tabIndex = -1;
  dots(canvas)[0].focus();
  assert.equal(editor.remove(), true);
  assert.equal(document.activeElement, canvas.element);
  assert.equal(editor.selected(), 0, 'the pose stays selected');
  dots(canvas)[0].focus();
  assert.equal(editor.removePose(), true);
  assert.equal(document.activeElement, canvas.element);
  assert.equal(editor.selected(), null);
  assert.equal(canvas.layers.labels.querySelector('.is-selected'), null, 'no dot looks selected');
});

test('#1425: the Point tool places the missing points in order for a new pose, N leaves one out, and a complete pose ends it', () => {
  const { canvas, editor, changes } = make();
  editor.show([], { key: 'c', size: { width: 200, height: 100 } });
  editor.setTool('point');
  assert.equal(editor.status.textContent, 'New person from nose');
  pointer('pointerdown', canvas.element, 20, 10);
  assert.deepEqual(changes.at(-1).labels, [{ label: 'person', keypoints: [[0.1, 0.1, 2], [0, 0, 0], [0, 0, 0]], bbox: [0.09, 0.09, 0.02, 0.02] }]);
  const box = canvas.layer('labels').querySelector('.shape-pose-box');
  assert.ok(box && box.classList.contains('is-active-pose'), '#3300: the selected pose shows its box');
  assert.equal(box.getAttribute('x'), '9');
  assert.equal(editor.status.textContent, 'Place eye (2 of 3)');
  assert.equal(editor.skip(), true);
  assert.equal(editor.status.textContent, 'Place ear (3 of 3)');
  pointer('pointerdown', canvas.element, 100, 50);
  assert.deepEqual(changes.at(-1).labels[0].keypoints, [[0.1, 0.1, 2], [0, 0, 0], [0.5, 0.5, 2]]);
  assert.equal(editor.selectedPoint(), 2);
  dots(canvas)[0].focus();
  editor.setTool('point');
  pointer('pointerdown', canvas.element, 60, 30);
  assert.deepEqual(changes.at(-1).labels[0].keypoints[1], [0.3, 0.3, 2], 'the skipped point is placed when the others are done');
  assert.equal(editor.selectedPoint(), 1, 'the dot that had the focus does not take the selection back');
  pointer('pointerdown', canvas.element, 150, 60);
  assert.equal(changes.at(-1).labels.length, 2, 'a complete pose: the next click starts another');
  assert.equal(editor.selected(), 1);
});

test('#1425: the Point tool needs the schema (or a pose on the image) to know how many points a pose has', () => {
  const { canvas, editor, changes } = make({ names: [] });
  editor.show([], { key: 'c' });
  editor.setTool('point');
  assert.equal(editor.status.textContent, 'No names');
  pointer('pointerdown', canvas.element, 20, 10);
  assert.equal(changes.length, 0);
  editor.show([LABELS[0]], { key: 'c' });
  editor.select(null);
  pointer('pointerdown', canvas.element, 20, 10);
  assert.equal(changes.at(-1).labels[1].keypoints.length, 3);
});

test('#1425: another class and a copy change the selected pose only; read only draws without focus and refuses edits', () => {
  const { canvas, editor, changes } = make();
  editor.select(0);
  assert.equal(editor.setClass('dog'), true);
  assert.equal(changes.at(-1).labels[0].label, 'dog');
  assert.equal(editor.duplicate(), true);
  assert.equal(changes.at(-1).labels.length, 3);
  assert.equal(editor.selected(), 2);
  editor.setEditable(false);
  assert.equal(dots(canvas)[0].hasAttribute('tabindex'), false);
  assert.equal(editor.notice.hidden, false);
  assert.equal(editor.remove(), false);
  assert.equal(editor.setClass('cat'), false);
  editor.setEditable(true);
  assert.equal(editor.editable(), true);
});

test('#1425: the same image shown again keeps the selected point; a pose that went away lets the selection go', () => {
  const { canvas, editor, selections } = make();
  dots(canvas)[1].focus();
  editor.show(LABELS, { key: 'a' });
  assert.equal(editor.selectedPoint(), 1);
  editor.show([LABELS[1]], { key: 'a' });
  assert.equal(editor.selected(), 0, 'the same place is another pose now, still a pose');
  editor.show([], { key: 'a' });
  assert.equal(editor.selected(), null);
  assert.equal(selections.at(-1), null);
});

test('#3325: left and right points have colors of their own, a point of the middle white, and each shows its name', () => {
  const { canvas } = make({ names: ['nose', 'left_eye', 'right_eye'] });
  const [nose, left, right] = dots(canvas).slice(2);
  assert.equal(left.style.getPropertyValue('--c'), SIDE_COLORS.left);
  assert.equal(right.style.getPropertyValue('--c'), SIDE_COLORS.right);
  assert.equal(nose.style.getPropertyValue('--c'), SIDE_COLORS.middle, 'white: the first class colors are a blue and an orange');
  assert.deepEqual([nose, left, right].map((d) => d.title), ['nose', 'left_eye', 'right_eye']);
});

test('#3373: a handle of the selected pose box resizes it, fixes it against point moves, and fitBox brings back the box of the points', () => {
  const { canvas, editor, changes } = make();
  editor.show([LABELS[0], { ...LABELS[1], bbox: [0.6, 0.6, 0.35, 0.35] }], { key: 'a', size: { width: 200, height: 100 }, selected: 1 });
  assert.equal(canvas.layers.handles.querySelectorAll('.shape-handle').length, 8, 'the 8 handles of a detection box');
  assert.equal(editor.boxFixed(), false);
  const se = canvas.layers.handles.querySelector('.shape-handle.is-se');
  pointer('pointerdown', se, 190, 95);
  pointer('pointermove', se, 170, 85);
  assert.equal(canvas.layers.labels.querySelector('.shape-pose-box[data-place="1"]').getAttribute('width'), '25', 'the box follows the handle');
  pointer('pointerup', se, 170, 85);
  const fixed = changes.at(-1).labels[1];
  assert.deepEqual(fixed.bbox, [0.6, 0.6, 0.25, 0.25]);
  assert.equal(fixed.box_fixed, true);
  assert.equal(fixed.model, 'm', 'the other fields stay');
  assert.ok(canvas.layers.labels.querySelector('.shape-pose-box[data-place="1"]').classList.contains('is-fixed'), 'drawn solid');
  assert.equal(editor.boxFixed(), true);
  const dot = canvas.layers.labels.querySelector('.shape-point[data-place="1"][data-point="2"]');
  pointer('pointerdown', dot, 180, 90);
  pointer('pointermove', dot, 100, 40);
  pointer('pointerup', dot, 100, 40);
  assert.deepEqual(changes.at(-1).labels[1].bbox, [0.6, 0.6, 0.25, 0.25], 'a point moved leaves the fixed box as it is');
  assert.equal(editor.fitBox(), true);
  const fitted = changes.at(-1).labels[1];
  assert.equal(fitted.box_fixed, undefined);
  assert.deepEqual(fitted.bbox, [0.47, 0.36, 0.36, 0.48], 'the box of the points plus 10%');
  assert.equal(editor.fitBox(), false, 'nothing to fit any more');
  editor.setTool('point');
  assert.equal(canvas.layers.handles.querySelectorAll('.shape-handle').length, 0, 'no handles while points are placed');
});
