import test from 'node:test';
import assert from 'node:assert/strict';

const g = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/polygon_geometry.js');

const TRI = [[0.2, 0.2], [0.6, 0.2], [0.4, 0.6]];
const LABELS = [
  { label: 'a', bbox: [0.2, 0.2, 0.4, 0.4], polygons: [TRI], track: 7, attributes: { k: 1 } },
  { label: 'b', bbox: [0, 0, 0.1, 0.1], polygons: [[[0, 0], [0.1, 0], [0.1, 0.1], [0, 0.1]]], score: 0.5, model: 'm' },
];

test('#1426: the box of a polygon label is the box around all its rings, and a label with a ring is a polygon', () => {
  assert.deepEqual(g.ringsBox([TRI, [[0.7, 0.7], [0.9, 0.7], [0.8, 0.9]]]), [0.2, 0.2, 0.7, 0.7]);
  assert.equal(g.hasRings(LABELS[0]), true);
  assert.equal(g.hasRings({ label: 'x', bbox: [0, 0, 1, 1] }), false);
  assert.equal(g.hasRings({ label: 'x', polygons: [[[0, 0], [1, 1]]] }), false, 'two points are not a ring');
});

test('#1426: moving a vertex keeps the others, the box and every other field, and stays on the image', () => {
  const out = g.withRings(LABELS, 0, g.moveVertex(LABELS[0].polygons, 0, 1, 1.5, 0.3));
  assert.deepEqual(out[0].polygons, [[[0.2, 0.2], [1, 0.3], [0.4, 0.6]]]);
  assert.deepEqual(out[0].bbox, [0.2, 0.2, 0.8, 0.4]);
  assert.equal(out[0].track, 7);
  assert.deepEqual(out[0].attributes, { k: 1 });
  assert.equal(out[1], LABELS[1]);
  assert.deepEqual(LABELS[0].polygons, [TRI], 'the input is not changed');
});

test('#1426: moving a polygon or nudging it by pixels keeps its shape whole on the image', () => {
  assert.deepEqual(g.moveRings([TRI], 0.1, 0.1)[0][0], [0.3, 0.3]);
  const far = g.moveRings([TRI], 5, -5);
  assert.deepEqual(g.ringsBox(far), [0.6, 0, 0.4, 0.4]);
  const nudged = g.nudgeRings([TRI], 10, -20, { width: 100, height: 200 });
  assert.deepEqual(nudged[0][0], [0.3, 0.1]);
});

test('#1426: a vertex is added in the middle of an edge (the last edge joins the first vertex) and a polygon keeps its box', () => {
  assert.deepEqual(g.edgeMiddle(TRI, 0), [0.4, 0.2]);
  assert.deepEqual(g.edgeMiddle(TRI, 2), [0.3, 0.4]);
  const out = g.withInsertedVertex(LABELS, 0, 0, 2);
  assert.equal(out[0].polygons[0].length, 4);
  assert.deepEqual(out[0].polygons[0][3], [0.3, 0.4]);
  assert.deepEqual(g.insertVertex([TRI], 0, 0, 0.45, 0.1)[0][1], [0.45, 0.1]);
});

test('#1426: a vertex is taken away; under 3 points the ring goes, and a label with no ring left goes with it', () => {
  const square = [[[0, 0], [1, 0], [1, 1], [0, 1]]];
  const fewer = g.withoutVertex([{ label: 'a', polygons: square }], 0, 0, 2);
  assert.deepEqual(fewer[0].polygons[0], [[0, 0], [1, 0], [0, 1]]);
  assert.deepEqual(g.withoutVertex(fewer, 0, 0, 0), []);
  const two = g.withoutVertex([{ label: 'a', polygons: [TRI, square[0]] }], 0, 0, 0);
  assert.deepEqual(two[0].polygons, [square[0]], 'the other ring stays');
});

test('#1426: a new polygon is a plain label with its box; a copy is moved a little and drops the track, score and model', () => {
  const added = g.withNewPolygon(LABELS, 'c', [[0.1, 0.1], [0.5, 0.1], [0.3, 0.5]]);
  assert.deepEqual(added.at(-1), { label: 'c', bbox: [0.1, 0.1, 0.4, 0.4], polygons: [[[0.1, 0.1], [0.5, 0.1], [0.3, 0.5]]] });
  const copy = g.withPolygonCopy(LABELS, 0, { width: 100, height: 100 }).at(-1);
  assert.deepEqual(copy.polygons[0][0], [0.32, 0.32]);
  assert.equal(copy.track, undefined);
  assert.equal(g.withPolygonCopy(LABELS, 1, { width: 100, height: 100 }).at(-1).score, undefined);
});

test('#1426: a drawn outline needs 3 points and 4 pixels on each side; the largest polygon is painted first', () => {
  assert.equal(g.isDrawable(TRI, { width: 100, height: 100 }), true);
  assert.equal(g.isDrawable([[0, 0], [0.01, 0], [0, 0.01]], { width: 100, height: 100 }), false);
  assert.equal(g.isDrawable([[0, 0], [1, 1]], null), false);
  assert.deepEqual(g.paintOrder([LABELS[1], { label: 'x', bbox: [0, 0, 1, 1] }, LABELS[0]]), [2, 0]);
});
