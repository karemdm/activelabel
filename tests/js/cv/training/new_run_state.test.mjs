import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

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


const { createState } = await import(JS + 'cv/training/new_run_state.js');

test('createState: the newest dataset version and the first model that can be chosen are proposed', async () => {
  const state = await withApi(() => createState({ env, trigger: document.body, version: null, preset: null, onChange: () => {} }));
  assert.deepEqual(state.versions.map((v) => v.version), [2, 1]);
  assert.equal(state.st.dataset, 2);
  assert.equal(state.st.family, 'torchvision');   // the Ultralytics license is not accepted
  assert.equal(state.st.model, 'frcnn');
  assert.equal(state.blocked('ultralytics'), true);
  assert.equal(state.blocked('torchvision'), false);
  assert.deepEqual(state.FAMILIES, ['torchvision', 'ultralytics']);
  assert.equal(state.kind, null);
});

test('createState: a version asked for is the one proposed, and the model of a repeated run is kept', async () => {
  const preset = { model: 'frcnn', mode: 'grid', start: 'scratch', metric: 'map' };
  const state = await withApi(() => createState({ env, trigger: document.body, version: 1, preset, onChange: () => {} }));
  assert.equal(state.st.dataset, 1);
  assert.equal(state.st.mode, 'grid');
  assert.equal(state.st.start, 'scratch');
  assert.equal(state.touched, true);
});

test('createState: without dataset versions there is nothing to train: no state', async () => {
  const state = await withApi(() => createState({ env, trigger: document.body, version: null, preset: null, onChange: () => {} }),
    { ...ANSWERS, '/api/projects/5/datasets': { versions: [] } });
  assert.equal(state, null);
});

test('#4098: the address of the new run names its model: family, network and size, with the defaults for what is missing', async () => {
  const { modelOfChoice } = await import(JS + 'cv/training/new_run_state.js');
  const sized = (arch, variant) => ({ ...model(`${arch}${variant}`, 'timm'), arch, variant });
  const models = [sized('ResNet', '18'), sized('ResNet', '50'), sized('ConvNeXt', 't'), model('yolo', 'ultralytics')];
  const open = () => false;
  assert.equal(modelOfChoice(models, { family: 'timm', network: 'ResNet', size: '50' }, {}, open).id, 'ResNet50');
  assert.equal(modelOfChoice(models, { family: 'timm', network: 'ConvNeXt' }, {}, open).id, 'ConvNeXtt');
  assert.equal(modelOfChoice(models, { family: 'timm', network: 'Gone', size: '50' }, { timm: 'ResNet' }, open).id, 'ResNet50', 'an unknown network: the family default');
  assert.equal(modelOfChoice(models, { family: 'nope' }, {}, open), null);
  assert.equal(modelOfChoice(models, {}, {}, open), null);
  assert.equal(modelOfChoice(models, { family: 'ultralytics' }, {}, (f) => f === 'ultralytics'), null, 'a family waiting for its license is not opened by the address');
});
