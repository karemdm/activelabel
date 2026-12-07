import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
Object.defineProperty(globalThis, 'document', { value: window.document, configurable: true, writable: true });
const { MAX_ZOOM, clampView, transformOf, zoomAt, zoomable } = await import('../../../src/activelabel/web/static/js/cv/zoom.js');

test('#864: zooming keeps the point under the pointer, and the zoom stays between 1 and 8 times', () => {
  const v = zoomAt({ s: 1, x: 0, y: 0 }, 2, 100, 50, 400, 200);
  assert.deepEqual(v, { s: 2, x: -100, y: -50 });   // the point (100, 50) is still at (100, 50)
  assert.equal(zoomAt(v, 100, 0, 0, 400, 200).s, MAX_ZOOM);
  assert.deepEqual(zoomAt(v, 0.1, 0, 0, 400, 200), { s: 1, x: 0, y: 0 });
});

test('#864: a zoomed image cannot be dragged past its edges', () => {
  assert.deepEqual(clampView({ s: 2, x: 50, y: -500 }, 400, 200), { s: 2, x: 0, y: -200 });
  assert.equal(transformOf({ s: 1, x: 0, y: 0 }), '');
  assert.equal(transformOf({ s: 2, x: -10, y: -20 }), 'translate(-10px, -20px) scale(2)');
});

test('#864: the buttons zoom around the centre and fit brings the whole image back', () => {
  const frame = document.createElement('div');
  const target = document.createElement('div');
  frame.append(target);
  Object.defineProperty(frame, 'clientWidth', { value: 400 });
  Object.defineProperty(frame, 'clientHeight', { value: 200 });
  const seen = [];
  const zoom = zoomable(frame, target, { onChange: (v) => seen.push(v.s) });
  zoom.zoomBy(2);
  assert.deepEqual(zoom.view(), { s: 2, x: -200, y: -100 });
  assert.equal(target.style.transform, 'translate(-200px, -100px) scale(2)');
  assert.ok(frame.classList.contains('is-zoomed'));
  zoom.fit();
  assert.equal(target.style.transform, '');
  assert.ok(!frame.classList.contains('is-zoomed'));
  assert.deepEqual(seen, [2, 1]);
});
