import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close(value) { this.returnValue = value || ''; this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { boxMasksBlock, modelOptionText, statusText } = await import('../../../src/activelabel/web/static/js/cv/box_masks.js');

setMessages({
  'bm.title': 'Masks from boxes',
  'bm.start': 'Make masks',
  'bm.none': 'No box',
  'bm.model_option': '{label} ({licence}, ~{size} MB)',
  'bm.task_boxes_one': '{n} box',
  'bm.task_boxes_other': '{n} boxes',
  'bm.running': 'Masks: {done} of {total}',
  'bm.preparing': 'Preparing',
  'bm.saving': 'Saving',
  'bm.done_one': '{n} mask in {images} images.',
  'bm.done_other': '{n} masks in {images} images.',
  'bm.left_one': '{n} box left.',
  'bm.left_other': '{n} boxes left.',
  'bm.unreadable_one': '{n} unreadable.',
  'bm.unreadable_other': '{n} unreadable.',
  'bm.failed': 'Failed: {error}',
  'bm.interrupted': 'Interrupted',
  'bm.cancelled': 'Stopped',
  'bm.confirm_title': 'Make masks with {model}?',
  'bm.confirm_text': '{model} weights ~{size} MB.',
  'bm.started': 'Queued.',
  'pre.queued': 'Waiting',
  'md.installing': 'Installing {pkg}',
  'tr.packages_note': 'Needs: {list}.',
  'jobs.stop': 'Stop',
}, 'en');

const MODELS = [
  { key: 'sam2.1-small', label: 'SAM 2.1 small', licence: 'Apache-2.0', size_mb: 185 },
  { key: 'sam2.1-base', label: 'SAM 2.1 base+', licence: 'Apache-2.0', size_mb: 325 },
];
const wait = () => new Promise((resolve) => setTimeout(resolve, 10));

/** Runs fn with the API answering `answer(url, init)`; returns the requests made. */
async function withApi(answer, fn) {
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    asked.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
    return { ok: true, status: 200, text: async () => JSON.stringify(answer(String(url), init)) };
  };
  try { await fn(); } finally { globalThis.fetch = real; }
  return asked;
}

test('the status line says where the job is and what it wrote', () => {
  assert.equal(statusText({}), '');
  assert.equal(statusText({ status: 'queued' }), 'Waiting');
  assert.equal(statusText({ status: 'running', message: 'train_env_install:torch' }), 'Installing torch');
  assert.equal(statusText({ status: 'running', phase: 'masks', done: 2, total: 5 }), 'Masks: 2 of 5');
  assert.equal(statusText({ status: 'running', phase: 'environment' }), 'Preparing');
  assert.equal(statusText({ status: 'failed', error: 'interrupted' }), 'Interrupted');
  assert.equal(statusText({ status: 'failed', error: 'boom' }), 'Failed: boom');
  assert.equal(statusText({ status: 'cancelled' }), 'Stopped');
  assert.equal(statusText({ status: 'done', result: { objects: 3, images: 2, empty: 1, changed: 1, unreadable: 0 } }), '3 masks in 2 images. 2 boxes left.');
  assert.equal(modelOptionText(MODELS[0]), 'SAM 2.1 small (Apache-2.0, ~185 MB)');
});

test('only a segmentation project shows the block and asks the server', async () => {
  const asked = await withApi(() => ({}), async () => {
    const block = boxMasksBlock({ projectId: 3, ctx: { project: { task: 'detection' } } }, { changed: () => {} });
    await block.load();
    assert.equal(block.node.hidden, true);
  });
  assert.deepEqual(asked, []);
});

test('the button is outlined, confirms the download and queues the chosen task and model', async () => {
  const overview = { models: MODELS, default_model: 'sam2.1-small', install_needed: true, missing: ['transformers'],
    tasks: [{ id: 1, name: 'T1', images: 0, boxes: 0 }, { id: 2, name: 'T2', images: 2, boxes: 3 }], job: {} };
  const asked = await withApi((url, init) => (init.method === 'POST' ? { status: 'queued' } : overview), async () => {
    const block = boxMasksBlock({ projectId: 3, ctx: { project: { task: 'segmentation' } } }, { changed: () => {} });
    document.body.append(block.node);
    await block.load();
    const button = block.node.querySelector('#bm-start');
    assert.equal(block.node.hidden, false);
    assert.equal(button.className, 'btn');   // not the tab's primary action
    assert.equal(block.node.querySelector('#bm-task').value, '2');   // the first task with boxes
    assert.match(block.node.querySelector('#bm-task').textContent, /T2 · 3 boxes/);
    const modelSel = block.node.querySelector('#bm-model');
    modelSel.value = 'sam2.1-base';
    modelSel.dispatchEvent(new window.Event('change'));
    button.click();
    await wait();
    const dialog = document.querySelector('dialog');
    assert.match(dialog.textContent, /SAM 2\.1 base\+ weights ~325 MB\. Needs: transformers\./);
    dialog.close('ok');
    await wait();
    block.node.remove();
  });
  const post = asked.find((r) => r.method === 'POST');
  assert.equal(post.url, '/api/projects/3/box-masks');
  assert.deepEqual(post.body, { task: 2, model: 'sam2.1-base' });
});

test('a running job can be stopped and the button waits; without boxes the reason is said', async () => {
  let job = { status: 'running', phase: 'masks', done: 1, total: 4 };
  const asked = await withApi((url, init) => {
    if (init.method === 'POST') { job = { status: 'cancelled' }; return job; }
    return { models: MODELS, default_model: 'sam2.1-small', tasks: [{ id: 1, name: 'T1', images: 1, boxes: 1 }], job };
  }, async () => {
    const block = boxMasksBlock({ projectId: 4, ctx: { project: { task: 'segmentation' } } }, { changed: () => {} });
    await block.load();
    assert.equal(block.node.querySelector('#bm-start').disabled, true);
    assert.match(block.node.textContent, /Masks: 1 of 4/);
    [...block.node.querySelectorAll('button')].find((b) => b.textContent === 'Stop').click();
    await wait();
    assert.match(block.node.textContent, /Stopped/);
  });
  assert.ok(asked.some((r) => r.method === 'POST' && r.url === '/api/projects/4/box-masks/cancel'));
  await withApi(() => ({ models: MODELS, tasks: [{ id: 1, name: 'T1', images: 0, boxes: 0 }], job: {} }), async () => {
    const block = boxMasksBlock({ projectId: 5, ctx: { project: { task: 'segmentation' } } }, { changed: () => {} });
    await block.load();
    assert.equal(block.node.querySelector('#bm-start').disabled, true);
    assert.equal(block.node.querySelector('#bm-start').getAttribute('aria-describedby'), 'bm-none');
  });
});
