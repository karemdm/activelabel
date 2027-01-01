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
const { closeRunDetails, openNewRun } = await import('../../../../src/activelabel/web/static/js/cv/training/new_run.js');
const { openRunDetail } = await import('../../../../src/activelabel/web/static/js/cv/training/run_detail.js');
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

/** Opens the new run with the API answering from `answers`; returns the paths it asked for, in order. */
async function open(answers = ANSWERS, version = 1, preset = null) {
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(url.split('?')[0]);
    const body = answers[url.split('?')[0]];
    return { ok: body !== undefined, status: body !== undefined ? 200 : 404, text: async () => JSON.stringify(body ?? {}) };
  };
  const env = { ensureCatalog: async () => catalog, ctx: { project: { id: 5, task: 'detection', classes: ['a'] } }, catalog, projectId: 5, load: async () => {}, node: document.body,
    show: (view) => document.body.append(view), close: () => document.querySelector('.tr-new-view')?.remove() };
  try {
    await openNewRun(env, document.body, version, preset);
    await settle();
  } finally {
    globalThis.fetch = real;
  }
  return asked;
}

const pickFamily = (f) => { const r = document.getElementById(`tr-family-${f}`); r.checked = true; r.dispatchEvent(new Event('change')); };

test('openNewRun: reads the licences, the augmentations and the dataset versions, then opens the form', async () => {
  const asked = await open();
  assert.deepEqual(asked.slice(0, 3), ['/api/training/licences', '/api/training/augmentations', '/api/projects/5/datasets']);
  const dialog = document.querySelector('.tr-new-view');
  assert.ok(dialog, 'the view is shown');
  assert.ok(dialog.querySelector('#tr-dataset') && dialog.querySelector('#tr-family-torchvision'));
  assert.equal(dialog.querySelector('#tr-dataset').value, '1');
  dialog.remove();
});

test('openNewRun: the licence button shows only with the family that waits for it, and Start stays off until it is accepted', async () => {
  await open();
  assert.equal(document.getElementById('tr-family-ultralytics').disabled, false, 'the family can be chosen to reach its licence');
  assert.equal(document.querySelector('[data-act="licence-ultralytics"]'), null, 'torchvision chosen: no licence button');
  assert.doesNotMatch(document.getElementById('tr-family-note').textContent, /AGPL|licen/i);
  pickFamily('ultralytics');
  assert.ok([...document.querySelectorAll('input[name="tr-arch"]')].every((i) => i.disabled), 'its cards are off until the licence is accepted (#4098)');
  const button = document.querySelector('[data-act="licence-ultralytics"]');
  assert.ok(button, 'ultralytics chosen: the button is there');
  assert.equal(button.parentElement.querySelectorAll('p').length, 1);
  assert.doesNotMatch(button.parentElement.querySelector('p').textContent, /AGPL/, 'the button offers the licence: the hint does not repeat it');
  assert.equal(document.getElementById('tr-start').disabled, true, 'Start is off');
  pickFamily('torchvision');
  assert.equal(document.querySelector('[data-act="licence-ultralytics"]'), null, 'back to torchvision: the button is gone');
  document.querySelector('.tr-new-view').remove();
});

test('#2521: the sentence about what Ultralytics does by default shows only for its models', async () => {
  const deterministic = { name: 'deterministic', kind: 'bool', default: false, help: 'Deterministic' };
  const withParam = (m) => ({ ...m, params: [EPOCHS, deterministic] });
  const answers = { ...ANSWERS };
  const saved = catalog.models.slice();
  catalog.models = saved.map(withParam);
  try {
    await open(answers);
    const note = () => document.querySelector('.tr-new-view').textContent.includes('On by default in Ultralytics');
    assert.equal(note(), false, 'torchvision chosen: no sentence about Ultralytics');
    pickFamily('ultralytics');
    assert.equal(note(), true, 'ultralytics chosen: the sentence is there');
  } finally {
    catalog.models = saved;
    document.querySelector('.tr-new-view')?.remove();
  }
});

test('openNewRun: without a dataset version it opens no view', async () => {
  document.querySelectorAll('.tr-new-view').forEach((d) => d.remove());
  await open({ ...ANSWERS, '/api/projects/5/datasets': { versions: [] } });
  assert.equal(document.querySelector('.tr-new-view'), null);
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
    document.querySelector('.tr-new-view').remove();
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
  const dialog = document.querySelector('.tr-new-view');
  const select = /** @type {HTMLSelectElement} */ (document.getElementById('tr-dataset'));
  assert.equal(select.value, '', 'no version is chosen on its own');
  assert.equal(select.options[0].textContent, 'Pick a version…');
  assert.match(dialog.querySelector('.tr-repeat-note').textContent, /v1 no longer exists: pick another version\./);
  const start = /** @type {HTMLButtonElement} */ (document.getElementById('tr-start'));
  assert.equal(start.disabled, true);
  assert.match(dialog.querySelector('.tr-blocked').textContent, /Split version/);
  assert.equal(document.getElementById('tr-fold').closest('.field').hidden, true);
  select.value = '2';
  select.dispatchEvent(new window.Event('change'));
  assert.equal(start.disabled, false);
  assert.equal(dialog.querySelector('.tr-blocked').hidden, true);
  dialog.remove();
});

test('a grid on a hold-out version counts one run per combination, on a k-fold version one per fold too (#2093)', async () => {
  const answers = { ...ANSWERS, '/api/projects/5/datasets': { versions: [
    { version: 2, created: '2026-01-02T00:00:00', options: { kfold: 5 } }, { version: 1, created: '2026-01-01T00:00:00', options: {} },
  ] } };
  const count = async (version) => {
    document.querySelectorAll('.tr-new-view').forEach((d) => d.remove());
    await open(answers, version);
    const dialog = document.querySelector('.tr-new-view');
    const grid = /** @type {HTMLInputElement} */ (document.getElementById('tr-mode-grid'));
    grid.checked = true;
    grid.dispatchEvent(new window.Event('change', { bubbles: true }));
    const epochs = /** @type {HTMLInputElement} */ (document.getElementById('tr-p-epochs'));
    epochs.value = '5, 10, 20, 40';
    epochs.dispatchEvent(new window.Event('input', { bubbles: true }));
    const text = dialog.querySelector('[data-testid="tr-count"]').textContent;
    dialog.remove();
    return text;
  };
  assert.equal(await count(1), '4 runs', 'four values of epochs on a hold-out version: 4 runs, not 4 x 0');
  assert.match(await count(2), /^20 runs = 4 .* × 5 folds$/);
});

test('the count of the runs is shown once: in the footer, not also under the field (#3176)', async () => {
  await open(ANSWERS, 1);
  const dialog = document.querySelector('.tr-new-view');
  const grid = /** @type {HTMLInputElement} */ (document.getElementById('tr-mode-grid'));
  grid.checked = true;
  grid.dispatchEvent(new window.Event('change', { bubbles: true }));
  const epochs = /** @type {HTMLInputElement} */ (document.getElementById('tr-p-epochs'));
  epochs.value = '5, 10';
  epochs.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(dialog.querySelector('.tr-count-foot').textContent, '2 runs');
  assert.equal(dialog.querySelector('.tr-count-foot').hidden, false);
  assert.equal(dialog.querySelector('[data-testid="tr-count"]').hidden, true);
  dialog.remove();
});

test('a patience that cannot be reached in the epochs is said at its field and holds Start back, also in a grid (#546)', async () => {
  const PATIENCE = { name: 'patience', kind: 'int', default: 5, min: 0, max: 100, help: 'Patience' };
  const saved = catalog.models;
  catalog.models = [{ ...model('frcnn', 'torchvision'), params: [EPOCHS, PATIENCE] }];
  document.querySelectorAll('.tr-new-view').forEach((d) => d.remove());
  try {
    await open();
    const dialog = document.querySelector('.tr-new-view');
    const start = /** @type {HTMLButtonElement} */ (document.getElementById('tr-start'));
    const type = (id, value) => {
      const field = /** @type {HTMLInputElement} */ (document.getElementById(id));
      field.value = value;
      field.dispatchEvent(new window.Event('input', { bubbles: true }));
    };
    type('tr-p-patience', '5');
    type('tr-p-epochs', '20');
    assert.equal(start.disabled, false, 'a patience below the epochs is fine');
    type('tr-p-epochs', '5');
    assert.equal(document.getElementById('tr-p-patience').getAttribute('aria-invalid'), 'true');
    assert.match(dialog.textContent, /The patience \(5\) can never be reached in a training of 5/);
    assert.equal(start.disabled, true);
    type('tr-p-patience', '2');
    assert.equal(start.disabled, false, 'lowering it clears the problem');
    dialog.remove();
  } finally { catalog.models = saved; }
});

test('#4098: the button starts the run in one click and says what it trains on', async () => {
  const version = { version: 1, created: '2026-01-01T00:00:00', options: {}, classes: ['a', 'b'], sizes: { train: 4, val: 2 }, stats: { train: { objects: { a: 3, b: 2 } } } };
  await open({ ...ANSWERS, '/api/projects/5/datasets': { versions: [version] } });
  const start = /** @type {HTMLButtonElement} */ (document.getElementById('tr-start'));
  assert.equal(start.textContent, 'Train on 5 examples');
  assert.ok(start.closest('.tr-side'), 'it closes the column "This run", as in the CL');
  assert.equal(document.querySelector('[data-testid="tr-review"]').tagName, 'DETAILS', 'the review is folded under the steps, not a step before Start');
  document.querySelector('.tr-new-view').remove();
});

test('#2966: starting a repeated run closes the details of the run it repeats', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ number: 2, status: 'done', config: {} }) });
  try {
    await openRunDetail({ host, ctx: { weightless: new Set() }, projectId: 1, modelOf: () => null, load: () => {}, step: () => {}, repeatItems: () => [], repeatButton: () => null, resumeButton: () => null, configError: () => null, warningsBlock: () => null, alertsBlock: () => null, runError: () => '', badge: () => document.createElement('span'), keepFocus: (box, redraw) => redraw() }, 2);
  } finally { globalThis.fetch = real; }
  assert.ok(host.querySelector('.tr-run-detail'));
  closeRunDetails();
  assert.equal(host.querySelector('.tr-run-detail'), null);
  host.remove();
});
