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

const { changesLine, chooseFamily, drawModel, setMode } = await import(JS + 'cv/training/new_run_model.js');

test('drawModel: shows the metrics and the way to start of the model chosen', async () => {
  const state = await builtState();
  drawModel(state);
  assert.deepEqual([...state.metricSel.options].map((o) => o.value), ['map']);
  assert.equal(state.st.metric, 'map');
  assert.equal(state.shownModel.id, 'frcnn');
});

test('setMode: a grid shows the comparison of models; one run hides it', async () => {
  const state = await builtState();
  drawModel(state);
  setMode(state, 'grid');
  assert.equal(state.compareBox.hidden, false);
  assert.equal(state.searchBox.hidden, true);
  setMode(state, 'random');
  assert.equal(state.searchBox.hidden, false);
  setMode(state, 'single');
  assert.equal(state.compareBox.hidden, true);
});

test('chooseFamily: another family takes its own default model', async () => {
  const state = await builtState();
  drawModel(state);
  chooseFamily(state, 'ultralytics');
  assert.equal(state.st.family, 'ultralytics');
  assert.equal(state.st.model, 'yolo');
});

test('the line of changes names two of them and counts the rest, so the form does not start to scroll (#2579)', () => {
  setMessages({ 'tr.chg_title': 'On switching to {model}:', 'tr.params_more': '+{n}' }, 'en');
  assert.equal(changesLine('M', []), '');
  assert.equal(changesLine('M', ['a', 'b']), 'On switching to M: a · b');
  assert.equal(changesLine('M', ['a', 'b', 'c']), 'On switching to M: a · b · +1');
  assert.equal(changesLine('M', ['a', 'b', 'c', 'd', 'e']), 'On switching to M: a · b · +3');
});
