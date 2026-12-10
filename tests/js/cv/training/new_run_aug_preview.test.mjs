import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const mod = await import('../../../../src/activelabel/web/static/js/cv/training/new_run_aug_preview.js');
const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
setMessages(en, 'en');

const MODELS = [{ id: 'keypointrcnn_resnet50_fpn', family: 'torchvision' }, { id: 'yolo11n-pose', family: 'ultralytics' }];
const dialog = (st = {}) => {
  const fm = { st: { dataset: 1, model: MODELS[0].id, vals: {}, sel: {}, env: { exists: true }, ...st }, env: { projectId: 3 } };
  fm.modelNow = () => MODELS.find((m) => m.id === fm.st.model);
  fm.augLevels = () => fm.st.sel.augmentation || ['standard'];
  return fm;
};
const ENTRIES = [{ name: 'hflip', params: { p: 0.5 } }];
const ANSWER = { image: 'img1', pictures: ['data:image/jpeg;base64,AA', 'data:image/jpeg;base64,BB'], objects: [2, 1], skipped: ['mixup'] };

/** Replace fetch: answer each call with the next response and record the requests. */
const fakeFetch = (answers, calls) => {
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: init && init.body ? JSON.parse(init.body) : null });
    const [status, data] = answers.shift();
    return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
  };
};

test('previewBody: a preset sends its level; custom sends the list; the size and resize of a classifier go along', () => {
  assert.deepEqual(mod.previewBody(dialog(), ENTRIES, 2, null), { dataset: 1, model: MODELS[0].id, augmentation: 'standard', seed: 2 });
  const custom = dialog({ sel: { augmentation: ['custom'], resize: ['letterbox'] }, vals: { image_size: '224' } });
  assert.deepEqual(mod.previewBody(custom, ENTRIES, 0, 'img1'), {
    dataset: 1, model: MODELS[0].id, augmentation: 'custom', seed: 0, augmentations: ENTRIES, image: 'img1', image_size: 224, resize: 'letterbox',
  });
});

test('captionText: the original first, then the variants with the objects left in each', () => {
  assert.equal(mod.captionText(0, null), en['tr.augp_original']);
  assert.equal(mod.captionText(2, 1), `${en['tr.augp_variant'].replace('{n}', '2')} · 1 object`);
});

test('a model that augments with its own library has no preview; without a model nothing is offered', () => {
  const box = mod.drawPreview(dialog({ model: MODELS[1].id }), () => ENTRIES);
  assert.equal(box.querySelector('[data-testid="tr-augp-draw"]'), null);
  assert.match(box.textContent, /own code/);
  assert.match(mod.drawPreview(dialog({ model: 'gone' }), () => ENTRIES).textContent, /Choose a dataset version/);
});

test('without the training environment the button says so and cannot be pressed', () => {
  const box = mod.drawPreview(dialog({ env: { exists: false } }), () => ENTRIES);
  const button = box.querySelector('[data-testid="tr-augp-draw"]');
  assert.equal(button.textContent, en['tr.augp_env_missing']);
  assert.equal(button.disabled, true);
});

test('drawing asks the server, shows the strip, and a redraw keeps the image with another seed', async () => {
  const calls = [];
  fakeFetch([[200, ANSWER], [200, { ...ANSWER, pictures: ['data:image/jpeg;base64,CC'] }]], calls);
  const fm = dialog();
  const box = mod.drawPreview(fm, () => ENTRIES);
  assert.equal(box.querySelector('[data-testid="tr-augp-draw"]').textContent, en['tr.augp_draw']);
  await mod.loadPreview(fm, () => ENTRIES, true);
  assert.equal(calls[0].url.endsWith('/api/projects/3/training/augmentation-preview'), true);
  assert.equal(calls[0].body.seed, 0);
  assert.equal(calls[0].body.image, undefined);
  assert.equal(box.querySelectorAll('.tr-aug-shot img').length, 2);
  assert.match(box.textContent, /Not shown.*MixUp|Not shown.*mixup/i);
  assert.equal(box.querySelector('[data-testid="tr-augp-draw"]').textContent, en['tr.augp_redraw']);
  await mod.loadPreview(fm, () => ENTRIES, true);
  assert.deepEqual([calls[1].body.seed, calls[1].body.image], [1, 'img1']);
  assert.equal(box.querySelectorAll('.tr-aug-shot').length, 1);
});

test('another dataset version or model clears the pictures', async () => {
  const calls = [];
  fakeFetch([[200, ANSWER]], calls);
  const fm = dialog();
  await mod.loadPreview(fm, () => ENTRIES, false);
  fm.st.dataset = 2;
  const box = mod.drawPreview(fm, () => ENTRIES);
  assert.equal(box.querySelectorAll('.tr-aug-shot').length, 0);
  assert.equal(fm.preview.image, null);
});

test('a missing environment found by the server turns the button; another error is shown', async () => {
  const calls = [];
  fakeFetch([[409, { code: 'augment_preview_env_missing', detail: 'x', params: { missing: ['torch'] } }], [400, { code: 'augment_preview_failed', detail: 'x', params: { reason: 'boom' } }]], calls);
  const fm = dialog();
  await mod.loadPreview(fm, () => ENTRIES, false);
  assert.equal(fm.st.env.exists, false);
  assert.equal(fm.preview.box.querySelector('[data-testid="tr-augp-draw"]').textContent, en['tr.augp_env_missing']);
  fm.st.env.exists = true;
  await mod.loadPreview(fm, () => ENTRIES, false);
  assert.match(fm.preview.box.querySelector('.hint.warn').textContent, /boom/);
});
