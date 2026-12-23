import test from 'node:test';
import assert from 'node:assert/strict';

const c = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/polygon_crossing.js');

test('#1663: two segments meet when they cross or touch, not when they are apart or parallel', () => {
  assert.equal(c.segmentsMeet([0, 0], [2, 2], [0, 2], [2, 0]), true, 'an X');
  assert.equal(c.segmentsMeet([0, 0], [2, 0], [1, 0], [1, 3]), true, 'a T touches');
  assert.equal(c.segmentsMeet([0, 0], [1, 0], [2, 0], [3, 0]), false, 'on one line, apart');
  assert.equal(c.segmentsMeet([0, 0], [2, 0], [0, 1], [2, 1]), false, 'parallel');
});

test('#1663: a bow tie crosses itself; a square, a triangle and a concave shape do not', () => {
  assert.equal(c.ringCrosses([[0, 0], [2, 2], [2, 0], [0, 2]]), true);
  assert.equal(c.ringCrosses([[0, 0], [2, 0], [2, 2], [0, 2]]), false);
  assert.equal(c.ringCrosses([[0, 0], [2, 0], [1, 2]]), false);
  assert.equal(c.ringCrosses([[0, 0], [4, 0], [4, 4], [2, 1], [0, 4]]), false, 'an arrow head');
  assert.equal(c.ringCrosses([[0, 0], [4, 0], [4, 4], [0, 4], [2, -1]]), true, 'the last edge cuts the first');
});
