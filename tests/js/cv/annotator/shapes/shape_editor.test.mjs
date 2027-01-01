import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { until } from '../../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../../src/activelabel/web/static/js/shell/i18n.js');
const { createShapeEditor, NUDGE_WAIT } = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/shape_editor.js');

setMessages({ 'shapes.box': '{label}, box {n}', 'shapes.read_only': 'Read only here', 'tracks.mark': 'ID {track}', 'tracks.named': 'track {track}', 'tracks.filled': 'filled between keyframes', 'tracks.filled_note': 'It does not teach until you move it, resize it or confirm it.' }, 'en');

/** A stand-in canvas: an element with the labels and handles layers, the image 200 × 100 px on screen. */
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

const LABELS = [{ label: 'cat', bbox: [0.1, 0.1, 0.2, 0.2], track: 3, attributes: { occluded: true } }, { label: 'dog', bbox: [0, 0, 0.8, 0.8] }, { label: 'tag only' }];

function make(o = {}) {
  const canvas = fakeCanvas();
  const changes = [];
  const selections = [];
  const editor = createShapeEditor({ canvas, classes: ['cat', 'dog'], onChange: (labels, key) => changes.push({ labels, key }), onSelect: (p) => selections.push(p), ...o });
  editor.show(LABELS, { key: 'a', size: { width: 200, height: 100 } });
  return { canvas, editor, changes, selections };
}

test('#1423: the boxes are drawn largest first, each focusable and named; labels without a box are not drawn', () => {
  const { canvas } = make();
  const boxes = [...canvas.layers.labels.querySelectorAll('.shape-box')];
  assert.deepEqual(boxes.map((b) => b.dataset.place), ['1', '0']);
  assert.equal(boxes[1].getAttribute('aria-label'), 'cat, box 1, track 3');
  assert.equal(boxes[1].tabIndex, 0);
  assert.equal(boxes[1].style.left, '10%');
});

test('#1423: the focus (Tab) selects a box and shows its 8 handles; a click beside the boxes lets it go', () => {
  const { canvas, editor, selections } = make();
  canvas.layers.labels.querySelector('[data-place="0"]').focus();
  assert.equal(editor.selected(), 0);
  assert.equal(canvas.layers.handles.querySelectorAll('.shape-handle').length, 8);
  assert.equal(canvas.layers.labels.querySelector('[data-place="0"]').getAttribute('aria-pressed'), 'true');
  canvas.element.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.equal(editor.selected(), null);
  assert.equal(canvas.layers.handles.children.length, 0);
  assert.deepEqual(selections, [null, 0, null]);
});

test('#1423: dragging a box moves it and hands over one change with the other fields kept', () => {
  const { canvas, changes } = make();
  const box = canvas.layers.labels.querySelector('[data-place="0"]');
  pointer('pointerdown', box, 50, 20);
  pointer('pointermove', box, 70, 30);
  assert.equal(box.style.left, '20%');
  pointer('pointerup', box, 70, 30);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].key, 'a');
  const [moved, big, tag] = changes[0].labels;
  assert.deepEqual(moved.bbox.map((v) => Math.round(v * 1000) / 1000), [0.2, 0.2, 0.2, 0.2]);
  assert.equal(moved.track, 3);
  assert.deepEqual(moved.attributes, { occluded: true });
  assert.equal(big, LABELS[1]);
  assert.equal(tag, LABELS[2], 'a label the editor does not draw is kept as it is');
});

test('#1423: a handle resizes the selected box; a click without moving changes nothing; a cancelled drag puts it back', () => {
  const { canvas, editor, changes } = make();
  editor.select(0);
  const handle = canvas.layers.handles.querySelector('[data-handle="se"]');
  pointer('pointerdown', handle, 60, 30);
  pointer('pointermove', handle, 80, 40);
  pointer('pointerup', handle, 80, 40);
  assert.deepEqual(changes[0].labels[0].bbox.map((v) => Math.round(v * 1000) / 1000), [0.1, 0.1, 0.3, 0.3]);
  const box = canvas.layers.labels.querySelector('[data-place="1"]');
  pointer('pointerdown', box, 10, 10);
  pointer('pointerup', box, 11, 10);
  assert.equal(changes.length, 1);
  assert.equal(editor.selected(), 1);
  pointer('pointerdown', box, 10, 10);
  pointer('pointermove', box, 40, 10);
  pointer('pointercancel', box, 40, 10);
  assert.equal(changes.length, 1);
  assert.equal(canvas.layers.labels.querySelector('[data-place="1"]').style.left, '0%');
});

test('#1423: arrow nudges become one change after a pause, or at once when another image is shown', async () => {
  const { editor, changes } = make();
  editor.select(0);
  assert.equal(editor.nudge(10, 0), true);
  editor.nudge(10, 0);
  editor.show([{ label: 'cat', bbox: [0, 0, 0.1, 0.1] }], { key: 'a' });
  assert.equal(changes.length, 0, 'the same image read again while a nudge waits keeps the nudged box');
  await until(() => changes.length === 1, { message: 'the nudges become one change' });
  assert.equal(changes.length, 1);
  assert.deepEqual(changes[0].labels[0].bbox.map((v) => Math.round(v * 1000) / 1000), [0.2, 0.1, 0.2, 0.2]);
  editor.nudge(0, 10);
  editor.show([], { key: 'b' });
  assert.equal(changes.length, 2);
  assert.equal(changes[1].key, 'a');
  assert.equal(editor.nudge(1, 0), false, 'nothing is selected on the new image');
});

test('#2059: Ctrl + the arrows resize the selected box as one change after a pause', async () => {
  const { editor, changes } = make();
  assert.equal(editor.resize(10, 0), false, 'nothing is selected');
  editor.select(0);
  assert.equal(editor.resize(10, 0), true);
  editor.resize(0, -5);
  await until(() => changes.length === 1, { message: 'the resizes become one change' });
  const [x, y, w, h] = changes[0].labels[0].bbox;
  assert.deepEqual([x, y], [0.1, 0.1], 'the top left corner stays');
  assert.ok(w > 0.2 && h < 0.2, `${w} ${h}`);
});

test('#1423: Delete takes the selected label away and the class can be changed', () => {
  const { editor, changes } = make();
  assert.equal(editor.remove(), false);
  editor.select(0);
  assert.equal(editor.setClass('dog'), true);
  assert.equal(changes[0].labels[0].label, 'dog');
  assert.equal(editor.remove(), true);
  assert.deepEqual(changes[1].labels, [LABELS[1], LABELS[2]]);
  assert.equal(editor.selected(), null);
});

test('Delete on a focused box: nothing is selected after it and the focus goes to the canvas, not to the box that takes the place', () => {
  const { canvas, editor, selections } = make();
  canvas.element.tabIndex = -1;
  canvas.layers.labels.querySelector('[data-place="0"]').focus();
  assert.equal(editor.remove(), true);
  assert.equal(editor.selected(), null);
  assert.equal(document.activeElement, canvas.element);
  assert.equal(canvas.layers.labels.querySelector('[aria-pressed="true"]'), null, 'no box looks selected');
  assert.equal(selections.at(-1), null);
});

test('#1423: read only, the boxes are drawn without focus or handles and the notice shows', () => {
  const { canvas, editor } = make();
  editor.select(0);
  editor.setEditable(false);
  assert.equal(editor.notice.hidden, false);
  assert.equal(editor.notice.textContent, 'Read only here');
  assert.equal(canvas.layers.labels.querySelector('[tabindex]'), null);
  assert.equal(canvas.layers.handles.children.length, 0);
  assert.equal(editor.nudge(1, 0), false);
  editor.select(0);
  assert.equal(editor.setClass('dog'), false);
  editor.setZoom(2);
  assert.equal(canvas.element.style.getPropertyValue('--shape-zoom'), '', 'the frame is laid out at its zoom (#3562)');
});

test('#1423: the look of a label gives its tag and dimming', () => {
  const { canvas } = make({ look: (lb) => ({ tag: `${lb.label}!`, dim: lb.label === 'dog' }) });
  assert.equal(canvas.layers.labels.querySelector('[data-place="0"] .shape-tag').textContent, 'cat! ID 3', 'the tag, then the track of the box');
  assert.ok(canvas.layers.labels.querySelector('[data-place="1"]').classList.contains('is-dim'));
});

test('#1424: with the Box tool a drag draws a box of the current class, selects it and hands over one change', () => {
  const { canvas, editor, changes, selections } = make({ currentClass: () => 'dog' });
  editor.setTool('box');
  assert.ok(canvas.element.classList.contains('is-drawing-box'));
  pointer('pointerdown', canvas.layers.labels, 100, 50);
  pointer('pointermove', canvas.layers.labels, 140, 80);
  assert.ok(canvas.layers.suggestions.querySelector('.shape-draft'), 'the box in progress shows');
  pointer('pointerup', canvas.layers.labels, 140, 80);
  assert.equal(canvas.layers.suggestions.children.length, 0);
  assert.equal(changes.length, 1);
  const added = changes[0].labels.at(-1);
  assert.equal(added.label, 'dog');
  assert.deepEqual(Object.keys(added).sort(), ['bbox', 'label']);
  assert.deepEqual(added.bbox.map((v) => Math.round(v * 1000) / 1000), [0.5, 0.5, 0.2, 0.3]);
  assert.equal(changes[0].labels.length, LABELS.length + 1);
  assert.equal(editor.selected(), LABELS.length);
  assert.equal(selections.at(-1), LABELS.length);
});

test('#1424: a drag from the bottom right corner up to the top left draws the same box, kept on the image', () => {
  const { canvas, editor, changes } = make({ currentClass: () => 'cat' });
  editor.setTool('box');
  pointer('pointerdown', canvas.layers.labels, 150, 90);
  pointer('pointermove', canvas.layers.labels, 100, 40);
  pointer('pointerup', canvas.layers.labels, 100, 40);
  pointer('pointerdown', canvas.layers.labels, 150, 90);
  pointer('pointermove', canvas.layers.labels, 500, 500);
  pointer('pointerup', canvas.layers.labels, 500, 500);
  assert.deepEqual(changes[0].labels.at(-1).bbox.map((v) => Math.round(v * 1000) / 1000), [0.5, 0.4, 0.25, 0.5]);
  assert.deepEqual(changes[1].labels.at(-1).bbox.map((v) => Math.round(v * 1000) / 1000), [0.75, 0.9, 0.25, 0.1]);
});

test('#1424: two clicks draw a box; a box under the minimum size and a drawn box in the select tool are not made', () => {
  const { canvas, editor, changes } = make({ currentClass: () => 'cat' });
  pointer('pointerdown', canvas.layers.labels, 100, 50);
  pointer('pointerup', canvas.layers.labels, 140, 80);
  assert.equal(changes.length, 0, 'the select tool does not draw');
  editor.setTool('box');
  pointer('pointerdown', canvas.layers.labels, 20, 20);
  pointer('pointerup', canvas.layers.labels, 20, 20);
  pointer('pointermove', canvas.layers.labels, 60, 60);
  assert.ok(canvas.layers.suggestions.querySelector('.shape-draft'), 'after the first click the box follows the pointer');
  pointer('pointerdown', canvas.layers.labels, 60, 60);
  pointer('pointerup', canvas.layers.labels, 60, 60);
  assert.deepEqual(changes[0].labels.at(-1).bbox.map((v) => Math.round(v * 1000) / 1000), [0.1, 0.2, 0.2, 0.4]);
  pointer('pointerdown', canvas.layers.labels, 20, 20);
  pointer('pointermove', canvas.layers.labels, 22, 21);
  pointer('pointerup', canvas.layers.labels, 22, 21);
  assert.equal(changes.length, 1, 'a box under the minimum size is dropped');
  assert.equal(editor.cancel(), true, 'the click left a box waiting for its second click');
});

test('#1424: Esc and another tool let a box in progress go; a read only layer does not draw', () => {
  const { canvas, editor, changes } = make({ currentClass: () => 'cat' });
  editor.setTool('box');
  pointer('pointerdown', canvas.layers.labels, 20, 20);
  pointer('pointermove', canvas.layers.labels, 80, 60);
  window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  pointer('pointerup', canvas.layers.labels, 80, 60);
  assert.equal(changes.length, 0);
  assert.equal(canvas.layers.suggestions.children.length, 0);
  pointer('pointerdown', canvas.layers.labels, 20, 20);
  pointer('pointermove', canvas.layers.labels, 80, 60);
  editor.setTool('select');
  pointer('pointerup', canvas.layers.labels, 80, 60);
  assert.equal(changes.length, 0);
  editor.setTool('box');
  editor.setEditable(false);
  pointer('pointerdown', canvas.layers.labels, 20, 20);
  pointer('pointermove', canvas.layers.labels, 80, 60);
  pointer('pointerup', canvas.layers.labels, 80, 60);
  assert.equal(changes.length, 0);
});

test('#1424: duplicating the selected box adds a plain copy a little apart and selects it', () => {
  const { editor, changes } = make();
  assert.equal(editor.duplicate(), false);
  editor.select(0);
  assert.equal(editor.duplicate(), true);
  const copy = changes[0].labels.at(-1);
  assert.deepEqual(Object.keys(copy).sort(), ['bbox', 'label']);
  assert.equal(copy.label, 'cat');
  assert.ok(copy.bbox[0] > 0.1 && copy.bbox[1] > 0.1);
  assert.equal(editor.selected(), LABELS.length);
});

test('#2054: the key listener of the window goes away with the canvas that left the page', () => {
  const press = () => window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'a', bubbles: true }));
  document.body.replaceChildren();
  press();   // the editors of the tests before, whose canvases left the page, let go now
  let live = 0;
  const add = window.addEventListener;
  const remove = window.removeEventListener;
  window.addEventListener = function spyAdd(type, ...rest) { if (type === 'keydown') live += 1; return add.call(this, type, ...rest); };
  window.removeEventListener = function spyRemove(type, ...rest) { if (type === 'keydown') live -= 1; return remove.call(this, type, ...rest); };
  try {
    make(); make(); make();   // each make() replaces the canvas of the one before
    press();
    assert.equal(live, 1, 'only the editor whose canvas is on the page keeps its listener');
  } finally {
    window.addEventListener = add;
    window.removeEventListener = remove;
  }
});

test('#1667: replace hands over labels made elsewhere (an attribute) as one change, and not when read only', () => {
  const { editor, changes } = make();
  const next = [{ ...LABELS[0], attributes: { occluded: false } }, LABELS[1], LABELS[2]];
  assert.equal(editor.replace(next), true);
  assert.deepEqual(changes.at(-1), { labels: next, key: 'a' });
  editor.setEditable(false);
  assert.equal(editor.replace(LABELS), false);
  assert.equal(changes.at(-1).labels, next);
});

test('#4366: a box started on one image is let go when another image shows, and kept when the same image shows again', () => {
  const { canvas, editor, changes } = make({ currentClass: () => 'cat' });
  editor.setTool('box');
  pointer('pointerdown', canvas.layers.labels, 20, 20);
  pointer('pointerup', canvas.layers.labels, 20, 20);
  editor.show(LABELS, { key: 'a', size: { width: 200, height: 100 } });
  pointer('pointerdown', canvas.layers.labels, 60, 60);
  pointer('pointerup', canvas.layers.labels, 60, 60);
  assert.equal(changes.length, 1, 'a save answered on the same image keeps the first corner');
  pointer('pointerdown', canvas.layers.labels, 20, 20);
  pointer('pointerup', canvas.layers.labels, 20, 20);
  editor.show([], { key: 'b', size: { width: 200, height: 100 } });
  assert.equal(canvas.layers.suggestions.querySelector('.shape-draft'), null, 'the box in progress leaves the screen');
  pointer('pointerdown', canvas.layers.labels, 60, 60);
  pointer('pointerup', canvas.layers.labels, 60, 60);
  assert.equal(changes.length, 1, 'the click on the other image ends no box');
  assert.equal(editor.cancel(), true, 'it starts a new box there');
});

test('#4369: picking the Box tool again keeps the box waiting for its second click', () => {
  const { canvas, editor, changes } = make({ currentClass: () => 'cat' });
  editor.setTool('box');
  pointer('pointerdown', canvas.layers.labels, 20, 20);
  pointer('pointerup', canvas.layers.labels, 20, 20);
  editor.setTool('box');
  pointer('pointerdown', canvas.layers.labels, 60, 60);
  pointer('pointerup', canvas.layers.labels, 60, 60);
  assert.equal(changes.length, 1, 'the second click ends the box');
});

test('#4362: a box of a track shows its ID by its name, and a box filled between keyframes is drawn apart and says why', () => {
  const canvas = fakeCanvas();
  const editor = createShapeEditor({ canvas, classes: ['cat'], onChange: () => {} });
  editor.show([{ label: 'cat', bbox: [0, 0, 0.5, 0.5], track: 3 }, { label: 'cat', bbox: [0.5, 0.5, 0.2, 0.2], track: 4, interpolated: true }], { key: 'a' });
  const [key, filled] = [0, 1].map((place) => canvas.layers.labels.querySelector(`[data-place="${place}"]`));
  assert.equal(key.querySelector('.shape-tag').textContent, 'cat ID 3');
  assert.equal(key.classList.contains('is-interpolated'), false);
  assert.equal(key.title, '');
  assert.equal(filled.classList.contains('is-interpolated'), true);
  assert.equal(filled.getAttribute('aria-label'), 'cat, box 2, track 4, filled between keyframes');
  assert.equal(filled.title, 'cat, box 2, track 4, filled between keyframes. It does not teach until you move it, resize it or confirm it.');
});
