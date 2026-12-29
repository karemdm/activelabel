import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
const images = [];
class FakeImage {
  constructor() {
    this.listeners = {};
    images.push(this);
  }
  addEventListener(name, fn) {
    this.listeners[name] = fn;
  }
}
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Image: FakeImage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { createLabelCanvas, LAYERS } = await import('../../../../src/activelabel/web/static/js/cv/annotator/label_canvas.js');

/** A canvas in the page whose panel measures 800 x 600. */
function make(options) {
  const canvas = createLabelCanvas(options);
  document.body.append(canvas.element);
  canvas.element.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600 });
  return canvas;
}
const wheel = (canvas, deltaY, x = 400, y = 300) => {
  const event = new window.WheelEvent('wheel', { deltaY, clientX: x, clientY: y, cancelable: true, bubbles: true });
  canvas.element.dispatchEvent(event);
  return event;
};
const pointer = (canvas, type, id, x, y) => {
  const event = new window.MouseEvent(type, { clientX: x, clientY: y, bubbles: true });
  Object.assign(event, { pointerId: id, pointerType: 'mouse' });
  canvas.element.dispatchEvent(event);
};
const IMAGE = { thumb: 't.jpg', src: 'o.jpg', alt: 'a', width: 400, height: 600 };

test('#1418: the stack has the six layers, bottom to top, and the image is in the first', () => {
  const canvas = make();
  assert.deepEqual([...canvas.element.querySelectorAll('.canvas-layer')].map((n) => n.dataset.layer), LAYERS);
  assert.ok(canvas.layer('image').querySelector('img'));
  assert.equal(canvas.layer('handles').dataset.layer, 'handles');
  assert.equal(canvas.layer('nope'), undefined);
});

test('#1418: showing an image fits the frame to its ratio and shows the thumbnail before the original', () => {
  const canvas = make();
  canvas.show(IMAGE);
  const frame = canvas.element.querySelector('.canvas-frame');
  assert.equal(frame.style.inlineSize, '400px');
  assert.equal(frame.style.insetInlineStart, '200px');
  const img = canvas.element.querySelector('img');
  assert.equal(img.getAttribute('src'), 't.jpg');
  images.at(-1).listeners.load();
  assert.equal(img.getAttribute('src'), 'o.jpg');
  assert.equal(img.classList.contains('is-loading'), false);
});

test('#1418: a late original of a previous image is ignored, and a failure is reported once', () => {
  let failed = 0;
  const canvas = make({ onFail: () => { failed += 1; } });
  canvas.show(IMAGE);
  const first = images.at(-1);
  canvas.show({ ...IMAGE, src: 'p.jpg' });
  first.listeners.load();
  first.listeners.error();
  assert.equal(canvas.element.querySelector('img').getAttribute('src'), 't.jpg');
  assert.equal(failed, 0);
  images.at(-1).listeners.error();
  assert.equal(failed, 1);
});

test('#3167: until the thumbnail or the original is drawn the canvas waits, its shapes hidden, and a failure ends the wait', () => {
  const canvas = make({ onFail: () => {} });
  canvas.show(IMAGE);
  assert.equal(canvas.element.classList.contains('is-waiting'), true);
  assert.equal(canvas.element.getAttribute('aria-busy'), 'true');
  canvas.element.querySelector('img').dispatchEvent(new window.Event('load'));   // the thumbnail is drawn
  assert.equal(canvas.element.classList.contains('is-waiting'), false);
  assert.equal(canvas.element.hasAttribute('aria-busy'), false);
  canvas.show({ ...IMAGE, src: 'q.jpg' });
  assert.equal(canvas.element.classList.contains('is-waiting'), true);
  images.at(-1).listeners.error();
  assert.equal(canvas.element.classList.contains('is-waiting'), false, 'a broken image never leaves the spinner turning');
  canvas.show(IMAGE);
  canvas.clear();
  assert.equal(canvas.element.classList.contains('is-waiting'), false);
});

test('#1418: the wheel zooms towards the pointer, tells the caller and stops the page from scrolling', () => {
  const zooms = [];
  const canvas = make({ onZoom: (z) => zooms.push(z) });
  const event = wheel(canvas, -400, 600, 150);
  assert.equal(event.defaultPrevented, true);
  assert.ok(canvas.zoom() > 1);
  assert.ok(zooms.at(-1) > 1);
  assert.doesNotMatch(canvas.element.querySelector('.canvas-stage').style.transform, /scale\(/, 'the stage is moved, never scaled (#3562)');
  assert.equal(canvas.element.classList.contains('is-zoomed'), true);
  wheel(canvas, 100000);
  assert.equal(canvas.zoom(), 1);
});

test('#1418: the buttons zoom in and out, and fit goes back to 1', () => {
  const canvas = make();
  canvas.zoomBy(1);
  canvas.zoomBy(1);
  assert.ok(canvas.zoom() > 1.9);
  canvas.zoomBy(-1);
  assert.ok(canvas.zoom() < 1.5);
  canvas.fit();
  assert.equal(canvas.zoom(), 1);
  assert.equal(canvas.element.classList.contains('is-zoomed'), false);
});

test('#1418: a double click zooms in from fit and goes back to fit when zoomed', () => {
  const canvas = make();
  const click = () => canvas.element.dispatchEvent(new window.MouseEvent('dblclick', { clientX: 100, clientY: 100, bubbles: true }));
  click();
  assert.equal(canvas.zoom(), 2.5);
  click();
  assert.equal(canvas.zoom(), 1);
});

test('#1418: dragging pans a zoomed image and does nothing at fit', () => {
  const canvas = make();
  const stage = canvas.element.querySelector('.canvas-stage');
  const fitted = stage.style.transform;
  pointer(canvas, 'pointerdown', 1, 300, 300);
  pointer(canvas, 'pointermove', 1, 350, 330);
  pointer(canvas, 'pointerup', 1, 350, 330);
  assert.equal(stage.style.transform, fitted);
  canvas.zoomBy(1);
  canvas.zoomBy(1);
  const before = stage.style.transform;
  pointer(canvas, 'pointerdown', 1, 300, 300);
  pointer(canvas, 'pointermove', 1, 280, 290);
  pointer(canvas, 'pointerup', 1, 280, 290);
  assert.notEqual(stage.style.transform, before);
});

test('#1418: two fingers pinch to zoom', () => {
  const canvas = make();
  pointer(canvas, 'pointerdown', 1, 300, 300);
  pointer(canvas, 'pointerdown', 2, 500, 300);
  pointer(canvas, 'pointermove', 2, 700, 300);
  assert.ok(canvas.zoom() > 1.5);
  pointer(canvas, 'pointerup', 2, 700, 300);
  pointer(canvas, 'pointerup', 1, 300, 300);
});

test('#1418: clear takes the image away and goes back to fit', () => {
  const canvas = make();
  canvas.show(IMAGE);
  canvas.zoomBy(1);
  canvas.clear();
  assert.equal(canvas.zoom(), 1);
  assert.equal(canvas.element.querySelector('img').hasAttribute('src'), false);
  assert.equal(canvas.element.querySelector('img').classList.contains('is-empty'), true);   // no broken-picture icon (#3192)
  canvas.show(IMAGE);
  assert.equal(canvas.element.querySelector('img').classList.contains('is-empty'), false);
});

test('#1662: in pan mode a press drags the zoomed image before a tool above sees it, with a hand cursor', () => {
  const canvas = make();
  canvas.show(IMAGE);
  canvas.zoomBy(1);
  canvas.zoomBy(1);
  const stage = canvas.element.querySelector('.canvas-stage');
  const tool = canvas.layer('labels');
  let reached = 0;
  canvas.element.addEventListener('pointerdown', () => { reached += 1; }, true);   // a tool listening as the editors do
  tool.addEventListener('pointerdown', () => { reached += 1; });
  canvas.setPan(true);
  assert.equal(canvas.element.classList.contains('is-panning'), true);
  const before = stage.style.transform;
  const event = new window.MouseEvent('pointerdown', { clientX: 400, clientY: 300, bubbles: true, cancelable: true });
  Object.assign(event, { pointerId: 9, pointerType: 'mouse' });
  tool.dispatchEvent(event);
  pointer(canvas, 'pointermove', 9, 450, 330);
  pointer(canvas, 'pointerup', 9, 450, 330);
  assert.equal(reached, 0, 'the tool did not get the press');
  assert.notEqual(stage.style.transform, before, 'the image moved');
  canvas.setPan(false);
  assert.equal(canvas.element.classList.contains('is-panning'), false);
  canvas.element.remove();
});

test('the Pan tool keeps the hand when Space is let go, and Space held keeps it when the tool changes', () => {
  const canvas = createLabelCanvas();
  canvas.setPanTool(true);
  canvas.setPan(true);
  canvas.setPan(false);
  assert.equal(canvas.element.classList.contains('is-panning'), true, 'Space let go: the Pan tool still drags');
  canvas.setPan(true);
  canvas.setPanTool(false);
  assert.equal(canvas.element.classList.contains('is-panning'), true, 'another tool while Space is held: still a hand');
  canvas.setPan(false);
  assert.equal(canvas.element.classList.contains('is-panning'), false);
});

test('#3336: a press on the image takes the focus from the tool button clicked last, and leaves a shape focused', () => {
  const canvas = make();
  const tool = document.createElement('button');
  document.body.append(tool);
  tool.focus();
  canvas.element.addEventListener('pointerdown', (e) => e.preventDefault());   // a drawing tool keeps the press
  pointer(canvas, 'pointerdown', 1, 300, 300);
  pointer(canvas, 'pointerup', 1, 300, 300);
  assert.equal(document.activeElement, canvas.element, 'Space now pans instead of pressing the tool button again');
  const shape = document.createElement('div');
  shape.tabIndex = 0;
  canvas.element.append(shape);
  shape.focus();
  pointer(canvas, 'pointerdown', 1, 300, 300);
  pointer(canvas, 'pointerup', 1, 300, 300);
  assert.equal(document.activeElement, shape);
  tool.remove();
});

test('#3515: the stage is a moving layer only while it zooms, then still, so it is drawn sharp at its zoom', async () => {
  const canvas = make({ onZoom: () => {} });
  canvas.show(IMAGE);
  const stage = canvas.element.querySelector('.canvas-stage');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(stage.classList.contains('is-moving'), false);
  canvas.zoomBy(1);
  assert.equal(stage.classList.contains('is-moving'), true);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(stage.classList.contains('is-moving'), false);
  canvas.element.remove();
});

test('#3562: zoomed in, the frame is laid out at its size on the screen, so a shape is never rounded before the zoom', () => {
  const canvas = make();
  canvas.show(IMAGE);
  const frame = canvas.element.querySelector('.canvas-frame');
  const fitted = parseFloat(frame.style.inlineSize);
  canvas.zoomBy(1);
  assert.ok(canvas.zoom() > 1);
  assert.ok(Math.abs(parseFloat(frame.style.inlineSize) - fitted * canvas.zoom()) < 1e-6);
  assert.ok(Math.abs(parseFloat(frame.style.insetInlineStart) - 200 * canvas.zoom()) < 1e-6);
});
