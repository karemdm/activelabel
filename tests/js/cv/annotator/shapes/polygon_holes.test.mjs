import test from 'node:test';
import assert from 'node:assert/strict';

const h = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/polygon_holes.js');

const SQUARE = [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]];
const SMALL = [[0.6, 0.6], [0.8, 0.6], [0.8, 0.8], [0.6, 0.8]];
const HOLE = [[0.3, 0.3], [0.5, 0.3], [0.5, 0.5], [0.3, 0.5]];
const OTHER = [[0.65, 0.65], [0.75, 0.65], [0.75, 0.75]];

test('#1663: the rings of a label are its outer rings then its holes, and a label without holes keeps no holes key', () => {
  const holed = { label: 'cat', polygons: [SQUARE], holes: [HOLE], track: 2 };
  assert.deepEqual(h.allRings(holed), [SQUARE, HOLE]);
  assert.equal(h.isHole(holed, 0), false);
  assert.equal(h.isHole(holed, 1), true);
  const [same] = h.withAllRings([holed], 0, [SQUARE]);
  assert.equal('holes' in same, false, 'the last hole gone: no key left');
  assert.equal(same.track, 2);
  const [moved] = h.withAllRings([holed], 0, [SMALL, OTHER]);
  assert.deepEqual([moved.polygons, moved.holes, moved.bbox], [[SMALL], [OTHER], [0.6, 0.6, 0.2, 0.2]], 'the box follows the outer rings');
});

test('#1663: a hole fits inside an outer ring, apart from the other holes; the selected polygon is tried first, then the top one', () => {
  const labels = [{ label: 'cat', polygons: [SQUARE] }, { label: 'dog', polygons: [SMALL] }];
  assert.equal(h.canCut(labels[0], HOLE), true);
  assert.equal(h.canCut(labels[0], [[0.05, 0.05], [0.5, 0.05], [0.5, 0.5]]), false, 'past the outline');
  assert.equal(h.canCut({ ...labels[0], holes: [HOLE] }, [[0.4, 0.4], [0.6, 0.4], [0.6, 0.6]]), false, 'over another hole');
  assert.equal(h.canCut({ ...labels[0], holes: [HOLE] }, [[0.32, 0.32], [0.4, 0.32], [0.4, 0.4]]), false, 'inside another hole');
  assert.equal(h.canCut(labels[0], [[0.3, 0.3], [0.4, 0.4]]), false, 'too few points');
  assert.equal(h.cutTarget(labels, OTHER, null), 1, 'the smaller polygon on top');
  assert.equal(h.cutTarget(labels, OTHER, 0), 0, 'the selected one when it fits');
  assert.equal(h.cutTarget(labels, HOLE, 1), 0, 'the selected one does not hold it: the one that does');
  assert.equal(h.cutTarget(labels, [[0.95, 0.95], [0.99, 0.95], [0.99, 0.99]], null), null);
  const [cut] = h.withHole(labels, 0, [[0.3000001, 0.3], [0.5, 0.3], [0.5, 0.5]]);
  assert.deepEqual(cut.holes, [[[0.3, 0.3], [0.5, 0.3], [0.5, 0.5]]]);
});

test('#1663: a vertex is added to or taken from a hole; a hole of 2 points goes, an outer ring takes its holes along', () => {
  const labels = [{ label: 'cat', polygons: [SQUARE, SMALL.map(([x, y]) => [x + 0.05, y + 0.05])], holes: [HOLE, [[0.7, 0.7], [0.8, 0.7], [0.8, 0.8]]] }];
  assert.equal(h.withVertexAdded(labels, 0, 2, 0)[0].holes[0].length, 5);
  assert.equal(h.withVertexRemoved(labels, 0, 2, 0)[0].holes[0].length, 3);
  assert.deepEqual(h.withVertexRemoved(labels, 0, 3, 0)[0].holes, [HOLE], 'a triangle hole goes');
  const box = [[0.1, 0.1], [0.4, 0.1], [0.4, 0.4], [0.1, 0.4]];
  const kept = [[0.2, 0.2], [0.3, 0.2], [0.3, 0.3]];
  const left = h.withVertexRemoved([{ label: 'cat', polygons: [box, [[0.6, 0.6], [0.9, 0.6], [0.9, 0.9]]], holes: [kept, [[0.8, 0.65], [0.85, 0.65], [0.85, 0.7]]] }], 0, 1, 0);
  assert.deepEqual([left[0].polygons, left[0].holes], [[box], [kept]], 'the hole of the triangle that went goes with it');
  assert.deepEqual(h.withVertexRemoved([{ label: 'cat', polygons: [[[0.1, 0.1], [0.2, 0.1], [0.2, 0.2]]], holes: [] }], 0, 0, 0), []);
});

test('#1663: the clip path is the whole layer and each hole, in the units of the layer', () => {
  assert.equal(h.cutPath([[[0.1, 0.2], [0.3, 0.2], [0.3, 0.4]], [[0, 0]]]), 'M0 0H100V100H0ZM10 20L30 20L30 40Z');
  assert.equal(h.insideRing(SQUARE, [0.5, 0.5]), true);
  assert.equal(h.ringInside(HOLE, SQUARE), true);
  assert.equal(h.ringInside(SQUARE, HOLE), false);
});

test('#3335: the vertices of a hole that no polygon takes are the ones outside every polygon or inside a hole already cut', () => {
  const labels = [{ polygons: [SQUARE], holes: [SMALL] }];
  assert.deepEqual(h.strayPoints(labels, HOLE), []);
  assert.deepEqual(h.strayPoints(labels, [[0.3, 0.3], [0.95, 0.3], [0.7, 0.7]]), [1, 2]);
  assert.deepEqual(h.strayPoints([], HOLE), [0, 1, 2, 3]);
});

test('#3326: Fill holes takes the holes of one polygon away and keeps its outline, box and fields', () => {
  const sq = (x, y, w) => [[x, y], [x + w, y], [x + w, y + w], [x, y + w]];
  const ringed = { label: 'a', polygons: [sq(0.1, 0.1, 0.4)], holes: [sq(0.2, 0.2, 0.1)], bbox: [0.1, 0.1, 0.4, 0.4], attributes: { x: 1 } };
  const other = { label: 'b', polygons: [sq(0.6, 0.6, 0.2)], bbox: [0.6, 0.6, 0.2, 0.2] };
  const out = h.withoutHoles([ringed, other], 0);
  assert.deepEqual(out[0], { label: 'a', polygons: ringed.polygons, bbox: [0.1, 0.1, 0.4, 0.4], attributes: { x: 1 } });
  assert.equal(out[1], other);
  const labels = [other];
  assert.equal(h.withoutHoles(labels, 0), labels, 'no hole: the same list, nothing to undo');
});

test('#4488: an outer ring inside a hole is an island the hole is not cut out of, and Fill holes takes it with the hole', () => {
  const island = [[0.35, 0.35], [0.45, 0.35], [0.45, 0.45], [0.35, 0.45]];
  const painted = { label: 'a', polygons: [SQUARE, island], holes: [HOLE] };
  assert.deepEqual(h.cuttingHoles(painted, island), [], 'inside the hole: not cut');
  assert.deepEqual(h.cuttingHoles(painted, SQUARE), [HOLE], 'the ring around the hole');
  assert.deepEqual(h.cuttingHoles({ polygons: [SQUARE, island] }, island), [], 'no hole: nothing cut');
  assert.deepEqual(h.cuttingHoles(painted, SMALL), [HOLE], 'beside the hole');
  const [filled] = h.withoutHoles([painted], 0);
  assert.deepEqual([filled.polygons, 'holes' in filled], [[SQUARE], false], 'no ring left inside the first one');
  const apart = { label: 'a', polygons: [SQUARE, [[1.1, 1.1], [1.3, 1.1], [1.3, 1.3]]], holes: [HOLE] };
  assert.equal(h.withoutHoles([apart], 0)[0].polygons.length, 2, 'a ring apart from the others stays');
  const twice = { label: 'a', polygons: [SQUARE, SQUARE], holes: [HOLE] };
  assert.equal(h.withoutHoles([twice], 0)[0].polygons.length, 2, 'a ring drawn twice is not inside its copy');
});

test('#4513: an island read from a mask keeps the holes inside it and loses none that hold it', () => {
  const sq = (a, b) => [[a, a], [b, a], [b, b], [a, b]];
  const label = { polygons: [sq(0.0, 1.0), sq(0.25, 0.75), sq(0.45, 0.55)], holes: [sq(0.15, 0.85), sq(0.35, 0.65)] };
  assert.deepEqual(label.polygons.map((ring) => h.cuttingHoles(label, ring)), [label.holes, [label.holes[1]], []]);
});
