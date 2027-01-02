import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../../src/activelabel/web/static/js/shell/i18n.js');
const { MAX_MIDPOINTS, drawHandles, paint, render, status } = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/polygon_layer.js');

setMessages({ 'shapes.polygon': '{label}, polygon {n}', 'shapes.vertex': 'Vertex {n}', 'shapes.poly_start': 'Start a {label}', 'shapes.poly_vertex': 'Vertex {n} of {total}', 'shapes.brush_hint': 'Paint', 'shapes.eraser_hint': 'Erase' }, 'en');

const TRIANGLE = [[0.1, 0.2], [0.5, 0.2], [0.3, 0.6]];

/** A layer state as polygon_editor.js keeps it, on a stand-in canvas. */
function state(o = {}) {
  const layers = { labels: document.createElement('div'), handles: document.createElement('div') };
  const element = document.createElement('div');
  element.append(layers.labels, layers.handles);
  document.body.replaceChildren(element);
  return /** @type {*} */ ({
    canvas: { element, layer: (name) => layers[name] }, classes: ['cat', 'dog'], colors: () => ({}), look: () => ({}), currentClass: () => null,
    semantic: false, tool: 'select', drawer: { active: () => false, count: () => 0 }, selected: null, vertex: null, editable: true, restoring: false,
    labels: [{ label: 'cat', polygons: [TRIANGLE] }, { label: 'dog', polygons: [TRIANGLE], score: 0.4, model: 'm' }],
    status: document.createElement('p'), layers, ...o,
  });
}

test('render draws one focusable polygon per ring, a prediction dashed, and marks the selected one', () => {
  const s = state({ selected: 1 });
  render(s);
  const polys = [...s.layers.labels.querySelectorAll('.shape-poly')];
  assert.equal(polys.length, 2);
  assert.equal(polys[0].getAttribute('points'), '10,20 50,20 30,60');
  assert.equal(polys[0].getAttribute('aria-label'), 'cat, polygon 1');
  assert.equal(polys[1].classList.contains('is-prediction'), true);
  assert.deepEqual(polys.map((p) => p.getAttribute('aria-pressed')), ['false', 'true']);
  s.selected = 0;
  paint(s);
  assert.deepEqual(polys.map((p) => p.classList.contains('is-selected')), [true, false]);
});

test('the handles of the selected polygon are its vertices and a dot on each edge; none when read only', () => {
  const s = state({ selected: 0, vertex: { ring: 0, index: 1 } });
  drawHandles(s);
  assert.equal(s.layers.handles.querySelectorAll('.shape-vertex').length, 3);
  assert.equal(s.layers.handles.querySelectorAll('.shape-midpoint').length, 3);
  assert.equal(s.layers.handles.querySelector('.shape-vertex.is-selected').getAttribute('aria-label'), 'Vertex 2');
  s.editable = false;
  drawHandles(s);
  assert.equal(s.layers.handles.children.length, 0);
  assert.equal(MAX_MIDPOINTS, 150);
});

test('the status line says the vertex selected, or what the Polygon tool does next', () => {
  const s = state({ selected: 0, vertex: { ring: 0, index: 0 } });
  status(s);
  assert.equal(s.status.textContent, 'Vertex 1 of 3');
  Object.assign(s, { tool: 'polygon', vertex: null });
  status(s);
  assert.equal(s.status.textContent, 'Start a cat');
  s.editable = false;
  status(s);
  assert.equal(s.status.hidden, true);
});

test('#4088: with Brush or Eraser the status line says what a stroke does', () => {
  const s = state({ tool: 'brush' });
  status(s);
  assert.equal(s.status.textContent, 'Paint');
  s.tool = 'eraser';
  status(s);
  assert.equal(s.status.textContent, 'Erase');
});

test('#4488: the holes are cut out of the ring around them, not out of an island painted in a hole', () => {
  const outer = [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]];
  const hole = [[0.3, 0.3], [0.7, 0.3], [0.7, 0.7], [0.3, 0.7]];
  const island = [[0.4, 0.4], [0.6, 0.4], [0.6, 0.6], [0.4, 0.6]];
  const s = state({ uid: 'u', labels: [{ label: 'cat', polygons: [outer, island], holes: [hole] }] });
  render(s);
  const [around, inside] = [...s.layers.labels.querySelectorAll('.shape-poly')];
  assert.equal(around.getAttribute('clip-path'), 'url(#u-cut-0)');
  assert.equal(inside.getAttribute('clip-path'), null, 'the island shows whole');
  assert.equal(s.layers.labels.querySelectorAll('.shape-hole').length, 1);
});

test('#4513: an island read from a mask is clipped by the hole inside it only, the island in that hole not at all', () => {
  const sq = (a, b) => [[a, a], [b, a], [b, b], [a, b]];
  const s = state({ uid: 'u', labels: [{ label: 'cat', polygons: [sq(0.0, 1.0), sq(0.25, 0.75), sq(0.45, 0.55)], holes: [sq(0.15, 0.85), sq(0.35, 0.65)] }] });
  render(s);
  const clips = [...s.layers.labels.querySelectorAll('.shape-poly')].map((node) => node.getAttribute('clip-path'));
  assert.deepEqual(clips, ['url(#u-cut-0)', 'url(#u-cut-0-1)', null]);
  const own = s.layers.labels.querySelector('#u-cut-0-1 path').getAttribute('d');
  assert.equal(own, 'M0 0H100V100H0ZM35 35L65 35L65 65L35 65Z', 'only the hole inside the island');
});
