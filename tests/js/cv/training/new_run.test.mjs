import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { settle } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { openNewRun } = await import('../../../../src/activelabel/web/static/js/cv/training/new_run.js');
setMessages(JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8')), 'en');

const EPOCHS = { name: 'epochs', kind: 'int', default: 10, min: 1, max: 500, help: 'Epochs' };
const model = (id, family) => ({ id, family, label: id, task_kind: 'detection', supports_pretrained: true, metrics: ['map'], default_metric: 'map', params: [EPOCHS], packages: [] });
const catalog = { models: [model('frcnn', 'torchvision'), model('yolo', 'ultralytics')], common: [], metrics: {} };
const ANSWERS = {
  '/api/training/augmentations': { kinds: {} },
  '/api/projects/5/datasets': { versions: [{ version: 1, created: '2026-01-01T00:00:00', options: {} }] },
  '/api/training/environment': { devices: ['auto', 'cpu'] },
  '/api/training/licences': { licences: [{ id: 'ultralytics', name: 'AGPL-3.0', package: 'ultralytics', url: 'https://example.org/agpl', accepted: false }] },
};

/** Opens the dialog with the API answering from `answers`; returns the paths it asked for, in order. */
async function open(answers = ANSWERS, version = 1, preset = null) {
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(url.split('?')[0]);
    const body = answers[url.split('?')[0]];
    return { ok: body !== undefined, status: body !== undefined ? 200 : 404, text: async () => JSON.stringify(body ?? {}) };
  };
  const env = { ensureCatalog: async () => catalog, ctx: { project: { id: 5, task: 'detection', classes: ['a'] } }, catalog, projectId: 5, load: async () => {}, node: document.body };
  try {
    await openNewRun(env, document.body, version, preset);
    await settle();
  } finally {
    globalThis.fetch = real;
  }
  return asked;
}

test('openNewRun: reads the licences, the augmentations and the dataset versions, then opens the form', async () => {
  const asked = await open();
  assert.deepEqual(asked.slice(0, 3), ['/api/training/licences', '/api/training/augmentations', '/api/projects/5/datasets']);
  const dialog = document.querySelector('dialog[open]');
  assert.ok(dialog, 'the dialog is open');
  assert.ok(dialog.querySelector('#tr-dataset') && dialog.querySelector('#tr-family'));
  assert.equal(dialog.querySelector('#tr-dataset').value, '1');
  dialog.close();
});

test('openNewRun: the family of a licence not yet accepted is listed but cannot be chosen', async () => {
  await open();
  const options = Object.fromEntries([...document.getElementById('tr-family').options].map((o) => [o.value, o]));
  assert.equal(options.torchvision.disabled, false);
  assert.equal(options.ultralytics.disabled, true);
  const note = document.querySelector('[data-act="licence-ultralytics"]').parentElement;
  assert.equal(note.querySelectorAll('p').length, 1);
  assert.doesNotMatch(note.querySelector('p').textContent, /AGPL/, 'the button offers the licence: the hint does not repeat it');
  document.querySelector('dialog[open]').close();
});

test('openNewRun: without a dataset version it opens no dialog', async () => {
  document.querySelectorAll('dialog').forEach((d) => d.remove());
  await open({ ...ANSWERS, '/api/projects/5/datasets': { versions: [] } });
  assert.equal(document.querySelector('dialog'), null);
});

test('openNewRun: a network without batch norm warns when the learning rate goes up to 1e-3 with AdamW (#981)', async () => {
  const LR = { name: 'lr', kind: 'float', default: 0.0001, min: 1e-6, max: 1, help: 'Learning rate' };
  const OPT = { name: 'optimizer', kind: 'choice', default: 'adamw', choices: ['sgd', 'adam', 'adamw'], help: 'Optimizer' };
  const saved = catalog.models;
  catalog.models = [{ ...model('alexnet', 'torchvision'), label: 'AlexNet', no_batch_norm: true, params: [EPOCHS, LR, OPT] }];
  try {
    await open();
    const note = document.getElementById('tr-lr-note');
    assert.equal(note.hidden, true, 'the default learning rate says nothing');
    const lr = document.getElementById('tr-p-lr');
    lr.value = '0.001';
    lr.dispatchEvent(new window.Event('input'));
    assert.equal(note.hidden, false);
    assert.match(note.textContent, /AlexNet: .*single class/);
    const opt = document.getElementById('tr-p-optimizer');
    opt.value = 'sgd';
    opt.dispatchEvent(new window.Event('change'));
    assert.equal(note.hidden, true, 'SGD at the same rate is not concerned');
    document.querySelector('dialog[open]').close();
  } finally {
    catalog.models = saved;
  }
});

test('#1772: repeating a run whose version is gone asks for another version instead of picking one', async () => {
  const answers = { ...ANSWERS, '/api/projects/5/datasets': { versions: [
    { version: 3, created: '2026-01-03T00:00:00', options: { kfold: 5 } }, { version: 2, created: '2026-01-02T00:00:00', options: {} },
  ] } };
  const preset = { number: 4, dataset: 1, model: 'frcnn', start: 'transfer', mode: 'single', metric: 'map', fold: null, params: { epochs: 3 }, grid: {} };
  await open(answers, 1, preset);
  const dialog = document.querySelector('dialog[open]');
  const select = /** @type {HTMLSelectElement} */ (document.getElementById('tr-dataset'));
  assert.equal(select.value, '', 'no version is chosen on its own');
  assert.equal(select.options[0].textContent, 'Pick a version…');
  assert.match(dialog.querySelector('.tr-repeat-note').textContent, /v1 no longer exists: pick another version\./);
  const start = /** @type {HTMLButtonElement} */ ([...dialog.querySelectorAll('button.primary')].at(-1));
  assert.equal(start.disabled, true);
  assert.match(dialog.querySelector('.tr-blocked').textContent, /Split version/);
  assert.equal(document.getElementById('tr-fold').closest('.field').hidden, true);
  select.value = '2';
  select.dispatchEvent(new window.Event('change'));
  assert.equal(start.disabled, false);
  assert.equal(dialog.querySelector('.tr-blocked').hidden, true);
  dialog.close();
});
