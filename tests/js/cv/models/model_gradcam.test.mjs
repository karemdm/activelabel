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
const DONE = {
  status: 'done', model: 2, finished: 't1',
  images: [
    { id: 7, name: 'cat_7.jpg', predicted: 'a', score: 0.9, truth: 'a', files: { predicted: '7_predicted.jpg' } },
    { id: 8, predicted: 'a', score: 0.6, truth: 'b', files: { predicted: '8_predicted.jpg', truth: '8_truth.jpg' } },
    { id: 9, predicted: 'b', score: 0.5, truth: null, files: { predicted: '9_predicted.jpg' } },
  ],
};

test('offersMaps only when the server says the model can be explained (not YOLO, #1763)', () => {
  assert.equal(mod.offersMaps({ task_kind: 'classification', can_explain: true }), true);
  assert.equal(mod.offersMaps({ task_kind: 'classification', model: 'yolo26n-cls', can_explain: false }), false);
  assert.equal(mod.offersMaps({ task_kind: 'classification', source: 'trained' }), false);
});

test('statusText: queued, running, installing, failed, interrupted, cancelled', () => {
  assert.equal(mod.statusText(null), '');
  assert.equal(mod.statusText({ status: 'queued' }), en['queue.waiting']);
  assert.equal(mod.statusText({ status: 'running', done: 2, total: 8 }), 'Making the maps… 2 of 8');
  assert.equal(mod.statusText({ status: 'running', message: 'train_env_install:torch' }), 'Installing torch…');
  assert.equal(mod.statusText({ status: 'failed', error: 'boom' }), 'The maps failed. Try again; if it keeps failing, see the activity log. Detail: boom');
  assert.equal(mod.statusText({ status: 'failed', error: 'interrupted' }), en['gc.interrupted']);
  const gone = { status: 'failed', error: 'The data split version 2 of this model was deleted', error_code: 'gradcam_version_deleted', error_params: { version: 2 } };
  assert.equal(mod.statusText(gone), `The maps failed. Try again; if it keeps failing, see the activity log. Detail: ${en['error.gradcam_version_deleted'].replace('{version}', '2')}`); // #1827
  assert.equal(mod.statusText({ status: 'cancelled' }), en['gc.cancelled']);
  assert.equal(mod.statusText({ status: 'done' }), '');
  assert.equal(mod.statusText({ status: 'done', pick: 'wrong', images: [] }), en['gc.none_wrong']);
  assert.equal(mod.statusText({ status: 'done', images: [{}], missing: ['x.jpg', 'y.jpg'] }), 'Not in this part: x.jpg, y.jpg');
});

test('countOf keeps 1..24 whole numbers; namesOf splits lines and commas', () => {
  assert.equal(mod.countOf('24'), 24);
  assert.equal(mod.countOf('30'), null);
  assert.equal(mod.countOf('0'), null);
  assert.equal(mod.countOf('2.5'), null);
  assert.deepEqual(mod.namesOf(' a.jpg\nb.png, c.jpg\n\n'), ['a.jpg', 'b.png', 'c.jpg']);
});

test('pictureUrl escapes the name and carries the stamp', () => {
  assert.equal(mod.pictureUrl(3, '8 truth.jpg', 'a:b'), '/api/projects/3/gradcam/pictures/8%20truth.jpg?v=a%3Ab');
});

test('figure: one map when right, two when wrong, a note without truth', () => {
  const right = mod.figure(1, DONE.images[0], 't1');
  assert.equal(right.querySelectorAll('img').length, 1);
  assert.equal(right.querySelector('figcaption').textContent, `cat_7.jpg · ${en['gc.right']}`);
  assert.match(right.textContent, /Predicted a \(90%\)/);
  const wrong = mod.figure(1, DONE.images[1], 't1');
  assert.equal(wrong.querySelectorAll('img').length, 2);
  assert.ok(wrong.classList.contains('wrong'));
  assert.match(wrong.querySelectorAll('img')[1].getAttribute('src'), /8_truth\.jpg\?v=t1$/);
  assert.equal(wrong.querySelector('figcaption').textContent, `8 · ${en['gc.missed']}`);
  assert.equal(mod.figure(1, DONE.images[2], 't1').querySelector('figcaption').textContent, `9 · ${en['gc.no_truth']}`);
  const shown = [];
  mod.figure(1, DONE.images[0], 't1', (ids) => shown.push(ids)).querySelector('[data-act="gc-image"]').click();
  assert.deepEqual(shown, [[7]]);
});

test('the dialog draws the finished maps of this model and closes', async () => {
  const calls = [];
  fakeFetch([[200, DONE]], calls);
  const trigger = document.createElement('button');
  document.body.appendChild(trigger);
  const gx = mod.openGradcam({ projectId: 1, model: { number: 2 }, trigger });
  await settle();
  assert.equal(gx.dlg.querySelector('h2').textContent, 'Heat maps of model m2');
  assert.equal(gx.grid.querySelectorAll('figure').length, 3);
  assert.ok(gx.actions.querySelector('[data-act="start"]'));
  assert.equal(gx.actions.querySelector('[data-act="cancel"]'), null);
  gx.dlg.close();
  assert.equal(document.querySelector('[data-testid="gc-dialog"]'), null);
  assert.equal(document.activeElement, trigger);
});

test('the fields say the part, the choice and the count of the maps shown, not the defaults', async () => {
  fakeFetch([[200, { ...DONE, part: 'test', pick: 'wrong', count: 5, names: [] }]], []);
  const gx = mod.openGradcam({ projectId: 1, model: { number: 2 }, sizes: { val: 16, test: 8 } });
  await settle();
  assert.deepEqual([gx.part.value, gx.pick.value, gx.count.value], ['test', 'wrong', '5']);
  assert.ok(gx.namesField.hidden);
  gx.dlg.close();
  fakeFetch([[200, { ...DONE, model: 3, part: 'test', pick: 'names', count: 2, names: ['a.jpg'] }]], []);
  const other = mod.openGradcam({ projectId: 1, model: { number: 2 } });
  await settle();
  assert.deepEqual([other.part.value, other.pick.value, other.count.value], ['val', 'first', '8'], 'the maps of another model leave the defaults');
  other.dlg.close();
});

test('maps of another model are not shown; a running job of another model is named', async () => {
  const calls = [];
  fakeFetch([[200, { ...DONE, model: 5 }]], calls);
  const gx = mod.openGradcam({ projectId: 1, model: { number: 2 } });
  await settle();
  assert.equal(gx.grid.children.length, 0);
  gx.state = { status: 'running', model: 5, done: 1, total: 4 };
  mod.draw(gx);
  assert.match(gx.status.textContent, /from model m5/);
  assert.ok(gx.actions.querySelector('[data-act="cancel"]'));
  assert.equal(gx.actions.querySelector('[data-act="start"]'), null);
  gx.dlg.close();
});

test('start posts the part, the choice and the count; a count over the limit is refused here', async () => {
  const calls = [];
  fakeFetch([[200, {}], [200, { status: 'queued', model: 2 }], [200, { status: 'queued', model: 2 }]], calls);
  const gx = mod.openGradcam({ projectId: 1, model: { number: 2 } });
  await settle();
  assert.equal(gx.dlg.querySelector('label[for="gc-count"]').textContent, 'Images (up to 24)');
  gx.part.value = 'test';
  gx.count.value = '30';
  gx.actions.querySelector('[data-act="start"]').click();
  await settle();
  assert.equal(calls.filter((c) => c.method === 'POST').length, 0, 'nothing is sent with 30 images');
  assert.equal(gx.status.textContent, 'Choose 1 to 24 images.');
  gx.pick.value = 'names';
  gx.pick.dispatchEvent(new window.Event('change'));
  assert.equal(gx.namesField.hidden, false);
  gx.count.value = '5';
  gx.names.value = 'a.jpg\nb.jpg';
  gx.actions.querySelector('[data-act="start"]').click();
  await settle();
  const post = calls.find((c) => c.method === 'POST');
  assert.equal(post.url, '/api/projects/1/gradcam');
  assert.deepEqual(JSON.parse(post.body), { model: 2, part: 'test', pick: 'names', count: 5, names: ['a.jpg', 'b.jpg'] });
  assert.equal(gx.status.textContent, en['queue.waiting']);
  gx.dlg.close();
  fakeFetch([[200, {}], [409, { detail: 'x', code: 'gradcam_running', params: {} }]], calls);
  const refused = mod.openGradcam({ projectId: 1, model: { number: 2 } });
  await settle();
  await mod.start(refused);
  assert.ok(refused.status.textContent.length > 0);
  assert.ok(refused.status.classList.contains('warn'));
  refused.dlg.close();
});

test('the maps open in the grid, one image or all of them; a failed read is shown', async () => {
  const calls = [];
  fakeFetch([[200, DONE]], calls);
  const shown = [];
  const gx = mod.openGradcam({ projectId: 1, model: { number: 2 }, showImages: (ids) => shown.push(ids) });
  await settle();
  gx.actions.querySelector('[data-act="gc-grid"]').click();
  assert.deepEqual(shown, [[7, 8, 9]]);
  assert.equal(document.querySelector('[data-testid="gc-dialog"]'), null, 'the dialog closes');
  fakeFetch([[500, { detail: 'down', code: 'x', params: {} }]], calls);
  const failed = mod.openGradcam({ projectId: 1, model: { number: 2 } });
  await settle();
  assert.ok(failed.status.classList.contains('warn'));
  failed.dlg.close();
});

test('cancel cancels the job by its id and reads the state again', async () => {
  const calls = [];
  fakeFetch([[200, { status: 'running', model: 2, job: 'j2' }], [200, { id: 'j2', status: 'cancelled' }], [200, { status: 'cancelled', model: 2 }]], calls);
  const gx = mod.openGradcam({ projectId: 1, model: { number: 2 } });
  await settle();
  gx.actions.querySelector('[data-act="cancel"]').click();
  await settle();
  assert.ok(calls.some((c) => c.method === 'POST' && c.url === '/api/jobs/j2/cancel'));
  assert.equal(gx.status.textContent, en['gc.cancelled']);
  gx.dlg.close();
});

test('#2362: the parts say their images, the limit follows the part, Close says the job goes on, the scale is shown', async () => {
  const calls = [];
  fakeFetch([[200, { status: 'running', model: 2, done: 1, total: 4, job: 'j9' }]], calls);
  const gx = mod.openGradcam({ projectId: 1, model: { number: 2 }, sizes: { val: 4, test: 30 } });
  await settle();
  assert.deepEqual([...gx.part.options].map((o) => o.textContent), ['Validation · 4 images', 'Test · 30 images']);
  assert.equal(gx.countLabel.textContent, 'Images (up to 4)');
  assert.equal(gx.count.value, '4', 'the 8 of the start does not fit 4 images');
  gx.part.value = 'test';
  gx.part.dispatchEvent(new window.Event('change'));
  assert.equal(gx.countLabel.textContent, 'Images (up to 24)');
  assert.equal(mod.countOf('5', mod.limitOf({ val: 4 }, 'val')), null);
  assert.equal(mod.limitOf(null, 'val'), 24);
  assert.equal(gx.actions.querySelector('[data-act="cancel"]').textContent, en['gc.cancel']);
  assert.equal(gx.actions.querySelector('[data-act="close"]').title, en['gc.close_keeps']);
  assert.ok(gx.dlg.querySelector('.gc-legend .gc-scale'));
  assert.equal(gx.dlg.classList.contains('wide'), false, 'as wide as Evaluate');
  gx.dlg.close();
});

test('#2362: each map has a square frame of its own before it loads, a lone one as big as a pair', () => {
  const fig = mod.figure(1, { id: 'a', name: 'a.jpg', predicted: 'cat', score: 0.9, truth: 'cat', files: { predicted: 'a_predicted.jpg' } }, 's');
  const img = fig.querySelector('img');
  assert.equal(img.getAttribute('width'), '256');
  assert.equal(img.getAttribute('height'), '256');
});

test('#2362: rowState tells the job on the row of its model, nothing for another model or no maps', () => {
  assert.equal(mod.rowState(null, 2), null);
  assert.equal(mod.rowState({ status: 'running', model: 3, done: 1, total: 4 }, 2), null);
  assert.deepEqual(mod.rowState({ status: 'queued', model: 2 }, 2), { kind: 'running', text: 'Maps queued' });
  assert.deepEqual(mod.rowState({ status: 'running', model: 2, done: 3, total: 8 }, 2), { kind: 'running', text: 'Maps 3/8' });
  assert.equal(mod.rowState({ status: 'failed', model: 2 }, 2).kind, 'failed');
  assert.equal(mod.rowState({ status: 'done', model: 2, images: [{}] }, 2).text, 'Maps ready');
  assert.equal(mod.rowState({ status: 'done', model: 2, images: [] }, 2), null, 'no image: nothing to open');
  assert.equal(mod.rowState({ status: 'cancelled', model: 2 }, 2), null);
});

test('#2362: the dialog tells the panel each state it reads, so the row says it after the dialog closes', async () => {
  const calls = [];
  const seen = [];
  fakeFetch([[200, { status: 'running', model: 2, job: 'j2', done: 1, total: 4 }]], calls);
  const gx = mod.openGradcam({ projectId: 1, model: { number: 2 }, onChange: (s) => seen.push(s.status) });
  await settle();
  gx.dlg.close();
  assert.deepEqual(seen, ['running']);
});
