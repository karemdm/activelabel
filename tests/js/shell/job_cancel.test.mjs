import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
if (!window.HTMLDialogElement.prototype.showModal) window.HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
if (!window.HTMLDialogElement.prototype.close) {
  window.HTMLDialogElement.prototype.close = function close(value) {
    if (value !== undefined) this.returnValue = value;
    this.removeAttribute('open');
    this.dispatchEvent(new window.Event('close'));
  };
}
const { cancelJob } = await import('../../../src/activelabel/web/static/js/shell/job_cancel.js');
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');

setMessages({ 'queue.cancel_confirm': 'Cancel it', 'queue.keep': 'Keep it' }, 'en');

/** Answers the open confirmation with the button that has `label`; returns the answer of cancelJob. */
async function answer(pending, label) {
  [...document.querySelector('dialog[open]').querySelectorAll('button')].find((b) => b.textContent === label).click();
  return pending;
}

test('keeping a job calls nothing; confirming cancels it through its route', async () => {
  const calls = [];
  globalThis.fetch = async (url, init) => { calls.push([url, init.method]); return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({}), text: async () => '{}' }; };
  assert.equal(await answer(cancelJob({ cancel: '/jobs/a/cancel', project_name: 'P' }, 'Training'), 'Keep it'), false);
  assert.deepEqual(calls, []);
  const pending = cancelJob({ cancel: '/jobs/a/cancel', project_id: 3 }, 'Training');
  document.querySelector('dialog[open]').close('ok');
  assert.equal(await pending, true);
  assert.equal(calls.length, 1);
  assert.match(calls[0][0], /\/jobs\/a\/cancel$/);
  assert.equal(calls[0][1], 'POST');
});
