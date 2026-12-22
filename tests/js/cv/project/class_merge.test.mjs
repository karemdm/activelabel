import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Element: window.Element, HTMLElement: window.HTMLElement, localStorage: window.localStorage, location: window.location, history: window.history })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { mergeDialog, mergeText } = await import('../../../../src/activelabel/web/static/js/cv/project/class_merge.js');

setMessages({
  'common.cancel': 'Cancel', 'ps.merge_title': 'Merge {name} with…', 'ps.merge_target': 'Merge into', 'ps.merge_confirm': 'Merge classes',
  'ps.merge_text_one': '{n} label of {source} becomes {target}', 'ps.merge_text_other': '{n} labels of {source} become {target}',
  'ps.merge_text_unknown': 'Labels of {source} become {target}',
}, 'en');

test('mergeText says how many labels change', () => {
  assert.equal(mergeText('a', 'b', { a: 1 }), '1 label of a becomes b');
  assert.equal(mergeText('a', 'b', { a: 12 }), '12 labels of a become b');
  assert.equal(mergeText('a', 'b', null), 'Labels of a become b');
});

test('the dialog lists the other classes with their labels, waits for a pick and resolves with it', async () => {
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLDialogElement.prototype.close = function (v) { this.returnValue = v ?? this.returnValue; this.open = false; this.dispatchEvent(new window.Event('close')); };
  const answer = mergeDialog({ source: 'a', classes: ['a', 'b', 'c'], labels: { a: 3, c: 7 }, projectId: 5 });
  const dlg = document.querySelector('dialog');
  const confirm = dlg.querySelector('button[type=submit]');
  assert.equal(confirm.disabled, true, 'no class is chosen for the user');
  dlg.querySelector('.ipk-btn').click();
  await settle();
  assert.deepEqual([...dlg.querySelectorAll('.ipk-name')].map((o) => o.textContent), ['c', 'b']);
  assert.deepEqual([...dlg.querySelectorAll('.ipk-meta')].map((o) => o.textContent), ['7', '0']);
  dlg.querySelector('[role=option]').click();
  assert.equal(confirm.disabled, false);
  assert.match(dlg.querySelector('[role=status]').textContent, /3 labels of a become c/);
  dlg.close('ok');
  assert.equal(await answer, 'c');
  const cancelled = mergeDialog({ source: 'a', classes: ['a', 'b'], labels: null });
  document.querySelector('dialog').close('cancel');
  assert.equal(await cancelled, null);
});
