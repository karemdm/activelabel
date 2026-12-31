import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, MutationObserver: window.MutationObserver })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { CLUSTER_COLOURS, MAP_DRAWN, convexHull, dotRadius, drawMap, freePlate, groupAlpha, groupColour, mapCanvas, mapPoint, mapPosition, mapSample, markedByColour, markedPoints, numberSpot } = await import('../../../../src/activelabel/web/static/js/cv/map/map_canvas.js');

setMessages({
  'sim.map_label_sample_one': 'Map of {n} image, a sample of {shown}', 'sim.map_label_sample_other': 'Map of {n} images, a sample of {shown}', 'sim.map_label_one': 'Map of {n} image', 'sim.map_label_other': 'Map of {n} images',
}, 'en');

/** A canvas that records what is drawn on it (jsdom has no 2-D context). */
function recordingCanvas() {
  const calls = [];
  const ctx = new Proxy({}, { get: (_, name) => (...args) => calls.push([name, ...args]), set: (_, name, value) => { calls.push(['set', name, value]); return true; } });
  const canvas = document.createElement('canvas');
  canvas.getContext = () => ctx;
  return { canvas, calls };
}

test('the map is drawn on a canvas: one dot per image, coloured by group, y upwards', () => {
  const { canvas, calls } = recordingCanvas();
  document.body.append(canvas);
  drawMap(canvas, { xy: [[0, 0], [1, 1]], group: [0, 9] });
  canvas.remove();
  assert.equal(calls.filter((c) => c[0] === 'arc').length, 2);
  assert.equal(canvas.width, 400);
  assert.equal(calls.find((c) => c[0] === 'arc')[2], 366);   // y = 0 is at the bottom, above the room kept for the zoom buttons
  assert.deepEqual(mapPosition([1, 1], 400), [376, 24]);   // a margin of 24 px: no dot on the edge (#3986)
  assert.equal(groupColour(CLUSTER_COLOURS), 'var(--group-1)');   // clusters beyond the palette reuse the colors
  assert.equal(groupColour(9), 'var(--group-10)');   // #1739: ten clusters take ten colors
  assert.equal(calls.filter((c) => c[0] === 'fill').length, 2);   // one fill per color, not per dot
});

test('#1739: marked images keep the colour of their own cluster', () => {
  const points = { ids: ['a', 'b', 'c'], xy: [[0, 0], [0.5, 0.5], [1, 1]], group: [0, 9, 0] };
  assert.deepEqual(markedByColour(points, new Set(['a', 'b', 'c'])), [
    { token: 'var(--group-1)', dots: [[0, 0], [1, 1]] },
    { token: 'var(--group-10)', dots: [[0.5, 0.5]] },
  ]);
  assert.deepEqual(markedByColour(points, new Set()), []);
});

test('#865: the marked images are drawn last, larger, with a ring, and only those on the map', () => {
  const points = { ids: ['a', 'b', 'c'], xy: [[0, 0], [0.5, 0.5], [1, 1]], group: [0, 0, 1] };
  assert.deepEqual(markedPoints(points, new Set(['c', 'a', 'gone'])), [[0, 0], [1, 1]]);
  assert.deepEqual(markedPoints(points, new Set()), []);
  assert.deepEqual(markedPoints(points, null), []);
  assert.deepEqual(markedPoints(null, new Set(['a'])), []);
  const { canvas, calls } = recordingCanvas();
  document.body.append(canvas);
  drawMap(canvas, points, new Set(['b']));
  canvas.remove();
  assert.equal(calls.filter((c) => c[0] === 'arc').length, 4);   // three dots, then the marked one again on top
  const last = calls.filter((c) => c[0] === 'arc').at(-1);
  assert.deepEqual(last.slice(1, 3), [200, 195]);
  assert.ok(last[3] > calls.find((c) => c[0] === 'arc')[3], 'the marked dot is larger');
  assert.equal(calls.filter((c) => c[0] === 'stroke').length, 1);
});

test('a large map draws small squares, one fill colour at a time, and the canvas is labelled', () => {
  assert.deepEqual([dotRadius(10), dotRadius(5000), dotRadius(200000)], [4, 2, 1]);
  const { canvas, calls } = recordingCanvas();
  const xy = Array.from({ length: 30000 }, (_, i) => [(i % 100) / 100, (i % 77) / 77]);
  drawMap(canvas, { xy, group: xy.map((_, i) => (i % 3 === 0 ? -1 : 0)) });
  assert.equal(calls.filter((c) => c[0] === 'fillRect').length, MAP_DRAWN);   // a sample, still squares (#902)
  assert.equal(calls.filter((c) => c[0] === 'set' && c[1] === 'fillStyle').length, 2);
  const labelled = mapCanvas();
  labelled.show({ xy: [[0, 0], [1, 1]], group: [0, 0] });
  assert.equal(labelled.getAttribute('aria-label'), 'Map of 2 images');
  assert.equal(labelled.getAttribute('role'), 'application');   // it takes the keys: an image would hide that
  drawMap(document.createElement('canvas'), null);   // no 2-D context (jsdom): nothing is drawn, nothing breaks
});

test('a map above MAP_DRAWN images draws an even sample of them, and says so to a screen reader (#902)', () => {
  const small = { xy: [[0, 0], [1, 1]], group: [0, 1] };
  assert.deepEqual(mapSample(small), { xy: small.xy, group: small.group });
  const xy = Array.from({ length: 10 }, (_, i) => [i, i]);
  const group = xy.map((_, i) => (i < 5 ? 0 : 1));
  const sample = mapSample({ xy, group }, 4);
  assert.deepEqual(sample.xy, [[0, 0], [2, 2], [5, 5], [7, 7]]);
  assert.deepEqual(sample.group, [0, 0, 1, 1]);   // each group keeps its share
  assert.deepEqual(mapSample(null), { xy: [], group: [] });
  const big = { xy: Array.from({ length: MAP_DRAWN + 1 }, () => [0, 0]), group: [] };
  assert.equal(mapSample(big).xy.length, MAP_DRAWN);
  const canvas = mapCanvas();
  canvas.show(big);
  assert.match(canvas.getAttribute('aria-label'), /sample/);
});

test('#1289: a pixel of the canvas goes back to its point of the map', () => {
  assert.deepEqual(mapPoint(mapPosition([0.25, 0.75], 400), 400), [0.25, 0.75]);
});

test('#1289: the scope stands out and the rest fades; without a scope, the group under the pointer', () => {
  assert.equal(groupAlpha(2, { scope: 2 }), 0.95);
  assert.equal(groupAlpha(1, { scope: 2, hover: 1 }), 0.16);   // a scope wins over the pointer
  assert.equal(groupAlpha(-1, { scope: -1 }), 0.95);
  assert.equal(groupAlpha(1, { hover: 1 }), 1);
  assert.equal(groupAlpha(0, { hover: 1 }), 0.5);
  assert.equal(groupAlpha(0, {}), 0.85);
  assert.equal(groupAlpha(2, { scope: 2, dim: true }), 0.3);   // #1290: marked images stand out on a faded map
});

test('#1289: the outline of a cluster is its convex hull; fewer than 3 corners give none', () => {
  const hull = convexHull([[0, 0], [1, 0], [0.5, 0.2], [1, 1], [0, 1], [0.5, 0.5]]);
  assert.equal(hull.length, 4);
  assert.ok(!hull.some(([x, y]) => x === 0.5));
  assert.deepEqual(convexHull([[0, 0], [1, 1]]), []);
  assert.deepEqual(convexHull([[0, 0], [0.5, 0.5], [1, 1]]), []);   // in a line
});

test('#1289: the cluster of the scope is drawn last with a dashed outline; the images without one have none', () => {
  const points = { xy: [[0, 0], [1, 0], [0, 1], [0.5, 0.5]], group: [1, 1, 1, 0] };
  const { canvas, calls } = recordingCanvas();
  document.body.append(canvas);
  drawMap(canvas, points, null, { scope: 1 });
  const alphas = calls.filter((c) => c[0] === 'set' && c[1] === 'globalAlpha').map((c) => c[2]);
  assert.deepEqual(alphas.slice(0, 2), [0.16, 0.95]);
  assert.equal(calls.filter((c) => c[0] === 'setLineDash').length, 2);   // dashed, then back to solid
  assert.equal(calls.filter((c) => c[0] === 'stroke').length, 1);
  calls.length = 0;
  drawMap(canvas, { xy: points.xy, group: [-1, -1, -1, 0] }, null, { scope: -1 });
  assert.equal(calls.filter((c) => c[0] === 'stroke').length, 0);
  canvas.remove();
});

test('#1290: the images of a group without an outline on this map are ringed, not filled, above the marked ones', () => {
  const points = { ids: ['a', 'b', 'c'], xy: [[0, 0], [0.5, 0.5], [1, 1]], group: [0, 0, 1] };
  const { canvas, calls } = recordingCanvas();
  document.body.append(canvas);
  drawMap(canvas, points, null, { dim: true, ring: new Set(['b', 'gone']) });
  canvas.remove();
  const arcs = calls.filter((c) => c[0] === 'arc');
  assert.equal(arcs.length, 4);   // three dots, then a ring around b
  assert.deepEqual(arcs.at(-1).slice(1, 3), [200, 195]);
  assert.ok(arcs.at(-1)[3] > arcs[0][3] * 2, 'the ring is around the dot');
  assert.equal(calls.filter((c) => c[0] === 'stroke').length, 1);
  assert.equal(calls.filter((c) => c[0] === 'fill').length, 2);   // the two groups only: a ring is not filled
});

test('#1403: dots with a colour of their own are filled by colour (the quiet ones fade), and a sample keeps the colours', () => {
  const points = { xy: [[0, 0], [1, 0], [0, 1], [1, 1]], group: [0, 0, 0, 1], colour: ['var(--a)', 'var(--b)', 'var(--b)', 'var(--b)'] };
  const { canvas, calls } = recordingCanvas();
  document.body.append(canvas);
  drawMap(canvas, points, null, { quiet: 'var(--b)' });
  canvas.remove();
  assert.equal(calls.filter((c) => c[0] === 'fill').length, 3);   // group 0 in a and b, group 1 in b
  const alphas = calls.filter((c) => c[0] === 'set' && c[1] === 'globalAlpha').map((c) => c[2]);
  assert.ok(alphas[0] < alphas[2], 'the quiet dots come first and fainter');
  assert.ok(Math.abs(alphas[0] - 0.34) < 1e-9 && Math.abs(alphas[1] - 0.34) < 1e-9);
  assert.equal(alphas[2], 0.85);
  const sample = mapSample({ xy: [[0, 0], [1, 1], [2, 2], [3, 3]], group: [0, 0, 1, 1], colour: ['a', 'b', 'c', 'd'] }, 2);
  assert.deepEqual(sample.colour, ['a', 'c']);
});

test('#1403: the outline of the cluster of the scope can be hidden', () => {
  const points = { xy: [[0, 0], [1, 0], [0, 1], [0.5, 0.5]], group: [1, 1, 1, 0] };
  const { canvas, calls } = recordingCanvas();
  document.body.append(canvas);
  drawMap(canvas, points, null, { scope: 1, hull: false });
  canvas.remove();
  assert.equal(calls.filter((c) => c[0] === 'stroke').length, 0);
});

test('#1743: one theme observer for every canvas; a canvas out of the page is dropped, and drawn again when shown', async () => {
  const points = { ids: ['a'], xy: [[0.5, 0.5]], group: [0] };
  const counted = () => {
    const canvas = mapCanvas();
    canvas.draws = 0;
    canvas.getContext = () => { canvas.draws += 1; return null; };
    document.body.append(canvas);
    canvas.show(points);
    return canvas;
  };
  const kept = counted();
  const gone = counted();
  await settle();
  kept.draws = 0;
  gone.draws = 0;
  gone.remove();
  document.documentElement.setAttribute('data-theme', kept.draws ? 'light' : 'dark');
  await settle();
  assert.equal(kept.draws, 1);
  assert.equal(gone.draws, 0);
  document.body.append(gone);
  gone.show(points);   // the same points: drawn again all the same, the theme may have changed meanwhile
  await settle();
  assert.equal(gone.draws, 1);
  kept.show(points);   // nothing changed for it: not drawn again
  await settle();
  assert.equal(kept.draws, 1);
  kept.remove();
  gone.remove();
  document.documentElement.removeAttribute('data-theme');
});

test('#2251: with the clusters shown, each cluster has its outline and its number; the images without one have neither', () => {
  const points = { xy: [[0, 0], [0.2, 0], [0, 0.2], [1, 1], [0.8, 1], [1, 0.8], [0.5, 0.5]], group: [0, 0, 0, 1, 1, 1, -1] };
  const { canvas, calls } = recordingCanvas();
  document.body.append(canvas);
  drawMap(canvas, points, null, { outlines: true });
  assert.deepEqual(calls.filter((c) => c[0] === 'fillText').map((c) => c[1]), ['1', '2']);
  assert.equal(calls.filter((c) => c[0] === 'stroke').length, 4);   // two outlines and two plates
  calls.length = 0;
  drawMap(canvas, points, null, {});
  assert.equal(calls.filter((c) => c[0] === 'fillText').length, 0);   // off unless asked: the Curation side map has none
  canvas.remove();
});

test('#3986: a number that would cover another moves down a line, as in Continuous Learning; numbers keep off the edge', () => {
  const points = { xy: [[0.5, 0.5], [0.51, 0.5], [0.5, 0.51], [0.52, 0.52], [0.505, 0.505]], group: [0, 0, 0, 1, 1] };
  const { canvas, calls } = recordingCanvas();
  document.body.append(canvas);
  drawMap(canvas, points, null, { outlines: true });
  canvas.remove();
  const texts = calls.filter((c) => c[0] === 'fillText');
  assert.deepEqual(texts.map((c) => c[1]), ['1', '2']);
  assert.ok(texts[1][3] - texts[0][3] >= 14, 'the second number sits a line lower');
  assert.deepEqual(numberSpot([[0, 1]], 400, 10), [40, 24]);   // a corner cluster: beside its dot, the dot and the plate off the edge
  const placed = [];
  assert.deepEqual(freePlate(placed, [100, 50], 10, 14), [100, 50]);
  assert.deepEqual(freePlate(placed, [105, 52], 10, 14), [105, 68]);
  assert.deepEqual(freePlate(placed, [300, 50], 10, 14), [300, 50], 'a plate far away stays');
});

test('#3197: the plate of a small cluster goes beside its dots, not over them; a large one keeps the middle', () => {
  const [x, y] = numberSpot([[0.5, 0.5]], 400, 10, undefined, 14);
  const [px, py] = mapPosition([0.5, 0.5], 400);
  assert.ok(x - 10 > px && y === py);                                  // the one dot stays visible, left of the plate
  const [ex] = numberSpot([[1, 0.5]], 400, 10, undefined, 14);
  assert.ok(ex + 10 < mapPosition([1, 0.5], 400)[0]);                  // at the right edge: on the left of the dot
  const wide = [[0.2, 0.2], [0.8, 0.2], [0.2, 0.8], [0.8, 0.8]];
  numberSpot(wide, 400, 10, undefined, 14).forEach((v, i) => assert.ok(Math.abs(v - mapPosition([0.5, 0.5], 400)[i]) < 1e-6));
});

test('#3988: the sample keeps the image of each dot it draws', () => {
  const ids = ['a', 'b', 'c', 'd'];
  assert.deepEqual(mapSample({ xy: [[0, 0], [1, 1], [2, 2], [3, 3]], group: [0, 0, 1, 1], ids }, 2).ids, ['a', 'c']);
  assert.deepEqual(mapSample({ xy: [[0, 0]], group: [0], ids: ['a'] }).ids, ['a']);
});
