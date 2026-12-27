import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { tick } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { editVersionNote } = await import('../../../../src/activelabel/web/static/js/cv/datasets/version_note.js');
const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
setMessages(en, 'en');


test('#1771: the note of a version is edited in a dialog and sent with PATCH', async () => {
  const sent = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => { sent.push([String(url), init.method, init.body]); return { ok: true, status: 200, text: async () => '{"version": 2, "note": "baseline"}' }; };
  try {
    const done = editVersionNote(4, { version: 2, note: 'first' });
    const dlg = document.querySelector('dialog');
    assert.equal(dlg.querySelector('h2').textContent, 'Note of v2');
    const field = dlg.querySelector('textarea');
    assert.equal(field.value, 'first');
    assert.equal(field.getAttribute('maxlength'), '1000');
    field.value = 'baseline';
    dlg.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    assert.equal(await done, true);
    assert.deepEqual(sent, [['/api/projects/4/datasets/2', 'PATCH', JSON.stringify({ note: 'baseline' })]]);
    assert.equal(document.querySelector('dialog'), null);
  } finally {
    globalThis.fetch = real;
  }
});

test('#1771: cancelling sends nothing', async () => {
  const done = editVersionNote(4, { version: 3 });
  await tick();
  const dlg = document.querySelector('dialog');
  assert.equal(dlg.querySelector('textarea').value, '');
  [...dlg.querySelectorAll('button')].find((b) => b.textContent === en['common.cancel']).click();
  assert.equal(await done, false);
});

test('#2966: Ctrl+Enter in the note saves it, a plain Enter only breaks the line', async () => {
  const sent = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => { sent.push(init.body); return { ok: true, status: 200, text: async () => '{}' }; };
  try {
    const done = editVersionNote(4, { version: 2, note: 'x' });
    const field = document.querySelector('dialog textarea');
    field.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    assert.deepEqual(sent, [], 'Enter alone does not save');
    field.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
    assert.equal(await done, true);
    assert.equal(sent.length, 1);
  } finally {
    globalThis.fetch = real;
  }
});
