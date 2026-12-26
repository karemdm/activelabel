import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
window.HTMLCanvasElement.prototype.getContext = () => new Proxy({}, { get: () => () => {} });
const SHAPES = '../../../../../src/activelabel/web/static/js/cv/annotator/shapes/';
const { listenWhileConnected } = await import(`${SHAPES}window_listeners.js`);
const { createBrushTool } = await import(`${SHAPES}brush_tool.js`);
const { createSamTool } = await import(`${SHAPES}sam_tool.js`);
const { createPolygonEditor } = await import(`${SHAPES}polygon_editor.js`);
const { createShapeEditor } = await import(`${SHAPES}shape_editor.js`);

/** Counts the listeners the window holds now, by watching what is added and removed. */
function watchWindow() {
  const add = window.addEventListener.bind(window);
  const remove = window.removeEventListener.bind(window);
  window.addEventListener = (type, fn, capture) => { add(type, fn, capture); window.__count = (window.__count ?? 0) + 1; };
  window.removeEventListener = (type, fn, capture) => { remove(type, fn, capture); window.__count -= 1; };
  window.__count = 0;
  return () => window.__count;
}
const count = watchWindow();

/** A stand-in canvas: an element with the layers a tool asks for. */
function fakeCanvas() {
  const element = document.createElement('div');
  const layers = Object.fromEntries(['labels', 'suggestions', 'handles'].map((name) => [name, document.createElement('div')]));
  element.append(...Object.values(layers));
  document.body.append(element);
  return { element, layer: (name) => layers[name] };
}
const makers = {
  brush: (canvas) => createBrushTool({ canvas, api: {}, image: () => 'a', size: () => null, labels: () => [], selected: () => null, editable: () => true, currentClass: () => 'x', commit: () => {} }),
  sam: (canvas) => createSamTool({ canvas, api: { close: async () => {} }, image: () => 'a', upcoming: () => [], currentClass: () => 'x', labels: () => [], commit: () => {}, target: () => null }),
  polygons: (canvas) => createPolygonEditor({ canvas, classes: ['x'], onChange: () => {} }),
  boxes: (canvas) => createShapeEditor({ canvas, classes: ['x'], onChange: () => {} }),
};

test('the first event after the owner left the page removes every listener, and is not handled', () => {
  const owner = document.createElement('div');
  document.body.append(owner);
  const seen = [];
  const before = count();
  const off = listenWhileConnected(owner, [['pointermove', () => seen.push('move')], ['keydown', () => seen.push('key'), true]]);
  assert.equal(count(), before + 2);
  window.dispatchEvent(new window.Event('pointermove'));
  assert.deepEqual(seen, ['move']);
  owner.remove();
  window.dispatchEvent(new window.Event('pointermove'));
  assert.deepEqual(seen, ['move'], 'nothing is handled once the owner is gone');
  assert.equal(count(), before, 'all of them are gone at once');
  off();   // asking again is harmless
  assert.equal(count(), before);
});

test('the returned function removes them at once', () => {
  const owner = document.createElement('div');
  document.body.append(owner);
  const before = count();
  const off = listenWhileConnected(owner, [['pointerup', () => {}], ['pointercancel', () => {}]]);
  off();
  assert.equal(count(), before);
  owner.remove();
});

for (const [name, make] of Object.entries(makers)) {
  test(`${name}: made 25 times, every window listener is gone once the canvases left the page and a key was pressed`, () => {
    document.body.replaceChildren();
    const before = count();
    for (let i = 0; i < 25; i += 1) make(fakeCanvas());
    assert.ok(count() > before, 'the tool listens on the window');
    document.body.replaceChildren();
    for (const type of ['pointermove', 'pointerup', 'pointercancel', 'keydown']) window.dispatchEvent(new window.Event(type));
    assert.equal(count(), before, 'nothing stays on the window');
  });
}
