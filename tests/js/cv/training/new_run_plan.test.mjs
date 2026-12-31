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

const { changedLine, requestBody, reviewNotes } = await import(JS + 'cv/training/new_run_plan.js');
const { drawModel } = await import(JS + 'cv/training/new_run_model.js');

test('requestBody: the dataset, the model, the way to start and the values read', async () => {
  const state = await builtState();
  drawModel(state);
  state.reads = { epochs: [20] };
  const body = requestBody(state);
  assert.equal(body.dataset, 2);
  assert.equal(body.model, 'frcnn');
  assert.equal(body.mode, 'single');
  assert.deepEqual(body.params, { epochs: 20 });
  assert.deepEqual(body.grid, {});
  assert.equal(body.fold, null);
});

test('requestBody: a grid puts the settings with several values in `grid`', async () => {
  const state = await builtState();
  drawModel(state);
  state.st.mode = 'grid';
  state.reads = { epochs: [10, 20] };
  const body = requestBody(state);
  assert.deepEqual(body.grid, { epochs: [10, 20] });
  assert.deepEqual(body.params, {});
});

test('changedLine: names only the settings that differ from their defaults', async () => {
  const state = await builtState();
  drawModel(state);
  state.reads = { epochs: [10] };
  assert.equal(changedLine(state), 'default values');
  state.reads = { epochs: [30] };
  assert.match(changedLine(state), /30/);
});

test('#2304: the review repeats the warning of a version whose labels changed since it was made', () => {
  const stale = { version: 2, stale: { changed_images: 2, added: 1 } };
  const state = /** @type {any} */ ({ st: { dataset: 2 }, versionOf: () => stale });
  const [note] = reviewNotes(state);
  assert.match(note, /\bv2\b/);
  assert.match(note, /\b3\b/);
  assert.deepEqual(reviewNotes(/** @type {any} */ ({ st: { dataset: 'v1' }, versionOf: () => ({ version: 'v1', stale: {} }) })), []);
  assert.deepEqual(reviewNotes(/** @type {any} */ ({ st: { dataset: '' }, versionOf: () => undefined })), []);
});
