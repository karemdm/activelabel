import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const s = await import('../../../../src/activelabel/web/static/js/cv/annotator/annotator_shapes.js');

/**
 * A screen with a detection image: a fake shape layer and records of what the list, the picker and the strip got.
 * @param {object} [o] What to change.
 * @returns {any} The state of the screen.
 */
function screen(o = {}) {
  const labels = [{ label: 'car', bbox: [0, 0, 0.1, 0.1] }, { label: 'person', bbox: [0.5, 0.5, 0.2, 0.2] }];
  const hidden = new Set();
  const got = { current: [], rows: [], states: [], removed: [] };
  const a = {
    project: { task: 'detection', classes: ['person', 'car'], class_colors: {} }, items: [{ id: 'i1', width: 100, height: 80 }], at: 0, loaded: 'i1', got,
    shapes: { place: null, labels: () => labels, selected() { return this.place; }, select(p) { this.place = p; }, editable: () => true, remove: () => got.removed.push('one') },
    list: { update: (rows, selected) => got.rows.push({ rows, selected }), setDetails: () => {} },
    hide: { sync: () => {}, places: () => [...hidden], isHidden: (p) => hidden.has(p), show: (p) => hidden.delete(p), eye: (p) => (hidden.has(p) ? hidden.delete(p) : hidden.add(p)) },
    panel: { refresh: () => {} }, picker: { setCurrent: (name) => got.current.push(name) }, state: { set: (x) => got.states.push(x) }, ...o,
  };
  return a;
}

test('#4087: the class the next shape gets is the one picked last, else the first of the project', () => {
  assert.equal(s.currentClass({ project: { classes: ['a', 'b'] } }), 'a');
  assert.equal(s.currentClass({ cls: 'b', project: { classes: ['a', 'b'] } }), 'b');
  assert.equal(s.currentClass({ project: { classes: [] } }), null);
});

test('#4087: every redraw marks the current class in the list, before any pick', () => {
  const a = screen();
  s.drawShapes(a);
  assert.deepEqual(a.got.current, ['person']);
  assert.equal(a.got.states.at(-1).how.cls, 'person');
  assert.deepEqual(a.got.rows.at(-1).rows.map((r) => r.name), ['car', 'person']);
});

test('#4087: a box selected gives the list its class, and letting go keeps it', () => {
  const a = screen();
  a.shapes.select(0);
  s.selectBox(a, 0);
  assert.equal(a.cls, 'car');
  assert.equal(a.got.current.at(-1), 'car');
  a.shapes.select(null);
  s.selectBox(a, null);
  assert.equal(a.got.current.at(-1), 'car');
});

test('a row chosen shows its hidden shape again and selects it; the eye that hides the selected shape lets it go', () => {
  const a = screen();
  s.pressEye(a, 1, false);
  assert.ok(a.hide.isHidden(1));
  s.selectRow(a, 1);
  assert.equal(a.hide.isHidden(1), false);
  assert.equal(a.shapes.selected(), 1);
  s.pressEye(a, 1, false);
  assert.equal(a.shapes.selected(), null);
});

test('deleting takes the whole pose or polygon where the layer has it, else the shape', () => {
  const a = screen();
  s.removeSelected(a);
  assert.deepEqual(a.got.removed, ['one']);
  a.shapes.removePose = () => a.got.removed.push('whole');
  s.removeSelected(a);
  assert.deepEqual(a.got.removed, ['one', 'whole']);
});

test('without a Shapes tab (classification) nothing is drawn', () => {
  const a = screen({ list: null });
  s.drawShapes(a);
  assert.deepEqual(a.got.current, []);
});

/** A square ring, relative to the image. */
const ring = (x, y, side) => [[x, y], [x + side, y], [x + side, y + side], [x, y + side]];

/**
 * A screen with a segmentation image: a polygon layer that keeps each change, and the strip over the image.
 * @param {object[]} start The labels.
 * @param {number[]} selection The places selected.
 * @returns {any} The state of the screen.
 */
function segScreen(start, selection) {
  const a = screen();
  let labels = start;
  const got = { ...a.got, commits: [], pieces: [] };
  a.got = got;
  a.pieces = { split: () => {}, clean: () => {} };
  a.options = { setPieces: (on) => got.pieces.push(on) };
  a.shapes = {
    place: selection[0] ?? null, labels: () => labels, selected() { return this.place; }, selection() { return this.place === null ? [] : [this.place]; },
    select(p) { this.place = p; }, editable: () => true, add(next) { labels = next; got.commits.push(next); this.place = next.length - 1; },
  };
  return a;
}

test('#4469: Split shows for one polygon in pieces selected, Clean up while the image has a polygon', () => {
  const two = { label: 'cat', polygons: [ring(0, 0, 0.3), ring(0.6, 0.6, 0.2)] };
  const one = { label: 'cat', polygons: [ring(0, 0, 0.3)] };
  const a = segScreen([two, one], [0]);
  s.drawShapes(a);
  assert.deepEqual(a.got.pieces.at(-1), { merge: false, split: true, holes: false, clean: true });
  a.shapes.select(1);
  s.drawShapes(a);
  assert.deepEqual(a.got.pieces.at(-1), { merge: false, split: false, holes: false, clean: true });
  const boxes = segScreen([{ label: 'cat', bbox: [0, 0, 0.1, 0.1] }], []);
  assert.deepEqual(s.piecesShown(boxes), { merge: false, split: false, holes: false, clean: false });
  const semantic = segScreen([two], [0]);
  semantic.pieces = { clean: () => {} };
  assert.deepEqual(s.piecesShown(semantic), { merge: false, split: false, holes: false, clean: true });
  const locked = segScreen([two], [0]);
  locked.shapes.editable = () => false;
  assert.deepEqual(s.piecesShown(locked), { merge: false, split: false, holes: false, clean: false });
});

test('#4489: Merge shows while two polygons or more are selected, Fill holes while the one selected has a hole', () => {
  const holed = { label: 'cat', polygons: [ring(0, 0, 0.5)], holes: [ring(0.1, 0.1, 0.1)] };
  const plain = { label: 'dog', polygons: [ring(0.6, 0.6, 0.2)] };
  const a = segScreen([holed, plain], [0]);
  a.pieces = { merge: () => {}, split: () => {}, holes: () => {}, clean: () => {} };
  assert.deepEqual(s.piecesShown(a), { merge: false, split: false, holes: true, clean: true });
  a.shapes.selection = () => [0, 1];
  assert.deepEqual(s.piecesShown(a), { merge: true, split: false, holes: false, clean: true }, 'two selected: Merge, no Fill holes');
  a.pieces = { clean: () => {} };
  assert.deepEqual(s.piecesShown(a), { merge: false, split: false, holes: false, clean: true }, 'semantic: no Merge');
});

test('#4469: Split is one change that keeps the largest part selected; a polygon in one piece is not split', () => {
  const two = { label: 'cat', polygons: [ring(0.6, 0.6, 0.1), ring(0, 0, 0.3)] };
  const a = segScreen([two], [0]);
  assert.equal(s.splitNow(a), true);
  assert.equal(a.got.commits.length, 1);
  assert.deepEqual(a.got.commits[0].map((lb) => lb.polygons), [[ring(0, 0, 0.3)], [ring(0.6, 0.6, 0.1)]]);
  assert.equal(a.shapes.selected(), 0);
  assert.equal(s.splitNow(a), false, 'now in one piece');
  assert.equal(a.got.commits.length, 1);
  assert.equal(s.splitNow(segScreen([two], [])), false, 'nothing selected');
});

test('#4469: Clean up applies one change and keeps the selection; an image without a polygon opens nothing', () => {
  window.HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
  window.HTMLDialogElement.prototype.close = function close() { this.open = false; this.dispatchEvent(new window.Event('close')); };
  Object.defineProperty(globalThis, 'Event', { value: window.Event, configurable: true, writable: true });
  const specked = { label: 'cat', polygons: [ring(0, 0, 0.5), ring(0.9, 0.9, 0.001)] };
  const other = { label: 'dog', polygons: [ring(0.6, 0, 0.3)] };
  const a = segScreen([other, specked], [0]);
  a.shapes.selection = () => [];
  assert.equal(s.cleanNow(a), true);
  const form = document.querySelector('dialog.clean-dialog form');
  form.dispatchEvent(new window.Event('submit', { cancelable: true }));
  assert.equal(a.got.commits.length, 1);
  assert.deepEqual(a.got.commits[0][1].polygons, [ring(0, 0, 0.5)]);
  assert.equal(a.shapes.selected(), 0, 'the selection stays');
  document.querySelector('dialog.clean-dialog')?.close();
  assert.equal(s.cleanNow(segScreen([{ label: 'cat', bbox: [0, 0, 0.1, 0.1] }], [])), false);
  const locked = segScreen([specked], []);
  locked.shapes.editable = () => false;
  assert.equal(s.cleanNow(locked), false);
  const blind = segScreen([specked], []);
  blind.items = [{}];
  blind.at = 0;
  assert.equal(s.cleanNow(blind), false, 'no size of the image: no dialog, no 1000 x 1000');
  assert.equal(document.querySelector('dialog.clean-dialog'), null);
});

test('#4492: in a semantic project Clean up opens the dialog of the regions', () => {
  const specked = { label: 'cat', polygons: [ring(0, 0, 0.5), ring(0.9, 0.9, 0.001)] };
  const a = segScreen([specked], []);
  a.canMerge = false;
  assert.equal(s.cleanNow(a), true);
  const dialog = document.querySelector('dialog.clean-dialog');
  assert.equal(dialog.querySelector('h2').textContent, 'shapes.clean_title_regions');
  dialog.close();
});
