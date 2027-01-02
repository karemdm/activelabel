import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/projects/4/annotate' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { createBulkSteps } = await import('../../../../src/activelabel/web/static/js/cv/annotator/bulk_steps.js');
const { toast } = await import('../../../../src/activelabel/web/static/js/shell/toast.js');
setMessages({ 'annotator.undo': 'Undo', 'annotator.bulk_undone_one': '{n} frame put back.', 'annotator.bulk_undone_other': '{n} frames put back.' }, 'en');

const tick = () => new Promise((resolve) => { setTimeout(resolve, 0); });

/** Steps over a session whose depth the test sets, and the calls sent to the server (answered by `answers`). */
function steps(answers = {}) {
  const s = { depth: 0, calls: [], undone: [], told: 0 };
  globalThis.fetch = async (url, init) => {
    const { token } = JSON.parse(init.body);
    s.calls.push(token);
    const answer = answers[token] ?? { restored: 2, revisions: { a: 'r1', b: 'r2' } };
    const status = answer.status ?? 200;
    return { ok: status < 400, status, text: async () => JSON.stringify(answer.body ?? answer) };
  };
  s.steps = createBulkSteps({ projectId: 4, depth: () => s.depth, onUndone: (ids) => { s.undone.push(ids); }, undoable: () => { s.told += 1; } });
  return s;
}

test('#4496: Ctrl+Z takes back a change of many frames in its turn among the saves, once', async () => {
  const s = steps();
  s.steps.add('', ['x']);
  assert.equal(s.steps.canUndo(), false, 'nothing changed: no step');
  s.depth = 2;
  s.steps.add('t1', ['a', 'b']);
  assert.equal(s.told, 1, 'the Undo button is told');
  s.depth = 3;
  assert.equal(s.steps.undoLast(), false, 'a save came after it: Undo goes to the save');
  s.depth = 2;
  assert.equal(s.steps.undoLast(), true);
  await tick();
  await tick();
  assert.deepEqual(s.calls, ['t1']);
  assert.deepEqual(s.undone, [['a', 'b']]);
  assert.match(document.getElementById('toasts').textContent, /2 frames put back\./);
  assert.equal(s.steps.undoLast(), false, 'spent');
  s.steps.add('t2', ['a']);
  s.depth = 1;
  assert.equal(s.steps.canUndo(), false, 'the saves it came after were undone: it is dropped');
  document.getElementById('toasts').replaceChildren();
});

test('#4496: the Undo of the toast and Ctrl+Z are the same step; a refused one is gone, a failed one can be tried again', async () => {
  const s = steps({ gone: { status: 409, body: { detail: 'A frame changed since.', code: 'bulk_conflicts' } }, down: { status: 500, body: { detail: 'Server error.' } } });
  const toasts = document.getElementById('toasts');
  s.steps.add('t1', ['a']);
  toast(s.steps.button('t1', 'my-undo'), 'success', 0);
  assert.equal(toasts.querySelector('.my-undo').textContent, 'Undo');
  s.steps.undoLast();
  for (let i = 0; i < 3; i += 1) await tick();
  assert.equal(toasts.querySelector('.my-undo'), null, 'Ctrl+Z spent the Undo of the toast');
  s.steps.add('gone', ['a']);
  toast(s.steps.button('gone'), 'success', 0);
  toasts.querySelector('[data-undo="gone"]').click();
  for (let i = 0; i < 3; i += 1) await tick();
  assert.equal(toasts.querySelector('[data-undo="gone"]'), null, 'refused for good');
  assert.match(toasts.querySelector('.toast-error').textContent, /A frame changed since\./);
  assert.equal(s.steps.canUndo(), false);
  s.steps.add('down', ['a']);
  const button = s.steps.button('down');
  toast(button, 'success', 0);
  button.click();
  assert.equal(button.disabled, true, 'one click at a time');
  for (let i = 0; i < 3; i += 1) await tick();
  assert.equal(button.disabled, false);
  assert.equal(s.steps.canUndo(), true, 'a failed call keeps the step');
  assert.deepEqual(s.calls, ['t1', 'gone', 'down']);
  toasts.replaceChildren();
});
