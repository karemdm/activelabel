import test from 'node:test';
import assert from 'node:assert/strict';

const m = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/sam_mask.js');

test('#1666: a run-length mask becomes its pixels, zeros first, row by row', () => {
  assert.deepEqual([...m.maskPixels({ size: [2, 3], counts: [1, 2, 2, 1] })], [0, 1, 1, 0, 0, 1]);
  assert.deepEqual([...m.maskPixels({ size: [1, 2], counts: [0, 2] })], [1, 1]);
});

test('#1666: a press is a drag past 4 px and the box of a drag stays in the image', () => {
  assert.equal(m.isDrag([0, 0], [3, 2]), false);
  assert.equal(m.isDrag([0, 0], [4, 3]), true);
  assert.deepEqual(m.dragBox({ x: 0.8, y: 1.2 }, { x: -0.1, y: 0.3 }), [0, 0.3, 0.8, 1]);
});

test('#1666: three candidates are part, piece and whole; one alone is the mask', () => {
  assert.deepEqual([0, 1, 2].map((i) => m.candidateName(i, 3)), ['shapes.sam_part', 'shapes.sam_piece', 'shapes.sam_whole']);
  assert.equal(m.candidateName(0, 1), 'shapes.sam_mask');
});

test('#1666: a mask is added as one label of the class, its separate parts as its polygons, holes kept, in one new list', () => {
  const before = [{ label: 'cat', bbox: [0, 0, 0.1, 0.1], polygons: [[[0, 0], [0.1, 0], [0.1, 0.1]]] }];
  const ring = [[0.2, 0.2], [0.2, 0.6], [0.6, 0.6], [0.6, 0.2]];
  const speck = [[0.7, 0.7], [0.9, 0.7], [0.9, 0.9]];
  const hole = [[0.3, 0.3], [0.3, 0.4], [0.4, 0.4]];
  const after = m.withSamObjects(before, 'dog', [{ polygons: [ring], holes: [hole] }, { polygons: [speck], holes: [] }]);
  assert.equal(after.length, 2, 'one click, one object');
  assert.equal(before.length, 1, 'the list given is not changed');
  assert.deepEqual(after[1], { label: 'dog', bbox: [0.2, 0.2, 0.7, 0.7], polygons: [ring, speck], holes: [hole] });
  assert.equal('holes' in m.withSamObjects([], 'dog', [{ polygons: [ring] }])[0], false);
});

test('#1674: a refined suggestion is replaced in its place by one label, with its class and attributes and no score', () => {
  const ring = [[0, 0], [0.2, 0], [0.2, 0.2]];
  const hole = [[0.05, 0.05], [0.1, 0.05], [0.1, 0.1]];
  const labels = [{ label: 'a' }, { label: 'cat', bbox: [0, 0, 1, 1], polygons: [[[0, 0], [1, 0], [1, 1]]], holes: [[[0.4, 0.4], [0.5, 0.4], [0.5, 0.5]]], score: 0.3, model: 'm1', attributes: { x: 1 } }, { label: 'b' }];
  assert.deepEqual(m.withRefined(labels, 1, [{ polygons: [ring] }]).map((lb) => lb.label), ['a', 'cat', 'b']);
  assert.deepEqual(m.withRefined(labels, 1, [{ polygons: [ring] }])[1], { label: 'cat', attributes: { x: 1 }, bbox: [0, 0, 0.2, 0.2], polygons: [ring] }, 'the old holes and box go with the old rings');
  const two = m.withRefined(labels, 1, [{ polygons: [ring] }, { polygons: [ring], holes: [hole] }]);
  assert.equal(two.length, 3);
  assert.deepEqual([two[1].polygons.length, two[1].holes], [2, [hole]]);
  assert.deepEqual(m.boxOf({ bbox: [0.1, 0.2, 0.3, 0.4] }).map((v) => Math.round(v * 10) / 10), [0.1, 0.2, 0.4, 0.6]);
  assert.equal(m.boxOf({}), null);
});

test('the thumbnails show a square around every candidate, with a margin, kept inside the image', () => {
  // 100 × 100 image, one candidate on rows 40–49, columns 80–89 (a 10 px object near the right edge)
  const square = (x, y, n) => {
    const counts = [];
    let at = 0;
    for (let row = y; row < y + n; row += 1) { counts.push(row * 100 + x - at, n); at = row * 100 + x + n; }
    counts.push(100 * 100 - at);
    return { size: [100, 100], counts };
  };
  assert.deepEqual(m.thumbCrop([square(80, 40, 10)]), { x: 79, y: 39, side: 12 });
  assert.deepEqual(m.thumbCrop([square(80, 40, 10), square(90, 90, 10)]), { x: 28, y: 28, side: 72 }, 'the square holds every candidate, pushed back inside the image');
  assert.equal(m.thumbCrop([{ size: [2, 2], counts: [4] }]), null, 'an empty mask has nothing to frame');
  assert.equal(m.thumbCrop([]), null);
});
