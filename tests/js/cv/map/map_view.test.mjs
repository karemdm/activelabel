import test from 'node:test';
import assert from 'node:assert/strict';

const { HOME, MAX_ZOOM, clampView, fromView, panView, sameView, toView, zoomView } = await import('../../../../src/activelabel/web/static/js/cv/map/map_view.js');

const close = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 1e-9);

test('#2251: the whole map shows every point where it is laid out', () => {
  assert.deepEqual(toView([0.2, 0.7]), [0.2, 0.7]);
  assert.deepEqual(fromView([0.2, 0.7]), [0.2, 0.7]);
});

test('#2251: toView and fromView undo each other, zoomed and panned', () => {
  const view = { zoom: 4, x: 0.3, y: 0.6 };
  assert.deepEqual(toView([0.3, 0.6], view), [0.5, 0.5], 'the centre of the view is the middle of the canvas');
  assert.ok(close(fromView(toView([0.27, 0.65], view), view), [0.27, 0.65]));
});

test('#2251: the zoom keeps the point under the pointer still and stays between the whole map and MAX_ZOOM', () => {
  const at = [0.8, 0.25];
  const before = fromView(at, HOME);
  const view = zoomView(HOME, 2, at);
  assert.equal(view.zoom, 2);
  assert.ok(close(fromView(at, view), before));
  assert.deepEqual(zoomView(HOME, 0.5), HOME, 'never smaller than the whole map');
  assert.equal(zoomView({ zoom: MAX_ZOOM, x: 0.5, y: 0.5 }, 2).zoom, MAX_ZOOM);
});

test('#2251: a pan follows the pointer and never leaves the map', () => {
  const view = panView({ zoom: 2, x: 0.5, y: 0.5 }, 0.1, -0.1);
  assert.ok(close([view.x, view.y], [0.45, 0.55]));
  assert.deepEqual(panView(HOME, 0.3, 0.3), HOME, 'the whole map does not pan');
  assert.deepEqual(clampView({ zoom: 2, x: 0, y: 1 }), { zoom: 2, x: 0.25, y: 0.75 });
  assert.ok(sameView(clampView({ zoom: 0.2, x: 9, y: -9 }), HOME));
});
