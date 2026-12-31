import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/activity' });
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
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { CHUNK, bulkLabel, cancelWaiting, clearFinished, waitingIds } = await import('../../../src/activelabel/web/static/js/pages/activity_bulk.js');

setMessages({
  'activity.cancel_waiting': 'Cancel waiting ({n})', 'activity.cancel_waiting_title': 'Cancel the waiting activities?',
  'activity.cancel_waiting_text_one': '{n} activity {scope} is cancelled.', 'activity.cancel_waiting_text_other': '{n} activities {scope} are cancelled.',
  'activity.cancel_waiting_of': 'of project {project}', 'activity.cancel_waiting_all': 'of every project', 'activity.cancel_waiting_confirm': 'Cancel waiting',
  'activity.cancelled_n_one': '{n} activity cancelled', 'activity.cancelled_n_other': '{n} activities cancelled', 'queue.keep': 'Keep them',
  'activity.cleared_one': '{n} finished process cleared.', 'activity.cleared_other': '{n} finished processes cleared.',
}, 'en');

const answerDialog = (label) => [...document.querySelector('dialog[open]').querySelectorAll('button')].find((b) => b.textContent === label).click();
const ids = (n) => Array.from({ length: n }, (_, i) => `j${i}`);

test('#1958: only the waiting activities are listed and the button says how many', () => {
  assert.deepEqual(waitingIds([{ id: 'a', status: 'running' }, { id: 'b', status: 'queued' }, { id: 'c', status: 'queued' }]), ['b', 'c']);
  assert.equal(bulkLabel(146), 'Cancel waiting (146)');
});

test('#1958: the question names the count and the project, and keeping them calls nothing', async () => {
  const calls = [];
  globalThis.fetch = async (url) => { calls.push(url); return { ok: true, status: 200, text: async () => '{"cancelled":0}' }; };
  const pending = cancelWaiting(ids(3), 'Cats');
  assert.match(document.querySelector('dialog[open]').textContent, /3 activities of project Cats are cancelled\./);
  answerDialog('Keep them');
  assert.equal(await pending, false);
  assert.deepEqual(calls, []);
  const one = cancelWaiting(ids(1), '');
  assert.match(document.querySelector('dialog[open]').textContent, /1 activity of every project is cancelled\./);
  answerDialog('Keep them');
  await one;
});

test('#1958: confirming cancels them in one call per 1000 ids and tells how many were cancelled', async () => {
  const bodies = [];
  globalThis.fetch = async (url, init) => {
    bodies.push([url, JSON.parse(init.body).ids.length]);
    return { ok: true, status: 200, text: async () => JSON.stringify({ cancelled: JSON.parse(init.body).ids.length }) };
  };
  const pending = cancelWaiting(ids(CHUNK + 5), '');
  document.querySelector('dialog[open]').close('ok');   // the confirm button submits the form: jsdom has no requestSubmit
  assert.equal(await pending, true);
  assert.deepEqual(bodies, [['/api/queue/cancel', CHUNK], ['/api/queue/cancel', 5]]);
});

test('#4067: Clear finished processes asks the server for one project or for all and says how many went', async () => {
  const calls = [];
  globalThis.fetch = async (url, options = {}) => { calls.push(`${options.method} ${url}`); return { ok: true, status: 200, text: async () => '{"removed":3}' }; };
  assert.equal(await clearFinished('2'), true);
  assert.equal(await clearFinished(''), true);
  assert.deepEqual(calls, ['DELETE /api/activity/history?project=2', 'DELETE /api/activity/history']);
  assert.match(document.getElementById('toasts').textContent, /3 finished processes cleared\./);
  globalThis.fetch = async () => ({ ok: false, status: 500, text: async () => '{"detail":"no"}' });
  assert.equal(await clearFinished(''), false, 'a failure is a toast, not a throw');
});
