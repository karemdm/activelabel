import test from 'node:test';
import assert from 'node:assert/strict';

const g = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/box_geometry.js');

const near = (got, want) => got.forEach((v, i) => assert.ok(Math.abs(v - want[i]) < 1e-9, `${got} vs ${want}`));
const MIN = { w: 0.02, h: 0.02 };

test('#1423: a moved box keeps its size and stays whole on the image', () => {
  near(g.moveBox([0.1, 0.2, 0.3, 0.4], 0.1, -0.1), [0.2, 0.1, 0.3, 0.4]);
  near(g.moveBox([0.1, 0.2, 0.3, 0.4], 2, 2), [0.7, 0.6, 0.3, 0.4]);
  near(g.moveBox([0.1, 0.2, 0.3, 0.4], -1, -1), [0, 0, 0.3, 0.4]);
});

test('#2059: Ctrl + the arrows grow or shrink a box from its bottom right corner, never below the minimum', () => {
  near(g.growBox([0.1, 0.1, 0.2, 0.2], 10, -5, { width: 100, height: 100 }), [0.1, 0.1, 0.3, 0.15]);
  near(g.growBox([0.1, 0.1, 0.2, 0.2], -100, 0, { width: 100, height: 100 }), [0.1, 0.1, 0.02, 0.2]);
  near(g.growBox([0.5, 0.5, 0.2, 0.2], 1000, 1000, null), [0.5, 0.5, 0.5, 0.5]);
});

test('#1423: a corner handle moves its two sides, the opposite ones stay', () => {
  near(g.resizeBox([0.2, 0.2, 0.4, 0.4], 'se', 0.1, 0.05, MIN), [0.2, 0.2, 0.5, 0.45]);
  near(g.resizeBox([0.2, 0.2, 0.4, 0.4], 'nw', -0.1, -0.1, MIN), [0.1, 0.1, 0.5, 0.5]);
  near(g.resizeBox([0.2, 0.2, 0.4, 0.4], 'ne', 0.1, 0.1, MIN), [0.2, 0.3, 0.5, 0.3]);
});

test('#1423: a side handle moves only its side', () => {
  near(g.resizeBox([0.2, 0.2, 0.4, 0.4], 'n', 0.3, -0.1, MIN), [0.2, 0.1, 0.4, 0.5]);
  near(g.resizeBox([0.2, 0.2, 0.4, 0.4], 'w', 0.1, 0.3, MIN), [0.3, 0.2, 0.3, 0.4]);
});

test('#1423: a resize stops at the image border and at the smallest size, never flips', () => {
  near(g.resizeBox([0.2, 0.2, 0.4, 0.4], 'se', 5, 5, MIN), [0.2, 0.2, 0.8, 0.8]);
  near(g.resizeBox([0.2, 0.2, 0.4, 0.4], 'e', -1, 0, MIN), [0.2, 0.2, 0.02, 0.4]);
  near(g.resizeBox([0.2, 0.2, 0.4, 0.4], 'n', 0, 1, MIN), [0.2, 0.58, 0.4, 0.02]);
});

test('#1423: the smallest side is 2 image pixels; a nudge moves by whole pixels', () => {
  assert.deepEqual(g.minSide({ width: 200, height: 100 }), { w: 0.01, h: 0.02 });
  assert.deepEqual(g.minSide(null), { w: 0.002, h: 0.002 });
  near(g.nudgeBox([0.5, 0.5, 0.1, 0.1], 10, -5, { width: 100, height: 50 }), [0.6, 0.4, 0.1, 0.1]);
  near(g.nudgeBox([0.95, 0, 0.05, 0.1], 10, -5, { width: 100, height: 50 }), [0.95, 0, 0.05, 0.1]);
});

test('#1423: the 8 handles sit on the corners and the middles of the sides', () => {
  const points = Object.fromEntries(g.handlePoints([0.2, 0.2, 0.4, 0.6]).map((p) => [p.name, [p.x, p.y]]));
  assert.deepEqual(Object.keys(points), g.HANDLES);
  near(points.nw, [0.2, 0.2]);
  near(points.n, [0.4, 0.2]);
  near(points.se, [0.6, 0.8]);
  near(points.w, [0.2, 0.5]);
});

test('#1423: boxes are drawn largest first, labels without a box are skipped', () => {
  const labels = [{ label: 'a', bbox: [0, 0, 0.1, 0.1] }, { label: 'b' }, { label: 'c', bbox: [0, 0, 0.5, 0.5] }, { label: 'd', bbox: [0, 0, 0.1, 0.1] }, { label: 'e', bbox: [0, 0, 'x', 1] }];
  assert.deepEqual(g.paintOrder(labels), [2, 0, 3]);
  assert.equal(g.hasBox(labels[1]), false);
});

test('#1423: a change touches one label and keeps every field it does not change (a CVAT track, attributes, tags, the score)', () => {
  const other = { label: 'dog', bbox: [0, 0, 0.2, 0.2], track: 4 };
  const labels = [{ label: 'cat', bbox: [0.1, 0.1, 0.2, 0.2], track: 7, attributes: { occluded: true }, tags: ['x'], score: 0.8, model: 'm1' }, other];
  const moved = g.withBox(labels, 0, [0.3, 0.3, 0.2, 0.2]);
  assert.deepEqual(moved[0], { ...labels[0], bbox: [0.3, 0.3, 0.2, 0.2] });
  assert.equal(moved[1], other);
  assert.deepEqual(labels[0].bbox, [0.1, 0.1, 0.2, 0.2], 'the list read is not changed');
  assert.deepEqual(g.withClass(labels, 0, 'dog')[0], { ...labels[0], label: 'dog' });
  assert.deepEqual(g.withoutLabel(labels, 0), [other]);
});

test('#1424: the box between two corners is the same whichever way it was dragged, and stays on the image', () => {
  near(g.boxBetween({ x: 0.2, y: 0.3 }, { x: 0.6, y: 0.9 }), [0.2, 0.3, 0.4, 0.6]);
  near(g.boxBetween({ x: 0.6, y: 0.9 }, { x: 0.2, y: 0.3 }), [0.2, 0.3, 0.4, 0.6]);
  near(g.boxBetween({ x: 0.5, y: 0.5 }, { x: 1.5, y: -1 }), [0.5, 0, 0.5, 0.5]);
});

test('#1424: a drawn box needs 4 image pixels on each side; a new box and a copy are plain labels', () => {
  assert.equal(g.isDrawable([0, 0, 0.02, 0.02], { width: 200, height: 200 }), true);
  assert.equal(g.isDrawable([0, 0, 0.01, 0.5], { width: 200, height: 200 }), false);
  assert.equal(g.isDrawable([0, 0, 0.005, 0.5], null), true);
  const labels = [{ label: 'cat', bbox: [0.1, 0.1, 0.2, 0.2], track: 4, score: 0.9, model: 'm' }];
  const added = g.withNewBox(labels, 'dog', [0.5, 0.5, 0.1, 0.1]);
  assert.deepEqual(added[1], { label: 'dog', bbox: [0.5, 0.5, 0.1, 0.1] });
  assert.equal(added[0], labels[0]);
  const copy = g.withDuplicate(labels, 0, { width: 100, height: 100 })[1];
  assert.deepEqual(Object.keys(copy).sort(), ['bbox', 'label']);
  near(copy.bbox, [0.22, 0.22, 0.2, 0.2]);
});

test('#4362: a box filled between keyframes that a person moves, resizes or reclassifies is a keyframe: it loses its mark, keeps its track', () => {
  const filled = { label: 'cat', bbox: [0.1, 0.1, 0.2, 0.2], track: 3, interpolated: true, attributes: { a: 1 } };
  const other = { label: 'dog', bbox: [0, 0, 0.1, 0.1], track: 4, interpolated: true };
  assert.deepEqual(g.withBox([filled, other], 0, [0.2, 0.1, 0.2, 0.2]), [{ label: 'cat', bbox: [0.2, 0.1, 0.2, 0.2], track: 3, attributes: { a: 1 } }, other]);
  assert.deepEqual(g.withClass([filled, other], 0, 'bird'), [{ label: 'bird', bbox: [0.1, 0.1, 0.2, 0.2], track: 3, attributes: { a: 1 } }, other]);
  assert.deepEqual(g.withDuplicate([filled], 0, { width: 100, height: 100 })[1], { label: 'cat', bbox: [0.22, 0.22, 0.2, 0.2] }, 'a copy is another object: no track');
});
