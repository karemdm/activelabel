import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
Object.defineProperty(globalThis, 'document', { value: window.document, configurable: true, writable: true });
const { MAX_ZOOM, clampView, transformOf, zoomAt, zoomable } = await import('../../../../src/activelabel/web/static/js/cv/images/zoom.js');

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

/* ---- the wheel, the drag and the pinch (#853) ---- */

/** A frame of 400 x 200 at the page origin, with its zoomable and a record of the views it reported. */
function makeFrame() {
  const frame = document.createElement('div');
  const target = document.createElement('div');
  frame.append(target);
  Object.defineProperty(frame, 'clientWidth', { value: 400 });
  Object.defineProperty(frame, 'clientHeight', { value: 200 });
  frame.getBoundingClientRect = () => ({ left: 0, top: 0, right: 400, bottom: 200, width: 400, height: 200 });
  frame.setPointerCapture = () => {};
  const seen = [];
  const zoom = zoomable(frame, target, { onChange: (v) => seen.push({ ...v }) });
  return { frame, target, zoom, seen };
}

/** A pointer event of the kind `type` (jsdom has no PointerEvent: a plain event with the fields the code reads). */
function pointer(type, id, x, y) {
  const e = new window.Event(type, { bubbles: true, cancelable: true });
  Object.assign(e, { pointerId: id, clientX: x, clientY: y });
  return e;
}

test('#853: the wheel zooms around the pointer, in on a negative delta and out on a positive one, and stops the page scrolling', () => {
  const { frame, zoom } = makeFrame();
  const wheel = (deltaY, x, y) => {
    const e = new window.Event('wheel', { bubbles: true, cancelable: true });
    Object.assign(e, { deltaY, clientX: x, clientY: y });
    frame.dispatchEvent(e);
    return e;
  };
  const up = wheel(-100, 100, 50);
  assert.equal(up.defaultPrevented, true);
  assert.equal(zoom.view().s, 1.2);
  assert.ok(Math.abs(zoom.view().x - (100 - 100 * 1.2)) < 1e-9, 'the point under the pointer stays');
  wheel(100, 100, 50);
  assert.deepEqual(zoom.view(), { s: 1, x: 0, y: 0 }, 'back to the whole image');
  for (let i = 0; i < 40; i += 1) wheel(-100, 0, 0);
  assert.equal(zoom.view().s, 8, 'never more than 8 times');
});

test('#853: a zoomed image is dragged, inside its frame; at 1x a drag moves nothing', () => {
  const { frame, target, zoom, seen } = makeFrame();
  frame.dispatchEvent(pointer('pointerdown', 1, 200, 100));
  frame.dispatchEvent(pointer('pointermove', 1, 260, 130));
  assert.equal(seen.length, 0, 'nothing to move at 1x');
  frame.dispatchEvent(pointer('pointerup', 1, 260, 130));
  zoom.zoomBy(2);   // x: -200, y: -100
  frame.dispatchEvent(pointer('pointerdown', 1, 200, 100));
  frame.dispatchEvent(pointer('pointermove', 1, 150, 90));
  assert.deepEqual(zoom.view(), { s: 2, x: -250, y: -110 });
  frame.dispatchEvent(pointer('pointermove', 1, -500, -500));   // far past the edge
  assert.deepEqual(zoom.view(), { s: 2, x: -400, y: -200 });
  assert.match(target.style.transform, /scale\(2\)/);
  frame.dispatchEvent(pointer('pointerup', 1, 0, 0));
  frame.dispatchEvent(pointer('pointermove', 1, 300, 150));
  assert.deepEqual(zoom.view(), { s: 2, x: -400, y: -200 }, 'a pointer that went up moves nothing');
});

test('#853: two fingers pinch around their middle and lifting one ends the pinch', () => {
  const { frame, zoom } = makeFrame();
  frame.dispatchEvent(pointer('pointerdown', 1, 150, 100));
  frame.dispatchEvent(pointer('pointerdown', 2, 250, 100));   // 100 px apart, middle at (200, 100)
  frame.dispatchEvent(pointer('pointermove', 2, 350, 100));   // 200 px apart: twice as close
  assert.equal(zoom.view().s, 2);
  frame.dispatchEvent(pointer('pointermove', 2, 550, 100));   // 400 px apart: four times
  assert.equal(zoom.view().s, 4);
  frame.dispatchEvent(pointer('pointercancel', 2, 550, 100));
  frame.dispatchEvent(pointer('pointermove', 1, 100, 100));    // one finger now drags the zoomed image
  assert.equal(zoom.view().s, 4);
  assert.ok(zoom.view().x < 0 && zoom.view().x >= -1200);
});
