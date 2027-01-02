import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
/** A stand-in 2D context: what was drawn is kept, and every pixel reads as painted. */
const drawn = [];
window.HTMLCanvasElement.prototype.getContext = function getContext() {
  const canvas = this;
  return new Proxy({}, {
    get(target, prop) {
      if (prop === 'getImageData') return (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4).fill(255) });
      if (prop in target) return target[prop];
      return (...args) => drawn.push([canvas, prop, args]);
    },
    set(target, prop, value) { target[prop] = value; return true; },
  });
};
const { createBrushTool } = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/brush_tool.js');
const { SIZE_KEY, SMOOTH_KEY } = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/brush_mask.js');

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const ring = (x, y, w, h) => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];

/** A tool on a stand-in canvas (200 × 100 px on screen) of a 400 × 200 image. */
function make({ labels = [], selected = null, editable = true, objects = null, image = () => 'img1', current = () => labels, hold = null } = {}) {
  document.body.replaceChildren();   // the tools of earlier tests let the keys go once their canvas is gone
  const element = document.createElement('div');
  document.body.append(element);
  const layers = { labels: document.createElement('div'), suggestions: document.createElement('div') };
  for (const layer of Object.values(layers)) { element.append(layer); layer.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 100 }); }
  const calls = [];
  const committed = [];
  const api = { outline: async (mask, simplify) => { calls.push([mask.size, simplify]); if (hold) await hold; return { objects: objects ?? [{ polygons: [ring(0.4, 0.4, 0.2, 0.2)], holes: [] }] }; } };
  const tool = createBrushTool({
    canvas: { element, layer: (name) => layers[name] }, api, image, size: () => ({ width: 400, height: 200 }),
    labels: current, selected: () => selected, editable: () => editable, currentClass: () => 'dog', commit: (out, last) => committed.push([out, last]),
  });
  element.append(tool.panel);
  return { tool, element, layers, calls, committed };
}
const press = (target, type, x, y, button = 0, extra = {}) => {
  const event = new window.MouseEvent(type, { bubbles: true, cancelable: true, button, clientX: x, clientY: y, ...extra });
  Object.defineProperty(event, 'pointerId', { value: 1 });
  target.dispatchEvent(event);
  return event;
};
const key = (code) => window.dispatchEvent(new window.KeyboardEvent('keydown', { code, key: code, bubbles: true, cancelable: true }));

test('#1664: R paints a new polygon in the current class, outlined once on release', async () => {
  const { tool, element, layers, calls, committed } = make();
  tool.setTool('brush');
  assert.equal(element.classList.contains('is-brush'), true);
  assert.equal(tool.panel.hidden, false);
  const down = press(element, 'pointerdown', 100, 50);
  assert.equal(down.defaultPrevented, true, 'the canvas does not pan');
  press(window, 'pointermove', 120, 60);
  assert.ok(layers.suggestions.querySelector('.brush-preview'), 'the stroke is shown while painting');
  assert.ok(layers.suggestions.querySelector('.brush-ring'));
  press(window, 'pointerup', 120, 60);
  await settle();
  assert.deepEqual(calls, [[[200, 400], 0.004]]);
  assert.equal(committed.length, 1);
  assert.equal(committed[0][0][0].label, 'dog');
  assert.equal(committed[0][1], 0, 'the new polygon is selected');
});

test('#1664: the eraser takes from the polygons under it; on nothing it does nothing', async () => {
  const labels = [{ label: 'cat', polygons: [ring(0.4, 0.4, 0.2, 0.2)], bbox: [0.4, 0.4, 0.2, 0.2] }];
  const { tool, element, calls, committed } = make({ labels });
  tool.setTool('eraser');
  press(element, 'pointerdown', 10, 10);
  press(window, 'pointerup', 10, 10);
  await settle();
  assert.equal(calls.length, 0);
  press(element, 'pointerdown', 100, 50);
  press(window, 'pointerup', 100, 50);
  await settle();
  assert.equal(calls.length, 1);
  assert.equal(committed[0][0][0].label, 'cat', 'the polygon keeps its class');
  assert.ok(drawn.some(([, prop]) => prop === 'fill'), 'the polygon was painted on the grid first');
});

test('#3322: an eraser stroke that cuts a polygon in two leaves two objects of its class and says so', async () => {
  const labels = [{ label: 'cat', polygons: [ring(0.4, 0.4, 0.2, 0.2)], bbox: [0.4, 0.4, 0.2, 0.2] }];
  const objects = [{ polygons: [ring(0.4, 0.4, 0.08, 0.2)] }, { polygons: [ring(0.52, 0.4, 0.08, 0.2)] }];
  const box = document.createElement('div');
  box.id = 'toasts';
  const { tool, element, committed } = make({ labels, objects });
  document.body.append(box);
  tool.setTool('eraser');
  press(element, 'pointerdown', 100, 50);
  press(window, 'pointerup', 100, 50);
  await settle();
  assert.deepEqual(committed[0][0].map((lb) => lb.label), ['cat', 'cat'], 'one change: one Ctrl+Z gives the object back');
  assert.equal(box.querySelectorAll('.toast').length, 1, 'a short message says the object was split');
});

test('#1664: the right button erases with the brush, and the selected polygon is the one painted', async () => {
  const labels = [{ label: 'cat', polygons: [ring(0, 0, 0.1, 0.1)], bbox: [0, 0, 0.1, 0.1] }];
  const { tool, element, committed } = make({ labels, selected: 0 });
  tool.setTool('brush');
  press(element, 'pointerdown', 100, 50, 2);
  assert.equal(tool.state.stroke.erase, true);
  assert.deepEqual(tool.state.stroke.grids.map((g) => g.place), [0]);
  press(window, 'pointerup', 100, 50, 2);
  await settle();
  assert.equal(committed.length, 1);
});

test('#1664: Shift + click paints a straight line from where the last stroke ended', async () => {
  const { tool, element } = make();
  tool.setTool('brush');
  press(element, 'pointerdown', 20, 20);
  press(window, 'pointerup', 20, 20);
  await settle();
  press(element, 'pointerdown', 180, 80, 0, { shiftKey: true });
  assert.deepEqual(tool.state.stroke.points, [[0.1, 0.2], [0.9, 0.8]]);
  press(window, 'pointerup', 180, 80);
  await settle();
});

test('#1664: [ and ] change the brush, kept for the next visit; Esc lets a stroke go; other tools and read-only leave the press', () => {
  const { tool, element } = make();
  tool.setTool('brush');
  const before = tool.size();
  key('BracketRight');
  assert.ok(tool.size() > before);
  assert.equal(localStorage.getItem(SIZE_KEY), String(tool.size()));
  key('BracketLeft');
  assert.equal(tool.size(), before);
  press(element, 'pointerdown', 50, 50);
  key('Escape');
  assert.equal(tool.state.stroke, null);
  tool.setTool('select');
  assert.equal(press(element, 'pointerdown', 50, 50).defaultPrevented, false);
  assert.equal(tool.panel.hidden, true);
  const locked = make({ editable: false });   // (the canvas above is gone now)
  locked.tool.setTool('brush');
  assert.equal(press(locked.element, 'pointerdown', 50, 50).defaultPrevented, false);
});

test('#3326: Fill holes (the panel button) fills the selected polygon as one change, and says why when it cannot', () => {
  const box = document.createElement('div');
  box.id = 'toasts';
  const ringed = { label: 'cat', polygons: [ring(0.1, 0.1, 0.5, 0.5)], holes: [ring(0.2, 0.2, 0.1, 0.1)], bbox: [0.1, 0.1, 0.5, 0.5] };
  const { tool, committed } = make({ labels: [ringed], selected: 0 });
  document.body.append(box);
  tool.setTool('brush');
  const button = tool.panel.querySelector('.brush-holes');
  assert.equal(button.getAttribute('aria-keyshortcuts'), 'Shift+F');
  button.click();
  assert.equal(committed.length, 1);
  assert.equal('holes' in committed[0][0][0], false, 'the ring became a disc');
  assert.equal(committed[0][1], 0, 'the polygon stays selected');
  const none = make({ labels: [{ label: 'cat', polygons: [ring(0.1, 0.1, 0.5, 0.5)], bbox: [0.1, 0.1, 0.5, 0.5] }], selected: 0 });
  document.body.append(box);
  assert.equal(none.tool.fillHoles(), false);
  assert.equal(none.committed.length, 0);
  assert.equal(make({ labels: [ringed] }).tool.fillHoles(), false, 'nothing selected');
});

test('#4088: the brush options sit in one row (size, Smooth strokes, Fill holes); Smooth strokes is kept and trails the stroke', () => {
  localStorage.setItem(SMOOTH_KEY, '0');
  const plain = make();
  plain.tool.setTool('brush');
  const fields = [...plain.tool.panel.querySelectorAll('.brush-field')];
  assert.equal(fields.length, 2);
  assert.equal(plain.tool.panel.querySelector('.brush-hint'), null, 'what a stroke does is said under the image');
  press(plain.element, 'pointerdown', 100, 50);
  press(window, 'pointermove', 140, 50);
  assert.deepEqual(plain.tool.state.stroke.points.at(-1), [0.7, 0.5], 'level 0: on the pointer');
  key('Escape');
  const slider = plain.tool.panel.querySelector('.brush-smooth-slider');
  slider.value = '6';
  slider.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(localStorage.getItem(SMOOTH_KEY), '6');
  assert.equal(plain.tool.panel.querySelector('.brush-smooth-value').textContent, '6');
  const smooth = make();
  smooth.tool.setTool('brush');
  press(smooth.element, 'pointerdown', 100, 50);
  press(window, 'pointermove', 140, 50);
  const x = smooth.tool.state.stroke.points.at(-1)[0];
  assert.ok(x > 0.5 && x < 0.7, 'level 6: behind the pointer');
  key('Escape');
  localStorage.removeItem(SMOOTH_KEY);
});

test('#4491: the size says only its name, as Continuous Learning; its keys are in the tooltip, so the strip keeps one line', () => {
  const { tool } = make();
  tool.setTool('brush');
  const size = tool.panel.querySelector('.brush-size');
  assert.equal(size.querySelector('span').textContent, 'shapes.brush_size');
  assert.equal(size.title, 'shapes.brush_size_hint');
  assert.equal(size.querySelector('input').getAttribute('aria-keyshortcuts'), '[ ]');
});

/** A stroke on the selected polygon whose outline answers only once `release` is called; `toasts` holds the messages. */
function heldStroke(o) {
  let release;
  const hold = new Promise((resolve) => { release = resolve; });
  const made = make({ hold, ...o });
  const toasts = document.createElement('div');
  toasts.id = 'toasts';
  document.body.append(toasts);
  made.tool.setTool('brush');
  press(made.element, 'pointerdown', 100, 50);
  press(window, 'pointerup', 100, 50);
  return { ...made, toasts, release: () => release() };
}

test('#4368: a stroke whose image is left before it is outlined is dropped, and a message says so', async () => {
  let shown = 'img1';
  const { committed, toasts, release } = heldStroke({ image: () => shown });
  shown = 'img2';
  release();
  await settle();
  assert.equal(committed.length, 0, 'nothing lands on the other image');
  assert.equal(toasts.querySelectorAll('.toast').length, 1, 'the stroke is not lost silently');
});

test('#4368: a stroke whose polygons changed before it is outlined is dropped; a save that gives the same polygons back keeps it', async () => {
  const cat = { label: 'cat', polygons: [ring(0.4, 0.4, 0.2, 0.2)], bbox: [0.4, 0.4, 0.2, 0.2] };
  const dog = { label: 'dog', polygons: [ring(0, 0, 0.1, 0.1)], bbox: [0, 0, 0.1, 0.1] };
  let now = [dog, cat];
  const moved = heldStroke({ selected: 1, current: () => now });
  now = [cat];   // the first object deleted meanwhile: place 1 is no longer the cat
  moved.release();
  await settle();
  assert.equal(moved.committed.length, 0, 'the stroke goes to no other object');
  assert.equal(moved.toasts.querySelectorAll('.toast').length, 1);
  now = [dog, cat];
  const saved = heldStroke({ selected: 1, current: () => now });
  now = structuredClone([dog, cat]);   // the save answered: the same polygons, new objects
  saved.release();
  await settle();
  assert.equal(saved.committed.length, 1, 'the stroke is kept');
  assert.equal(saved.committed[0][0][1].label, 'cat');
});

test('#4369: picking the Brush again while painting keeps the stroke', () => {
  const { tool, element } = make();
  tool.setTool('brush');
  press(element, 'pointerdown', 100, 50);
  tool.setTool('brush');
  assert.ok(tool.state.stroke, 'the stroke goes on');
  tool.setTool('eraser');
  assert.equal(tool.state.stroke, null, 'another tool lets it go');
});

test('#4488: a shape painted on a grid keeps an island in its hole: rings, holes cut out, then the island', async () => {
  const { shapeGrid } = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/brush_tool.js');
  const label = { label: 'dog', polygons: [ring(0.1, 0.1, 0.8, 0.8), ring(0.4, 0.4, 0.2, 0.2)], holes: [ring(0.3, 0.3, 0.4, 0.4)] };
  const canvas = shapeGrid({ width: 100, height: 100 }, label);
  const steps = drawn.filter(([c, prop]) => c === canvas && (prop === 'moveTo' || prop === 'fill')).map(([, prop, args]) => (prop === 'fill' ? 'fill' : args.join(',')));
  assert.deepEqual(steps, ['10,10', 'fill', '30,30', 'fill', '40,40', 'fill'], 'the island is painted after the holes are cut');
});

test('#4513: an island read from a mask keeps the hole inside it, and the island in that hole shows', async () => {
  const { shapeGrid } = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/brush_tool.js');
  const label = { label: 'dog', polygons: [ring(0, 0, 1, 1), ring(0.25, 0.25, 0.5, 0.5), ring(0.4375, 0.4375, 0.125, 0.125)], holes: [ring(0.125, 0.125, 0.75, 0.75), ring(0.375, 0.375, 0.25, 0.25)] };
  const canvas = shapeGrid({ width: 100, height: 100 }, label);
  const steps = drawn.filter(([c, prop]) => c === canvas && (prop === 'moveTo' || prop === 'fill')).map(([, prop, args]) => (prop === 'fill' ? 'fill' : args.join(',')));
  assert.deepEqual(steps, ['0,0', 'fill', '12.5,12.5', '37.5,37.5', 'fill', '25,25', 'fill', '37.5,37.5', 'fill', '43.75,43.75', 'fill'], 'outermost first, each ring less the holes that do not hold it');
});
