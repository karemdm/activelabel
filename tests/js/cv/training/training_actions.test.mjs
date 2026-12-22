import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
setMessages(JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8')), 'en');
const JS = '../../../../src/activelabel/web/static/js/';


const { cancelButton, repeatButton, replicasButton, resumeRun } = await import(JS + 'cv/training/training_actions.js');

const state = { projectId: 5, ctx: { weightless: new Set() }, modelOf: () => undefined, load: async () => {} };

test('repeatButton: the button of a run opens the new-run dialog filled with it', () => {
  const button = repeatButton(state, { number: 3 });
  assert.equal(button.dataset.act, 'again');
  assert.equal(button.textContent, 'Repeat');
});

test('replicasButton: only a finished single run offers to repeat with several seeds', () => {
  assert.equal(replicasButton(state, { number: 3, status: 'running', mode: 'single' }), null);
  assert.equal(replicasButton(state, { number: 3, status: 'done', mode: 'grid' }), null);
  assert.equal(replicasButton(state, { number: 3, status: 'done', mode: 'single', config_error: 'broken' }), null);
  const button = replicasButton(state, { number: 3, status: 'done', mode: 'single' });
  assert.equal(button.dataset.act, 'replicas');
});

/** Calls fn while fetch records the calls and answers {}. */
async function recording(fn) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => { calls.push(`${init.method || 'GET'} ${url}`); return { ok: true, status: 200, text: async () => '{}' }; };
  try { await fn(); } finally { globalThis.fetch = real; }
  return calls;
}
/** Waits for the next round of the event loop. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test('#1772: Resume asks first, and Back leaves the run as it is', async () => {
  const calls = await recording(async () => {
    const pending = resumeRun(state, { number: 3, checkpoint_epoch: 7 });
    const dlg = document.querySelector('dialog[open]');
    assert.equal(dlg.querySelector('h2').textContent, 'Resume run #3?');
    assert.match(dlg.textContent, /epoch 7/);
    assert.deepEqual([...dlg.querySelectorAll('.form-actions button')].map((b) => b.textContent), ['Back', 'Resume']);
    dlg.querySelector('.form-actions button').click();
    await pending;
  });
  assert.deepEqual(calls, []);
});

test('#1772: the detail dialog cancels a run with the same question, which says the checkpoint is kept', async () => {
  let done = 0;
  const calls = await recording(async () => {
    cancelButton(state, { number: 4 }, () => { done += 1; }).click();
    const dlg = document.querySelector('dialog[open]');
    assert.match(dlg.textContent, /checkpoint is kept/);
    assert.deepEqual([...dlg.querySelectorAll('.form-actions button')].map((b) => b.textContent), ['Back', 'Cancel run']);
    dlg.returnValue = 'ok';
    dlg.close('ok');
    for (let i = 0; i < 5; i += 1) await tick();
  });
  assert.deepEqual(calls, ['POST /api/projects/5/runs/4/cancel']);
  assert.equal(done, 1);
});

test('#1934: cancelling a grid says what happens: the finished trainings stay, the run is not resumed', async () => {
  const calls = await recording(async () => {
    cancelButton(state, { number: 6, mode: 'grid' }, () => {}).click();
    const dlg = document.querySelector('dialog[open]');
    assert.match(dlg.textContent, /cannot be resumed/);
    assert.doesNotMatch(dlg.textContent, /checkpoint is kept/);
    dlg.querySelector('.form-actions button').click();
    for (let i = 0; i < 5; i += 1) await tick();
  });
  assert.deepEqual(calls, []);
});
