import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../../src/activelabel/web/static/js/shell/i18n.js');
const { createPolygonEditor } = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/polygon_editor.js');
const { NUDGE_WAIT } = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/shape_editor.js');

setMessages({
  'shapes.polygon': '{label}, polygon {n}', 'shapes.region': '{label}, region {n}', 'shapes.vertex': 'Vertex {n}', 'shapes.read_only': 'Read only here',
  'shapes.poly_start': 'Start a {label}', 'shapes.poly_crosses': 'Crosses itself', 'shapes.poly_drawing_one': '{n} vertex', 'shapes.poly_drawing_other': '{n} vertices', 'shapes.poly_vertex': 'Vertex {n} of {total}',
  'shapes.hole_start': 'Draw a hole', 'shapes.hole_outside': 'Hole outside',
}, 'en');

/** A stand-in canvas: the image is 200 × 100 px on screen. */
function fakeCanvas() {
  const element = document.createElement('div');
  const layers = { labels: document.createElement('div'), suggestions: document.createElement('div'), handles: document.createElement('div') };
  element.append(layers.labels, layers.suggestions, layers.handles);
  document.body.replaceChildren(element);
  for (const layer of Object.values(layers)) layer.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 100 });
  return { element, layer: (name) => layers[name], layers };
}

/** A pointer event (jsdom has no PointerEvent). */
function pointer(type, target, x, y, extra = {}) {
  const event = new window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, ...extra });
  Object.defineProperty(event, 'pointerId', { value: 1 });
  target.dispatchEvent(event);
  return event;
}
const key = (name) => window.dispatchEvent(new window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));

const LABELS = [
  { label: 'cat', bbox: [0.1, 0.2, 0.4, 0.4], polygons: [[[0.1, 0.2], [0.5, 0.2], [0.3, 0.6]]], track: 3 },
  { label: 'cat', bbox: [0.6, 0.6, 0.2, 0.2], polygons: [[[0.6, 0.6], [0.8, 0.6], [0.8, 0.8], [0.6, 0.8]]], score: 0.8, model: 'm' },
  { label: 'dog', bbox: [0, 0, 0.1, 0.1] },
];

function make(o = {}) {
  const canvas = fakeCanvas();
  const changes = [];
  const selections = [];
  const editor = createPolygonEditor({ canvas, classes: ['cat', 'dog'], onChange: (labels, k) => changes.push({ labels, key: k }), onSelect: (p) => selections.push(p), ...o });
  editor.show(LABELS, { key: 'a', size: { width: 200, height: 100 } });
  return { canvas, editor, changes, selections };
}

const polys = (canvas) => [...canvas.layers.labels.querySelectorAll('.shape-poly')];
const vertices = (canvas) => [...canvas.layers.handles.querySelectorAll('.shape-vertex')];
const mids = (canvas) => [...canvas.layers.handles.querySelectorAll('.shape-midpoint')];

test('#1426: polygons are drawn in their class colour, a prediction dashed; a label with no polygon is kept and not drawn', () => {
  const { canvas } = make();
  assert.equal(polys(canvas).length, 2);
  assert.equal(polys(canvas)[0].getAttribute('points'), '10,20 50,20 30,60');
  assert.ok(polys(canvas).find((p) => p.dataset.place === '1').classList.contains('is-prediction'));
  assert.equal(polys(canvas)[0].getAttribute('aria-label'), 'cat, polygon 1');
  assert.equal(vertices(canvas).length, 0, 'no vertices until one is selected');
});

test('#1426: the focus (Tab) or a click selects a polygon and shows its vertices and a dot on each edge; a click beside lets it go', () => {
  const { canvas, editor, selections } = make();
  polys(canvas)[0].focus();
  assert.equal(editor.selected(), 0);
  assert.equal(vertices(canvas).length, 3);
  assert.equal(mids(canvas).length, 3);
  assert.ok(polys(canvas)[0].classList.contains('is-selected'));
  canvas.element.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.equal(editor.selected(), null);
  assert.equal(vertices(canvas).length, 0);
  assert.deepEqual(selections, [null, 0, null]);
});

test('#1426: dragging a vertex moves it and hands over one change that keeps the box and every other field', () => {
  const { canvas, editor, changes } = make();
  editor.select(0);
  const dot = vertices(canvas)[1];
  pointer('pointerdown', dot, 100, 20);
  pointer('pointermove', dot, 120, 40);
  assert.equal(polys(canvas)[0].getAttribute('points'), '10,20 60,40 30,60');
  assert.equal(vertices(canvas)[1].style.left, '60%');
  pointer('pointerup', dot, 120, 40);
  assert.equal(changes.length, 1);
  const [moved, other] = changes[0].labels;
  assert.deepEqual(moved.polygons[0][1], [0.6, 0.4]);
  assert.deepEqual(moved.bbox, [0.1, 0.2, 0.5, 0.4]);
  assert.equal(moved.track, 3);
  assert.equal(other, LABELS[1]);
  assert.equal(editor.selectedVertex().index, 1);
});

test('#1426: dragging a polygon moves all its vertices; a click without a move only selects', () => {
  const { canvas, editor, changes } = make();
  const shape = polys(canvas)[0];
  pointer('pointerdown', shape, 60, 30);
  pointer('pointerup', shape, 60, 30);
  assert.equal(changes.length, 0);
  assert.equal(editor.selected(), 0);
  pointer('pointerdown', shape, 60, 30);
  pointer('pointermove', shape, 80, 40);
  pointer('pointerup', shape, 80, 40);
  assert.deepEqual(changes[0].labels[0].polygons[0], [[0.2, 0.3], [0.6, 0.3], [0.4, 0.7]]);
});

test('#1426: the arrows nudge the selected vertex (the polygon with none selected) by a pixel, as one change after a pause', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { canvas, editor, changes } = make();
  assert.equal(editor.nudge(1, 0), false, 'nothing selected');
  editor.select(0);
  assert.equal(editor.nudge(10, 0), true);
  assert.equal(changes.length, 0);
  t.mock.timers.tick(NUDGE_WAIT);
  assert.equal(changes.length, 1);
  assert.deepEqual(changes[0].labels[0].polygons[0][0], [0.15, 0.2]);
  assert.deepEqual(changes[0].labels[0].polygons[0][1], [0.55, 0.2]);
  vertices(canvas)[2].focus();
  editor.nudge(0, 10);
  editor.nudge(0, 10);
  t.mock.timers.tick(NUDGE_WAIT);
  assert.deepEqual(changes[1].labels[0].polygons[0][2], [0.35, 0.8]);
  assert.deepEqual(changes[1].labels[0].polygons[0][0], [0.15, 0.2]);
});

test('#1426: pressing the dot on an edge adds a vertex there and drags it; without a move the vertex stays in the middle', () => {
  const { canvas, editor, changes } = make();
  editor.select(0);
  const dot = mids(canvas)[0];
  pointer('pointerdown', dot, 60, 20);
  assert.equal(vertices(canvas).length, 4);
  assert.equal(editor.selectedVertex().index, 1);
  pointer('pointermove', canvas.element, 60, 10);  // the dot pressed was drawn again: the pointer is over another element now
  pointer('pointerup', canvas.element, 60, 10);
  assert.deepEqual(changes[0].labels[0].polygons[0], [[0.1, 0.2], [0.3, 0.1], [0.5, 0.2], [0.3, 0.6]]);
  const again = mids(canvas)[1];
  pointer('pointerdown', again, 80, 15);
  pointer('pointerup', canvas.element, 80, 15);
  assert.equal(changes[1].labels[0].polygons[0].length, 5);
});

test('#1426: I adds a vertex after the selected one; Delete takes a vertex off, then the polygon when none is selected, and the last vertex of a triangle takes it along', () => {
  const { canvas, editor, changes } = make();
  editor.select(1);
  assert.equal(editor.insertVertex(), false, 'no vertex selected');
  vertices(canvas)[0].focus();
  assert.equal(editor.insertVertex(), true);
  assert.equal(changes[0].labels[1].polygons[0].length, 5);
  assert.equal(editor.selectedVertex().index, 1);
  assert.equal(editor.remove(), true);
  assert.equal(changes[1].labels[1].polygons[0].length, 4);
  assert.equal(editor.selectedVertex(), null);
  assert.equal(editor.selected(), 1);
  assert.equal(editor.remove(), true, 'no vertex: the whole polygon');
  assert.equal(changes[2].labels.length, 2);
  assert.equal(editor.selected(), null);
  editor.select(0);
  vertices(canvas)[0].focus();
  editor.remove();
  assert.equal(changes[3].labels.length, 1, 'a triangle with a vertex less is no polygon');
  assert.deepEqual(changes[3].labels[0], LABELS[2]);
});

test('#3162: Delete on a focused polygon or vertex: the focus goes to the canvas, not to the shape drawn in its place', () => {
  const { canvas, editor } = make();
  canvas.element.tabIndex = -1;
  editor.select(1);
  vertices(canvas)[0].focus();
  assert.equal(editor.remove(), true);
  assert.equal(document.activeElement, canvas.element);
  assert.equal(editor.selectedVertex(), null);
  polys(canvas)[0].focus();
  assert.equal(editor.remove(), true);
  assert.equal(document.activeElement, canvas.element);
  assert.equal(editor.selected(), null);
  assert.equal(canvas.layers.labels.querySelector('.is-selected'), null, 'no polygon looks selected');
});

test('#1426: Shift+Delete takes the whole polygon even with a vertex selected; another class and a copy change only the selected polygon', () => {
  const { canvas, editor, changes } = make();
  editor.select(0);
  assert.equal(editor.setClass('dog'), true);
  assert.equal(changes[0].labels[0].label, 'dog');
  assert.equal(editor.duplicate(), true);
  assert.equal(changes[1].labels.length, 4);
  assert.equal(editor.selected(), 3);
  vertices(canvas)[0].focus();
  assert.equal(editor.removePose(), true);
  assert.equal(changes[2].labels.length, 3);
});

test('#1426: in a semantic project a polygon is a region: named so, and not copied', () => {
  const { canvas, editor, changes } = make({ semantic: true });
  assert.equal(polys(canvas)[0].getAttribute('aria-label'), 'cat, region 1');
  editor.select(0);
  assert.equal(editor.duplicate(), false);
  assert.equal(changes.length, 0);
});

test('#1426: the Polygon tool draws a new polygon of the current class (a click per vertex), selected at once', () => {
  const { canvas, editor, changes } = make({ currentClass: () => 'dog' });
  editor.setTool('polygon');
  assert.equal(editor.status.textContent, 'Start a dog');
  pointer('pointerdown', canvas.element, 20, 10);
  assert.equal(editor.status.textContent, '1 vertex');
  pointer('pointerdown', canvas.element, 100, 10);
  assert.equal(editor.status.textContent, '2 vertices');
  pointer('pointerdown', canvas.element, 60, 80);
  canvas.element.dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true, cancelable: true }));
  assert.equal(changes.length, 1);
  assert.deepEqual(changes[0].labels.at(-1), { label: 'dog', bbox: [0.1, 0.1, 0.4, 0.7], polygons: [[[0.1, 0.1], [0.5, 0.1], [0.3, 0.8]]] });
  assert.equal(editor.selected(), 3);
  assert.equal(editor.tool(), 'polygon');
});

test('#1426: Enter closes the polygon in progress, Backspace takes the last vertex back, Esc lets it go (before the page takes the key)', () => {
  const { canvas, editor, changes } = make();
  editor.setTool('polygon');
  const seen = [];
  window.addEventListener('keydown', (e) => seen.push(e.key));
  for (const [x, y] of [[20, 10], [100, 10], [60, 80], [150, 90]]) pointer('pointerdown', canvas.element, x, y);
  key('Backspace');
  assert.equal(editor.status.textContent, '3 vertices');
  key('Enter');
  assert.equal(changes.length, 1);
  pointer('pointerdown', canvas.element, 20, 10);
  pointer('pointerdown', canvas.element, 100, 10);
  key('Escape');
  assert.equal(changes.length, 1);
  assert.equal(editor.status.textContent, 'Start a cat');
  assert.deepEqual(seen, [], 'the keys of a polygon in progress do not reach the page');
  key('Escape');
  assert.deepEqual(seen, ['Escape'], 'with no polygon in progress Esc goes on to the page');
});

test('#1426: below 768 px the polygons are drawn without focus and refuse edits, with a notice', () => {
  const { canvas, editor } = make();
  editor.select(0);
  editor.setEditable(false);
  assert.equal(polys(canvas)[0].hasAttribute('tabindex'), false);
  assert.equal(vertices(canvas).length, 0);
  assert.equal(editor.notice.hidden, false);
  assert.equal(editor.remove(), false);
  assert.equal(editor.setClass('dog'), false);
  assert.equal(editor.nudge(1, 1), false);
  editor.setTool('polygon');
  pointer('pointerdown', canvas.element, 20, 10);
  assert.equal(editor.status.hidden, true);
  editor.setEditable(true);
  assert.equal(editor.editable(), true);
});

test('#1426: the same image shown again keeps the selected vertex; a polygon that went away lets the selection go', () => {
  const { canvas, editor, selections } = make();
  vertices(canvas).length === 0 && polys(canvas)[0].focus();
  vertices(canvas)[1].focus();
  editor.show(LABELS, { key: 'a' });
  assert.equal(editor.selectedVertex().index, 1);
  editor.show([LABELS[2]], { key: 'a' });
  assert.equal(editor.selected(), null);
  assert.equal(selections.at(-1), null);
});

test('#2054: the key listener of the window goes away with the canvas that left the page', () => {
  const press = () => window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'a', bubbles: true }));
  document.body.replaceChildren();
  press();   // the editors of the tests before, whose canvases left the page, let go now
  let live = 0;
  const add = window.addEventListener;
  const remove = window.removeEventListener;
  window.addEventListener = function spyAdd(type, ...rest) { if (type === 'keydown') live += 1; return add.call(this, type, ...rest); };
  window.removeEventListener = function spyRemove(type, ...rest) { if (type === 'keydown') live -= 1; return remove.call(this, type, ...rest); };
  try {
    make(); make(); make();   // each make() replaces the canvas of the one before
    press();
    assert.equal(live, 1, 'only the editor whose canvas is on the page keeps its listener');
  } finally {
    window.addEventListener = add;
    window.removeEventListener = remove;
  }
});

test('#1663: Enter on a polygon that crosses itself saves nothing and the status line says why', () => {
  const { canvas, editor, changes } = make();
  editor.setTool('polygon');
  for (const [x, y] of [[20, 20], [180, 90], [180, 20], [20, 90]]) pointer('pointerdown', canvas.element, x, y, { ctrlKey: true });
  key('Enter');
  assert.equal(changes.length, 0);
  assert.equal(editor.status.textContent, 'Crosses itself');
  key('Escape');
  assert.equal(editor.status.textContent, 'Start a cat');
});

const holes = (canvas) => [...canvas.layers.labels.querySelectorAll('.shape-hole')];

test('#1663: the Hole tool cuts the ring out of the selected polygon; the hole is drawn, clipped out, moved and copied with it', () => {
  const { canvas, editor, changes } = make();
  editor.select(1);
  editor.setTool('hole');
  assert.equal(editor.status.textContent, 'Draw a hole');
  assert.ok(canvas.element.classList.contains('is-drawing-polygon'));
  for (const [x, y] of [[130, 65], [150, 65], [140, 75]]) pointer('pointerdown', canvas.element, x, y);
  key('Enter');
  assert.equal(changes.length, 1);
  const cut = changes[0].labels[1];
  assert.deepEqual(cut.holes, [[[0.65, 0.65], [0.75, 0.65], [0.7, 0.75]]]);
  assert.deepEqual([cut.polygons, cut.bbox, cut.score, cut.model], [LABELS[1].polygons, LABELS[1].bbox, 0.8, 'm'], 'the rest is kept');
  assert.equal(editor.tool(), 'polygon', 'after the cut the tool goes back to New shape, as in Continuous Learning');
  assert.equal(editor.selected(), 1);
  assert.equal(holes(canvas).length, 1);
  assert.equal(holes(canvas)[0].getAttribute('points'), '65,65 75,65 70,75');
  const ring = polys(canvas).find((p) => p.dataset.place === '1');
  const clip = canvas.layers.labels.querySelector(ring.getAttribute('clip-path').slice(4, -1));
  assert.equal(clip.querySelector('path').getAttribute('d'), 'M0 0H100V100H0ZM65 65L75 65L70 75Z');
  assert.equal(vertices(canvas).length, 7, 'the vertices of the hole are handles too');
  editor.setTool('select');
  pointer('pointerdown', ring, 125, 62);
  pointer('pointermove', ring, 145, 72);
  pointer('pointerup', ring, 145, 72);
  assert.deepEqual(changes[1].labels[1].holes[0][0], [0.75, 0.75], 'the hole moves with its polygon');
  editor.duplicate();
  assert.equal(changes[2].labels.at(-1).holes.length, 1, 'a copy keeps the hole');
});

test('a hole cut tells the screen, which picks the polygon tool itself', () => {
  const told = [];
  const { canvas, editor, changes } = make({ onCut: () => told.push(editor.tool()) });
  editor.select(1);
  editor.setTool('hole');
  for (const [x, y] of [[130, 65], [150, 65], [140, 75]]) pointer('pointerdown', canvas.element, x, y);
  key('Enter');
  assert.equal(changes.length, 1);
  assert.deepEqual(told, ['hole'], 'told once, after the cut was saved');
});

test('#1663: a hole outside every polygon is not cut: the ring stays open and the status says why; Delete on a hole vertex takes the hole away', () => {
  const { canvas, editor, changes } = make();
  editor.setTool('hole');
  for (const [x, y] of [[20, 2], [40, 2], [30, 12]]) pointer('pointerdown', canvas.element, x, y);
  key('Enter');
  assert.equal(changes.length, 0);
  assert.equal(editor.status.textContent, 'Hole outside');
  assert.equal(canvas.element.querySelectorAll('.shape-draft-dot.is-stray').length, 3, '#3335: the vertices outside are marked');
  assert.ok(canvas.element.querySelector('.shape-draft-line.is-refused'), '#3335: the outline turns red');
  key('Backspace');
  assert.equal(canvas.element.querySelectorAll('.shape-draft-dot.is-stray').length, 0, 'taking a vertex back clears the marks');
  key('Escape');
  for (const [x, y] of [[130, 65], [150, 65], [140, 75]]) pointer('pointerdown', canvas.element, x, y);
  key('Enter');
  assert.equal(changes.length, 1, 'no polygon selected: the one it lies in');
  editor.setTool('select');
  vertices(canvas).find((v) => v.dataset.ring === '1').focus();
  assert.equal(editor.status.textContent, 'Vertex 1 of 3');
  editor.remove();
  assert.equal('holes' in changes[1].labels[1], false);
  assert.equal(holes(canvas).length, 0);
});

test('#3337: Shift + click adds a polygon to the selection to merge, a second one takes it out, and selecting another clears it', () => {
  const { canvas, editor, selections } = make();
  pointer('pointerdown', polys(canvas).find((n) => n.dataset.place === '0'), 30, 30);
  window.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true }));
  assert.deepEqual(editor.selection(), [0]);
  const other = () => polys(canvas).find((n) => n.dataset.place === '1');
  const down = pointer('pointerdown', other(), 150, 50, { shiftKey: true });
  assert.ok(down.defaultPrevented, 'the focus stays on the selected polygon');
  assert.deepEqual(editor.selection(), [0, 1]);
  assert.ok(other().classList.contains('is-joined'));
  assert.equal(selections.at(-1), 0, 'the page hears of it, to switch Merge on');
  pointer('pointerdown', other(), 150, 50, { shiftKey: true });
  assert.deepEqual(editor.selection(), [0]);
  pointer('pointerdown', other(), 150, 50, { shiftKey: true });
  editor.select(null);
  assert.deepEqual(editor.selection(), []);
});

test('#4365: a save answered on the same image keeps the polygon in progress and the polygons joined to merge', () => {
  const { canvas, editor, changes } = make();
  pointer('pointerdown', polys(canvas).find((n) => n.dataset.place === '0'), 30, 30);
  pointer('pointerup', window, 30, 30);
  pointer('pointerdown', polys(canvas).find((n) => n.dataset.place === '1'), 150, 50, { shiftKey: true });
  editor.show(LABELS, { key: 'a', size: { width: 200, height: 100 } });
  assert.deepEqual(editor.selection(), [0, 1], 'the polygons to merge stay');
  editor.setTool('polygon');
  pointer('pointerdown', canvas.element, 20, 10);
  pointer('pointerdown', canvas.element, 100, 10);
  editor.show(LABELS, { key: 'a', size: { width: 200, height: 100 } });
  assert.equal(editor.status.textContent, '2 vertices', 'the vertices placed stay');
  pointer('pointerdown', canvas.element, 60, 80);
  key('Enter');
  assert.equal(changes.length, 1);
  assert.deepEqual(changes[0].labels.at(-1).polygons, [[[0.1, 0.1], [0.5, 0.1], [0.3, 0.8]]]);
});

test('#4365: another image lets the polygon in progress and the joined polygons go', () => {
  const { canvas, editor } = make();
  pointer('pointerdown', polys(canvas).find((n) => n.dataset.place === '0'), 30, 30);
  pointer('pointerup', window, 30, 30);
  pointer('pointerdown', polys(canvas).find((n) => n.dataset.place === '1'), 150, 50, { shiftKey: true });
  editor.setTool('polygon');
  pointer('pointerdown', canvas.element, 20, 10);
  editor.show(LABELS, { key: 'b', size: { width: 200, height: 100 } });
  assert.deepEqual(editor.selection(), []);
  assert.equal(editor.status.textContent, 'Start a cat');
});

test('#4365: a polygon dragged when another image shows leaves no listener on the window', () => {
  const { canvas, editor, changes } = make();
  const added = [];
  const removed = [];
  const { addEventListener: add, removeEventListener: remove } = window;
  window.addEventListener = function spyAdd(type, fn, ...rest) { added.push(type); return add.call(this, type, fn, ...rest); };
  window.removeEventListener = function spyRemove(type, fn, ...rest) { removed.push(type); return remove.call(this, type, fn, ...rest); };
  try {
    pointer('pointerdown', polys(canvas).find((n) => n.dataset.place === '0'), 30, 30);
    editor.show(LABELS, { key: 'b', size: { width: 200, height: 100 } });
  } finally {
    window.addEventListener = add;
    window.removeEventListener = remove;
  }
  assert.deepEqual(removed.sort(), added.sort(), 'each listener of the drag is taken off');
  pointer('pointermove', window, 90, 90);
  pointer('pointerup', window, 90, 90);
  assert.equal(changes.length, 0, 'the release on the other image moves nothing');
});

test('#4369: picking the Polygon tool again keeps the polygon in progress; another tool lets it go', () => {
  const { canvas, editor, changes } = make();
  editor.setTool('polygon');
  pointer('pointerdown', canvas.element, 20, 10);
  pointer('pointerdown', canvas.element, 100, 10);
  editor.setTool('polygon');
  assert.equal(editor.status.textContent, '2 vertices');
  pointer('pointerdown', canvas.element, 60, 80);
  key('Enter');
  assert.equal(changes.length, 1, 'the polygon closes with its three vertices');
  pointer('pointerdown', canvas.element, 20, 10);
  editor.setTool('hole');
  assert.equal(editor.status.textContent, 'Draw a hole', 'another tool starts afresh');
});
