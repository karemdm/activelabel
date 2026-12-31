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
setMessages(JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8')), 'en');
const JS = '../../../../src/activelabel/web/static/js/';

const EPOCHS = { name: 'epochs', kind: 'int', default: 10, min: 1, max: 500, help: 'Epochs' };
const model = (id, family) => ({ id, family, label: id, task_kind: 'detection', supports_pretrained: true, metrics: ['map'], default_metric: 'map', params: [EPOCHS], packages: [] });
const catalog = { models: [model('frcnn', 'torchvision'), model('yolo', 'ultralytics')], common: [], metrics: {} };
const ANSWERS = {
  '/api/training/augmentations': { kinds: {} },
  '/api/projects/5/datasets': { versions: [{ version: 2, created: '2026-01-02T00:00:00', options: {} }, { version: 1, created: '2026-01-01T00:00:00', options: {} }] },
  '/api/training/environment': { devices: ['auto', 'cpu'] },
  '/api/training/licences': { licences: [{ id: 'ultralytics', name: 'AGPL-3.0', package: 'ultralytics', url: 'https://example.org/agpl', accepted: false }] },
};
const env = { ensureCatalog: async () => catalog, ctx: { project: { id: 5, task: 'detection', classes: ['a'] } }, catalog, projectId: 5, load: async () => {}, node: document.body };

/** Runs `fn` with the API answering from `answers` by path. */
async function withApi(fn, answers = ANSWERS) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const body = answers[url.split('?')[0]];
    return { ok: body !== undefined, status: body !== undefined ? 200 : 404, text: async () => JSON.stringify(body ?? {}) };
  };
  try { return await fn(); } finally { globalThis.fetch = real; }
}

/** A state with its form built, as `openNewRun` leaves it before the view is shown. */
async function builtState(preset = null) {
  const { createState } = await import(JS + 'cv/training/new_run_state.js');
  const { buildForm } = await import(JS + 'cv/training/new_run_form.js');
  const state = await withApi(() => createState({ env, trigger: document.body, version: null, preset, onChange: () => {} }));
  await withApi(async () => { buildForm(state); await settle(); });
  return state;
}

const { drawFolds, drawStale } = await import(JS + 'cv/training/new_run_form.js');

test('buildForm: the view holds the dataset, family, mode, metric and device fields, and the button that starts the run (#4098)', async () => {
  const state = await builtState();
  const dlg = state.view;
  for (const id of ['tr-dataset', 'tr-family-torchvision', 'tr-metric', 'tr-device']) assert.ok(dlg.querySelector(`#${id}`), id);
  assert.equal(dlg.querySelectorAll('input[name="tr-mode"]').length, 4);
  assert.equal(dlg.querySelector('#tr-dataset').value, '2');
  assert.equal(dlg.querySelector('.tr-side #tr-start'), state.create, 'the button closes the column "This run"');
  assert.equal(dlg.querySelector('dialog'), null, 'no dialog: a view of the page');
});

test('drawFolds: a version without folds hides the field of the fold; one with folds lists them', async () => {
  const state = await builtState();
  drawFolds(state);
  assert.equal(state.foldField.hidden, true);
  state.versions[0].options = { kfold: 3 };
  state.versions[0].folds = 3;
  drawFolds(state);
  assert.ok(state.foldSel.options.length >= 1);
});

test('drawStale: no note while the labels did not change after the version', async () => {
  const state = await builtState();
  drawStale(state);
  assert.equal(state.staleNote.hidden, true);
});

test('drawStale: a version whose images changed gets a warning that does not disable the start button', async () => {
  const state = await builtState();
  state.versions[0].stale = { changed_images: 2 };
  state.datasetSel.value = String(state.versions[0].version);
  state.st.dataset = state.versions[0].version;
  drawStale(state);
  assert.equal(state.staleNote.hidden, false);
  assert.match(state.staleNote.textContent, /2 images changed after v/);
  assert.notEqual(state.create.disabled, true);
});

test('the new run asks for the family first, then the architecture, then the size; only families with a model for the type are listed (#537, #601, #632)', async () => {
  const saved = catalog.models;
  catalog.models = [model('frcnn', 'torchvision'), model('vit', 'timm')];   // no model of Ultralytics for this type
  try {
    const state = await builtState();
    const family = state.familyBox;
    const before = (a, b) => Boolean(a.compareDocumentPosition(b) & window.Node.DOCUMENT_POSITION_FOLLOWING);
    assert.ok(before(family, state.picker.archField), 'the family comes before the architecture');
    assert.ok(before(state.picker.archField, state.picker.variantField), 'the architecture comes before the size');
    assert.deepEqual([...state.familyBox.querySelectorAll('input')].map((o) => o.value), ['torchvision', 'timm']);
    assert.deepEqual([...state.view.querySelectorAll('.tr-step-heading')].map((h) => h.textContent), ['1Family', '2Size', '3Training options'], 'the model in three numbered steps (#4098)');
  } finally { catalog.models = saved; }
});

test('#4104: the device is the first field of "More options", "Automatic" and closed; a repeated run on cuda:0 opens it', async () => {
  const state = await builtState();
  const field = state.view.querySelector('#tr-device').closest('.field');
  assert.equal(field.parentElement, state.moreBox, 'in "More options"');
  assert.equal(state.deviceSel.value, 'auto');
  assert.equal(state.moreBox.open, false);
  assert.equal(state.moreBox.hidden, false);
  const { openMoreForDevice } = await import(JS + 'cv/training/new_run_form.js');
  state.deviceSel.append(Object.assign(document.createElement('option'), { value: 'cuda:0' }));
  state.deviceSel.value = 'cuda:0';
  openMoreForDevice(state);
  assert.equal(state.moreBox.open, true);
});
