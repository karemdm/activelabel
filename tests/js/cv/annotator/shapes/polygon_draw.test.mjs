import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { createPolygonDrawer } = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/polygon_draw.js');

/** A stand-in canvas: the image is 200 × 100 px on screen. */
function fakeCanvas() {
  const layers = { labels: document.createElement('div'), suggestions: document.createElement('div') };
  for (const layer of Object.values(layers)) layer.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 100 });
  return { layer: (name) => layers[name], layers };
}
const click = (x, y) => ({ button: 0, clientX: x, clientY: y, target: document.createElement('div') });

function make(size = { width: 200, height: 100 }, snapTo = () => [], edgesTo = () => []) {
  const canvas = fakeCanvas();
  const done = [];
  const counts = [];
  const drawer = createPolygonDrawer({ canvas, size: () => size, done: (ring) => done.push(ring), onChange: (n) => counts.push(n), snapTo, edgesTo });
  return { canvas, done, counts, drawer };
}

test('#1426: each click puts a vertex, the outline and its dots are drawn on the suggestions layer, Enter closes it', () => {
  const { canvas, done, drawer, counts } = make();
  drawer.down(click(20, 10));
  drawer.down(click(100, 10));
  assert.equal(drawer.finish(), false, 'two vertices do not close a polygon');
  drawer.down(click(60, 80));
  drawer.move({ clientX: 70, clientY: 90 });
  assert.equal(canvas.layers.suggestions.querySelectorAll('.shape-draft-dot').length, 3);
  assert.ok(canvas.layers.suggestions.querySelector('.shape-draft-line'));
  assert.equal(drawer.finish(), true);
  assert.deepEqual(done, [[[0.1, 0.1], [0.5, 0.1], [0.3, 0.8]]]);
  assert.equal(drawer.active(), false);
  assert.equal(canvas.layers.suggestions.children.length, 0);
  assert.deepEqual(counts, [1, 2, 3, 0]);
});

test('#1426: a click on the first vertex closes it; a second click on the last vertex (a double click) adds nothing', () => {
  const { done, drawer } = make();
  drawer.down(click(20, 10));
  drawer.down(click(100, 10));
  drawer.down(click(100, 12));
  assert.equal(drawer.count(), 2);
  drawer.down(click(60, 80));
  drawer.down(click(22, 12));
  assert.equal(done.length, 1);
  assert.equal(done[0].length, 3);
});

test('#1426: Backspace takes the last vertex back and Esc lets the polygon go', () => {
  const { done, drawer } = make();
  assert.equal(drawer.back(), false);
  assert.equal(drawer.cancel(), false);
  drawer.down(click(20, 10));
  drawer.down(click(100, 10));
  assert.equal(drawer.back(), true);
  assert.equal(drawer.count(), 1);
  assert.equal(drawer.cancel(), true);
  assert.equal(drawer.active(), false);
  assert.deepEqual(done, []);
});

test('#1426: a polygon too small is dropped like a stray click, and another button does not draw', () => {
  const { done, drawer } = make({ width: 40, height: 40 });
  assert.equal(drawer.down({ ...click(20, 10), button: 2 }), false);
  drawer.down(click(20, 10));
  drawer.down(click(30, 10));
  drawer.down(click(30, 15));
  drawer.finish();
  assert.deepEqual(done, [], 'under 4 image pixels on a side (the image is 40 px wide)');
  assert.equal(drawer.active(), false);
});

test('#1663: a vertex near a vertex of another polygon snaps to it; with Ctrl it stays where it was put', () => {
  const { done, drawer } = make(undefined, () => [[0.5, 0.5], [0.9, 0.9]]);
  drawer.down(click(104, 52));   // 4 and 2 screen pixels from (100, 50)
  drawer.down({ ...click(184, 88), ctrlKey: true });   // as near (180, 90), with Ctrl
  drawer.down(click(20, 80));
  drawer.finish();
  assert.deepEqual(done[0][0], [0.5, 0.5], 'snapped');
  assert.deepEqual(done[0][1], [0.92, 0.88], 'Ctrl: not snapped');
});

test('#1663: a polygon that crosses itself is not closed: it stays open, says so, and Backspace lets it be fixed', () => {
  const { done, drawer } = make();
  for (const [x, y] of [[20, 20], [180, 80], [180, 20], [20, 80]]) drawer.down(click(x, y));   // a bow tie
  assert.equal(drawer.finish(), true, 'the key is taken');
  assert.equal(done.length, 0, 'nothing saved');
  assert.equal(drawer.refused(), true);
  assert.equal(drawer.count(), 4, 'the vertices are kept');
  drawer.back();
  assert.equal(drawer.refused(), false);
  drawer.down(click(20, 60));
  assert.equal(drawer.refused(), false);
  drawer.finish();
  assert.equal(done.length, 0, 'still crossing: refused again');
  drawer.back();
  drawer.back();
  drawer.down(click(180, 20));
  drawer.down(click(180, 80));
  drawer.down(click(20, 80));
  drawer.cancel();
  for (const [x, y] of [[20, 20], [180, 20], [180, 80], [20, 80]]) drawer.down(click(x, y));
  assert.equal(drawer.finish(), true);
  assert.equal(done.length, 1, 'a plain square closes');
});

test('#1663: a ring that `fits` turns down stays open and says why; one that fits is handed over', () => {
  const canvas = fakeCanvas();
  const done = [];
  let ok = false;
  const drawer = createPolygonDrawer({ canvas, size: () => ({ width: 200, height: 100 }), done: (ring) => done.push(ring), fits: () => ok });
  for (const [x, y] of [[20, 20], [100, 20], [60, 80]]) drawer.down(click(x, y));
  assert.equal(drawer.finish(), true);
  assert.deepEqual([done.length, drawer.refused(), drawer.reason(), drawer.count()], [0, true, 'outside', 3]);
  ok = true;
  drawer.finish();
  assert.deepEqual([done.length, drawer.refused(), drawer.reason()], [1, false, null]);
});

test('#4088: with Snap to edges a vertex near no vertex lands on the nearest edge; a near vertex still wins, Ctrl turns both off', () => {
  const ring = [[0.25, 0.25], [0.75, 0.25], [0.75, 0.75]];
  const { done, drawer } = make(undefined, () => ring, () => [ring]);
  drawer.down(click(100, 28));   // 3 px under the top edge, at (100, 25)
  drawer.down(click(152, 27));   // near the vertex (150, 25)
  drawer.down({ ...click(147, 60), ctrlKey: true });   // 3 px left of the right edge, with Ctrl
  drawer.down(click(100, 90));
  drawer.finish();
  assert.deepEqual(done[0][0], [0.5, 0.25], 'on the edge');
  assert.deepEqual(done[0][1], [0.75, 0.25], 'on the vertex');
  assert.deepEqual(done[0][2], [0.735, 0.6], 'Ctrl: where it was put');
});
