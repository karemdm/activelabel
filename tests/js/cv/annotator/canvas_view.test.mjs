import test from 'node:test';
import assert from 'node:assert/strict';

const {
  MAX_PIXEL, MAX_ZOOM, clampZoom, maxZoom, fitFrame, clampView, zoomAround, wheelFactor, pinchOf, pinchView, panView,
} = await import('../../../../src/activelabel/web/static/js/cv/annotator/canvas_view.js');

const BOX = { width: 800, height: 600 };

test('#1418: the zoom stays between fit and the maximum', () => {
  assert.equal(clampZoom(0.2), 1);
  assert.equal(clampZoom(50), MAX_ZOOM);
  assert.equal(clampZoom(3), 3);
});

test('#1418: the fitted frame is centred, keeps the ratio and never crops', () => {
  assert.deepEqual(fitFrame(BOX, { width: 400, height: 600 }), { left: 200, top: 0, width: 400, height: 600 });
  assert.deepEqual(fitFrame(BOX, { width: 1600, height: 400 }), { left: 0, top: 200, width: 800, height: 200 });
  assert.equal(fitFrame(BOX, null), null);
  assert.equal(fitFrame({ width: 0, height: 0 }, { width: 10, height: 10 }), null);
});

test('#1418: the view cannot leave the panel and is reset at fit', () => {
  assert.deepEqual(clampView(BOX, { zoom: 1, x: 40, y: -9 }), { zoom: 1, x: 0, y: 0 });
  assert.deepEqual(clampView(BOX, { zoom: 2, x: 100, y: -9999 }), { zoom: 2, x: 0, y: -600 });
});

test('#1418: zooming keeps the point under the pointer where it is', () => {
  const view = zoomAround(BOX, { zoom: 1, x: 0, y: 0 }, 2, 400, 300);
  assert.deepEqual(view, { zoom: 2, x: -400, y: -300 });
  const at = zoomAround(BOX, { zoom: 1, x: 0, y: 0 }, 2, 600, 150);
  // the image point under (600, 150) before the zoom is still under it after
  assert.equal((600 - at.x) / at.zoom, 600);
  assert.equal((150 - at.y) / at.zoom, 150);
  assert.equal(zoomAround(BOX, view, 100).zoom, MAX_ZOOM);
  assert.deepEqual(zoomAround(BOX, view, 0.1), { zoom: 1, x: 0, y: 0 });
});

test('#1418: the wheel zooms in upwards, out downwards, and a line counts as many pixels', () => {
  assert.ok(wheelFactor(-100) > 1);
  assert.ok(wheelFactor(100) < 1);
  assert.equal(wheelFactor(0), 1);
  assert.ok(wheelFactor(-3, 1) > wheelFactor(-3, 0));
});

test('#1418: a pinch follows the distance of the fingers', () => {
  const start = pinchOf({ x: 300, y: 300 }, { x: 500, y: 300 });
  assert.deepEqual(start, { distance: 200, x: 400, y: 300 });
  const open = pinchOf({ x: 200, y: 300 }, { x: 600, y: 300 });
  const view = pinchView(BOX, { zoom: 1, x: 0, y: 0 }, { distance: start.distance, zoom: 1 }, open);
  assert.equal(view.zoom, 2);
  const closed = pinchView(BOX, view, { distance: 200, zoom: 1 }, pinchOf({ x: 390, y: 300 }, { x: 410, y: 300 }));
  assert.deepEqual(closed, { zoom: 1, x: 0, y: 0 });
});

test('#1418: panning moves the view by the drag and stops at the edges', () => {
  const view = { zoom: 2, x: -100, y: -100 };
  assert.deepEqual(panView(BOX, view, { x: -100, y: -100 }, { dx: 30, dy: -20 }), { zoom: 2, x: -70, y: -120 });
  assert.deepEqual(panView(BOX, view, { x: -100, y: -100 }, { dx: 900, dy: -900 }), { zoom: 2, x: 0, y: -600 });
});

test('#3562: the highest zoom lets one image pixel take MAX_PIXEL screen pixels, whatever the size of the image', () => {
  const box = { width: 669, height: 600 };
  const big = { width: 5120, height: 3840 };
  const top = maxZoom(box, big);
  const fitted = fitFrame(box, big).width / big.width;
  assert.ok(Math.abs(top * fitted - MAX_PIXEL) < 1e-9, 'at the highest zoom 1 image px = 8 screen px');
  assert.ok(top > MAX_ZOOM, 'a 5120 px image goes further than the old 12x');
  assert.equal(maxZoom(box, { width: 40, height: 30 }), 1, 'a tiny image already shown larger than 8x stays at fit');
  assert.equal(maxZoom(box, null), MAX_ZOOM, 'no size yet: the fixed limit');
  assert.equal(clampZoom(100, top), top);
  assert.equal(zoomAround(box, { zoom: 1, x: 0, y: 0 }, 1000, undefined, undefined, top).zoom, top);
  assert.equal(pinchView(box, { zoom: 1, x: 0, y: 0 }, { distance: 1, zoom: 1 }, { distance: 1000, x: 10, y: 10 }, top).zoom, top);
});
