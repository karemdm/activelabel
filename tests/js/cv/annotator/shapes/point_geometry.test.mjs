import test from 'node:test';
import assert from 'node:assert/strict';
const g = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/point_geometry.js');

const POSE = { label: 'person', keypoints: [[0.1, 0.2, 2], [0.3, 0.4, 1], [0, 0, 0]], track: 4, attributes: { a: 1 } };

test('#1425: a point moves, keeps its place in the list, and a point not labeled becomes visible', () => {
  const other = { label: 'x', keypoints: [[0.5, 0.5, 2]] };
  const out = g.withPoint([POSE, other], 0, 1, 0.9, 1.5);
  assert.deepEqual(out[0].keypoints, [[0.1, 0.2, 2], [0.9, 1, 1], [0, 0, 0]]);
  assert.equal(out[0].track, 4);
  assert.equal(out[1], other);
  assert.deepEqual(g.withPoint([POSE], 0, 2, 0.5, 0.5)[0].keypoints[2], [0.5, 0.5, 2]);
  assert.deepEqual(POSE.keypoints[1], [0.3, 0.4, 1], 'the original is not changed');
});

test('#1425: visibility only changes a labeled point; a point taken off is [0, 0, 0] and the last one takes the pose with it', () => {
  assert.deepEqual(g.withVisibility([POSE], 0, 0, g.HIDDEN)[0].keypoints[0], [0.1, 0.2, 1]);
  assert.equal(g.withVisibility([POSE], 0, 2, g.VISIBLE)[0], POSE);
  assert.deepEqual(g.withoutPoint([POSE], 0, 0)[0].keypoints, [[0, 0, 0], [0.3, 0.4, 1], [0, 0, 0]]);
  assert.deepEqual(g.withoutPoint([{ label: 'p', keypoints: [[0.1, 0.1, 2], [0, 0, 0]] }], 0, 0), []);
  assert.deepEqual(g.withoutPose([POSE, { label: 'b' }], 0), [{ label: 'b' }]);
});

test('#1425: a new pose has every point not labeled; the next point to place follows the order, from a cursor, and wraps', () => {
  const [pose] = g.withNewPose([], 'person', 3);
  assert.deepEqual(pose, { label: 'person', keypoints: [[0, 0, 0], [0, 0, 0], [0, 0, 0]] });
  assert.equal(g.nextMissing(pose), 0);
  assert.equal(g.nextMissing(POSE), 2);
  assert.equal(g.nextMissing({ label: 'a', keypoints: [[1, 1, 2], [0, 0, 0], [1, 1, 2], [0, 0, 0]] }, 2), 3);
  assert.equal(g.nextMissing({ label: 'a', keypoints: [[1, 1, 2], [0, 0, 0], [1, 1, 2]] }, 2), 1);
  assert.equal(g.nextMissing({ label: 'a', keypoints: [[1, 1, 2]] }), -1);
  assert.equal(g.nextMissing({ label: 'a' }), -1);
});

test('#1425: the arrows move a point by pixels and keep it on the image; a copy moves every labeled point and no other field', () => {
  assert.deepEqual(g.nudgePoint([0.5, 0.5, 2], 10, -5, { width: 100, height: 50 }), { x: 0.6, y: 0.4 });
  assert.deepEqual(g.nudgePoint([0.99, 0.01, 2], 100, -100, { width: 100, height: 100 }), { x: 1, y: 0 });
  const [, copy] = g.withPoseCopy([{ ...POSE, score: 0.9, model: 'm' }], 0, { width: 120, height: 120 });
  assert.deepEqual(copy.keypoints, [[0.2, 0.3, 2], [0.4, 0.5, 1], [0, 0, 0]]);
  assert.deepEqual(Object.keys(copy), ['label', 'keypoints']);
});

test('#1425: a line of the skeleton is drawn only when both of its points are labeled', () => {
  const lines = g.skeletonLines(POSE, [[0, 1], [1, 2], [0, 5]]);
  assert.equal(lines.length, 1);
  assert.deepEqual(lines[0].ends, [0, 1]);
  assert.equal(g.isPose(POSE), true);
  assert.equal(g.isPose({ label: 'a', keypoints: [] }), false);
  assert.equal(g.isLabeled(POSE, 2), false);
});
