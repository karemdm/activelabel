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
const { copiedLabels, copyView, createShapeCopy, previousSource, sameVideo } = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/shape_copy.js');

setMessages({
  'shapes.copy_prev': 'Copy previous', 'shapes.copy_prev_hint_other': 'Copy the {n} objects of {name}', 'shapes.copy_none': 'Nothing to copy', 'shapes.copy_has': 'Has shapes',
  'shapes.copy_loading': 'Reading', 'shapes.copy_pending_other': '{n} copied from {name}, not saved', 'shapes.copy_pending_one': '{n} copied from {name}, not saved',
  'shapes.copy_keep': 'Keep copy', 'shapes.copy_kept': 'Kept', 'shapes.copy_dropped': 'Taken back', 'shapes.copy_pick_count': '{count} of {total} selected',
  'shapes.copy_pick_go': 'Copy selected', 'shapes.copy_pick_empty': 'Tick one', 'shapes.copy_failed': 'Could not read {name}',
}, 'en');

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const box = (label, x) => ({ label, bbox: [x, 0.1, 0.2, 0.2] });

/** A control on a queue of three images; the first has boxes, the third is on screen. */
function make({ labels = [], loaded = true, editable = true, items = null, fail = false } = {}) {
  let at = 2;
  const shown = { labels: [...labels], selected: /** @type {number|null} */ (null), changes: 0 };
  const saids = [];
  const queue = items ?? [{ id: 'a', name: 'a.jpg', labels: 2 }, { id: 'b', name: 'b.jpg', labels: 0 }, { id: 'c', name: 'c.jpg', labels: 0 }];
  const source = [box('car', 0.1), box('person', 0.5), { ...box('car', 0.3), score: 0.9, model: 'm' }];
  const copy = createShapeCopy({
    items: () => queue, at: () => at, item: () => queue[at], loaded: () => loaded,
    read: async (id) => { if (fail) throw new Error('down'); assert.equal(id, 'a'); return { labels: source }; },
    shapes: { labels: () => shown.labels, editable: () => editable, replace: (next) => { shown.labels = next; shown.changes += 1; return true; } },
    show: (next, place) => { shown.labels = next; shown.selected = place; },
    warn: (text) => saids.push(['warn', text]), announce: (text) => saids.push(['say', text]),
  });
  const toasts = document.createElement('div');
  toasts.id = 'toasts';
  document.body.replaceChildren(copy.element, toasts);
  return { copy, shown, saids, source, move: (place) => { at = place; } };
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

test('#4080: Copy previous puts every label of the person on the image, selected and not saved yet, and says so; Shift + D does the same', async () => {
  const { copy, shown, saids } = make();
  const button = copy.element.querySelector('.annot-copy-prev');
  assert.equal(copy.element.hidden, false);
  assert.equal(button.getAttribute('aria-disabled'), 'false');
  assert.equal(button.title, 'Copy the 2 objects of a.jpg');
  assert.equal(copy.element.querySelector('.annot-copy-pick').hidden, false, 'the arrow beside it');
  button.click();
  await settle();
  assert.deepEqual(shown.labels.map((l) => l.label), ['car', 'person']);
  assert.equal(shown.changes, 0, 'the copy waits: nothing is saved yet, as in Continuous Learning');
  assert.equal(copy.waiting(), true, 'the strip of the image leaves the copy out while it waits');
  assert.equal(shown.selected, 0);
  assert.deepEqual(saids, [['say', '2 copied from a.jpg, not saved']]);
  assert.ok(document.querySelector('.toast [data-act="keep-copy"]'), 'the note with Keep copy');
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
  assert.equal(shown.changes, 0, 'waits too');
});

test('#4080: Keep copy saves the copy as one change; Undo before takes it all back; an edit saves it; another image drops it', async () => {
  const kept = make();
  await kept.copy.copy();
  document.querySelector('.toast [data-act="keep-copy"]').click();
  assert.equal(kept.shown.changes, 1, 'one change: one Undo takes it all back');
  assert.deepEqual(kept.shown.labels.map((l) => l.label), ['car', 'person']);
  assert.equal(kept.saids.at(-1)[1], 'Kept');
  assert.equal(kept.copy.waiting(), false, 'kept: the strip counts the copy');
  assert.equal(kept.copy.keep(), false, 'nothing waits any more');
  assert.equal(kept.copy.drop(), false, 'Undo goes to the saved changes');
  const undone = make();
  await undone.copy.copy();
  assert.equal(undone.copy.drop(), true);
  assert.deepEqual(undone.shown.labels, []);
  assert.equal(undone.shown.changes, 0, 'nothing of it was saved');
  assert.equal(undone.saids.at(-1)[1], 'Taken back');
  const edited = make();
  await edited.copy.copy();
  edited.copy.edited();
  assert.equal(edited.copy.drop(), false, 'an edit saved it with the copy');
  const left = make();
  await left.copy.copy();
  left.move(1);
  left.copy.refresh();
  left.move(2);
  assert.equal(left.copy.keep(), false, 'dropped when another image opened');
});

test('#4362: a box copied to the next frame keeps its track (the same object) and is drawn by the person: no filled mark', () => {
  const copies = copiedLabels([{ label: 'cat', bbox: [0, 0, 0.5, 0.5], track: 7, interpolated: true }], true);
  assert.deepEqual(copies, [{ label: 'cat', bbox: [0, 0, 0.5, 0.5], track: 7 }]);
});

test('#4433: a box keeps its track only when the copy comes from a frame of the same video', () => {
  const frame = (id, video) => ({ id, name: id, video });
  assert.equal(sameVideo(frame('b1', 'B'), frame('a9', 'B')), true);
  assert.equal(sameVideo(frame('b1', 'B'), frame('a9', 'A')), false, 'another video');
  assert.equal(sameVideo({ id: 'p', name: 'p' }, frame('a9', 'A')), false, 'an image that is not a frame');
  assert.equal(sameVideo({ id: 'p', name: 'p' }, { id: 'q', name: 'q' }), false, 'two plain images');
  assert.deepEqual(copiedLabels([{ label: 'cat', bbox: [0, 0, 0.5, 0.5], track: 7 }]), [{ label: 'cat', bbox: [0, 0, 0.5, 0.5] }]);
});

test('#4433: Copy previous from the last frame of another video, or onto a plain image, brings the boxes without their track', async () => {
  for (const target of [{ id: 'c', name: 'c.jpg', labels: 0, video: 'B' }, { id: 'c', name: 'c.jpg', labels: 0 }]) {
    const items = [{ id: 'a', name: 'a.jpg', labels: 2, video: 'A' }, { id: 'b', name: 'b.jpg', labels: 0, video: 'A' }, target];
    const { copy, shown, source } = make({ items });
    source[0].track = 3;
    copy.copy();
    await settle();
    assert.equal(shown.labels.length, 2);
    assert.equal(shown.labels.some((label) => 'track' in label), false);
  }
  const items = [{ id: 'a', name: 'a.jpg', labels: 2, video: 'A' }, { id: 'b', name: 'b.jpg', labels: 0, video: 'A' }, { id: 'c', name: 'c.jpg', labels: 0, video: 'A' }];
  const { copy, shown, source } = make({ items });
  source[0].track = 3;
  copy.copy();
  await settle();
  assert.equal(shown.labels[0].track, 3, 'the same video keeps it');
});
