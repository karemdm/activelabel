import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { settle } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage, HTMLElement: window.HTMLElement, FormData: window.FormData })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
window.HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
window.HTMLDialogElement.prototype.close = function close() { this.open = false; this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const mod = await import('../../../../src/activelabel/web/static/js/cv/models/batch_predict.js');
const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
setMessages(en, 'en');

/** Replace fetch: answer each call with the next response (the last one again when none is left). */
const fakeFetch = (answers, calls) => {
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', body: init.body });
    const [status, data] = answers.length > 1 ? answers.shift() : answers[0];
    return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
  };
};
const choose = (bx, count) => {
  const files = Array.from({ length: count }, (_, k) => new window.File(['x'], `p${k}.png`, { type: 'image/png' }));
  Object.defineProperty(bx.file, 'files', { value: files, configurable: true });
};

test('statusText: waiting, queued, running, done with the unreadable, failed and interrupted', () => {
  assert.equal(mod.statusText(null), '');
  assert.equal(mod.statusText({ waiting: 2 }), '2 images waiting to start.');
  assert.equal(mod.statusText({ status: 'queued' }), en['queue.waiting']);
  assert.equal(mod.statusText({ status: 'running', done: 3, total: 9 }), 'Suggesting: 3 of 9…');
  assert.equal(mod.statusText({ status: 'running', message: 'train_env_install:torch' }), 'Installing torch…');
  assert.equal(mod.statusText({ status: 'done', images: 1, rows: 4, unreadable: 1 }), 'Suggestions for 1 image (4 rows). 1 could not be read.');
  assert.equal(mod.statusText({ status: 'failed', error: 'boom' }), 'The suggestions failed. Try again; if it keeps failing, see the process log. Detail: boom');
  assert.equal(mod.statusText({ status: 'failed', error: 'interrupted' }), en['bp.interrupted']);
  assert.ok(mod.statusText({ status: 'failed', error: 'Not enough memory', error_code: 'host_out_of_memory' }).endsWith(en['error.host_out_of_memory']), 'a coded failure is shown in the language of the interface (#4524)');
  assert.equal(mod.statusText({ status: 'cancelled' }), en['bp.cancelled']);
});

test('chunks splits the files', () => {
  assert.deepEqual(mod.chunks([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
});

test('a classifier has no confidence field; a detector has one', async () => {
  const calls = [];
  fakeFetch([[200, { waiting: 0 }]], calls);
  const cls = mod.openBatchPredict({ projectId: 1, model: { number: 2, task_kind: 'classification' } });
  assert.equal(cls.dlg.querySelector('#bp-confidence'), null);
  assert.match(cls.dlg.querySelector('h2').textContent, /with m2/);
  cls.dlg.close();
  const det = mod.openBatchPredict({ projectId: 1, model: { number: 3, task_kind: 'detection' } });
  assert.ok(det.dlg.querySelector('#bp-confidence'));
  assert.equal(det.confidence.placeholder, "the model's suggestion", 'a model without a suggestion says only that');
  det.dlg.close();
  const tuned = mod.openBatchPredict({ projectId: 1, model: { number: 4, task_kind: 'detection', suggested_threshold: 0.1234 } });
  assert.equal(tuned.confidence.placeholder, "the model's suggestion: 0.123", 'the value an empty field uses is shown');
  tuned.dlg.close();
  await settle();
  assert.equal(document.querySelector('dialog'), null);
});

test('starting without files says so; with files they go in chunks, then the model and confidence', async () => {
  const calls = [];
  fakeFetch([[200, { waiting: 0 }]], calls);
  const bx = mod.openBatchPredict({ projectId: 4, model: { number: 1, task_kind: 'detection' } });
  await settle();
  await mod.send(bx);
  assert.equal(bx.status.textContent, en['bp.need_files']);
  choose(bx, mod.CHUNK + 1);
  bx.confidence.value = '0.4';
  fakeFetch([[200, { files: 20, rejected: [] }], [200, { files: 21, rejected: ['x.txt'] }], [200, { status: 'queued', model: 1 }]], calls);
  calls.length = 0;
  await mod.send(bx);
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), [
    'POST /api/projects/4/batch-predict/files', 'POST /api/projects/4/batch-predict/files', 'POST /api/projects/4/batch-predict',
  ]);
  assert.deepEqual(JSON.parse(calls[2].body), { model: 1, confidence: 0.4 });
  assert.match(bx.status.textContent, /Waiting in the queue 1 file is not an image: x.txt/);
  assert.ok(bx.actions.querySelector('[data-act="cancel"]'));
  assert.equal(bx.actions.querySelector('[data-act="start"]'), null);
  assert.equal(bx.file.disabled, true);
  assert.equal(bx.picker.button.disabled, true);
  bx.poller.stop();
  bx.dlg.remove();
});

test('a finished batch offers the CSV and the delete; another model running is named', async () => {
  const calls = [];
  fakeFetch([[200, { status: 'done', images: 2, rows: 2, result: true }]], calls);
  const bx = mod.openBatchPredict({ projectId: 4, model: { number: 1, task_kind: 'classification' } });
  await settle();
  assert.equal(bx.actions.querySelector('[data-act="csv"]').getAttribute('href'), '/api/projects/4/batch-predict/csv');
  fakeFetch([[200, { waiting: 0, result: false }]], calls);
  bx.actions.querySelector('[data-act="discard"]').click();
  await settle();
  assert.equal(calls.at(-1).method, 'DELETE');
  assert.equal(bx.actions.querySelector('[data-act="csv"]'), null);
  bx.state = { status: 'running', model: 5, done: 0, total: 3, job: 'j5' };
  mod.draw(bx);
  assert.match(bx.actions.textContent, /A batch is getting suggestions from m5/);
  fakeFetch([[200, { status: 'cancelled', model: 5 }]], calls);
  bx.actions.querySelector('[data-act="cancel"]').click();
  await settle();
  assert.ok(calls.some((c) => c.method === 'POST' && c.url === '/api/jobs/j5/cancel'));
  assert.equal(calls.at(-1).url, '/api/projects/4/batch-predict');   // the state is read again
  bx.poller.stop();
  bx.dlg.remove();
});

test('closing with images sent but never started deletes them and focuses the button again', async () => {
  const calls = [];
  fakeFetch([[200, { waiting: 3 }]], calls);
  const trigger = document.body.appendChild(document.createElement('button'));
  const bx = mod.openBatchPredict({ projectId: 4, model: { number: 1, task_kind: 'classification' }, trigger });
  await settle();
  bx.dlg.close();
  await settle();
  assert.equal(calls.at(-1).method, 'DELETE');
  assert.equal(document.activeElement, trigger);
});

test('an error while sending is shown', async () => {
  const calls = [];
  fakeFetch([[200, { waiting: 0 }]], calls);
  const bx = mod.openBatchPredict({ projectId: 4, model: { number: 1, task_kind: 'classification' } });
  await settle();
  choose(bx, 1);
  fakeFetch([[409, { code: 'batch_prediction_running', message: 'busy' }]], calls);
  await mod.send(bx);
  assert.equal(bx.sending, false);
  assert.ok(bx.status.classList.contains('warn'));
  assert.notEqual(bx.error, '');
  bx.poller.stop();
  bx.dlg.remove();
});

test('images sent before a refused start are deleted when the dialog closes', async () => {
  const calls = [];
  fakeFetch([[200, { waiting: 0 }]], calls);
  const bx = mod.openBatchPredict({ projectId: 4, model: { number: 9, task_kind: 'classification' } });
  await settle();
  choose(bx, 1);
  fakeFetch([[200, { files: 1, rejected: [] }], [404, { code: 'model_not_found', message: 'gone' }], [200, { waiting: 0 }]], calls);
  await mod.send(bx);
  assert.match(bx.status.textContent, /1 image waiting to start/);
  bx.dlg.close();
  await settle();
  assert.equal(calls.at(-1).method, 'DELETE');
});

test('a stopped batch that kept its images says so and offers Retomar with the images left (#3437)', async () => {
  assert.equal(mod.statusText({ status: 'cancelled', left: 2 }), en['bp.cancelled_kept']);
  assert.equal(mod.statusText({ status: 'failed', error: 'interrupted', left: 2 }), en['bp.interrupted_kept']);
  const calls = [];
  fakeFetch([[200, { status: 'cancelled', model: 1, waiting: 3, left: 2 }]], calls);
  const trigger = document.body.appendChild(document.createElement('button'));
  const bx = mod.openBatchPredict({ projectId: 4, model: { number: 1, task_kind: 'classification' }, trigger });
  await settle();
  const again = bx.actions.querySelector('[data-act="resume"]');
  assert.equal(again.textContent, 'Resume (2 images left)');
  assert.ok(again.classList.contains('primary') && !bx.actions.querySelector('[data-act="start"]').classList.contains('primary'));
  assert.equal(bx.actions.querySelector('[data-act="discard"]').textContent, en['bp.discard_kept']);
  assert.ok(bx.dlg.classList.contains('bp-dialog'), 'the wider dialog keeps its four actions on one line (#4112)');
  fakeFetch([[200, { status: 'queued', model: 1, job: 'j1' }]], calls);
  again.click();
  await settle();
  assert.deepEqual([calls.at(-1).method, calls.at(-1).url], ['POST', '/api/projects/4/batch-predict/resume']);
  assert.equal(bx.actions.querySelector('[data-act="resume"]'), null);
  bx.poller.stop();
  bx.state = { status: 'cancelled', model: 1, waiting: 3, left: 2 };
  calls.length = 0;
  bx.dlg.close();
  await settle();
  assert.deepEqual(calls, [], 'closing keeps the images of a stopped batch');
});

test('another model does not offer Retomar, and new files replace the images a stopped batch kept', async () => {
  const calls = [];
  fakeFetch([[200, { status: 'cancelled', model: 1, waiting: 3, left: 2 }]], calls);
  const bx = mod.openBatchPredict({ projectId: 4, model: { number: 2, task_kind: 'classification' } });
  await settle();
  assert.equal(bx.actions.querySelector('[data-act="resume"]'), null);
  choose(bx, 1);
  fakeFetch([[200, { waiting: 0, left: 0 }], [200, { files: 1, rejected: [] }], [200, { status: 'queued', model: 2 }]], calls);
  calls.length = 0;
  await mod.send(bx);
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), [
    'DELETE /api/projects/4/batch-predict', 'POST /api/projects/4/batch-predict/files', 'POST /api/projects/4/batch-predict',
  ]);
  bx.poller.stop();
  bx.dlg.remove();
});
