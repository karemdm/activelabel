import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/projects/1' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, location: window.location, history: window.history,
  Event: window.Event, HTMLElement: window.HTMLElement, localStorage: window.localStorage,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) {
  proto.close = function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { guardDialog } = await import('../../../src/activelabel/web/static/js/shell/dialogs.js');
const { followHash } = await import('../../../src/activelabel/web/static/js/pages/project_hash.js');

/** A project page on `tab` whose `annotations` step has the tabs rounds and preannotate; records the moves. */
function page(tab) {
  const moves = [];
  const sub = { now: 'preannotate', current: () => sub.now, select: (t) => { sub.now = t; moves.push(`tab:${t}`); } };
  return { moves, ctx: { tab, subtabs: { annotations: sub } }, showTab: (s, scroll, fromAddress) => moves.push(`step:${s}${fromAddress ? ':address' : ''}`) };
}

setMessages({ 'discard.title': 'Discard?', 'discard.confirm': 'Discard', 'discard.keep': 'Keep editing', 'common.cancel': 'Cancel' }, 'en');

/** Opens a dialog the page must close before moving; a `dirty` one asks first. */
function openDialog(dirty = false) {
  document.body.innerHTML = '<dialog open></dialog>';
  const dlg = document.querySelector('dialog');
  if (dirty) guardDialog(dlg, () => true);
  return dlg;
}

test('another tab of the same step closes an open dialog and selects the tab', async () => {
  location.hash = '#annotations/rounds';
  const dlg = openDialog();
  const view = page('annotations');
  await followHash(view);
  assert.equal(dlg.hasAttribute('open'), false);
  assert.deepEqual(view.moves, ['tab:rounds']);
});

test('a dialog with changes kept open keeps the page where it was and the address follows', async () => {
  location.hash = '#annotations/rounds';
  const dlg = openDialog(true);
  const view = page('annotations');
  const moved = followHash(view);
  const keep = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Keep editing');
  keep.click();
  await moved;
  assert.equal(dlg.hasAttribute('open'), true);
  assert.deepEqual(view.moves, []);
  assert.equal(location.hash, '#annotations/preannotate');
});

test('the tab already shown, or an unknown step, moves nothing', async () => {
  document.body.innerHTML = '';
  const view = page('annotations');
  location.hash = '#annotations/preannotate';
  await followHash(view);
  location.hash = '#nowhere';
  await followHash(view);
  assert.deepEqual(view.moves, []);
});

test('another step shows that step', async () => {
  document.body.innerHTML = '';
  location.hash = '#annotations/rounds';
  const view = page('images');
  await followHash(view);
  assert.deepEqual(view.moves, ['tab:rounds', 'step:annotations:address']);
});

test('the address moving to another section of the settings (a link, Back) goes to that section', async () => {
  document.body.innerHTML = '';
  const view = page('settings');
  const followed = [];
  /** @type {any} */ (view.ctx).panels = { settings: { follow: () => followed.push(location.hash) } };
  location.hash = '#settings/attributes';
  await followHash(view);
  assert.deepEqual(followed, ['#settings/attributes']);
  assert.deepEqual(view.moves, [], 'the step stays: only the section changes');
});
