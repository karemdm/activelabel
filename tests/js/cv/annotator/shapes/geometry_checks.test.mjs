import test from 'node:test';
import assert from 'node:assert/strict';

const { LIMITS, boxIou, contains, geometryIssues, projectLimits, ringArea } = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/geometry_checks.js');

const size = { width: 1000, height: 1000 };
const kinds = (found) => found.map((f) => `${f.place}:${f.kind}`);
const square = (x, y, s) => [[x, y], [x + s, y], [x + s, y + s], [x, y + s]];

test('#4079: area, overlap and containment of boxes', () => {
  assert.equal(ringArea(square(0, 0, 0.5)), 0.25);
  assert.equal(boxIou([0, 0, 1, 1], [0, 0, 1, 1]), 1);
  assert.equal(boxIou([0, 0, 0.1, 0.1], [0.5, 0.5, 0.1, 0.1]), 0);
  assert.ok(contains([0, 0, 1, 1], [0.2, 0.2, 0.1, 0.1]));
  assert.ok(!contains([0.3, 0.3, 0.1, 0.1], [0.2, 0.2, 0.5, 0.5]));
});

test('#4079: a tiny box, a duplicate of one class and a box inside another of its class', () => {
  const labels = [
    { label: 'car', bbox: [0.1, 0.1, 0.4, 0.4] },
    { label: 'car', bbox: [0.1, 0.1, 0.4, 0.39] },   // almost the same as #1
    { label: 'car', bbox: [0.2, 0.2, 0.05, 0.05] },   // inside #1
    { label: 'dog', bbox: [0.2, 0.2, 0.05, 0.05] },   // inside, but another class
    { label: 'dog', bbox: [0.9, 0.9, 0.01, 0.01] },   // 0.01% of the image
  ];
  const found = geometryIssues(labels, size);
  assert.deepEqual(kinds(found), ['1:duplicate', '2:inside', '2:inside', '4:tiny'], 'one finding per box around it, as in Continuous Learning');
  assert.equal(found[0].values.other, 0);
  assert.ok(found[0].values.iou > LIMITS.duplicateIou);
  assert.deepEqual([found[1].values.other, found[2].values.other], [0, 1]);
  assert.equal(found[3].values.limit, LIMITS.minArea);
});

test('#4079: a polygon that crosses itself, a tiny polygon and one in many loose pieces; suggestions are left out', () => {
  const bow = [[0.1, 0.1], [0.6, 0.6], [0.6, 0.1], [0.1, 0.2]];   // a crossing with uneven loops, so it keeps an area
  const pieces = [square(0.1, 0.1, 0.5), ...Array.from({ length: 5 }, (_, i) => square(0.7 + i * 0.02, 0.8, 0.002))];
  const labels = [
    { label: 'a', bbox: [0.1, 0.1, 0.4, 0.4], polygons: [bow] },
    { label: 'a', bbox: [0, 0, 0.01, 0.01], polygons: [square(0, 0, 0.01)] },
    { label: 'a', bbox: [0.1, 0.1, 0.8, 0.8], polygons: pieces },
    { label: 'a', bbox: [0, 0, 0.001, 0.001], score: 0.8, model: 'm' },
  ];
  assert.deepEqual(kinds(geometryIssues(labels, size)), ['0:self_intersection', '1:tiny', '2:islands']);
  assert.deepEqual(kinds(geometryIssues(labels, null)), ['0:self_intersection', '1:tiny'], 'no loose piece check without the size');
  assert.deepEqual(kinds(geometryIssues(labels, size, { ...LIMITS, islandCount: 6 })), ['0:self_intersection', '1:tiny']);
});

test('#4079: a hole is taken from the area, and a polygon with a hole is not checked as a box', () => {
  const labels = [
    { label: 'a', bbox: [0.1, 0.1, 0.1, 0.1], polygons: [square(0.1, 0.1, 0.1)], holes: [square(0.101, 0.101, 0.098)] },
    { label: 'a', bbox: [0.1, 0.1, 0.1, 0.1], polygons: [square(0.1, 0.1, 0.1)] },
  ];
  assert.deepEqual(kinds(geometryIssues(labels, size)), ['0:tiny'], 'polygons are not compared as boxes');
});

test('#4079: the limits of a project fill the defaults it does not keep', () => {
  assert.deepEqual(projectLimits({ geometry_limits: { min_area: 0.01, island_count: 3 } }), { minArea: 0.01, duplicateIou: 0.9, islandPixels: 16, islandCount: 3 });
  assert.deepEqual(projectLimits(null), { minArea: 0.0005, duplicateIou: 0.9, islandPixels: 16, islandCount: 5 });
});
