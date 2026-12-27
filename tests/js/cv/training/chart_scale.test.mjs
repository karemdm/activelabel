import test from 'node:test';
import assert from 'node:assert/strict';

const { axisTop, niceStep, niceTicks } = await import('../../../../src/activelabel/web/static/js/cv/training/chart_scale.js');

test('a first epoch far above the rest is left out of the scale', () => {
  const rmse = [900, 40, 22, 15, 12, 11, 10.5, 10.2];
  assert.deepEqual(axisTop(rmse), { top: 40, clipped: [0] });
});

test('several huge first epochs are all clipped, but never half of the values or more', () => {
  assert.deepEqual(axisTop([5000, 900, 10, 9, 8, 8]).clipped, [0, 1]);
  assert.deepEqual(axisTop([920, 140, 61, 38, 25, 18, 13, 10, 9.5, 9.7]), { top: 61, clipped: [0, 1] });
  assert.equal(axisTop([100, 1, 1, 1]).clipped.length, 1);
  assert.equal(axisTop([100, 100, 100, 1]).clipped.length, 0);
  assert.equal(axisTop([100, 90, 1, 1]).clipped.length, 1);   // half of the values always stay
});

test('fewer than four values are never clipped', () => {
  assert.deepEqual(axisTop([100, 1]), { top: 100, clipped: [] });
  assert.deepEqual(axisTop([1000, 100, 1]), { top: 1000, clipped: [] });
});

test('a curve without a jump keeps its whole scale', () => {
  assert.deepEqual(axisTop([3, 2.5, 2, 1.5, 1]), { top: 3, clipped: [] });
  assert.deepEqual(axisTop([]), { top: 0, clipped: [] });
  assert.deepEqual(axisTop([Number.NaN, 2, 1]), { top: 2, clipped: [] });
  assert.deepEqual(axisTop([0, 0, 0, 0]), { top: 0, clipped: [] });
});

test('round ticks use 1, 2 or 5 times a power of ten inside the range', () => {
  assert.deepEqual(niceTicks(0, 100), [0, 50, 100]);
  assert.deepEqual(niceTicks(-0.3, 10.2), [0, 5, 10]);
  assert.deepEqual(niceTicks(0.12, 0.38), [0.2, 0.3]);
  assert.deepEqual(niceTicks(5, 5), []);
  assert.deepEqual(niceTicks(Number.NaN, 5), []);
});

test('the step between ticks is 1, 2 or 5 times a power of ten, even with one tick inside the range', () => {
  assert.equal(niceStep(0.00009, 0.00098, 4), 0.0005);
  assert.deepEqual(niceTicks(0.00009, 0.00098, 4), [0.0005]);
  assert.equal(niceStep(0, 100, 4), 50);
  assert.ok(Number.isNaN(niceStep(5, 5)));
});
