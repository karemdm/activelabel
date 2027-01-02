import test from 'node:test';
import assert from 'node:assert/strict';

const p = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/polygon_pieces.js');

/** A square ring, relative to the image. */
const square = (x, y, side) => [[x, y], [x + side, y], [x + side, y + side], [x, y + side]];
const SIZE = { width: 100, height: 100 };   // one pixel is 0.0001 of the image

test('#4483: the union of overlapping rings, not its largest ring, sizes a piece and decides which one stays', () => {
  const pieces = p.piecesOf({ polygons: [square(0, 0, 0.1), square(0.05, 0.05, 0.1), square(0.5, 0.5, 0.12)] });
  assert.ok(Math.abs(pieces[0].area - 0.0175) < 1e-9, 'the union of the two squares is the largest piece');
  assert.equal(pieces[0].polygons.length, 2);
  assert.ok(Math.abs(pieces[1].area - 0.0144) < 1e-9);
});

test('#4483: the piece of touching rings is larger than a single loose piece (80 px of two 40 px rings)', () => {
  const wide = { polygons: [square(0, 0, 0.1), square(0.1, 0, 0.1), square(0.5, 0.5, 0.05)] };
  const pieces = p.piecesOf(wide);
  assert.ok(Math.abs(pieces[0].area - 0.02) < 1e-9);
  assert.equal(pieces[0].polygons.length, 2);
});

test('#4469: the pieces of a polygon come largest first, each with the holes inside it', () => {
  const label = { label: 'cat', polygons: [square(0.7, 0.7, 0.1), square(0, 0, 0.5)], holes: [square(0.1, 0.1, 0.1), square(0.72, 0.72, 0.02)] };
  const pieces = p.piecesOf(label);
  assert.equal(pieces.length, 2);
  assert.deepEqual(pieces[0].polygons, [square(0, 0, 0.5)]);
  assert.deepEqual(pieces[0].holes, [square(0.1, 0.1, 0.1)]);
  assert.ok(Math.abs(pieces[0].area - 0.24) < 1e-9, 'its hole taken out');
  assert.deepEqual(pieces[1].holes, [square(0.72, 0.72, 0.02)]);
});

test('#4469: rings that overlap, or one inside another out of every hole, are one piece; one inside a hole is its own', () => {
  assert.equal(p.piecesOf({ polygons: [square(0, 0, 0.3), square(0.2, 0.2, 0.3)] }).length, 1, 'their edges meet');
  assert.equal(p.piecesOf({ polygons: [square(0, 0, 0.5), square(0.1, 0.1, 0.1)] }).length, 1, 'inside, no hole between');
  const island = { polygons: [square(0, 0, 0.5), square(0.2, 0.2, 0.05)], holes: [square(0.1, 0.1, 0.3)] };
  const pieces = p.piecesOf(island);
  assert.equal(pieces.length, 2, 'an island in a hole');
  assert.deepEqual(pieces[0].holes, [square(0.1, 0.1, 0.3)], 'the hole stays with the ring around it, not the island');
  assert.equal(p.piecesOf({ polygons: [] }).length, 0);
  assert.equal(p.canSplit(island), true);
  assert.equal(p.canSplit({ polygons: [square(0, 0, 0.3)] }), false);
  assert.equal(p.canSplit(null), false);
});

test('#4483: Split keeps the fields of the polygon in every piece, and the track only in the largest', () => {
  const other = { label: 'dog', polygons: [square(0.9, 0, 0.05)], bbox: [0.9, 0, 0.05, 0.05] };
  const label = { label: 'cat', id: 7, track: 3, interpolated: true, note: 'kept', source: 'model', score: 0.9, model: 'm1', attributes: { a: 1 }, polygons: [square(0.6, 0.6, 0.1), square(0, 0, 0.4)], holes: [square(0.1, 0.1, 0.1)], bbox: [0, 0, 0.7, 0.7] };
  const out = p.withSplit([other, label, other], 1);
  assert.equal(out.parts, 2);
  assert.equal(out.labels.length, 4);
  assert.equal(out.labels[0], other);
  assert.equal(out.labels[3], other);
  assert.deepEqual(out.labels[1], { label: 'cat', id: 7, track: 3, note: 'kept', source: 'model', score: 0.9, model: 'm1', attributes: { a: 1 }, polygons: [square(0, 0, 0.4)], holes: [square(0.1, 0.1, 0.1)], bbox: [0, 0, 0.4, 0.4] });
  assert.deepEqual(out.labels[2], { label: 'cat', id: 7, note: 'kept', source: 'model', score: 0.9, model: 'm1', attributes: { a: 1 }, polygons: [square(0.6, 0.6, 0.1)], bbox: [0.6, 0.6, 0.1, 0.1] });
  assert.equal(p.withSplit([other], 0), null, 'one piece is not split');
});

test('#4469: Clean up removes small pieces and fills small holes; the largest piece always stays', () => {
  const label = {
    label: 'cat', track: 2, interpolated: true,
    polygons: [square(0.1, 0.1, 0.5), square(0.8, 0.8, 0.01), square(0.9, 0.9, 0.03)],
    holes: [square(0.2, 0.2, 0.01), square(0.3, 0.3, 0.05)],
  };
  const small = p.cleanLabel(label, 0.0002);   // 2 pixels of a 100 x 100 image: the piece and the hole of 1
  assert.deepEqual([small.holes, small.specks], [1, 1]);
  assert.deepEqual(small.label.polygons, [square(0.1, 0.1, 0.5), square(0.9, 0.9, 0.03)]);
  assert.deepEqual(small.label.holes, [square(0.3, 0.3, 0.05)]);
  assert.equal(small.label.track, 2, 'it keeps its track');
  assert.equal('interpolated' in small.label, false, 'a keyframe from then on');
  const large = p.cleanLabel(label, 0.01);
  assert.deepEqual([large.holes, large.specks], [2, 2]);
  assert.deepEqual(large.label.polygons, [square(0.1, 0.1, 0.5)]);
  assert.equal('holes' in large.label, false);
  assert.deepEqual(large.label.bbox, [0.1, 0.1, 0.5, 0.5]);
  assert.equal(p.cleanLabel(label, 0.00001).label, label, 'nothing under the size: the same label');
  const lone = { label: 'cat', polygons: [square(0, 0, 0.01)] };
  assert.equal(p.cleanLabel(lone, 1).label, lone, 'a polygon in one piece is never removed');
});

test('#4469: a hole around a piece that stays is kept; an island removed leaves its hole to be filled', () => {
  const ring = { label: 'cat', polygons: [square(0, 0, 0.5), square(0.2, 0.2, 0.02)], holes: [square(0.15, 0.15, 0.1)] };
  const keep = p.cleanLabel(ring, 0.00001);
  assert.equal(keep.label, ring);
  const both = p.cleanLabel(ring, 0.02);
  assert.deepEqual([both.holes, both.specks], [1, 1]);
  const kept = p.cleanLabel({ ...ring, polygons: [square(0, 0, 0.5), square(0.16, 0.16, 0.08)] }, 0.005);
  assert.deepEqual([kept.holes, kept.specks], [0, 0], 'the island is big enough: its hole stays');
});

test('#4469: Clean up takes the selected polygons, or every polygon, and counts before it changes anything', () => {
  const a = { label: 'cat', polygons: [square(0, 0, 0.3), square(0.5, 0.5, 0.02)] };
  const b = { label: 'cat', polygons: [square(0.6, 0, 0.3)], holes: [square(0.65, 0.05, 0.02)] };
  const box = { label: 'cat', bbox: [0, 0, 0.1, 0.1] };
  const labels = [a, box, b];
  assert.deepEqual(p.cleanTargets(labels, []), { places: [0, 2], selected: false });
  assert.deepEqual(p.cleanTargets(labels, [1, 2]), { places: [2], selected: true });
  assert.deepEqual(p.cleanTargets(labels, [1]), { places: [0, 2], selected: false }, 'no polygon selected: every one');
  const plan = p.cleanPlan(labels, [0, 2], 50, SIZE);
  assert.deepEqual([plan.holes, plan.specks, [...plan.changes.keys()]], [1, 1, [0, 2]]);
  assert.equal(p.cleanPlan(labels, [0, 2], 1, SIZE).changes.size, 0);
  assert.equal(p.cleanPlan(labels, [0], 500, null).changes.size, 0, 'an image of unknown size changes nothing');
  assert.equal(p.cleanPlan(labels, [0], 500, { width: 0, height: 0 }).changes.size, 0);
  const out = p.withClean(labels, plan);
  assert.equal(out[1], box);
  assert.deepEqual(out[0].polygons, [square(0, 0, 0.3)]);
  assert.equal('holes' in out[2], false);
});
