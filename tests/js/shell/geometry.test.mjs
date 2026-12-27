import test from 'node:test';
import assert from 'node:assert/strict';

const { insidePolygon } = await import('../../../src/activelabel/web/static/js/shell/geometry.js');

const SQUARE = [[0, 0], [0.5, 0], [0.5, 0.5], [0, 0.5]];

test('a point is inside a polygon by the even-odd rule', () => {
  assert.ok(insidePolygon(SQUARE, 0.4, 0.4));
  assert.ok(!insidePolygon(SQUARE, 0.7, 0.4));
  const bow = [[0, 0], [1, 1], [1, 0], [0, 1]];
  assert.ok(insidePolygon(bow, 0.9, 0.5));
  assert.ok(!insidePolygon(bow, 0.5, 0.9));
  assert.ok(!insidePolygon([], 0, 0));
});
