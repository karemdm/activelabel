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
const { closeRunDetail, discardRun, openRunDetail, openedRun } = await import('../../../../src/activelabel/web/static/js/cv/training/run_detail.js');
const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
setMessages(en, 'en');

const RUN = {
  number: 7, status: 'done', model: 'frcnn', start: 'transfer', dataset: 1, started: '2026-01-01T00:00:00Z', finished: '2026-01-01T00:02:00Z',
  config: { model: 'frcnn', mode: 'single', start: 'transfer', metric: 'map', params: { epochs: 10 } }, results: null, metrics: [], tags: [], name: '', note: '',
};

/** Opens the detail of a run with the API answering `run`; returns what the step was asked to do and the panel. */
async function open(run, over = {}) {
  closeRunDetail();
  const host = document.createElement('div');
  document.body.appendChild(host);
  const real = globalThis.fetch;
  const versions = over.versions || [];
  globalThis.fetch = async (url) => ({ ok: true, status: 200, text: async () => JSON.stringify(String(url).includes('/datasets') ? { versions } : run) });
  const calls = [];
  const env = {
    ctx: { weightless: new Set() }, projectId: 3, modelOf: () => null, load: (...a) => calls.push(['load', ...a]), configError: () => null,
    host, step: () => {}, repeatItems: () => [],
    warningsBlock: () => null, alertsBlock: () => null, runError: () => '', repeatButton: () => null, resumeButton: () => null, removeButton: () => null, saveModel: () => {},
    badge: () => document.createElement('span'), keepFocus: (box, redraw) => redraw(), ...over,
  };
  try {
    openRunDetail(env, 7);
    await settle();
  } finally {
    globalThis.fetch = real;
  }
  return { calls, panel: host.querySelector('.tr-run-detail') };
}

test('openRunDetail: a panel of the page with the title, the configuration with its YAML, and an X that closes it and reloads the list (#4105)', async () => {
  const { calls, panel } = await open(RUN);
  assert.equal(document.querySelector('dialog'), null, 'no dialog over the list');
  assert.equal(panel.parentElement.parentElement, document.body);
  assert.equal(panel.querySelector('h2').textContent, en['tr.detail_title'].replace('{n}', '7'));
  assert.ok(panel.querySelector('#trd-config'));
  assert.match(panel.querySelector('.tr-pre').textContent, /epochs: 10/);
  assert.equal(panel.querySelector('.tr-chips li').textContent.includes('10'), true);
  panel.querySelector('[data-act="close"]').click();
  await settle();
  assert.equal(document.querySelector('.tr-run-detail'), null);
  assert.equal(openedRun(), null);
  assert.deepEqual(calls, [['load', true]]);
});

test('openRunDetail: a run with results shows them with its curves; a damaged one shows the config error block', async () => {
  const withResults = { ...RUN, results: { val: { images: 5, accuracy: 0.9 }, metric: 'accuracy' }, metrics: [{ epoch: 1, train_loss: 1, val_loss: 1.2 }, { epoch: 2, train_loss: 0.8, val_loss: 1 }] };
  const { panel } = await open(withResults);
  assert.ok(panel.querySelector('#trd-results'));
  assert.ok(panel.querySelector('#trd-curves'));
  assert.ok(panel.querySelector('#trd-metrics-csv').getAttribute('href').includes('/runs/7/metrics.csv'));
  closeRunDetail();
  const broken = await open({ ...RUN, config_error: 'bad file', config: undefined }, { configError: () => document.createElement('p') });
  assert.ok(broken.panel.querySelector('#trd-config'));
  closeRunDetail();
});

test('openRunDetail: a run over the folds says the mean is optimistic, and that its test value is the one to trust (#980)', async () => {
  const kids = [0, 1].map((fold) => ({ id: `c${fold}`, combo: 0, fold, status: 'done', values: { lr: 0.001 }, best: { value: 0.8 + fold / 10 } }));
  const folds = { ...RUN, config: { ...RUN.config, mode: 'single' }, children: kids, results: { metric: 'map', val: { map: 0.85 } } };
  const { panel } = await open(folds);
  assert.equal(panel.querySelector('[data-testid="tr-folds-note"]').textContent.trim(), en['tr.folds_optimistic']);
  closeRunDetail();
  const withTest = await open({ ...folds, results: { ...folds.results, test: { map: 0.7 } } });
  assert.equal(withTest.panel.querySelector('[data-testid="tr-folds-note"]').textContent.trim(), `${en['tr.folds_optimistic']} ${en['tr.folds_test_plain']}`);
  closeRunDetail();
  const last = await open({ ...folds, results: { ...folds.results, fold_epoch: 'last' } });
  assert.equal(last.panel.querySelector('[data-testid="tr-folds-note"]').textContent.trim(), en['tr.folds_last']);
  closeRunDetail();
  const single = await open({ ...folds, children: [kids[0]] });
  assert.equal(single.panel.querySelector('[data-testid="tr-folds-note"]'), null);
  closeRunDetail();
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
  const { panel } = await open(run);
  assert.equal(panel.querySelector('#trd-children').textContent, en['tr.folds_title']);
  const lines = [...panel.querySelectorAll('.tr-rank tbody tr')].map((tr) => [...tr.children].slice(0, 3).map((c) => c.textContent));
  assert.deepEqual(lines[1], ['Fold 2', '0.750', '0.000']);
  assert.deepEqual(lines[5], [en['tr.folds_mean'], '0.800 ± 0.112', '0.500 ± 0.354']);
  assert.equal(panel.querySelector('.tr-rank caption'), null);   // the heading names the table once
  assert.equal(panel.querySelector('#trd-results'), null);   // the summary first, not the best fold
  assert.equal(panel.querySelector('#trd-curves'), null);
  assert.ok(panel.querySelector('[data-testid="tr-folds-pick"]'));
  closeRunDetail();
  /* #1947: 4 of 5 folds failed: the mean of the one that finished, no deviation, and how many folds it counts */
  const failed = kids.map((c) => (c.id === 'c2' ? c : { ...c, status: 'failed', error: 'boom' }));
  const one = { ...row, mean: 0.75, std: null, test_mean: 0, test_std: null, scores: { c2: 0.75 }, test_scores: { c2: 0 } };
  const partial = await open({ ...run, children: failed, best_child: 'c2', results: { ...run.results, ranking: [one] } });
  const rows = [...partial.panel.querySelectorAll('.tr-rank tbody tr')].map((tr) => [...tr.children].slice(0, 3).map((c) => c.textContent));
  const count = en['tr.folds_done'].replace('{n}', '1').replace('{k}', '5');
  assert.deepEqual(rows[5], [`${en['tr.folds_mean_only']} (${count})`, '0.750', '0.000']);
  closeRunDetail();
});

test('openRunDetail: has a Log button, and the weights the run downloaded in what it used', async () => {
  const downloads = { files: [{ name: 'torch/hub/resnet18.pth', bytes: 46830571, kept: true }], bytes: 46830571, deleted: true };
  const { panel } = await open({ ...RUN, setup: { device: 'cpu' }, downloads });
  assert.ok(panel.querySelector('.tr-detail-actions [data-act="log"]'));
  assert.match(panel.textContent, /Weights download/);
  assert.match(panel.textContent, /resnet18\.pth \(46.8 MB\) · kept in the weights cache/);
  panel.querySelector('[data-act="close"]').click();
});

test('#1987: the language switch draws the run again: chart titles that join words and the numbers take the new language', async () => {
  const run = { ...RUN, config: { ...RUN.config, metric: 'accuracy' }, results: { val: { images: 5, accuracy: 0.9 }, metric: 'accuracy' }, metrics: [{ epoch: 1, train_loss: 1, val_loss: 1.2, val_accuracy: 0.5 }, { epoch: 2, train_loss: 0.8, val_loss: 1, val_accuracy: 0.9 }] };
  const { panel } = await open(run);
  const scoreTitle = `${en['tr.metric.accuracy']} (${en['tr.val'].toLowerCase()})`;
  assert.ok(panel.textContent.includes(scoreTitle), 'the chart title is in English');
  const labels = () => [...panel.querySelectorAll('svg.tr-svg')].map((x) => x.getAttribute('aria-label')).join(' ');   // the last value of each curve
  assert.ok(labels().includes('Accuracy 0.9'));
  const pt = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/pt.json', import.meta.url), 'utf8'));
  setMessages(pt, 'pt-BR');
  document.dispatchEvent(new window.CustomEvent('al-language', { detail: { language: 'pt' } }));
  assert.ok(panel.textContent.includes(`${pt['tr.metric.accuracy']} (${pt['tr.val'].toLowerCase()})`), 'the chart title is in Portuguese');
  assert.ok(labels().includes(`${pt['tr.metric.accuracy']} 0,9`));
  assert.ok(!panel.textContent.includes(scoreTitle));
  setMessages(en, 'en');
  closeRunDetail();
});

test('#3389: a regression run made before the normalized error says its curve is in the unit of the targets', async () => {
  const old = { ...RUN, config: { ...RUN.config, metric: 'rmse' }, results: { val: { images: 5, rmse: 10, rmse_norm: 1.1 }, metric: 'rmse', selection: 'rmse_norm' }, metrics: [{ epoch: 1, train_loss: 1, val_loss: 1.2, val_rmse: 12 }, { epoch: 2, train_loss: 0.8, val_loss: 1, val_rmse: 10 }] };
  const { panel } = await open(old);
  assert.match(panel.querySelector('#trd-curve-before-norm').textContent, /in the unit of the targets/);
  closeRunDetail();
  const fresh = { ...old, metrics: old.metrics.map((x) => ({ ...x, val_rmse_norm: 1 })) };
  const again = await open(fresh);
  assert.equal(again.panel.querySelector('#trd-curve-before-norm'), null);
  closeRunDetail();
});

test('#529: the setup shows the batch the training used against the one asked, the resize, and the learning rate curve in plain decimals (#2273)', async () => {
  const asked = { ...RUN, config: { ...RUN.config, params: { epochs: 10, batch_size: 16 } }, resize: 'letterbox', setup: { device: 'cpu', batch_size: 8 } };
  const first = await open(asked);
  const setup = [...first.panel.querySelectorAll('#trd-setup ~ dl .tr-kv')].map((row) => [row.querySelector('dt').textContent, row.querySelector('dd').textContent]);
  assert.ok(setup.some(([, value]) => value === en['tr.setup_batch_asked'].replace('{used}', '8').replace('{asked}', '16')), 'the batch used and the one asked for');
  assert.ok(setup.some(([, value]) => /letterbox/i.test(value)), 'the resize');
  closeRunDetail();
  const same = await open({ ...asked, config: { ...asked.config, params: { epochs: 10, batch_size: 8 } } });
  assert.ok([...same.panel.querySelectorAll('#trd-setup ~ dl dd')].some((dd) => dd.textContent === '8'), 'no note when the batch is the one asked for');
  closeRunDetail();
  const metrics = [{ epoch: 1, train_loss: 1, val_loss: 1.2, lr: 0.0015 }, { epoch: 2, train_loss: 0.8, val_loss: 1, lr: 0.00015 }];
  const curves = await open({ ...RUN, metrics });
  const labels = [...curves.panel.querySelectorAll('svg.tr-svg')].map((x) => x.getAttribute('aria-label'));
  assert.equal(labels.length, 2, 'loss and learning rate');
  assert.match(labels[1], /0\.00015/);
  closeRunDetail();
  const none = await open({ ...RUN, metrics: metrics.map(({ lr, ...row }) => row) });
  assert.equal(none.panel.querySelectorAll('svg.tr-svg').length, 1, 'no learning rate recorded: no curve for it');
  closeRunDetail();
});

test('the Save as model button of the detail is off for a run without weights, also when a refused save said so (#2106)', async () => {
  const save = (panel) => panel.querySelector('[data-act="save"]');
  const plain = await open(RUN);
  assert.equal(save(plain.panel).disabled, false);
  closeRunDetail();
  const gone = await open({ ...RUN, has_weights: false });
  assert.equal(save(gone.panel).disabled, true);
  closeRunDetail();
  const refused = await open(RUN, { ctx: { weightless: new Set([7]) } });
  assert.equal(save(refused.panel).disabled, true);
  closeRunDetail();
});

test('#2273: the actions sit in the header of the run, and the batch is said once', async () => {
  const run = { ...RUN, config: { ...RUN.config, params: { epochs: 10, batch_size: 8 } }, setup: { device: 'cpu', batch_size: 8 } };
  const { panel } = await open(run);
  assert.ok(panel.querySelector('.tr-detail-head .tr-detail-actions [data-act="log"]'), 'the log button is in the header');
  const chips = [...panel.querySelectorAll('.tr-chips li')].map((li) => li.textContent);
  assert.ok(!chips.some((c) => c.startsWith(en['tr.p.batch_size'])), 'no batch chip: "What the training used" says it');
  assert.ok(chips.some((c) => /10/.test(c)), 'the other settings stay');
  closeRunDetail();
});

test('the seed and the deterministic mode are said once, in "Reproducibility"', async () => {
  const run = { ...RUN, config: { ...RUN.config, params: { epochs: 10, seed: 7, deterministic: false } }, setup: { device: 'cpu', reproducibility: { seed: 7, deterministic: false } } };
  const { panel } = await open(run);
  const chips = [...panel.querySelectorAll('.tr-chips li')].map((li) => li.textContent);
  assert.ok(!chips.some((c) => c.startsWith(en['tr.p.seed']) || c.startsWith(en['tr.p.deterministic'])), 'no seed or deterministic chip');
  assert.ok(chips.some((c) => /10/.test(c)), 'the other settings stay');
  closeRunDetail();
});

test('a failed run that can be resumed has Resume in the header of its detail, as in its row menu', async () => {
  const button = () => { const b = document.createElement('button'); b.dataset.act = 'resume'; return b; };
  const failed = { ...RUN, status: 'failed', checkpoint_epoch: 2 };
  const withResume = await open(failed, { resumeButton: button });
  assert.ok(withResume.panel.querySelector('.tr-detail-actions [data-act="resume"]'));
  closeRunDetail();
  const without = await open(failed);
  assert.equal(without.panel.querySelector('[data-act="resume"]'), null);
});

test('the detail folds the values the training really used, the defaults included, and has none for a run made before they were recorded', async () => {
  document.querySelectorAll('.tr-run-detail').forEach((d) => d.remove());
  const { panel } = await open({ ...RUN, applied_params: { epochs: 10, lr: 0.001, optimizer: 'adamw', scheduler: 'cosine' } });
  const applied = panel.querySelector('details.tr-applied');
  assert.match(applied.querySelector('summary').textContent, /All values the training used/);
  assert.match(applied.textContent, /Learning rate\s*0\.001/);
  assert.equal(applied.querySelectorAll('.tr-kv').length, 4);
  closeRunDetail();
  const old = await open(RUN);
  assert.equal(old.panel.querySelector('details.tr-applied'), null);
});

test('#4105: the header has the model the run became with Evaluate…, Repeat ▾ with its two items, and the log', async () => {
  const items = [{ label: 'Repeat run', onclick: () => {} }, { label: 'Repeat with 5 seeds', onclick: () => {} }];
  const { panel } = await open({ ...RUN, model_number: 1 }, { repeatItems: () => items });
  const head = panel.querySelector('.tr-detail-head');
  assert.equal(head.querySelector('[data-act="model"]').textContent, en['md.saved_as'].replace('{n}', '1'));
  assert.equal(head.querySelector('[data-act="evaluate"]').textContent, en['tr.evaluate']);
  assert.equal(head.querySelector('[data-act="save"]'), null, 'saved already: no Save as model');
  const menu = head.querySelector('.tr-repeat-menu');
  assert.equal(menu.textContent.trim(), `${en['tr.repeat_menu']} ▾`);
  menu.click();
  assert.deepEqual([...head.querySelectorAll('[role="menuitem"]')].map((x) => x.textContent.trim()), ['Repeat run', 'Repeat with 5 seeds']);
  closeRunDetail();
  const one = document.createElement('button');
  one.dataset.act = 'again';
  const plain = await open(RUN, { repeatItems: () => items.slice(0, 1), repeatButton: () => one });
  assert.equal(plain.panel.querySelector('.tr-repeat-menu'), null, 'one item: a plain button, not a menu of one');
  assert.ok(plain.panel.querySelector('.tr-detail-head [data-act="again"]'));
  assert.ok(plain.panel.querySelector('.tr-detail-head [data-act="save"]'), 'not a model yet: Save as model, Evaluate after');
  assert.equal(plain.panel.querySelector('[data-act="evaluate"]'), null);
  closeRunDetail();
});

test('#4105: the figures of the run and the examples of each class it learned from', async () => {
  const version = { version: 1, classes: ['cat', 'dog'], sizes: { train: 8, val: 2, test: 1 }, stats: { train: { objects: { dog: 3, cat: 5 } } } };
  const metrics = [{ epoch: 1, train_loss: 1, val_loss: 1.2, val_map: 0.4, best: true }, { epoch: 2, train_loss: 0.8, val_loss: 1.1, val_map: 0.3 }];
  const { panel } = await open({ ...RUN, metrics }, { versions: [version] });
  const tiles = [...panel.querySelectorAll('.tr-sum-tile')].map((x) => [...x.children].map((c) => c.textContent));
  assert.deepEqual(tiles[0], [en['tr.sum_epoch'], '2 of 10']);
  assert.deepEqual(tiles[1], [en['tr.chart_loss'], '1.100']);
  assert.match(tiles[2][1], /^Not enough data \(n 2\) 0\.400/, '#4102: 2 validation images, the value still shown');
  assert.equal(tiles[2][2], 'Epoch 1');
  assert.deepEqual(tiles[3], [en['tr.sum_examples'], '10', '8 training · 2 validation']);
  assert.deepEqual([...panel.querySelectorAll('.tr-sum-class-list li')].map((li) => li.textContent), ['cat5', 'dog3']);
  closeRunDetail();
});

test('#4105: ↑ ↓ on the title ask the step for the run before or after, and another run replaces the one shown', async () => {
  const keys = [];
  const { panel } = await open(RUN, { step: (n, e) => keys.push([n, e.key]) });
  const title = panel.querySelector('#trd-title');
  assert.equal(title.getAttribute('tabindex'), '-1');
  title.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  assert.deepEqual(keys, [[7, 'ArrowDown']]);
  assert.equal(window.location.hash, '#training/run/7');
  closeRunDetail();
});

test('#4104: the device is said on one line, the one the training used with the name of its GPU', async () => {
  const run = { ...RUN, device: { torch: true, cuda: true, device_name: 'NVIDIA RTX 3060' }, setup: { device: 'cuda:0' } };
  const { panel } = await open(run);
  const rows = [...panel.querySelectorAll('.tr-kv')].filter((kv) => kv.querySelector('dt').textContent === en['tr.device']);
  assert.deepEqual(rows.map((kv) => kv.querySelector('dd').textContent), [`${en['tr.device_gpu'].replace('{n}', '0')} · NVIDIA RTX 3060`]);
  closeRunDetail();
  const old = await open({ ...RUN, device: { torch: true } });
  const oldRows = [...old.panel.querySelectorAll('.tr-kv')].filter((kv) => kv.querySelector('dt').textContent === en['tr.device']);
  assert.deepEqual(oldRows.map((kv) => kv.querySelector('dd').textContent), ['CPU'], 'a run with no setup says the device the worker found');
  closeRunDetail();
});

test('#4104: the versions of the packages stay, in "Reproducibility", closed, with the seed', async () => {
  const run = { ...RUN, packages: { torch: '2.5.1', torchvision: '0.20.1' }, setup: { device: 'cpu', reproducibility: { seed: 7, deterministic: false } } };
  const { panel } = await open(run);
  const repro = panel.querySelector('details.tr-repro');
  assert.equal(repro.open, false);
  assert.equal(repro.querySelector('summary').textContent, en['tr.repro_title']);
  assert.equal(repro.querySelector('.tr-pkgs').textContent, 'torch 2.5.1, torchvision 0.20.1');
  assert.match(repro.textContent, /Seed\s*7/i);
  assert.equal(panel.querySelectorAll('.tr-pkgs').length, 1, 'the packages are said once');
  closeRunDetail();
  const bare = await open(RUN);
  assert.equal(bare.panel.querySelector('details.tr-repro'), null, 'nothing recorded: no section');
  closeRunDetail();
});

test('#4103: each chart of the epochs has View as a table, with the epoch, the training and validation loss and the metric', async () => {
  const run = { ...RUN, results: { val: { images: 5, accuracy: 0.9 }, metric: 'accuracy' },
    metrics: [{ epoch: 1, train_loss: 1, val_loss: 1.2, val_accuracy: 0.5, lr: 0.001 }, { epoch: 2, train_loss: 0.8, val_loss: 1, val_accuracy: 0.75, lr: 0.0005 }] };
  const { panel } = await open(run);
  const toggles = [...panel.querySelectorAll('[aria-labelledby="trd-curves"] .tr-chart-table-toggle')];
  assert.equal(toggles.length, 3, 'loss, metric and learning rate');
  assert.ok(toggles.every((b) => b.textContent === en['tr.chart_table']));
  const [loss, score] = [...panel.querySelectorAll('[aria-labelledby="trd-curves"] .tr-chart-table')];
  assert.deepEqual([...loss.querySelectorAll('thead th')].map((th) => th.textContent), [en['tr.chart_epoch'], en['tr.train'], en['tr.val']]);
  assert.deepEqual([...loss.querySelectorAll('tbody tr')].map((tr) => [...tr.children].map((c) => c.textContent)), [['1', '1', '1.2'], ['2', '0.8', '1']]);
  assert.equal(score.querySelectorAll('tbody td').length, 2);
  toggles[0].click();
  assert.equal(loss.hidden, false);
  toggles[0].click();
  closeRunDetail();
});

test('#4161: a run that went on from its checkpoint and was paused again says so under its progress', async () => {
  const { panel } = await open({ ...RUN, status: 'cancelled', paused: true, epochs: 10, resumes: [{ at: '2026-01-01T00:01:00Z', from_epoch: 3 }] });
  assert.equal(panel.querySelector('.tr-resumed-note').textContent, en['tr.resumed_epochs_ended_other'].replace('{done}', '3').replace('{total}', '10'));
  closeRunDetail();
  const plain = await open(RUN);
  assert.equal(plain.panel.querySelector('.tr-resumed-note'), null);
  closeRunDetail();
});

test('#4161: a run deleted from this page closes its detail without a failure banner; an unknown one still says it', async () => {
  if (!document.getElementById('toasts')) document.body.append(Object.assign(document.createElement('div'), { id: 'toasts' }));
  let refresh = () => {};
  const over = { pauseButton: (r, onDone) => { refresh = onDone; return null; }, cancelButton: () => null };
  const errors = () => document.querySelectorAll('.toast-error').length;
  const gone = async () => ({ ok: false, status: 404, text: async () => JSON.stringify({ detail: 'Run not found', code: 'run_not_found', params: {} }) });
  for (const deleted of [true, false]) {
    document.querySelectorAll('.toast').forEach((n) => n.remove());
    const { panel } = await open({ ...RUN, status: 'running', epoch: 1, epochs: 10 }, over);
    assert.ok(panel.isConnected);
    if (deleted) discardRun(7);
    const real = globalThis.fetch;
    globalThis.fetch = gone;
    try { refresh(); await settle(); } finally { globalThis.fetch = real; }
    assert.equal(panel.isConnected, false, 'the detail closes');
    assert.equal(errors(), deleted ? 0 : 1);
    closeRunDetail();
  }
});
