import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, location: window.location, Node: window.Node, HTMLElement: window.HTMLElement, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
window.HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
window.HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { askConflict, joined, listText, onlyIn, shapeKey } = await import('../../../../src/activelabel/web/static/js/cv/annotator/annotator_conflict.js');

setMessages({
  'annotator.conflict_title': 'This image changed elsewhere', 'annotator.conflict_text': '"{name}" was saved elsewhere.',
  'annotator.conflict_saved_one': 'Saved now: {n} label', 'annotator.conflict_saved_other': 'Saved now: {n} labels',
  'annotator.conflict_mine_one': 'On this screen: {n} label', 'annotator.conflict_mine_other': 'On this screen: {n} labels',
  'annotator.conflict_saved_class': 'Saved now: {name}', 'annotator.conflict_mine_class': 'On this screen: {name}', 'annotator.conflict_no_class': 'no class',
  'annotator.conflict_keep_saved': 'Keep the saved one', 'annotator.conflict_use_mine': 'Use mine', 'common.close': 'Close',
  'annotator.conflict_only': 'Only on this side: {list}', 'annotator.conflict_both': 'Keep both', 'annotator.conflict_both_named': 'Keeps both',
}, 'en');

/** A screen state whose session holds the saved labels and, when `mine` is given, the refused ones. */
function screen({ task = 'detection', saved = [], mine = null, items = [{ id: 'a', name: 'a.png' }] } = {}) {
  const calls = { read: [], keepMine: 0 };
  return {
    calls,
    a: {
      asking: false, items, project: { task },
      session: {
        read: async (id, keep) => { calls.read.push([id, keep]); return { labels: saved }; },
        refused: () => mine,
        keepMine: async (labels) => { calls.keepMine += 1; calls.sent = labels; },
      },
    },
  };
}

/** Lets the pending promises run so the dialog is in the page. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test('#1668: the question names the image, counts both sides, and "Use mine" keeps the labels of the screen', async () => {
  const { a, calls } = screen({ saved: [{ label: 'x' }], mine: { labels: [{ label: 'x' }, { label: 'y' }, { label: 'z' }] } });
  let reloaded = 0;
  const done = askConflict(a, 'a', async () => { reloaded += 1; });
  await settle();
  const dlg = document.querySelector('dialog.annot-conflict');
  assert.match(dlg.textContent, /"a\.png" was saved elsewhere/);
  assert.match(dlg.textContent, /Saved now: 1 label(?!s)/);
  assert.match(dlg.textContent, /On this screen: 3 labels/);
  assert.deepEqual(calls.read, [['a', true]], 'reads the saved labels and keeps the conflict until the choice');
  assert.equal(a.asking, true, 'one question at a time');
  dlg.querySelector('[data-act="mine"]').click();
  await done;
  assert.equal(calls.keepMine, 1);
  assert.equal(reloaded, 0);
  assert.equal(a.asking, false);
  assert.equal(document.querySelector('dialog.annot-conflict'), null);
});

test('#3765: while the question is open the yellow notice is not shown too', async () => {
  const { a } = screen({ saved: [], mine: { labels: [{ label: 'x' }] } });
  a.notice = document.createElement('div');
  const done = askConflict(a, 'a', async () => {});
  await settle();
  assert.equal(a.notice.hidden, true);
  document.querySelector('dialog.annot-conflict [data-act="saved"]').click();
  await done;
});

test('#1668: "Keep the saved one" reloads the image and sends nothing', async () => {
  const { a, calls } = screen({ saved: [], mine: { labels: [{ label: 'x' }] } });
  const reloaded = [];
  const done = askConflict(a, 'a', async (state) => { reloaded.push(state); });
  await settle();
  document.querySelector('dialog.annot-conflict [data-act="saved"]').click();
  await done;
  assert.deepEqual(reloaded, [a]);
  assert.equal(calls.keepMine, 0);
  assert.equal(a.asking, false);
});

test('#1668: in a classification the sides are told by class name, not by two counts of 1', async () => {
  const { a } = screen({ task: 'classification', saved: [{ label: 'rose' }], mine: { labels: [] } });
  const done = askConflict(a, 'a', async () => {});
  await settle();
  const dlg = document.querySelector('dialog.annot-conflict');
  assert.match(dlg.textContent, /Saved now: rose/);
  assert.match(dlg.textContent, /On this screen: no class/);
  dlg.querySelector('[data-act="saved"]').click();
  await done;
});

test('#1668: a conflict already being asked is not asked twice', async () => {
  const { a, calls } = screen({ mine: { labels: [] } });
  a.asking = true;
  await askConflict(a, 'a', async () => {});
  assert.deepEqual(calls.read, []);
  assert.equal(document.querySelector('dialog.annot-conflict'), null);
  assert.equal(a.asking, true, 'the one that asks owns the flag');
});

test('#1668: when nothing was refused any more there is no question', async () => {
  const { a, calls } = screen({ mine: null });
  await askConflict(a, 'a', async () => assert.fail('no reload'));
  assert.equal(document.querySelector('dialog.annot-conflict'), null);
  assert.equal(calls.keepMine, 0);
  assert.equal(a.asking, false);
});

test('#1668: an image not in the list is named by its id', async () => {
  const { a } = screen({ items: [], mine: { labels: [{ label: 'x' }] } });
  const done = askConflict(a, 'zz9', async () => {});
  await settle();
  const dlg = document.querySelector('dialog.annot-conflict');
  assert.match(dlg.textContent, /"zz9" was saved elsewhere/);
  dlg.querySelector('[data-act="saved"]').click();
  await done;
});

test('#1668: a failure while reading is shown as an error and frees the question', async () => {
  const { a } = screen({ mine: { labels: [] } });
  a.session.read = async () => { throw new Error('offline'); };
  await askConflict(a, 'a', async () => {});
  assert.equal(a.asking, false);
  assert.equal(document.querySelector('#toasts .toast-error .toast-text').textContent, 'offline');
});

test('#3567: each side names the shapes only it has, and "Keep both" sends the saved shapes plus those of this screen', async () => {
  const base = { label: 'cat', bbox: [0.1, 0.1, 0.2, 0.2] };
  const theirs = { label: 'dog', bbox: [0.5, 0.5, 0.1, 0.1] };
  const ours = { label: 'cat', bbox: [0.3, 0.3, 0.1, 0.1] };
  const { a, calls } = screen({ saved: [base, theirs], mine: { labels: [{ ...base, bbox: [0.1000000001, 0.1, 0.2, 0.2] }, ours] } });
  const done = askConflict(a, 'a', async () => {});
  await settle();
  const dlg = document.querySelector('dialog.annot-conflict');
  const sides = [...dlg.querySelectorAll('.annot-conflict-only')].map((n) => n.textContent);
  assert.deepEqual(sides, ['Only on this side: 1 dog', 'Only on this side: 1 cat']);
  dlg.querySelector('[data-act="both"]').click();
  await done;
  assert.deepEqual(calls.sent, [base, theirs, ours], 'the shape both sides have is kept once');
});

test('#3567: classification has no "Keep both" (one class per image)', async () => {
  const cls = screen({ task: 'classification', saved: [{ label: 'rose' }], mine: { labels: [{ label: 'tulip' }] } });
  const first = askConflict(cls.a, 'a', async () => {});
  await settle();
  assert.equal(document.querySelector('dialog.annot-conflict [data-act="both"]'), null);
  document.querySelector('dialog.annot-conflict [data-act="saved"]').click();
  await first;
});

test('#3567: shapes are compared by class and geometry, each copy once', () => {
  const box = { label: 'cat', bbox: [0.1, 0.1, 0.2, 0.2] };
  assert.equal(shapeKey(box), shapeKey({ ...box, score: null, tags: [] }));
  assert.notEqual(shapeKey(box), shapeKey({ ...box, label: 'dog' }));
  assert.deepEqual(onlyIn([box, box], [box]), [box], 'a second copy is still only on one side');
  assert.deepEqual(joined([box], [box]), [box]);
  assert.equal(listText([box, box, { label: 'dog' }]), '2 cat, 1 dog');
  assert.equal(listText([]), '');
});

test('#3765: with the same shapes on both sides nothing is asked: the saved revision is taken', async () => {
  const shape = { label: 'x', bbox: [1, 2, 3, 4] };
  const { a, calls } = screen({ saved: [shape, { label: 'y', bbox: [5, 6, 7, 8] }], mine: { labels: [{ ...shape }, { label: 'y', bbox: [5, 6, 7, 8] }] } });
  const reloaded = [];
  await askConflict(a, 'a', async (state) => { reloaded.push(state); });
  assert.equal(document.querySelector('dialog.annot-conflict'), null, 'no dialog');
  assert.deepEqual(reloaded, [a]);
  assert.equal(calls.keepMine, 0);
  assert.equal(a.asking, false);
});
