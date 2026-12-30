import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
window.HTMLCanvasElement.prototype.getContext = () => null;   // no canvas package: the mask comes from the stand-in server
window.HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
window.HTMLDialogElement.prototype.close = function close() { this.open = false; this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../../../src/activelabel/web/static/js/shell/i18n.js');
const m = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/polygon_merge.js');

setMessages({ 'common.cancel': 'Cancel', 'shapes.merge_pick': 'Pick two', 'shapes.merge_apart': 'Apart', 'shapes.merge_class_title': 'Which class?', 'shapes.merge_class_text': 'Different classes' }, 'en');

const A = { label: 'cat', polygons: [[[0.1, 0.1], [0.3, 0.1], [0.3, 0.3]]], bbox: [0.1, 0.1, 0.2, 0.2], note: 'kept' };
const B = { label: 'dog', polygons: [[[0.2, 0.2], [0.4, 0.2], [0.4, 0.4]]], bbox: [0.2, 0.2, 0.2, 0.2] };
const C = { label: 'cat', polygons: [[[0.7, 0.7], [0.9, 0.7], [0.9, 0.9]]], bbox: [0.7, 0.7, 0.2, 0.2] };
const UNION = { polygons: [[[0.1, 0.1], [0.4, 0.1], [0.4, 0.4], [0.1, 0.4]]] };

/** An editor with some labels and a selection, that keeps what it is given. */
function editor(labels, selection) {
  const e = { labels: () => labels, selection: () => selection, added: null, picked: null };
  return Object.assign(e, { add: (next) => { e.added = next; }, select: (place) => { e.picked = place; } });
}

test('#3337: the merged polygon takes the place of the first, keeps its other fields, and the others are gone', () => {
  const out = m.withMerged([C, A, B], [2, 1], UNION, 'cat');
  assert.equal(out.place, 1);
  assert.equal(out.labels.length, 2);
  assert.deepEqual(out.labels[1].polygons, UNION.polygons);
  assert.deepEqual(out.labels[1].bbox, [0.1, 0.1, 0.3, 0.3]);
  assert.equal(out.labels[1].note, 'kept');
  assert.equal(out.labels[0], C);
});

test('#3337: merging asks the class when they differ, and one undo step holds the change', async () => {
  const e = editor([A, B, C], [0, 1]);
  const asked = [];
  const api = { outline: async () => ({ objects: [UNION] }) };
  const done = await m.mergeSelected({ editor: e, api, size: () => ({ width: 100, height: 100 }), image: () => 'x', warn: () => {}, ask: async (classes) => { asked.push(classes); return 'dog'; } });
  assert.equal(done, true);
  assert.deepEqual(asked, [['cat', 'dog']]);
  assert.equal(e.added.length, 2, 'one change: add hands the whole list over');
  assert.equal(e.added[0].label, 'dog');
  assert.equal(e.picked, 0);
});

test('#3337: nothing is merged with one polygon, with polygons apart, or when the class dialog is closed', async () => {
  const warned = [];
  const o = { size: () => null, image: () => 'x', warn: (text) => warned.push(text) };
  const one = editor([A, C], [0]);
  assert.equal(await m.mergeSelected({ ...o, editor: one, api: { outline: async () => ({ objects: [] }) } }), false);
  const apart = editor([A, C], [0, 1]);
  assert.equal(await m.mergeSelected({ ...o, editor: apart, api: { outline: async () => ({ objects: [UNION, UNION] }) } }), false);
  assert.deepEqual(warned, ['Pick two', 'Apart']);
  assert.equal(apart.added, null);
  const closed = editor([A, B], [0, 1]);
  assert.equal(await m.mergeSelected({ ...o, editor: closed, api: { outline: async () => ({ objects: [UNION] }) }, ask: async () => null }), false);
  assert.equal(closed.added, null);
});

test('#3337: the class dialog offers each class, the selected one first, and says which was picked', async () => {
  const answer = m.askClass(['dog', 'cat']);
  const dlg = document.querySelector('dialog.merge-class');
  const buttons = [...dlg.querySelectorAll('.form-actions .btn')];
  assert.deepEqual(buttons.map((b) => b.textContent), ['Cancel', 'dog', 'cat']);   // a way out first (#3966)
  buttons[2].click();
  assert.equal(await answer, 'cat');
  assert.equal(document.querySelector('dialog.merge-class'), null);
});

test('#3966: the class dialog has Cancel, which leaves without a class', async () => {
  const answer = m.askClass(['dog', 'cat']);
  document.querySelector('dialog.merge-class [data-leave="cancel"]').click();
  assert.equal(await answer, null);
});
