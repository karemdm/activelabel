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
  assert.deepEqual(Object.keys(copy), ['label', 'keypoints', 'bbox']);
});

test('#1425: a line of the skeleton is drawn only when both of its points are labeled', () => {
  const lines = g.skeletonLines(POSE, [[0, 1], [1, 2], [0, 5]]);
  assert.equal(lines.length, 1);
  assert.deepEqual(lines[0].ends, [0, 1]);
  assert.equal(g.isPose(POSE), true);
  assert.equal(g.isPose({ label: 'a', keypoints: [] }), false);
  assert.equal(g.isLabeled(POSE, 2), false);
});

test('#3300: the box of a pose is the tight box of its labeled points grown by 10% on each side, kept on the image', () => {
  assert.deepEqual(g.poseBox([[0.2, 0.3, 2], [0.6, 0.5, 1], [0.9, 0.9, 0]]), [0.16, 0.28, 0.48, 0.24]);
  assert.deepEqual(g.poseBox([[0.5, 0.5, 2]]), [0.49, 0.49, 0.02, 0.02], 'one point: the least margin');
  assert.deepEqual(g.poseBox([[0, 0.1, 2], [1, 0.9, 2]]), [0, 0.02, 1, 0.96], 'clamped to the image');
  assert.equal(g.poseBox([[0, 0, 0]]), null);
});

test('#3300: every change of a point makes the box again, a moved point far away included; a new pose gets one', () => {
  const imported = { ...POSE, bbox: [0.05, 0.15, 0.3, 0.3] };
  const [moved] = g.withPoint([imported], 0, 1, 0.9, 0.8);
  assert.deepEqual(moved.bbox, g.poseBox(moved.keypoints));
  assert.ok(moved.bbox[0] + moved.bbox[2] >= 0.9 && moved.bbox[1] + moved.bbox[3] >= 0.8, 'the box holds the moved point');
  const [placed] = g.withPoint(g.withNewPose([], 'person', 3), 0, 0, 0.4, 0.4);
  assert.deepEqual(placed.bbox, [0.39, 0.39, 0.02, 0.02]);
  const [gone] = g.withoutPoint([moved], 0, 1);
  assert.deepEqual(gone.bbox, g.poseBox(gone.keypoints));
  assert.equal('bbox' in g.withNewPose([], 'person', 2)[0], false, 'no point yet, no box');
});

test('#3373: a box set by hand stays while the points move, until it is fitted to them again', () => {
  const labels = [{ label: 'person', keypoints: [[0.2, 0.2, 2], [0.4, 0.6, 2]], bbox: [0.18, 0.16, 0.24, 0.48] }, { label: 'dog', bbox: [0, 0, 1, 1] }];
  const fixed = g.withPoseBox(labels, 0, [0.1, 0.1, 0.5, 0.7]);
  assert.deepEqual(fixed[0], { ...labels[0], bbox: [0.1, 0.1, 0.5, 0.7], box_fixed: true });
  assert.equal(fixed[1], labels[1], 'the other labels are the same objects');
  const moved = g.withPoint(fixed, 0, 1, 0.9, 0.9);
  assert.deepEqual(moved[0].bbox, [0.1, 0.1, 0.5, 0.7]);
  assert.equal(moved[0].box_fixed, true);
  const fitted = g.withFittedBox(moved, 0);
  assert.deepEqual(fitted[0].bbox, g.poseBox(moved[0].keypoints));
  assert.equal('box_fixed' in fitted[0], false);
  assert.equal(g.withFittedBox(fitted, 0), fitted, 'a box that follows the points has nothing to fit');
});
