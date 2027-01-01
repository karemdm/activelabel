import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><button id="btn"></button><input id="field"></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { createHotkeys } = await import('../../../../src/activelabel/web/static/js/shell/hotkeys.js');
const v = await import('../../../../src/activelabel/web/static/js/cv/annotator/view_keys.js');

setMessages({
  'annotator.key_space': 'Space (hold)', 'annotator.key_pan': 'Drag the image, with any tool', 'annotator.key_pan_image': 'Drag the image', 'annotator.key_hide': 'Hide the shapes', 'annotator.key_fill': 'Fill',
  'annotator.key_tab': 'Next shape', 'annotator.key_tool_back': 'Back to Select', 'annotator.shapes_hidden': 'Shapes hidden', 'annotator.shapes_shown': 'Shapes shown',
  'annotator.fill_value': 'Fill {value}%',
}, 'en');

/** A canvas with two shapes that take the focus, and a record of the pan. */
function canvasWithShapes() {
  const element = document.createElement('div');
  element.className = 'canvas';
  element.tabIndex = -1;
  for (const place of [0, 1]) {
    const shape = document.createElement('div');
    Object.assign(shape.dataset, { place: String(place) });
    shape.tabIndex = 0;
    shape.setAttribute('role', 'button');   // as the shapes of the editors
    element.append(shape);
  }
  document.body.append(element);
  const pans = [];
  return { element, setPan: (on) => pans.push(on), pans };
}

/** An editor with `count` shapes. */
function editor(count = 2) {
  let selected = null;
  return { labels: () => Array.from({ length: count }), selected: () => selected, select: (p) => { selected = p; } };
}

/** Sends a key event of `type` on `target`; returns it. */
function send(type, init, target = document.body) {
  const event = new window.KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

/** The page keys with the view keys on them. */
function mount(o) {
  localStorage.clear();
  const keys = createHotkeys();
  const view = v.createViewKeys({ doc: document, ...o });
  keys.register('annotator', view.bindings);
  keys.activate('annotator');
  return { keys, view, stop: () => { keys.destroy(); view.destroy(); o.canvas.element.remove(); } };
}

test('#1662: Tab goes round the shapes, Shift + Tab goes back, and nothing is taken without shapes', () => {
  assert.equal(v.nextPlace(3, null, false), 0);
  assert.equal(v.nextPlace(3, null, true), 2);
  assert.equal(v.nextPlace(3, 2, false), 0);
  assert.equal(v.nextPlace(3, 0, true), 2);
  assert.equal(v.nextPlace(3, 7, false), 0, 'a place that left the list starts again');
  assert.equal(v.nextPlace(0, null, false), null);
});

test('#1662: Space held drags the image (also on a shape, which is a button) and letting go ends it', () => {
  const canvas = canvasWithShapes();
  const { stop } = mount({ canvas, task: 'detection', shapes: editor() });
  assert.equal(send('keydown', { code: 'Space', key: ' ' }).defaultPrevented, true);
  send('keyup', { code: 'Space', key: ' ' });
  const shape = canvas.element.querySelector('[data-place="1"]');
  assert.equal(send('keydown', { code: 'Space', key: ' ' }, shape).defaultPrevented, true, 'a shape has the focus');
  send('keydown', { code: 'Space', key: ' ', repeat: true }, shape);
  send('keyup', { code: 'Space', key: ' ' }, shape);
  assert.deepEqual(canvas.pans, [true, false, true, false], 'a held key starts the pan once');
  assert.equal(send('keydown', { code: 'Space', key: ' ' }, document.getElementById('btn')).defaultPrevented, false, 'Space still presses a button');
  assert.equal(send('keydown', { code: 'Space', key: ' ' }, document.getElementById('field')).defaultPrevented, false, 'and types in a field');
  assert.deepEqual(canvas.pans, [true, false, true, false]);
  stop();
});

test('#1662: H taps hide and show every shape; a hold shows them again on release', () => {
  const canvas = canvasWithShapes();
  const said = [];
  let clock = 0;
  const { view, stop } = mount({ canvas, task: 'detection', shapes: editor(), announce: (text) => said.push(text), now: () => clock });
  assert.equal(canvas.element.dataset.shapes, 'shown');
  send('keydown', { code: 'KeyH', key: 'h' });
  clock = 100;
  send('keyup', { code: 'KeyH', key: 'h' });
  assert.equal(canvas.element.dataset.shapes, 'hidden', 'a tap keeps them hidden');
  send('keydown', { code: 'KeyH', key: 'h' });
  send('keyup', { code: 'KeyH', key: 'h' });
  assert.equal(view.hidden(), false);
  send('keydown', { code: 'KeyH', key: 'h' });
  clock += v.HOLD_MS + 50;
  send('keyup', { code: 'KeyH', key: 'h' });
  assert.equal(canvas.element.dataset.shapes, 'shown', 'held: back on release');
  assert.deepEqual(said, ['Shapes hidden', 'Shapes shown', 'Shapes hidden']);
  stop();
});

test('#4082: O steps the fill 0, 20, 35, 70, 100 and back to 0; boxes start at 0, polygons at 20, keypoints have no O', () => {
  const boxes = canvasWithShapes();
  const seen = [];
  const one = mount({ canvas: boxes, task: 'detection', shapes: editor(), onFill: (value) => seen.push(value) });
  assert.equal(boxes.element.dataset.fill, 'off');
  assert.equal(boxes.element.style.getPropertyValue('--fill'), '0%');
  for (let i = 0; i < 5; i += 1) send('keydown', { code: 'KeyO', key: 'o' });
  assert.deepEqual(seen, [0, 20, 35, 70, 100, 0], 'the Fill button is told each step');
  assert.equal(boxes.element.dataset.fill, 'off');
  send('keydown', { code: 'KeyO', key: 'o' });
  assert.equal(boxes.element.dataset.fill, 'on');
  assert.equal(boxes.element.style.getPropertyValue('--fill'), '20%');
  one.stop();
  const polygons = canvasWithShapes();
  const two = mount({ canvas: polygons, task: 'segmentation', shapes: editor() });
  assert.equal(polygons.element.dataset.fill, 'on');
  assert.equal(two.view.fill(), 20);
  two.view.stepFill();
  assert.equal(two.view.fill(), 35, 'the Fill button steps as O');
  two.stop();
  const points = canvasWithShapes();
  const three = mount({ canvas: points, task: 'keypoints', shapes: editor() });
  assert.equal(three.keys.list().some((k) => k.id === 'annotator.fill'), false);
  three.stop();
});

test('#1662: Tab selects the next shape and puts the focus on it, only from the canvas', () => {
  const canvas = canvasWithShapes();
  const shapes = editor();
  const { keys, stop } = mount({ canvas, task: 'detection', shapes });
  assert.equal(send('keydown', { code: 'Tab', key: 'Tab' }).defaultPrevented, true);
  assert.equal(shapes.selected(), 0);
  assert.equal(document.activeElement, canvas.element.querySelector('[data-place="0"]'));
  send('keydown', { code: 'Tab', key: 'Tab', shiftKey: true }, document.activeElement);
  assert.equal(shapes.selected(), 1, 'Shift + Tab goes round backwards');
  assert.equal(send('keydown', { code: 'Tab', key: 'Tab' }, document.getElementById('btn')).defaultPrevented, false, 'from a button Tab moves the focus');
  assert.equal(keys.list().filter((k) => k.label === 'Tab / Shift + Tab').length, 1, 'one line in the help');
  stop();
});

test('#1662: Esc goes back to the Select tool, and leaves the key alone once it is there', () => {
  const canvas = canvasWithShapes();
  let tool = 'box';
  const { stop } = mount({ canvas, task: 'detection', shapes: editor(), tool: () => tool, pickTool: (id) => { tool = id; } });
  assert.equal(send('keydown', { code: 'Escape', key: 'Escape' }).defaultPrevented, true);
  assert.equal(tool, 'select');
  assert.equal(send('keydown', { code: 'Escape', key: 'Escape' }).defaultPrevented, false, 'free for full screen');
  stop();
});

test('#1662: without shapes (classification) only Space is offered, and the help names it', () => {
  const canvas = canvasWithShapes();
  const { keys, stop } = mount({ canvas, task: 'classification' });
  assert.deepEqual(keys.list().map((k) => [k.id, k.label]), [['annotator.pan', 'Space (hold)']]);
  assert.equal(keys.list()[0].description, 'Drag the image', 'no tool to name in classification');
  assert.equal(send('keydown', { code: 'KeyH', key: 'h' }).defaultPrevented, false);
  stop();
});

test('#1662: the pan ends when the window loses the focus, and destroy stops listening', () => {
  const canvas = canvasWithShapes();
  const { stop } = mount({ canvas, task: 'detection', shapes: editor() });
  send('keydown', { code: 'Space', key: ' ' });
  window.dispatchEvent(new window.Event('blur'));
  assert.deepEqual(canvas.pans, [true, false]);
  const shape = canvas.element.querySelector('[data-place="0"]');
  stop();
  document.body.append(canvas.element);
  assert.equal(send('keydown', { code: 'Space', key: ' ' }, shape).defaultPrevented, false);
  assert.deepEqual(canvas.pans, [true, false]);
  canvas.element.remove();
});

test('annot r3: Tab skips a shape hidden from the Shapes tab, takes none while every shape is hidden, and the eye of the tab acts as H', () => {
  const canvas = canvasWithShapes();
  const shapes = editor(3);
  const told = [];
  const { view, stop } = mount({ canvas, task: 'detection', shapes, visible: (place) => place !== 1, onHidden: (hidden) => told.push(hidden) });
  send('keydown', { code: 'Tab', key: 'Tab' });
  assert.equal(shapes.selected(), 0);
  send('keydown', { code: 'Tab', key: 'Tab' }, document.activeElement);
  assert.equal(shapes.selected(), 2, 'the hidden shape 1 is skipped');
  view.toggleHidden();
  assert.equal(canvas.element.dataset.shapes, 'hidden');
  send('keydown', { code: 'Tab', key: 'Tab' });
  assert.equal(shapes.selected(), 2, 'nothing on screen: Tab takes no shape');
  view.toggleHidden();
  assert.deepEqual(told, [true, false]);
  stop();
});

test('annot r3: Tab takes no shape when every shape is hidden from the Shapes tab', () => {
  const canvas = canvasWithShapes();
  const shapes = editor(2);
  const { stop } = mount({ canvas, task: 'detection', shapes, visible: () => false });
  send('keydown', { code: 'Tab', key: 'Tab' });
  assert.equal(shapes.selected(), null);
  stop();
});
