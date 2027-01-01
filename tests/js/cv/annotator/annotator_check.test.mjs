import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { createCheck, undoable, UNDO_MS } = await import('../../../../src/activelabel/web/static/js/cv/annotator/annotator_check.js');
const { visibleRows } = await import('../../../../src/activelabel/web/static/js/cv/annotator/annotator_queue.js');
setMessages({
  'annotator.check_open': 'Check labels', 'annotator.check_open_count': 'Check labels ({number})', 'annotator.check_open_help': 'A second look.',
  'annotator.check_open_count_help': '{number} wait.', 'annotator.check_title': 'Check labels', 'annotator.check_which': 'Images',
  'annotator.check_which_all': 'Every annotated image', 'annotator.check_which_class': 'Class {name}', 'annotator.check_confirm': 'Confirm',
  'annotator.check_progress': '{done} of {total} checked', 'annotator.check_checked': 'Checked: {name}.', 'annotator.check_empty': 'None waits.',
  'annotator.check_end_one': '{n} image checked.', 'annotator.check_end_other': '{n} images checked.', 'annotator.undo': 'Undo',
  'annotator.check_undone': '{name} is back.', 'annotator.check_key_class': 'Confirm the class',
}, 'en');

const tick = () => new Promise((resolve) => { setTimeout(resolve, 0); });

/** A screen of three images, two annotated and one not, with the queue as the annotator keeps it. */
function screen() {
  const s = {
    items: [{ id: 'a', name: 'a.jpg', classes: ['rose'] }, { id: 'b', name: 'b.jpg', classes: [] }, { id: 'c', name: 'c.jpg', classes: ['tulip'] }],
    filter: 'all', cls: null, at: 0, slice: null, ended: null, calls: [],
  };
  s.o = {
    projectId: 7, classes: ['rose', 'tulip'], shapes: false, items: () => s.items, current: () => s.items[s.at] ?? null,
    filter: () => s.filter, queueClass: () => s.cls,
    rows: () => (s.slice ??= visibleRows(s.items, s.filter).filter((at) => s.cls === null || s.items[at].classes.includes(s.cls))),
    setFilter: (f, cls) => { s.filter = f; s.cls = cls; s.slice = null; s.at = s.o.rows()[0] ?? s.at; },
    restart: () => { s.slice = null; }, go: (at) => { s.at = at; }, end: (note) => { s.ended = note; }, redraw: () => {}, unsaved: () => false,
  };
  globalThis.fetch = async (url, init) => {
    s.calls.push([url, JSON.parse(init.body)]);
    const body = url.endsWith('/add') ? { checked: { [JSON.parse(init.body).ids[0]]: '2026-12-31T10:00:00+00:00' } } : { removed: JSON.parse(init.body).ids };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  return s;
}

test('#4077: the button counts the annotated images not checked and is hidden when none waits', () => {
  const s = screen();
  const check = createCheck(s.o);
  check.paint();
  assert.equal(check.button.textContent, 'Check labels (2)');
  assert.equal(check.waiting(), 2);
  assert.equal(check.element.hidden, true, 'the bar shows only during the walk');
  s.items.forEach((item) => { item.checked_at = 'x'; });
  check.paint();
  assert.equal(check.button.hidden, true);
});

test('#4077: pressed, the walk keeps the images to check, C is bound to it only, and the bar says the progress', () => {
  const s = screen();
  const check = createCheck(s.o);
  assert.equal(check.bindings[0].codes[0], 'KeyC');
  assert.equal(check.bindings[0].when(), false, 'C does nothing outside the walk');
  check.button.click();
  assert.equal(s.filter, 'check');
  assert.deepEqual(s.o.rows(), [0, 2], 'an image with no class is not annotated in classification');
  assert.equal(check.bindings[0].when(), true);
  assert.equal(check.element.hidden, false);
  assert.equal(check.button.getAttribute('aria-pressed'), 'true');
  assert.equal(check.element.querySelector('.annot-check-progress').textContent, '0 of 2 checked');
  assert.deepEqual([...check.element.querySelectorAll('option')].map((op) => op.value), ['all', 'class:rose', 'class:tulip']);
});

test('#4077: Confirm checks the image on the server, it leaves the walk, the next one opens and Undo brings it back', async () => {
  const s = screen();
  const check = createCheck(s.o);
  check.button.click();
  assert.deepEqual(s.o.rows(), [0, 2]);
  await check.confirm();
  assert.deepEqual(s.calls[0], ['/api/projects/7/checked/add', { ids: ['a'] }]);
  assert.equal(s.items[0].checked_at, '2026-12-31T10:00:00+00:00');
  assert.equal(s.at, 2, 'the next image of the walk opens');
  assert.equal(check.element.querySelector('.annot-check-progress').textContent, '1 of 2 checked');
  const undo = document.querySelector('[data-act="undo-check"]');
  assert.ok(undo, 'the message offers Undo');
  assert.ok(UNDO_MS > 0);
  undo.click();
  await tick();
  await tick();
  assert.deepEqual(s.calls[1], ['/api/projects/7/checked/remove', { ids: ['a'] }]);
  assert.equal(s.items[0].checked_at, null);
  assert.equal(s.at, 0, 'the image undone opens again');
  assert.equal(check.element.querySelector('.annot-check-progress').textContent, '0 of 2 checked');
});

test('#4077: the last check says the walk ended, and Stop checking goes back to the annotated images', async () => {
  const s = screen();
  s.items[2].checked_at = '2026-12-30T10:00:00+00:00';
  const check = createCheck(s.o);
  check.button.click();
  await check.confirm();
  assert.equal(s.ended, '1 image checked.');
  await check.confirm();
  assert.equal(s.calls.length, 1, 'a checked image is not checked again');
  check.element.querySelector('.annot-check-stop').click();
  assert.equal(s.filter, 'done');
  assert.equal(check.element.hidden, true);
});

test('#4077: a class chosen in the bar walks only that class', () => {
  const s = screen();
  const check = createCheck(s.o);
  check.button.click();
  const which = check.element.querySelector('select');
  which.value = 'class:tulip';
  which.dispatchEvent(new window.Event('change'));
  assert.equal(s.cls, 'tulip');
  assert.deepEqual(s.o.rows(), [2]);
});

test('#4077: Ctrl+Z takes the last check back in its turn: not while a change of the labels came after it', async () => {
  const s = screen();
  let depth = 3;
  const told = [];
  s.o.depth = () => depth;
  s.o.undoable = () => told.push(check.canUndo());
  const check = createCheck(s.o);
  check.button.click();
  assert.equal(check.canUndo(), false, 'nothing checked yet: Undo goes to the labels');
  await check.confirm();
  assert.equal(check.canUndo(), true);
  assert.deepEqual(told, [true], 'the Undo button follows');
  depth = 4;   // a label changed after the check
  assert.equal(check.undoLast(), false, 'that change is undone first');
  depth = 3;
  assert.equal(check.undoLast(), true);
  assert.equal(document.querySelector('[data-act="undo-check"]'), null, 'its message is closed');
  await tick();
  await tick();
  assert.deepEqual(s.calls.at(-1), ['/api/projects/7/checked/remove', { ids: ['a'] }]);
  assert.equal(s.items[0].checked_at, null);
  assert.equal(s.at, 0, 'the image undone opens again');
  assert.equal(check.canUndo(), false, 'taken back once');
  assert.equal(check.undoLast(), false);
});

test('#4077: a check whose earlier changes were undone is no longer in the way of Undo', async () => {
  const s = screen();
  let depth = 2;
  s.o.depth = () => depth;
  const check = createCheck(s.o);
  check.button.click();
  await check.confirm();
  depth = 1;   // an older change was undone by another way
  assert.equal(check.canUndo(), false);
  assert.equal(check.undoLast(), false);
});

test('#4077: the Undo button of the annotator works for a change of the labels or a check of them', () => {
  const session = (can) => ({ canUndo: () => can });
  assert.equal(undoable({ session: session(false) }), false);
  assert.equal(undoable({ session: session(true) }), true);
  assert.equal(undoable({ session: session(false), check: { canUndo: () => true } }), true);
});
