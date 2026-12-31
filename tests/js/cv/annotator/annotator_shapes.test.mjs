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
