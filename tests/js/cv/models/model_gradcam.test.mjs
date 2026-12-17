import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage, HTMLElement: window.HTMLElement, FormData: window.FormData })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
window.HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
window.HTMLDialogElement.prototype.close = function close() { this.open = false; this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const mod = await import('../../../../src/activelabel/web/static/js/cv/models/model_gradcam.js');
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
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const DONE = {
  status: 'done', model: 2, finished: 't1',
  images: [
    { id: 7, predicted: 'a', score: 0.9, truth: 'a', files: { predicted: '7_predicted.jpg' } },
    { id: 8, predicted: 'a', score: 0.6, truth: 'b', files: { predicted: '8_predicted.jpg', truth: '8_truth.jpg' } },
    { id: 9, predicted: 'b', score: 0.5, truth: null, files: { predicted: '9_predicted.jpg' } },
  ],
};

test('offersMaps only for classifiers trained here; isActive knows the running states', () => {
  assert.equal(mod.offersMaps({ task_kind: 'classification', source: 'trained' }), true);
  assert.equal(mod.offersMaps({ task_kind: 'classification', source: 'public' }), false);
  assert.equal(mod.offersMaps({ task_kind: 'classification', source: 'own' }), false);
  assert.equal(mod.offersMaps({ task_kind: 'detection', source: 'trained' }), false);
  assert.equal(mod.isActive({ status: 'queued' }), true);
  assert.equal(mod.isActive({ status: 'done' }), false);
  assert.equal(mod.isActive(null), false);
});

test('statusText: queued, running, installing, failed, interrupted, cancelled', () => {
  assert.equal(mod.statusText(null), '');
  assert.equal(mod.statusText({ status: 'queued' }), en['gc.queued']);
  assert.equal(mod.statusText({ status: 'running', done: 2, total: 8 }), 'Making the maps… 2 of 8');
  assert.equal(mod.statusText({ status: 'running', message: 'train_env_install:torch' }), 'Installing torch…');
  assert.equal(mod.statusText({ status: 'failed', error: 'boom' }), 'The maps failed: boom');
  assert.equal(mod.statusText({ status: 'failed', error: 'interrupted' }), en['gc.interrupted']);
  assert.equal(mod.statusText({ status: 'cancelled' }), en['gc.cancelled']);
  assert.equal(mod.statusText({ status: 'done' }), '');
});

test('pictureUrl escapes the name and carries the stamp', () => {
  assert.equal(mod.pictureUrl(3, '8 truth.jpg', 'a:b'), '/api/projects/3/gradcam/pictures/8%20truth.jpg?v=a%3Ab');
});

test('figure: one map when right, two when wrong, a note without truth', () => {
  const right = mod.figure(1, DONE.images[0], 't1');
  assert.equal(right.querySelectorAll('img').length, 1);
  assert.equal(right.querySelector('figcaption').textContent, en['gc.right']);
  assert.match(right.textContent, /Predicted a \(90%\)/);
  const wrong = mod.figure(1, DONE.images[1], 't1');
  assert.equal(wrong.querySelectorAll('img').length, 2);
  assert.ok(wrong.classList.contains('wrong'));
  assert.match(wrong.querySelectorAll('img')[1].getAttribute('src'), /8_truth\.jpg\?v=t1$/);
  assert.equal(wrong.querySelector('figcaption').textContent, en['gc.missed']);
  assert.equal(mod.figure(1, DONE.images[2], 't1').querySelector('figcaption').textContent, en['gc.no_truth']);
});

test('the dialog draws the finished maps of this model and closes', async () => {
  const calls = [];
  fakeFetch([[200, DONE]], calls);
  const trigger = document.createElement('button');
  document.body.appendChild(trigger);
  const gx = mod.openGradcam({ projectId: 1, model: { number: 2 }, trigger });
  await settle();
  assert.match(gx.dlg.querySelector('h2').textContent, /model 2/);
  assert.equal(gx.grid.querySelectorAll('figure').length, 3);
  assert.ok(gx.actions.querySelector('[data-act="start"]'));
  assert.equal(gx.actions.querySelector('[data-act="cancel"]'), null);
  gx.dlg.close();
  assert.equal(document.querySelector('[data-testid="gc-dialog"]'), null);
  assert.equal(document.activeElement, trigger);
});

test('maps of another model are not shown; a running job of another model is named', async () => {
  const calls = [];
  fakeFetch([[200, { ...DONE, model: 5 }]], calls);
  const gx = mod.openGradcam({ projectId: 1, model: { number: 2 } });
  await settle();
  assert.equal(gx.grid.children.length, 0);
  gx.state = { status: 'running', model: 5, done: 1, total: 4 };
  mod.draw(gx);
  assert.match(gx.status.textContent, /from model 5/);
  assert.ok(gx.actions.querySelector('[data-act="cancel"]'));
  assert.equal(gx.actions.querySelector('[data-act="start"]'), null);
  gx.dlg.close();
});

test('start posts the part and the clamped count; a refusal is shown', async () => {
  const calls = [];
  fakeFetch([[200, {}], [200, { status: 'queued', model: 2 }], [200, { status: 'queued', model: 2 }]], calls);
  const gx = mod.openGradcam({ projectId: 1, model: { number: 2 } });
  await settle();
  gx.part.value = 'test';
  gx.count.value = '99';
  gx.actions.querySelector('[data-act="start"]').click();
  await settle();
  const post = calls.find((c) => c.method === 'POST');
  assert.equal(post.url, '/api/projects/1/gradcam');
  assert.deepEqual(JSON.parse(post.body), { model: 2, part: 'test', count: 24 });
  assert.equal(gx.status.textContent, en['gc.queued']);
  gx.dlg.close();
  fakeFetch([[200, {}], [409, { detail: 'x', code: 'gradcam_running', params: {} }]], calls);
  const refused = mod.openGradcam({ projectId: 1, model: { number: 2 } });
  await settle();
  await mod.start(refused);
  assert.ok(refused.status.textContent.length > 0);
  assert.ok(refused.status.classList.contains('warn'));
  refused.dlg.close();
});

test('cancel posts to the cancel route', async () => {
  const calls = [];
  fakeFetch([[200, { status: 'running', model: 2 }], [200, { status: 'cancelled', model: 2 }]], calls);
  const gx = mod.openGradcam({ projectId: 1, model: { number: 2 } });
  await settle();
  gx.actions.querySelector('[data-act="cancel"]').click();
  await settle();
  assert.ok(calls.some((c) => c.method === 'POST' && c.url === '/api/projects/1/gradcam/cancel'));
  assert.equal(gx.status.textContent, en['gc.cancelled']);
  gx.dlg.close();
});
