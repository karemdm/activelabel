import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { GROUP_COLOURS, MAP_DRAWN, dotRadius, drawMap, groupColour, mapCanvas, mapPosition, mapSample, markedPoints } = await import('../../../src/activelabel/web/static/js/cv/map_canvas.js');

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
  assert.equal(calls.find((c) => c[0] === 'arc')[2], 392);   // y = 0 is at the bottom
  assert.deepEqual(mapPosition([1, 1], 400), [392, 8]);
  assert.equal(groupColour(GROUP_COLOURS), 'var(--group-1)');   // groups beyond the palette reuse the colours
  assert.equal(calls.filter((c) => c[0] === 'fill').length, 2);   // one fill per colour, not per dot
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
  assert.deepEqual(last.slice(1, 3), [200, 200]);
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
  assert.equal(labelled.getAttribute('role'), 'img');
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
