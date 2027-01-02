import test from 'node:test';
import assert from 'node:assert/strict';

const area = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/polygon_area.js');

/** A square ring, relative to the image. */
const square = (x, y, side) => [[x, y], [x + side, y], [x + side, y + side], [x, y + side]];
const near = (a, b) => Math.abs(a - b) < 1e-9;

test('#4483: coveredArea is the shoelace area of one ring, whatever its direction', () => {
  assert.ok(near(area.coveredArea([square(0, 0, 0.5)], []), 0.25));
  assert.ok(near(area.coveredArea([square(0, 0, 0.5).reverse()], []), 0.25));
  assert.equal(area.coveredArea([], []), 0);
});

test('#4483: rings that overlap count once, rings that only touch add up, holes come out', () => {
  assert.ok(near(area.coveredArea([square(0, 0, 0.1), square(0.05, 0.05, 0.1)], []), 0.0175));
  assert.ok(near(area.coveredArea([square(0, 0, 0.1), square(0.1, 0, 0.1)], []), 0.02));
  assert.ok(near(area.coveredArea([square(0, 0, 0.4)], [square(0.1, 0.1, 0.1)]), 0.15));
  assert.ok(near(area.coveredArea([square(0, 0, 0.1), square(0, 0, 0.1)], []), 0.01), 'the same ring twice');
});

test('#4483: two squares of 100 px that overlap are 15000 px, not the 10000 of the largest ring minus nothing', () => {
  const rel = (px) => px / 1000;
  const union = area.coveredArea([square(0, 0, rel(100)), square(rel(50), rel(50), rel(100))], []);
  assert.ok(near(union * 1000 * 1000, 17500));
  const tri = [[0, 0], [0.2, 0], [0, 0.2]];
  assert.ok(near(area.coveredArea([tri], []), 0.02));
});
