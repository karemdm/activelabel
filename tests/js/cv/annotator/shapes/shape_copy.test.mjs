import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
window.HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
window.HTMLDialogElement.prototype.close = function close() { this.open = false; this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../../../src/activelabel/web/static/js/shell/i18n.js');
const { copiedLabels, copyView, createShapeCopy, previousSource } = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/shape_copy.js');

setMessages({
  'shapes.copy_prev': 'Copy previous', 'shapes.copy_prev_hint_other': 'Copy the {n} objects of {name}', 'shapes.copy_none': 'Nothing to copy', 'shapes.copy_has': 'Has shapes',
  'shapes.copy_loading': 'Reading', 'shapes.copy_done_other': '{n} copied from {name}', 'shapes.copy_done_one': '{n} copied from {name}', 'shapes.copy_pick_count': '{count} of {total} selected',
  'shapes.copy_pick_go': 'Copy selected', 'shapes.copy_pick_empty': 'Tick one', 'shapes.copy_failed': 'Could not read {name}',
}, 'en');

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const box = (label, x) => ({ label, bbox: [x, 0.1, 0.2, 0.2] });

/** A control on a queue of three images; the first has boxes, the third is on screen. */
function make({ labels = [], loaded = true, editable = true, items = null, fail = false } = {}) {
  const shown = { labels: [...labels], selected: /** @type {number|null} */ (null), changes: 0 };
  const saids = [];
  const queue = items ?? [{ id: 'a', name: 'a.jpg', labels: 2 }, { id: 'b', name: 'b.jpg', labels: 0 }, { id: 'c', name: 'c.jpg', labels: 0 }];
  const source = [box('car', 0.1), box('person', 0.5), { ...box('car', 0.3), score: 0.9, model: 'm' }];
  const copy = createShapeCopy({
    items: () => queue, at: () => 2, item: () => queue[2], loaded: () => loaded,
    read: async (id) => { if (fail) throw new Error('down'); assert.equal(id, 'a'); return { labels: source }; },
    shapes: { labels: () => shown.labels, editable: () => editable, replace: (next) => { shown.labels = next; shown.changes += 1; return true; }, select: (place) => { shown.selected = place; } },
    warn: (text) => saids.push(['warn', text]), announce: (text) => saids.push(['say', text]),
  });
  document.body.replaceChildren(copy.element);
  return { copy, shown, saids, source };
}

test('#4080: the copy comes from the nearest earlier image with labels of a person, without score or model', () => {
  const items = [{ id: 'a', name: 'a', labels: 3 }, { id: 'b', name: 'b', labels: 1 }, { id: 'c', name: 'c', labels: 0 }, { id: 'd', name: 'd' }];
  assert.equal(previousSource(items, 3).id, 'b');
  assert.equal(previousSource(items, 1).id, 'a');
  assert.equal(previousSource(items, 0), null);
  const original = [{ label: 'car', polygons: [[[0, 0], [1, 0], [1, 1]]] }, { label: 'dog', bbox: [0, 0, 1, 1], score: 0.4, model: 'm' }];
  const copies = copiedLabels(original);
  assert.deepEqual(copies, [original[0]], 'a suggestion is not copied');
  copies[0].polygons[0][0][0] = 9;
  assert.equal(original[0].polygons[0][0][0], 0, 'a copy, not the same arrays');
});

test('#4080: the control says why it is off, and is not offered on a read-only image', () => {
  const item = { id: 'c', name: 'c' };
  const source = { id: 'a', name: 'a', labels: 2 };
  assert.deepEqual(copyView({ item, source, count: 0, loaded: true, editable: false }), { hidden: true, reason: null });
  assert.equal(copyView({ item, source, count: 0, loaded: false, editable: true }).reason, 'Reading');
  assert.equal(copyView({ item, source: null, count: 0, loaded: true, editable: true }).reason, 'Nothing to copy');
  assert.equal(copyView({ item, source, count: 1, loaded: true, editable: true }).reason, 'Has shapes');
  assert.equal(copyView({ item, source, count: 0, loaded: true, editable: true }).reason, null);
});

test('#4080: Copy previous puts every label of the person as one change, selected, and says so; Shift + D does the same', async () => {
  const { copy, shown, saids } = make();
  const button = copy.element.querySelector('.annot-copy-prev');
  assert.equal(copy.element.hidden, false);
  assert.equal(button.getAttribute('aria-disabled'), 'false');
  assert.equal(button.title, 'Copy the 2 objects of a.jpg');
  assert.equal(copy.element.querySelector('.annot-copy-pick').hidden, false, 'the arrow beside it');
  button.click();
  await settle();
  assert.deepEqual(shown.labels.map((l) => l.label), ['car', 'person']);
  assert.equal(shown.changes, 1, 'one change: one Undo takes it all back');
  assert.equal(shown.selected, 0);
  assert.deepEqual(saids, [['say', '2 copied from a.jpg']]);
  assert.equal(button.getAttribute('aria-disabled'), 'true', 'the image has shapes now');
  assert.equal(button.title, 'Has shapes');
  const keys = copy.bindings.map((b) => [b.id, b.codes[0], b.shift]);
  assert.deepEqual(keys, [['shapes.copy_prev', 'KeyD', true], ['shapes.copy_pick', 'KeyS', true]]);
});

test('#4080: off, the button says why on a click and copies nothing; a failed read says so', async () => {
  const drawn = make({ labels: [box('car', 0.2)] });
  drawn.copy.element.querySelector('.annot-copy-prev').click();
  await settle();
  assert.deepEqual(drawn.saids, [['warn', 'Has shapes']]);
  assert.equal(drawn.shown.changes, 0);
  const none = make({ items: [{ id: 'a', name: 'a', labels: 0 }, { id: 'b', name: 'b' }, { id: 'c', name: 'c' }] });
  assert.equal(none.copy.element.querySelector('.annot-copy-pick').hidden, true);
  await none.copy.copy();
  assert.deepEqual(none.saids, [['warn', 'Nothing to copy']]);
  const locked = make({ editable: false });
  assert.equal(locked.copy.element.hidden, true);
  const down = make({ fail: true });
  assert.equal(await down.copy.copy(), false);
  assert.deepEqual(down.saids, [['warn', 'Could not read a.jpg']]);
});

test('#4080: Choose what to copy offers one class or a tick per object, counts them and copies the ones ticked', async () => {
  const { copy, shown } = make();
  const dlg = await copy.pick();
  assert.ok(dlg.open);
  const select = dlg.querySelector('select');
  assert.deepEqual([...select.options].map((o) => o.value), ['', 'car', 'person']);
  assert.equal(dlg.querySelector('.copy-pick-count').textContent, '2 of 2 selected');
  select.value = 'person';
  select.dispatchEvent(new window.Event('change'));
  assert.equal(dlg.querySelector('.copy-pick-count').textContent, '1 of 2 selected');
  const ticks = [...dlg.querySelectorAll('input[type="checkbox"]')];
  ticks[1].checked = false;
  ticks[1].dispatchEvent(new window.Event('change'));
  dlg.querySelector('.copy-pick-go').click();
  assert.equal(dlg.querySelector('.copy-pick-count').textContent, 'Tick one', 'nothing ticked: the dialog stays');
  ticks[1].checked = true;
  dlg.querySelector('.copy-pick-go').click();
  assert.equal(dlg.open, false);
  assert.deepEqual(shown.labels.map((l) => l.label), ['person']);
  assert.equal(shown.changes, 1);
});
