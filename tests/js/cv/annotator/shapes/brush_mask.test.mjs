import test from 'node:test';
import assert from 'node:assert/strict';

const m = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/brush_mask.js');

const ring = (x, y, w, h) => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];

test('#1664: the brush stays between 1 and 300 px and [ ] always move it', () => {
  assert.equal(m.clampSize(0), m.SIZE_MIN);
  assert.equal(m.clampSize(999), m.SIZE_MAX);
  assert.equal(m.clampSize(Number.NaN), m.SIZE_DEFAULT);
  assert.equal(m.stepSize(1, true), 2, 'a small brush still grows');
  assert.equal(m.stepSize(2, false), 1);
  assert.equal(m.stepSize(1, false), 1);
  assert.equal(m.stepSize(20, true), 25);
  assert.equal(m.stepSize(300, true), 300);
});

test('#1664: a big image is painted on a grid of at most 2048 px', () => {
  assert.deepEqual(m.gridOf({ width: 640, height: 480 }), { width: 640, height: 480, scale: 1 });
  const big = m.gridOf({ width: 8192, height: 4096 });
  assert.deepEqual([big.width, big.height, big.scale], [2048, 1024, 0.25]);
  assert.equal(m.gridOf(null).width, 1000);
});

test('#1664: the painted pixels become a run-length mask, zeros first', () => {
  const rgba = new Uint8ClampedArray(3 * 2 * 4);
  for (const k of [1, 2, 5]) rgba[k * 4 + 3] = 255;
  assert.deepEqual(m.maskRuns(rgba, 3, 2), { size: [2, 3], counts: [1, 2, 2, 1], painted: 3 });
  const first = new Uint8ClampedArray(4);
  first[3] = 255;
  assert.deepEqual(m.maskRuns(first, 1, 1).counts, [0, 1]);
});

test('#1664: the brush changes the selected polygon or makes a new one; the eraser takes from every polygon under it', () => {
  const labels = [{ label: 'a', polygons: [ring(0, 0, 0.2, 0.2)], bbox: [0, 0, 0.2, 0.2] }, { label: 'b', polygons: [ring(0.5, 0.5, 0.2, 0.2)], bbox: [0.5, 0.5, 0.2, 0.2] }];
  const box = m.strokeBox([[0.1, 0.1], [0.55, 0.55]], 0.01);
  assert.deepEqual(m.strokeTargets(labels, 1, false, box), [1]);
  assert.deepEqual(m.strokeTargets(labels, null, false, box), [], 'the brush makes a new shape');
  assert.deepEqual(m.strokeTargets(labels, null, true, box), [0, 1]);
  assert.deepEqual(m.strokeTargets(labels, null, true, m.strokeBox([[0.9, 0.1]], 0.01)), [], 'nothing under the eraser');
});

test('#1664: a stroke replaces the shapes it changed by their parts, keeps their fields and adds a new shape in the class', () => {
  const labels = [{ label: 'a', polygons: [ring(0, 0, 0.2, 0.2)], holes: [ring(0.05, 0.05, 0.02, 0.02)], bbox: [0, 0, 0.2, 0.2], attributes: { hidden: true } }, { label: 'b', polygons: [ring(0.5, 0.5, 0.2, 0.2)], bbox: [0.5, 0.5, 0.2, 0.2] }];
  const split = [{ polygons: [ring(0, 0, 0.1, 0.2)] }, { polygons: [ring(0.15, 0, 0.05, 0.2)], holes: [] }];
  const out = m.withStroke(labels, [{ place: 0, objects: split }, { place: 1, objects: [] }], 'c');
  assert.equal(out.labels.length, 2, 'b was erased away, a became two parts');
  assert.deepEqual(out.labels[0], { label: 'a', polygons: split[0].polygons, bbox: [0, 0, 0.1, 0.2], attributes: { hidden: true } }, 'no hole left: no holes field');
  assert.deepEqual(out.labels[1], { label: 'a', polygons: split[1].polygons, bbox: [0.15, 0, 0.05, 0.2] });
  assert.equal(out.last, 1);
  assert.equal(out.parts, 2, '#3322: a shape cut in two is told');
  const added = m.withStroke(labels, [{ place: null, objects: [{ polygons: [ring(0.8, 0.8, 0.1, 0.1)], holes: [ring(0.82, 0.82, 0.01, 0.01)] }] }], 'c');
  assert.equal(added.labels.length, 3);
  assert.equal(added.labels[2].label, 'c');
  assert.equal(added.labels[2].holes.length, 1);
  assert.equal(added.last, 2);
  assert.equal(added.parts, 0, 'a new shape is not a cut');
  assert.equal(m.withStroke(labels, [{ place: 1, objects: [] }], 'c').last, null);
});

test('#3697: the brush keeps the parts it painted on a shape as that one shape: only the eraser cuts it apart', () => {
  const labels = [{ label: 'a', polygons: [ring(0, 0, 0.2, 0.2)], bbox: [0, 0, 0.2, 0.2], attributes: { hidden: true } }];
  const parts = [{ polygons: [ring(0, 0, 0.2, 0.2)], holes: [ring(0.05, 0.05, 0.02, 0.02)] }, { polygons: [ring(0.6, 0.6, 0.1, 0.1)] }];
  const out = m.withStroke(labels, [{ place: 0, objects: parts }], 'c', false);
  assert.equal(out.labels.length, 1, 'a stroke beside the shape does not split it');
  assert.deepEqual(out.labels[0].polygons, [...parts[0].polygons, ...parts[1].polygons]);
  assert.equal(out.labels[0].holes.length, 1);
  assert.deepEqual(out.labels[0].attributes, { hidden: true });
  assert.deepEqual(out.labels[0].bbox, [0, 0, 0.7, 0.7]);
  assert.equal(out.parts, 0, 'nothing to tell');
  assert.equal(m.withStroke(labels, [{ place: 0, objects: parts }], 'c', true).parts, 2, 'the eraser still cuts');
});

test('#3697: the ring of the brush stays between 4 and 400 screen pixels at the zoom now', () => {
  assert.equal(m.fitSize(24, 0.1), 40, '24 px of a 5120 px image at fit are 2.4 screen pixels: raised to 4');
  assert.equal(m.fitSize(24, 1), 24);
  assert.equal(m.fitSize(300, 2), 200, 'at most 400 screen pixels');
  assert.equal(m.fitSize(24, null), 24, 'before the image is laid out the size is only kept');
  assert.equal(m.fitSize(1, 0.001), 300, 'never past the largest brush');
});

test('#4088: Smooth strokes trails the pointer more as the level grows, and its level stays a whole number from 0 to 10', () => {
  assert.deepEqual(m.smoothPoint([0, 0], [1, 1], 0), [1, 1], 'level 0 follows the pointer exactly');
  const near = m.smoothPoint([0, 0], [1, 0], 2)[0];
  const far = m.smoothPoint([0, 0], [1, 0], m.SMOOTH_MAX)[0];
  assert.equal(near, 0.5);
  assert.ok(far > 0 && far < near, 'a higher level moves less toward the pointer');
  assert.equal(m.clampSmooth(-3), 0);
  assert.equal(m.clampSmooth(99), m.SMOOTH_MAX);
  assert.equal(m.clampSmooth(4.6), 5);
  assert.equal(m.clampSmooth(Number.NaN), m.SMOOTH_DEFAULT);
});
