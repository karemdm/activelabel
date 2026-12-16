import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { createDrawer, pointOnImage } = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/shape_draw.js');

test('#1424: a point is read against the frame of the image and kept on it', () => {
  const layer = { getBoundingClientRect: () => ({ left: 10, top: 20, width: 100, height: 50 }) };
  assert.deepEqual(pointOnImage({ clientX: 60, clientY: 45 }, layer), { x: 0.5, y: 0.5 });
  assert.deepEqual(pointOnImage({ clientX: 500, clientY: 0 }, layer), { x: 1, y: 0 });
  assert.equal(pointOnImage({ clientX: 1, clientY: 1 }, { getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }) }), null);
  assert.equal(pointOnImage({ clientX: 1, clientY: 1 }, undefined), null);
});

test('#1424: the drawer ignores other buttons, reports a box in progress and lets it go', () => {
  const layers = { labels: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }) }, suggestions: document.createElement('div') };
  const boxes = [];
  const drawer = createDrawer({ canvas: { layer: (n) => layers[n], element: {} }, size: () => ({ width: 100, height: 100 }), done: (b) => boxes.push(b) });
  const ev = (x, y, o = {}) => ({ clientX: x, clientY: y, button: 0, pointerId: 1, target: {}, ...o });
  assert.equal(drawer.down(ev(10, 10, { button: 2 })), false);
  assert.equal(drawer.down(ev(10, 10)), true);
  assert.equal(drawer.active(), true);
  assert.equal(drawer.cancel(), true);
  assert.equal(drawer.cancel(), false);
  drawer.down(ev(10, 10));
  drawer.move(ev(50, 60));
  drawer.up(ev(50, 60));
  assert.deepEqual(boxes[0].map((v) => Math.round(v * 100) / 100), [0.1, 0.1, 0.4, 0.5]);
  assert.equal(drawer.active(), false);
});
