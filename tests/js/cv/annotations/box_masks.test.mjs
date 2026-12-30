import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { until, wait } from '../../helpers/wait.mjs';
import { CAPABILITIES } from '../../helpers/capabilities.mjs';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close(value) { this.returnValue = value || ''; this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { boxMasksBlock, modelOptionText, statusText } = await import('../../../../src/activelabel/web/static/js/cv/annotations/box_masks.js');

setMessages({
  'bm.title': 'Masks from boxes',
  'bm.start': 'Make masks',
  'bm.none': 'No box',
  'bm.model_option': '{label} ({licence}, ~{size} MB)',
  'bm.task_boxes_one': '{n} box',
  'bm.task_boxes_other': '{n} boxes',
  'bm.running_one': 'Masks: {done} of {n}', 'bm.running_other': 'Masks: {done} of {n}',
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
  'queue.waiting': 'Waiting', 'queue.position': 'Waiting · #{n}',
  'md.installing': 'Installing {pkg}',
  'tr.packages_note': 'Needs: {list}.',
  'queue.cancel': 'Stop',
  'bm.video_hint': 'Video: key frames.',
  'bm.first_frame': 'First frame',
  'bm.frames': 'Frames (limit)',
  'bm.running_video': 'Masks: {done} of {total} frames',
  'bm.done_video_one': '{n} mask in {images} frames.',
  'bm.done_video_other': '{n} masks in {images} frames.',
  'bm.kept_one': '{n} kept.',
  'bm.kept_other': '{n} kept.',
}, 'en');

const MODELS = [
  { key: 'sam2.1-small', label: 'SAM 2.1 small', licence: 'Apache-2.0', size_mb: 185 },
  { key: 'sam2.1-base', label: 'SAM 2.1 base+', licence: 'Apache-2.0', size_mb: 325 },
];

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
  assert.equal(statusText({ status: 'running', phase: 'masks', done: 2, total: 5, video: true }), 'Masks: 2 of 5 frames');
  assert.equal(statusText({ status: 'done', video: true, result: { objects: 4, images: 3, kept: 2 } }), '4 masks in 3 frames. 2 kept.');
  assert.equal(modelOptionText(MODELS[0]), 'SAM 2.1 small (Apache-2.0, ~185 MB)');
});

test('only an instance segmentation project shows the block and asks the server (#986)', async () => {
  const asked = await withApi(() => ({}), async () => {
    for (const project of [{ task: 'detection', capabilities: CAPABILITIES.detection }, { task: 'segmentation', capabilities: CAPABILITIES.segmentation, segmentation_mode: 'semantic' }]) {
      const block = boxMasksBlock({ projectId: 3, ctx: { project } }, { changed: () => {} });
      await block.load();
      assert.equal(block.node.hidden, true);
    }
  });
  assert.deepEqual(asked, []);
});

test('opened by its address, the block waits for the project instead of hiding for good (#1809)', async () => {
  const overview = { models: MODELS, default_model: 'sam2.1-small', install_needed: false, missing: [], tasks: [{ id: 1, name: 'T1', images: 2, boxes: 3 }], job: {} };
  Object.defineProperty(document, 'hidden', { value: false, configurable: true });   // the loop waits while the tab is hidden
  const asked = await withApi(() => overview, async () => {
    const page = { projectId: 3, ctx: { project: null } };
    const block = boxMasksBlock(page, { changed: () => {} });
    document.body.append(block.node);
    await block.load();
    assert.equal(block.node.hidden, true);   // nothing is asked while the project is unknown
    page.ctx.project = { task: 'segmentation', capabilities: CAPABILITIES.segmentation };
    await until(() => block.node.hidden === false, { message: 'the block shows once the project is known' });
    assert.equal(block.node.hidden, false);
    block.node.remove();
  });
  assert.equal(asked.length, 1);
});

test('the button is outlined, confirms the download and queues the chosen task and model', async () => {
  const overview = { models: MODELS, default_model: 'sam2.1-small', install_needed: true, missing: ['transformers'],
    tasks: [{ id: 1, name: 'T1', images: 0, boxes: 0 }, { id: 2, name: 'T2', images: 2, boxes: 3 }], job: {} };
  const asked = await withApi((url, init) => (init.method === 'POST' ? { status: 'queued' } : overview), async () => {
    const block = boxMasksBlock({ projectId: 3, ctx: { project: { task: 'segmentation', capabilities: CAPABILITIES.segmentation } } }, { changed: () => {} });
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
  let job = { status: 'running', phase: 'masks', done: 1, total: 4, job: 'j4' };
  const asked = await withApi((url, init) => {
    if (init.method === 'POST') { job = { status: 'cancelled' }; return job; }
    return { models: MODELS, default_model: 'sam2.1-small', tasks: [{ id: 1, name: 'T1', images: 1, boxes: 1 }], job };
  }, async () => {
    const block = boxMasksBlock({ projectId: 4, ctx: { project: { task: 'segmentation', capabilities: CAPABILITIES.segmentation } } }, { changed: () => {} });
    await block.load();
    assert.equal(block.node.querySelector('#bm-start').disabled, true);
    assert.match(block.node.textContent, /Masks: 1 of 4/);
    [...block.node.querySelectorAll('button')].find((b) => b.textContent === 'Stop').click();
    await wait();
    assert.match(block.node.textContent, /Stopped/);
  });
  assert.ok(asked.some((r) => r.method === 'POST' && r.url === '/api/jobs/j4/cancel'));
  await withApi(() => ({ models: MODELS, tasks: [{ id: 1, name: 'T1', images: 0, boxes: 0 }], job: {} }), async () => {
    const block = boxMasksBlock({ projectId: 5, ctx: { project: { task: 'segmentation', capabilities: CAPABILITIES.segmentation } } }, { changed: () => {} });
    await block.load();
    assert.equal(block.node.querySelector('#bm-start').disabled, true);
    assert.equal(block.node.querySelector('#bm-start').getAttribute('aria-describedby'), 'bm-none');
  });
});

test('a video task shows its range and queues the propagation of the chosen frames', async () => {
  const overview = { models: MODELS, default_model: 'sam2.1-small', install_needed: false, video_frames: 300, max_frames: 20000,
    tasks: [{ id: 1, name: 'T1', images: 1, boxes: 2 }, { id: 2, name: 'V', images: 2, boxes: 2, video: true, frames: 50 }], job: {} };
  const asked = await withApi((url, init) => (init.method === 'POST' ? { status: 'queued', video: true } : overview), async () => {
    const block = boxMasksBlock({ projectId: 3, ctx: { project: { task: 'segmentation', capabilities: CAPABILITIES.segmentation } } }, { changed: () => {} });
    document.body.append(block.node);
    await block.load();
    assert.equal(block.node.querySelector('#bm-first'), null);   // an image task has no range
    const taskSel = block.node.querySelector('#bm-task');
    taskSel.value = '2';
    taskSel.dispatchEvent(new window.Event('change'));
    const first = block.node.querySelector('#bm-first');
    const frames = block.node.querySelector('#bm-frames');
    assert.equal(frames.value, '300');
    assert.equal(first.max, '50');
    assert.match(block.node.textContent, /Video: key frames\./);
    first.value = '80';   // past the last frame: kept inside the task
    first.dispatchEvent(new window.Event('change'));
    assert.equal(first.value, '50');
    first.value = '10';
    first.dispatchEvent(new window.Event('change'));
    frames.value = '25';
    frames.dispatchEvent(new window.Event('change'));
    block.node.querySelector('#bm-start').click();
    await wait();
    document.querySelector('dialog').close('ok');
    await wait();
    block.node.remove();
  });
  const post = asked.find((r) => r.method === 'POST');
  assert.deepEqual(post.body, { task: 2, model: 'sam2.1-small', video: true, first: 10, frames: 25 });
});
