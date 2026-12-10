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
const { openRunDetail } = await import('../../../../src/activelabel/web/static/js/cv/training/run_detail.js');
const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
setMessages(en, 'en');

const RUN = {
  number: 7, status: 'done', model: 'frcnn', start: 'transfer', dataset: 1, started: '2026-01-01T00:00:00Z', finished: '2026-01-01T00:02:00Z',
  config: { model: 'frcnn', mode: 'single', start: 'transfer', metric: 'map', params: { epochs: 10 } }, results: null, metrics: [], tags: [], name: '', note: '',
};

/** Opens the detail of a run with the API answering `run`; returns what the step was asked to do and the dialog. */
async function open(run, over = {}) {
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(run) });
  const calls = [];
  const env = {
    ctx: { weightless: new Set() }, projectId: 3, modelOf: () => null, load: (...a) => calls.push(['load', ...a]), configError: () => null,
    warningsBlock: () => null, alertsBlock: () => null, runError: () => '', repeatButton: () => null, replicasButton: () => null, saveModel: () => {},
    badge: () => document.createElement('span'), keepFocus: (box, redraw) => redraw(), ...over,
  };
  try {
    openRunDetail(env, 7);
    await new Promise((resolve) => setTimeout(resolve, 40));
  } finally {
    globalThis.fetch = real;
  }
  return { calls, dialog: document.querySelector('dialog') };
}

test('openRunDetail: shows the title, the configuration with its YAML, and a Close button that reloads the list', async () => {
  const { calls, dialog } = await open(RUN);
  assert.equal(dialog.querySelector('h2').textContent, en['tr.detail_title'].replace('{n}', '7'));
  assert.ok(dialog.querySelector('#trd-config'));
  assert.match(dialog.querySelector('.tr-pre').textContent, /epochs: 10/);
  assert.equal(dialog.querySelector('.tr-chips li').textContent.includes('10'), true);
  dialog.querySelector('[data-act="close"]').click();
  assert.equal(document.querySelector('dialog'), null);
  assert.deepEqual(calls, [['load', true]]);
});

test('openRunDetail: a run with results shows them with its curves; a damaged one shows the config error block', async () => {
  const withResults = { ...RUN, results: { val: { images: 5, accuracy: 0.9 }, metric: 'accuracy' }, metrics: [{ epoch: 1, train_loss: 1, val_loss: 1.2 }, { epoch: 2, train_loss: 0.8, val_loss: 1 }] };
  const { dialog } = await open(withResults);
  assert.ok(dialog.querySelector('#trd-results'));
  assert.ok(dialog.querySelector('#trd-curves'));
  assert.ok(dialog.querySelector('#trd-metrics-csv').getAttribute('href').includes('/runs/7/metrics.csv'));
  dialog.close();
  const broken = await open({ ...RUN, config_error: 'bad file', config: undefined }, { configError: () => document.createElement('p') });
  assert.ok(broken.dialog.querySelector('#trd-config'));
  broken.dialog.close();
});

test('openRunDetail: a run over the folds says the mean is optimistic, and that its test value is the one to trust (#980)', async () => {
  const kids = [0, 1].map((fold) => ({ id: `c${fold}`, combo: 0, fold, status: 'done', values: { lr: 0.001 }, best: { value: 0.8 + fold / 10 } }));
  const folds = { ...RUN, config: { ...RUN.config, mode: 'single' }, children: kids, results: { metric: 'map', val: { map: 0.85 } } };
  const { dialog } = await open(folds);
  assert.equal(dialog.querySelector('[data-testid="tr-folds-note"]').textContent.trim(), en['tr.folds_optimistic']);
  dialog.close();
  const withTest = await open({ ...folds, results: { ...folds.results, test: { map: 0.7 } } });
  assert.equal(withTest.dialog.querySelector('[data-testid="tr-folds-note"]').textContent.trim(), `${en['tr.folds_optimistic']} ${en['tr.folds_test_plain']}`);
  withTest.dialog.close();
  const last = await open({ ...folds, results: { ...folds.results, fold_epoch: 'last' } });
  assert.equal(last.dialog.querySelector('[data-testid="tr-folds-note"]').textContent.trim(), en['tr.folds_last']);
  last.dialog.close();
  const single = await open({ ...folds, children: [kids[0]] });
  assert.equal(single.dialog.querySelector('[data-testid="tr-folds-note"]'), null);
  single.dialog.close();
});
