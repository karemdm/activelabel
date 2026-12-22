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
const { cancelById, cancelJob } = await import('../../../src/activelabel/web/static/js/shell/job_cancel.js');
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

/** A fetch that answers every call with `status` and keeps the calls. */
function answering(status, calls) {
  return async (url, init) => {
    calls.push([url, init.method]);
    const body = status === 200 ? {} : { detail: 'gone', code: 'activity_not_found' };
    return { ok: status === 200, status, headers: { get: () => 'application/json' }, json: async () => body, text: async () => JSON.stringify(body) };
  };
}

test('cancelById posts to the one cancel route; no id calls nothing; a job already gone is not an error', async () => {
  const calls = [];
  globalThis.fetch = answering(200, calls);
  await cancelById('j 1');
  await cancelById('');
  await cancelById(undefined);
  assert.deepEqual(calls.map((c) => c[1]), ['POST']);
  assert.match(calls[0][0], /\/jobs\/j%201\/cancel$/);
  globalThis.fetch = answering(404, calls);
  await cancelById('old');
  globalThis.fetch = answering(500, calls);
  await assert.rejects(cancelById('broken'));
});
