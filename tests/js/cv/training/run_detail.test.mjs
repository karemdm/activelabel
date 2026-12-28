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
    warningsBlock: () => null, alertsBlock: () => null, runError: () => '', repeatButton: () => null, replicasButton: () => null, resumeButton: () => null, saveModel: () => {},
    badge: () => document.createElement('span'), keepFocus: (box, redraw) => redraw(), ...over,
  };
  try {
    openRunDetail(env, 7);
    await settle();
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

test('openRunDetail: a K-fold run opens on its folds, validation and test side by side with their mean (#1773)', async () => {
  const pairs = [[0.75, 0.75], [0.75, 0], [0.75, 0.25], [1, 0.75], [0.75, 0.75]];
  const kids = pairs.map((_, fold) => ({ id: `c${fold + 1}`, combo: 1, fold, status: 'done', values: {} }));
  const row = {
    combo: 1, rank: 1, values: {}, children: kids.map((c) => c.id), mean: 0.8, std: 0.1118, test_mean: 0.5, test_std: 0.3536,
    scores: Object.fromEntries(pairs.map(([v], i) => [`c${i + 1}`, v])), test_scores: Object.fromEntries(pairs.map(([, t], i) => [`c${i + 1}`, t])),
  };
  const run = {
    ...RUN, config: { ...RUN.config, metric: 'accuracy' }, children: kids, best_child: 'c4', metrics: [{ epoch: 1, train_loss: 1, val_loss: 1, val_accuracy: 1 }],
    results: { metric: 'accuracy', folds: 5, ranking: [row], best_combo: 1, val: { accuracy: 1 }, test: { accuracy: 0.75 } },
  };
  const { dialog } = await open(run);
  assert.equal(dialog.querySelector('#trd-children').textContent, en['tr.folds_title']);
  const lines = [...dialog.querySelectorAll('.tr-rank tbody tr')].map((tr) => [...tr.children].slice(0, 3).map((c) => c.textContent));
  assert.deepEqual(lines[1], ['Fold 2', '0.750', '0.000']);
  assert.deepEqual(lines[5], [en['tr.folds_mean'], '0.800 ± 0.112', '0.500 ± 0.354']);
  assert.equal(dialog.querySelector('.tr-rank caption'), null);   // the heading names the table once
  assert.equal(dialog.querySelector('#trd-results'), null);   // the summary first, not the best fold
  assert.equal(dialog.querySelector('#trd-curves'), null);
  assert.ok(dialog.querySelector('[data-testid="tr-folds-pick"]'));
  dialog.close();
  /* #1947: 4 of 5 folds failed: the mean of the one that finished, no deviation, and how many folds it counts */
  const failed = kids.map((c) => (c.id === 'c2' ? c : { ...c, status: 'failed', error: 'boom' }));
  const one = { ...row, mean: 0.75, std: null, test_mean: 0, test_std: null, scores: { c2: 0.75 }, test_scores: { c2: 0 } };
  const partial = await open({ ...run, children: failed, best_child: 'c2', results: { ...run.results, ranking: [one] } });
  const rows = [...partial.dialog.querySelectorAll('.tr-rank tbody tr')].map((tr) => [...tr.children].slice(0, 3).map((c) => c.textContent));
  const count = en['tr.folds_done'].replace('{n}', '1').replace('{k}', '5');
  assert.deepEqual(rows[5], [`${en['tr.folds_mean_only']} (${count})`, '0.750', '0.000']);
  partial.dialog.close();
});

test('openRunDetail: has a Log button, and the weights the run downloaded in what it used', async () => {
  const downloads = { files: [{ name: 'torch/hub/resnet18.pth', bytes: 46830571, kept: true }], bytes: 46830571, deleted: true };
  const { dialog } = await open({ ...RUN, setup: { device: 'cpu' }, downloads });
  assert.ok(dialog.querySelector('.tr-detail-actions [data-act="log"]'));
  assert.match(dialog.textContent, /Weights download/);
  assert.match(dialog.textContent, /resnet18\.pth \(46.8 MB\) · kept in the weights cache/);
  dialog.querySelector('[data-act="close"]').click();
});

test('#1987: the language switch draws the run again: chart titles that join words and the numbers take the new language', async () => {
  const run = { ...RUN, config: { ...RUN.config, metric: 'accuracy' }, results: { val: { images: 5, accuracy: 0.9 }, metric: 'accuracy' }, metrics: [{ epoch: 1, train_loss: 1, val_loss: 1.2, val_accuracy: 0.5 }, { epoch: 2, train_loss: 0.8, val_loss: 1, val_accuracy: 0.9 }] };
  const { dialog } = await open(run);
  const scoreTitle = `${en['tr.metric.accuracy']} (${en['tr.val'].toLowerCase()})`;
  assert.ok(dialog.textContent.includes(scoreTitle), 'the chart title is in English');
  const labels = () => [...dialog.querySelectorAll('svg.tr-svg')].map((x) => x.getAttribute('aria-label')).join(' ');   // the last value of each curve
  assert.ok(labels().includes('Accuracy 0.9'));
  const pt = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/pt.json', import.meta.url), 'utf8'));
  setMessages(pt, 'pt-BR');
  document.dispatchEvent(new window.CustomEvent('al-language', { detail: { language: 'pt' } }));
  assert.ok(dialog.textContent.includes(`${pt['tr.metric.accuracy']} (${pt['tr.val'].toLowerCase()})`), 'the chart title is in Portuguese');
  assert.ok(labels().includes(`${pt['tr.metric.accuracy']} 0,9`));
  assert.ok(!dialog.textContent.includes(scoreTitle));
  setMessages(en, 'en');
  dialog.close();
});

test('#3389: a regression run made before the normalized error says its curve is in the unit of the targets', async () => {
  const old = { ...RUN, config: { ...RUN.config, metric: 'rmse' }, results: { val: { images: 5, rmse: 10, rmse_norm: 1.1 }, metric: 'rmse', selection: 'rmse_norm' }, metrics: [{ epoch: 1, train_loss: 1, val_loss: 1.2, val_rmse: 12 }, { epoch: 2, train_loss: 0.8, val_loss: 1, val_rmse: 10 }] };
  const { dialog } = await open(old);
  assert.match(dialog.querySelector('#trd-curve-before-norm').textContent, /in the unit of the targets/);
  dialog.close();
  const fresh = { ...old, metrics: old.metrics.map((x) => ({ ...x, val_rmse_norm: 1 })) };
  const again = await open(fresh);
  assert.equal(again.dialog.querySelector('#trd-curve-before-norm'), null);
  again.dialog.close();
});

test('#529: the setup shows the batch the training used against the one asked, the resize, and the learning rate curve in plain decimals (#2273)', async () => {
  const asked = { ...RUN, config: { ...RUN.config, params: { epochs: 10, batch_size: 16 } }, resize: 'letterbox', setup: { device: 'cpu', batch_size: 8 } };
  const first = await open(asked);
  const setup = [...first.dialog.querySelectorAll('#trd-setup ~ dl .tr-kv')].map((row) => [row.querySelector('dt').textContent, row.querySelector('dd').textContent]);
  assert.ok(setup.some(([, value]) => value === en['tr.setup_batch_asked'].replace('{used}', '8').replace('{asked}', '16')), 'the batch used and the one asked for');
  assert.ok(setup.some(([, value]) => /letterbox/i.test(value)), 'the resize');
  first.dialog.close();
  const same = await open({ ...asked, config: { ...asked.config, params: { epochs: 10, batch_size: 8 } } });
  assert.ok([...same.dialog.querySelectorAll('#trd-setup ~ dl dd')].some((dd) => dd.textContent === '8'), 'no note when the batch is the one asked for');
  same.dialog.close();
  const metrics = [{ epoch: 1, train_loss: 1, val_loss: 1.2, lr: 0.0015 }, { epoch: 2, train_loss: 0.8, val_loss: 1, lr: 0.00015 }];
  const curves = await open({ ...RUN, metrics });
  const labels = [...curves.dialog.querySelectorAll('svg.tr-svg')].map((x) => x.getAttribute('aria-label'));
  assert.equal(labels.length, 2, 'loss and learning rate');
  assert.match(labels[1], /0\.00015/);
  curves.dialog.close();
  const none = await open({ ...RUN, metrics: metrics.map(({ lr, ...row }) => row) });
  assert.equal(none.dialog.querySelectorAll('svg.tr-svg').length, 1, 'no learning rate recorded: no curve for it');
  none.dialog.close();
});

test('the Save as model button of the detail is off for a run without weights, also when a refused save said so (#2106)', async () => {
  const save = (dialog) => dialog.querySelector('[data-act="save"]');
  const plain = await open(RUN);
  assert.equal(save(plain.dialog).disabled, false);
  plain.dialog.close();
  const gone = await open({ ...RUN, has_weights: false });
  assert.equal(save(gone.dialog).disabled, true);
  gone.dialog.close();
  const refused = await open(RUN, { ctx: { weightless: new Set([7]) } });
  assert.equal(save(refused.dialog).disabled, true);
  refused.dialog.close();
});

test('#2273: the actions sit in the header of the run, and the batch is said once', async () => {
  const run = { ...RUN, config: { ...RUN.config, params: { epochs: 10, batch_size: 8 } }, setup: { device: 'cpu', batch_size: 8 } };
  const { dialog } = await open(run);
  assert.ok(dialog.querySelector('.tr-detail-head .tr-detail-actions [data-act="log"]'), 'the log button is in the header');
  const chips = [...dialog.querySelectorAll('.tr-chips li')].map((li) => li.textContent);
  assert.ok(!chips.some((c) => c.startsWith(en['tr.p.batch_size'])), 'no batch chip: "What the training used" says it');
  assert.ok(chips.some((c) => /10/.test(c)), 'the other settings stay');
  dialog.close();
});

test('the seed and the deterministic mode are said once, in "Reproducibility"', async () => {
  const run = { ...RUN, config: { ...RUN.config, params: { epochs: 10, seed: 7, deterministic: false } }, setup: { device: 'cpu', reproducibility: { seed: 7, deterministic: false } } };
  const { dialog } = await open(run);
  const chips = [...dialog.querySelectorAll('.tr-chips li')].map((li) => li.textContent);
  assert.ok(!chips.some((c) => c.startsWith(en['tr.p.seed']) || c.startsWith(en['tr.p.deterministic'])), 'no seed or deterministic chip');
  assert.ok(chips.some((c) => /10/.test(c)), 'the other settings stay');
  dialog.close();
});

test('a failed run that can be resumed has Resume in the header of its detail, as in its row menu', async () => {
  const button = () => { const b = document.createElement('button'); b.dataset.act = 'resume'; return b; };
  const failed = { ...RUN, status: 'failed', checkpoint_epoch: 2 };
  const withResume = await open(failed, { resumeButton: button });
  assert.ok(withResume.dialog.querySelector('.tr-detail-actions [data-act="resume"]'));
  withResume.dialog.close();
  const without = await open(failed);
  assert.equal(without.dialog.querySelector('[data-act="resume"]'), null);
});

test('the detail folds the values the training really used, the defaults included, and has none for a run made before they were recorded', async () => {
  document.querySelectorAll('dialog').forEach((d) => d.remove());
  const { dialog } = await open({ ...RUN, applied_params: { epochs: 10, lr: 0.001, optimizer: 'adamw', scheduler: 'cosine' } });
  const applied = dialog.querySelector('details.tr-applied');
  assert.match(applied.querySelector('summary').textContent, /All values the training used/);
  assert.match(applied.textContent, /Learning rate\s*0\.001/);
  assert.equal(applied.querySelectorAll('.tr-kv').length, 4);
  dialog.close();
  const old = await open(RUN);
  assert.equal(old.dialog.querySelector('details.tr-applied'), null);
});
