import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { settle, until } from '../../helpers/wait.mjs';
import { CAPABILITIES } from '../../helpers/capabilities.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage, Event: window.Event,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { trainingPanel, leadRun } = await import('../../../../src/activelabel/web/static/js/cv/training/training.js');
const { closeRunDetail } = await import('../../../../src/activelabel/web/static/js/cv/training/run_detail.js');

setMessages({
  'task.detection': 'Detection', 'tr.family_licence': 'needs its {name} licence', 'tr.licence_open': 'Accept {name}…',
  'tr.family.torchvision': 'torchvision', 'tr.family.timm': 'timm', 'tr.family.ultralytics': 'Ultralytics',
}, 'en');

const SPEC = { name: 'epochs', kind: 'int', default: 10, min: 1, max: 500, help: 'Epochs' };
const model = (id, family) => ({
  id, family, label: id, task_kind: 'detection', supports_pretrained: true, metrics: ['map'], default_metric: 'map', params: [SPEC], packages: [],
});
const ANSWERS = {
  '/api/training/catalog': { models: [model('frcnn', 'torchvision'), model('retina', 'torchvision'), model('yolo', 'ultralytics')], common: [], metrics: {} },
  '/api/training/augmentations': { kinds: {} },
  '/api/projects/5/datasets': { versions: [{ version: 1, created: '2026-01-01T00:00:00', options: {} }] },
  '/api/training/environment': { devices: ['auto', 'cpu'] },
  '/api/projects/5/runs': { runs: [] },
  '/api/training/licences': { licences: [{ id: 'ultralytics', name: 'AGPL-3.0', package: 'ultralytics', url: 'https://www.gnu.org/licenses/agpl-3.0.html', accepted: false }] },
};

/**
 * The list of runs as the server answers it (#1775): the runs a query keeps (`numbers`, `tag`, `status`), newest
 * first, with the summary of every run.
 */
function runsAnswer(body, url) {
  const query = new URL(url, 'http://localhost').searchParams;
  const all = body.runs || [];
  const active = all.filter((r) => r.status === 'queued' || r.status === 'running');
  if (query.has('numbers')) {
    const wanted = query.get('numbers').split(',').map(Number);
    return { runs: all.filter((r) => wanted.includes(r.number)), total: all.length };
  }
  const tags = query.getAll('tag');
  const status = query.get('status');
  const kept = all.filter((r) => tags.every((tag) => (r.tags || []).includes(tag))
    && (!status || (status === 'active' ? active.includes(r) : r.status === status))).sort((a, b) => b.number - a.number);
  const done = all.filter((r) => r.status === 'done' && r.best && Number.isFinite(r.best.value));
  const counts = {};
  for (const r of all) counts[r.status] = (counts[r.status] || 0) + 1;
  return {
    runs: kept, matched: kept.length, offset: 0, total: all.length, counts, active: active.map((r) => r.number),
    tags: [...new Set(all.flatMap((r) => r.tags || []))].sort(),
    best: done.reduce((a, r) => (!a || r.best.value > a.best.value ? r : a), null),
    lead: leadRun(all), time: { ms: 0, timed: 0 },
  };
}

/** Calls fn with the API answering from ANSWERS by path. */
async function withApi(fn) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const path = url.split('?')[0];
    const body = path === '/api/projects/5/runs' && ANSWERS[path] ? runsAnswer(ANSWERS[path], url) : ANSWERS[path];
    return { ok: body !== undefined, status: body !== undefined ? 200 : 404, text: async () => JSON.stringify(body ?? {}) };
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = real;
  }
}

/** Opens the menu of a run's row. */
/** Closes the new run with its Cancel button and puts the address back on the list. */
async function closeNew() {
  document.querySelector('.tr-new-view [data-leave="cancel"]')?.click();
  await settle();
  if (window.location.hash.startsWith('#training/new')) window.history.replaceState(null, '', '#training');
}
const openMenu = (panel, n) => panel.node.querySelector(`tr[data-key="${n}"] .menu-wrap > button`).click();
/** The item of the open menu of a run's row with this label. */
const menuItem = (panel, n, label) => [...panel.node.querySelectorAll(`tr[data-key="${n}"] .menu-item`)].find((b) => b.querySelector('.menu-label').textContent === label);
/** The labels of the menu of a run's row (it opens and closes it). */
function menuLabels(panel, n) {
  openMenu(panel, n);
  const labels = [...panel.node.querySelectorAll(`tr[data-key="${n}"] .menu-item .menu-label`)].map((x) => x.textContent);
  openMenu(panel, n);
  return labels;
}

const ctx = { project: { id: 5, task: 'detection', capabilities: CAPABILITIES.detection, classes: ['a'] }, jobs: [], panels: {}, watchers: [], weightless: new Set() };
/* one page per test: the first read of the runs is kept in ctx for the step of that page only (#2112) */
beforeEach(() => { delete ctx.firstReads; });

test('the Training step counts the runs for the step bar', async () => {
  let stepper = 0;
  const panel = trainingPanel({ ctx, projectId: 5, renderStepper: () => { stepper += 1; } });
  assert.equal(panel.node.id, 'panel-training');
  await withApi(() => panel.count());
  assert.equal(stepper, 1);
});

test('the new-run dialog asks for the family first; only families with a model for the type are listed (#601)', async () => {
  const panel = trainingPanel({ ctx, projectId: 5, renderStepper: () => {} });
  document.body.appendChild(panel.node);
  await withApi(async () => {
    panel.startWith(1);
    await settle();
  });
  const radio = (f) => document.getElementById(`tr-family-${f}`);
  const pick = (f) => { radio(f).checked = true; radio(f).dispatchEvent(new window.Event('change')); };
  assert.ok(radio('torchvision'), 'the families are in the dialog');
  assert.equal(radio('timm'), null, 'timm has no detection model here, so it is not listed');
  assert.equal(radio('ultralytics').disabled, false, 'the family that waits for its licence can be chosen to read it');
  assert.equal(document.querySelector('[data-act="licence-ultralytics"]'), null, 'torchvision is chosen: the licence is not offered');
  pick('ultralytics');
  assert.equal(document.querySelector('[data-act="licence-ultralytics"]').textContent, 'Accept AGPL-3.0…');
  pick('torchvision');
  /* #632: the models without an architecture of their own are one architecture each, one card each (#4098) */
  assert.deepEqual([...document.querySelectorAll('input[name="tr-arch"]')].map((o) => o.value), ['frcnn', 'retina']);
  await closeNew();
  panel.node.remove();
});

test('a very large model on the CPU is warned about, by device and by model (#668)', async () => {
  setMessages({ 'tr.cpu_large': '{model} has {params} M parameters: slow on the CPU.' }, 'en');
  const saved = ANSWERS['/api/training/catalog'];
  const big = { ...model('regnet', 'torchvision'), arch: 'RegNetY', variant: '128GF', params_m: 644.8 };
  const small = { ...model('resnet', 'torchvision'), arch: 'ResNet', variant: '18', params_m: 11.7 };
  ANSWERS['/api/training/catalog'] = { models: [big, small], common: [], metrics: {} };
  const panel = trainingPanel({ ctx, projectId: 5, renderStepper: () => {} });
  document.body.appendChild(panel.node);
  try {
    await withApi(async () => {
      panel.startWith(1);
      await settle();
    });
    const warning = document.getElementById('tr-cpu-warning');
    assert.equal(warning.hidden, false, 'automatic on a computer without a GPU is the CPU');
    assert.match(warning.textContent, /RegNetY 128GF has 644.8 M parameters/);
    const arch = document.querySelector('input[name="tr-arch"][value="ResNet"]');
    arch.checked = true;
    arch.dispatchEvent(new window.Event('change'));
    assert.equal(warning.hidden, true, 'a small model: nothing to say');
  } finally {
    ANSWERS['/api/training/catalog'] = saved;
    await closeNew();
    panel.node.remove();
  }
});

test('another size of the same architecture keeps the edited values and says nothing (#312, #632)', async () => {
  const saved = ANSWERS['/api/training/catalog'];
  const sized = (variant) => ({ ...model(`net${variant}`, 'torchvision'), arch: 'Net', variant });
  ANSWERS['/api/training/catalog'] = { models: [sized('n'), sized('s'), sized('m')], common: [], metrics: {} };
  const panel = trainingPanel({ ctx, projectId: 5, renderStepper: () => {} });
  document.body.appendChild(panel.node);
  try {
    await withApi(async () => {
      panel.startWith(1);
      await settle();
    });
    const epochs = document.getElementById('tr-p-epochs');
    epochs.value = '30';
    epochs.dispatchEvent(new window.Event('input'));
    const m = document.querySelector('input[name="tr-size"][value="netm"]');
    m.checked = true;
    m.dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.equal(document.getElementById('tr-p-epochs').value, '30');
    assert.equal(document.getElementById('tr-model-changes').textContent, '');
    await closeNew();
  } finally {
    ANSWERS['/api/training/catalog'] = saved;
    panel.node.remove();
  }
});

test('a value out of range keeps Start off and says which setting to fix (#635)', async () => {
  setMessages({ 'tr.blocked_fields': 'To start, fix: {fields}.', 'tr.p.epochs': 'Epochs' }, 'en');
  const panel = trainingPanel({ ctx, projectId: 5, renderStepper: () => {} });
  document.body.appendChild(panel.node);
  await withApi(async () => {
    panel.startWith(1);
    await settle();
  });
  const epochs = document.getElementById('tr-p-epochs');
  const why = document.querySelector('.tr-new-view .tr-blocked');
  assert.ok(why.hidden, 'nothing to fix at first');
  epochs.value = '0';
  epochs.dispatchEvent(new window.Event('input'));
  const start = document.querySelector('#tr-start');
  assert.equal(start.disabled, true);
  assert.equal(why.hidden, false);
  assert.equal(why.textContent, 'To start, fix: Epochs.');
  epochs.value = '3';
  epochs.dispatchEvent(new window.Event('input'));
  assert.equal(start.disabled, false);
  assert.ok(why.hidden);
  await closeNew();
  panel.node.remove();
});

test('#4100: the basic settings are in view, the rest under More options; a changed value says its default and Restore defaults puts it back', async () => {
  setMessages({ 'tr.params_default': 'default values', 'tr.params_changed': 'changed', 'tr.params_invalid_one': '{n} to fix', 'tr.params_invalid_other': '{n} to fix', 'tr.p.epochs': 'Epochs',
    'tr.param_default': 'Default: {v}', 'tr.restore_defaults': 'Restore defaults', 'tr.defaults_restored': 'Defaults restored.' }, 'en');
  const panel = trainingPanel({ ctx, projectId: 5, renderStepper: () => {} });
  document.body.appendChild(panel.node);
  await withApi(async () => {
    panel.startWith(1);
    await settle();
  });
  const box = document.querySelector('.tr-new-view details.tr-adv');
  const line = box.querySelector('.tr-adv-line');
  const epochs = document.getElementById('tr-p-epochs');
  const note = document.getElementById('tr-p-epochs-default');
  const restore = box.querySelector('.tr-restore');
  const type = (value) => { epochs.value = value; epochs.dispatchEvent(new window.Event('input')); };
  assert.equal(box.open, true, 'the basic settings are in view');
  assert.ok(box.querySelector('.tr-params').contains(epochs));
  assert.equal(line.textContent, 'default values');
  assert.ok(note.hidden && restore.hidden, 'all defaults: no note and no Restore defaults');
  type('3');
  assert.match(line.textContent, /Epochs.*3/);
  assert.equal(note.hidden, false);
  assert.equal(note.textContent, 'Default: 10');
  assert.equal(restore.hidden, false);
  type('10');
  assert.equal(line.textContent, 'default values', 'back to the default: nothing listed');
  assert.ok(note.hidden && restore.hidden);
  type('0');
  assert.match(line.textContent, /to fix/);
  restore.click();
  const field = document.getElementById('tr-p-epochs');
  assert.equal(field.value, '10');
  assert.equal(document.activeElement, document.querySelector('.tr-adv .tr-params').querySelector('input, select'), 'the focus goes to the first field');
  assert.ok(box.querySelector('.tr-restore').hidden);
  assert.equal(line.textContent, 'default values');
  await closeNew();
  panel.node.remove();
});

test('with no run, the step shows its empty state with the button that opens the new-run dialog', async () => {
  setMessages({ 'tr.empty_title': 'No run yet', 'tr.empty': 'Train a model.', 'tr.new': 'New run' }, 'en');
  const panel = trainingPanel({ ctx, projectId: 5, renderStepper: () => {} });
  document.body.appendChild(panel.node);
  await withApi(async () => {
    panel.mount();
    await settle();
  });
  assert.equal(panel.node.querySelector('.ds-empty p').textContent, 'Train a model.');
  assert.equal(panel.node.querySelector('#tr-new').hidden, true, 'the header button waits: the empty state has its own');
  const button = panel.node.querySelector('.ds-empty .btn.primary');
  assert.equal(button.textContent, 'New run');
  await withApi(async () => {
    button.click();
    await settle();
  });
  assert.ok(document.querySelector('.tr-new-view'), 'the new run opened in place of the list (#4098)');
  assert.equal(window.location.hash, '#training/new?family=torchvision&network=frcnn', 'with its own address');
  await closeNew();
  panel.node.remove();
});

test('a size that must be a multiple of 32 is checked in the dialog like on the server (#635)', async () => {
  setMessages({ 'tr.blocked_fields': 'To start, fix: {fields}.', 'tr.p.image_size': 'Image size', 'tr.err_multiple': '{v} is not a multiple of {n}.' }, 'en');
  const models = ANSWERS['/api/training/catalog'].models;
  const before = models[0].params;
  models[0].params = [SPEC, { name: 'image_size', kind: 'int', default: 256, min: 128, max: 1024, multiple: 32, help: 'Size' }];
  const panel = trainingPanel({ ctx, projectId: 5, renderStepper: () => {} });
  document.body.appendChild(panel.node);
  try {
    await withApi(async () => {
      panel.startWith(1);
      await settle();
    });
    const size = document.getElementById('tr-p-image_size');
    size.value = '300';
    size.dispatchEvent(new window.Event('input'));
    assert.equal(document.getElementById('tr-p-image_size-err').textContent, '300 is not a multiple of 32.');
    assert.equal(document.querySelector('#tr-start').disabled, true);
    size.value = '320';
    size.dispatchEvent(new window.Event('input'));
    assert.equal(document.querySelector('#tr-start').disabled, false);
  } finally {
    models[0].params = before;
    await closeNew();
    panel.node.remove();
  }
});

test('a failed run says why and warns in the interface language, and offers Resume when it has a checkpoint (#560)', async () => {
  setMessages({
    'error.training_failed': 'The training stopped with an error.', 'tr.warn.batch_halved': 'Batch {from} → {to}.', 'tr.resume': 'Resume', 'tr.resume_from': 'Goes on after epoch {epoch}',
  }, 'en');
  ANSWERS['/api/projects/5/runs'] = { runs: [
    { number: 2, status: 'failed', model: 'frcnn', mode: 'single', fold: null, checkpoint_epoch: 3, error: 'raw', error_code: 'training_failed', error_params: {},
      warnings: [{ code: 'batch_halved', params: { from: 16, to: 8 }, message: 'raw warning' }, { code: '', params: {}, message: 'old text' }] },
    { number: 1, status: 'cancelled', model: 'frcnn', mode: 'grid', checkpoint_epoch: 2, warnings: [] },
  ] };
  const panel = trainingPanel({ ctx, projectId: 5, renderStepper: () => {} });
  document.body.appendChild(panel.node);
  await withApi(async () => {
    panel.mount();
    await settle();
  });
  const failed = panel.node.querySelector('tr[data-detail="2"]');
  assert.equal(failed.querySelector('.tr-fail').textContent, 'The training stopped with an error.');
  assert.equal(failed.querySelectorAll('.tr-warnings').length, 0, 'the warnings are no strip under the row (#3340)');
  const mark = panel.node.querySelector('tr[data-row="2"] .rt-warn, .rt-warn');
  assert.equal(mark.getAttribute('title'), 'Batch 16 → 8. · old text', 'the texts are the tooltip of the icon beside the model');
  assert.ok(menuLabels(panel, 2).includes('Resume'));
  assert.ok(!menuLabels(panel, 1).includes('Resume'));  // a grid resumes later
  openMenu(panel, 2);
  assert.match(menuItem(panel, 2, 'Resume').textContent, /epoch 3/, 'the entry says from which epoch it goes on');
  openMenu(panel, 2);
  ANSWERS['/api/projects/5/runs'] = { runs: [] };
  panel.node.remove();
});

test('#1774: the step of a run that prepares its environment is said in the interface language, not as a code', async () => {
  setMessages({ 'md.installing': 'Installing {pkg}…', 'jobmsg.train_env_create': 'Creating the training environment' }, 'en');
  ANSWERS['/api/projects/5/runs'] = { runs: [
    { number: 2, status: 'running', phase: 'preparing', message: 'train_env_install:torch,timm', model: 'frcnn', mode: 'single', fold: null, warnings: [] },
    { number: 1, status: 'running', phase: 'preparing', message: 'train_env_create', model: 'frcnn', mode: 'single', fold: null, warnings: [] },
  ] };
  const panel = trainingPanel({ ctx, projectId: 5, renderStepper: () => {} });
  document.body.appendChild(panel.node);
  await withApi(async () => {
    panel.mount();
    await settle();
  });
  assert.equal(panel.node.querySelector('tr[data-detail="2"] .tr-msg').textContent, 'Installing torch, timm…');
  assert.equal(panel.node.querySelector('tr[data-detail="1"] .tr-msg').textContent, 'Creating the training environment');
  ANSWERS['/api/projects/5/runs'] = { runs: [] };
  panel.node.remove();
});

test('a finished run with quality alerts shows a badge on the card and the list in the details (#148)', async () => {
  setMessages({
    'tr.alerts_badge_one': '{n} quality alert', 'tr.alerts_badge_other': '{n} quality alerts',
    'tr.alert.metric_zero': 'The main metric ({metric}) is zero.', 'tr.alert.class_zero': 'Class {class} was never found.',
  }, 'en');
  const alerts = [{ code: 'metric_zero', params: { metric: 'map50' } }, { code: 'class_zero', params: { class: 'car' } }];
  ANSWERS['/api/projects/5/runs'] = { runs: [
    { number: 3, status: 'done', model: 'frcnn', mode: 'single', fold: null, alerts, warnings: [] },
    { number: 2, status: 'done', model: 'frcnn', mode: 'single', fold: null, alerts: [], warnings: [] },
    { number: 1, status: 'failed', model: 'frcnn', mode: 'single', fold: null, alerts, warnings: [] },
  ] };
  const panel = trainingPanel({ ctx, projectId: 5, renderStepper: () => {} });
  document.body.appendChild(panel.node);
  await withApi(async () => {
    panel.mount();
    await settle();
  });
  /* #2272, #3542: the badge is the count beside the status (no column without a heading), not a line under the row */
  const badge = panel.node.querySelector('tr[data-key="3"] td[data-col="status"] .rt-status .tr-badge.alert');
  assert.equal(badge.textContent, '2');
  assert.equal(badge.getAttribute('aria-label'), '2 quality alerts');
  assert.equal(panel.node.querySelector('tr[data-detail="3"] .tr-badge.alert'), null);
  assert.match(badge.title, /Class car was never found\./);
  assert.equal(panel.node.querySelector('tr[data-key="2"] .tr-badge.alert'), null);
  assert.equal(panel.node.querySelector('tr[data-key="1"] .tr-badge.alert'), null);  // only a finished run has them
  ANSWERS['/api/projects/5/runs'] = { runs: [] };
  panel.node.remove();
});

test('#341: the alerts badge of a card is a button that opens the details of that run at its alerts', async () => {
  setMessages({
    'tr.alerts_badge_one': '{n} quality alert', 'tr.alerts_badge_other': '{n} quality alerts', 'tr.alerts': 'Quality alerts',
    'tr.alert.metric_zero': 'The main metric ({metric}) is zero.', 'tr.detail_title': 'Run {n}',
  }, 'en');
  const alerts = [{ code: 'metric_zero', params: { metric: 'map50' } }];
  const run = { number: 3, status: 'done', model: 'frcnn', mode: 'single', fold: null, alerts, warnings: [], config: {} };
  ANSWERS['/api/projects/5/runs'] = { runs: [run] };
  ANSWERS['/api/projects/5/runs/3'] = run;
  const panel = trainingPanel({ ctx, projectId: 5, renderStepper: () => {} });
  document.body.appendChild(panel.node);
  await withApi(async () => {
    panel.mount();
    await settle();
    const badge = panel.node.querySelector('tr[data-key="3"] .tr-badge.alert');
    assert.equal(badge.tagName, 'BUTTON');
    badge.click();
    await settle();
  });
  const detail = panel.node.querySelector('.tr-run-detail');
  assert.ok(detail, 'the detail of the run is open in the page (#4105)');
  assert.equal(detail.dataset.run, '3');
  assert.equal(document.activeElement.id, 'trd-alerts');   // focused (and scrolled to) the alerts section
  assert.match(detail.textContent, /main metric \(map50\) is zero/);
  closeRunDetail();
  delete ANSWERS['/api/projects/5/runs/3'];
  ANSWERS['/api/projects/5/runs'] = { runs: [] };
  panel.node.remove();
});

test('Repeat opens the new-run dialog filled with the configuration of the run (#327)', async () => {
  setMessages({ 'tr.reproduce': 'Repeat run', 'tr.repeat_note': 'Same as run {n}.' }, 'en');
  const saved = ANSWERS['/api/training/catalog'];
  const lr = { name: 'lr', kind: 'float', default: 0.01, min: 0, max: 1, help: 'Rate' };
  const ema = { name: 'ema', kind: 'bool', default: false, help: 'EMA' };
  const sampling = { name: 'sampling', kind: 'choice', default: 'uniform', choices: ['uniform', 'balanced'], help: 'Sampling', group: 'model' };
  const withParams = (m) => ({ ...m, params: [SPEC, lr, ema, sampling] });
  ANSWERS['/api/training/catalog'] = { models: [withParams(model('frcnn', 'torchvision')), withParams(model('retina', 'torchvision'))], common: [], metrics: {} };
  ANSWERS['/api/projects/5/runs'] = { runs: [{ number: 3, status: 'done', model: 'retina', mode: 'single', fold: null, warnings: [] }] };
  ANSWERS['/api/projects/5/runs/3'] = { number: 3, status: 'done', model: 'retina', device_choice: 'cpu',
    config: { dataset: 1, model: 'retina', start: 'finetune', mode: 'single', metric: 'map', fold: null, params: { epochs: 7, lr: 0.05, ema: true, sampling: 'balanced' }, grid: {} } };
  const panel = trainingPanel({ ctx, projectId: 5, renderStepper: () => {} });
  document.body.appendChild(panel.node);
  try {
    await withApi(async () => {
      panel.mount();
      await settle();
      assert.ok(menuLabels(panel, 3).includes('Repeat run'));
      openMenu(panel, 3);
      menuItem(panel, 3, 'Repeat run').click();
      await settle();
    });
    const dialog = document.querySelector('.tr-new-view');
    assert.ok(dialog, 'the new run opens instead of starting a run');
    assert.equal(dialog.querySelector('.tr-repeat-note').textContent, 'Same as run 3.');
    assert.equal(document.querySelector('input[name="tr-arch"]:checked').value, 'retina');
    assert.equal(document.getElementById('tr-start-finetune').checked, true);
    assert.equal(document.getElementById('tr-p-epochs').value, '7');
    assert.equal(document.getElementById('tr-p-lr').value, '0.05');
    assert.equal(document.getElementById('tr-p-ema').checked, true);
    assert.equal(document.getElementById('tr-p-sampling').value, 'balanced');
    await closeNew();
  } finally {
    ANSWERS['/api/training/catalog'] = saved;
    ANSWERS['/api/projects/5/runs'] = { runs: [] };
    delete ANSWERS['/api/projects/5/runs/3'];
    panel.node.remove();
  }
});

test('a finished run whose weights are gone says so and its save entry is off with the reason, also after a refused save (#2106)', async () => {
  const done = (number, extra = {}) => ({ number, status: 'done', model: 'frcnn', mode: 'single', warnings: [], ...extra });
  setMessages({ 'md.save': 'Save as model', 'md.no_weights': 'The weights went with the deleted model.' }, 'en');
  window.matchMedia = () => ({ matches: true });   // a phone: the model column folds away, so its save entry is in the menu
  ANSWERS['/api/projects/5/runs'] = { runs: [done(3, { has_weights: false }), done(2), done(1)] };
  const weightless = new Set();
  const panel = trainingPanel({ ctx: { ...ctx, weightless }, projectId: 5, renderStepper: () => {} });
  document.body.appendChild(panel.node);
  await withApi(async () => { panel.mount(); await settle(); });
  const note = (n) => panel.node.querySelector(`tr[data-detail="${n}"] .tr-noweights`);
  assert.equal(note(3).textContent, 'The weights went with the deleted model.');
  assert.equal(note(2), null);
  assert.equal(panel.node.querySelector('tr[data-key="3"] [data-act="save"]').disabled, true);
  assert.equal(panel.node.querySelector('tr[data-key="2"] [data-act="save"]').disabled, false);
  openMenu(panel, 3);
  assert.equal(menuItem(panel, 3, 'Save as model').getAttribute('aria-disabled'), 'true');
  assert.match(menuItem(panel, 3, 'Save as model').textContent, /weights went with the deleted model/);
  openMenu(panel, 3);
  weightless.add(2);   // a save of run 2 was refused: no weights
  await withApi(async () => { panel.show(); await settle(); });
  assert.ok(note(2), 'the note appears without reading the weights again');
  assert.equal(panel.node.querySelector('tr[data-key="2"] [data-act="save"]').disabled, true);
  ANSWERS['/api/projects/5/runs'] = { runs: [] };
  panel.node.remove();
  delete window.matchMedia;
});

test('#3963: the menu of a run has no Details (the name opens it) and no Save as model while the model column shows it', async () => {
  setMessages({ 'md.save': 'Save as model', 'tr.reproduce': 'Repeat run', 'tr.delete': 'Delete run' }, 'en');
  ANSWERS['/api/projects/5/runs'] = { runs: [{ number: 3, status: 'done', model: 'frcnn', mode: 'single', warnings: [] }] };
  const panel = trainingPanel({ ctx, projectId: 5, renderStepper: () => {} });
  document.body.appendChild(panel.node);
  await withApi(async () => { panel.mount(); await settle(); });
  const labels = menuLabels(panel, 3);
  assert.ok(labels.includes('Repeat run') && labels.includes('Delete run'));
  assert.ok(!labels.includes('Details') && !labels.includes('Save as model'));
  ANSWERS['/api/projects/5/runs'] = { runs: [] };
  panel.node.remove();
});

test('#336 #3051: the best finished run not saved yet fills "Save as model"; without one "New run" is the primary', async () => {
  assert.equal(leadRun([]), null);
  const done = (number, extra = {}) => ({ number, status: 'done', model: 'frcnn', mode: 'single', metric: 'map50_95', best: { value: 0.5 }, warnings: [], ...extra });
  const at = (value, extra = {}) => ({ best: { value }, ...extra });
  assert.equal(leadRun([done(3), done(2), done(1)]), 3, 'a tie: the newest');
  assert.equal(leadRun([done(4, at(0)), done(3, at(0.2)), done(2, at(0.54)), done(1, at(0.3))]), 2, 'the best value, not the newest');
  assert.equal(leadRun([done(2, at(0)), done(1, at(null))]), null, 'a run that did not learn never leads');
  assert.equal(leadRun([done(2, at(0.4, { metric: 'rmse' })), done(1, at(0.2, { metric: 'rmse' }))]), 1, 'an error: the lowest');
  assert.equal(leadRun([done(2, at(0.4, { metric: 'macro_f1' })), done(1, at(0.9, { metric: 'accuracy' }))]), 2, 'different metrics do not rank');
  assert.equal(leadRun([done(3, { model_number: 1 }), done(2)]), 2, 'a saved run has no Save button');
  assert.equal(leadRun([done(3, { has_weights: false }), done(2)], new Set()), 2, 'no weights: nothing to save');
  assert.equal(leadRun([done(3), done(2)], new Set([3])), 2);
  assert.equal(leadRun([{ number: 4, status: 'running' }, { number: 1, status: 'failed' }]), null);

  setMessages({ 'md.save': 'Save as model', 'tr.resume': 'Resume' }, 'en');
  ANSWERS['/api/projects/5/runs'] = { runs: [done(3), done(2), { number: 1, status: 'failed', model: 'frcnn', mode: 'single', checkpoint_epoch: 2, warnings: [] }] };
  const panel = trainingPanel({ ctx, projectId: 5, renderStepper: () => {} });
  document.body.appendChild(panel.node);
  await withApi(async () => {
    panel.mount();
    await settle();
  });
  const primaries = [...panel.node.querySelectorAll('.btn.primary')];
  assert.deepEqual(primaries.map((b) => b.closest('tr') && b.closest('tr').dataset.key), ['3']);
  assert.equal(panel.node.querySelector('tr[data-key="2"] [data-act="save"]').classList.contains('primary'), false);
  assert.ok(menuLabels(panel, 1).includes('Resume'));
  assert.equal(panel.node.querySelector('#tr-new').classList.contains('primary'), false);
  ANSWERS['/api/projects/5/runs'] = { runs: [done(3, { model_number: 1 })] };
  await withApi(async () => {
    panel.show();
    await settle();
  });
  assert.deepEqual([...panel.node.querySelectorAll('.btn.primary')].map((b) => b.id), ['tr-new']);
  ANSWERS['/api/projects/5/runs'] = { runs: [] };
  panel.node.remove();
});

test('a grid counts the compared models with the other dimensions, warns near the limit and sends `models` (#730)', async () => {
  setMessages({
    'tr.trainings_one': '{n} training', 'tr.trainings_other': '{n} trainings', 'tr.count_eq': '{total} = {parts}', 'tr.factor_models_one': '{n} model', 'tr.factor_models_other': '{n} models',
    'tr.factor_values_one': '{n} value of {name}', 'tr.factor_values_other': '{n} values of {name}', 'tr.near_limit_one': 'Close to {n}.', 'tr.near_limit_other': 'Close to {n}.', 'tr.trainings_max_one': 'Over {n}.', 'tr.trainings_max_other': 'Over {n}.', 'tr.grid_need': 'Give two values.', 'tr.p.lr': 'learning rate', 'tr.p.epochs': 'epochs',
    'tr.est_history_one': 'Time: {range}', 'tr.est_history_other': 'Time: {range}', 'tr.est_range': '{low} to {high}', 'tr.est_h_min': '{h} h {m} min', 'tr.est_h': '{h} h', 'tr.est_min': '{m} min', 'tr.est_under_minute': 'under 1 min',
    'tr.compare_models': 'Models to compare', 'tr.compare_other': '{n} models compared', 'tr.compare_one': '1 model', 'tr.compare_clear': 'Only the chosen',
  }, 'en');
  const saved = ANSWERS['/api/training/catalog'];
  const lr = { name: 'lr', kind: 'float', default: 0.01, min: 0, max: 1, help: 'Rate' };
  const sized = (variant) => ({ ...model(`net${variant}`, 'torchvision'), arch: 'Net', variant, params: [SPEC, lr] });
  ANSWERS['/api/training/catalog'] = { models: ['n', 's', 'm'].map(sized), common: [], metrics: {}, grid: { max: 12, warn_at: 9 } };
  const posts = [];
  const real = globalThis.fetch;
  const panel = trainingPanel({ ctx, projectId: 5, renderStepper: () => {} });
  document.body.appendChild(panel.node);
  try {
    globalThis.fetch = async (url, init = {}) => {
      if (init.method === 'POST') posts.push({ url, body: JSON.parse(init.body) });
      const plan = url === '/api/projects/5/training/plan';
      const body = plan ? { valid: true, error: null, count: 6, epochs: 60, download_mb: 0, estimate: { seconds: 5400, seconds_low: 4300, seconds_high: 7000, basis: 'history', runs: 2 }, review: { children: [], warnings: [], config_yaml: 'model: netn' } }
        : init.method === 'POST' ? { number: 9 } : ANSWERS[url.split('?')[0]];
      return { ok: body !== undefined, status: body !== undefined ? 200 : 404, text: async () => JSON.stringify(body ?? {}) };
    };
    panel.startWith(1);
    await settle();
    const compare = document.querySelector('[data-testid="tr-compare"]');
    assert.ok(compare.closest('.tr-cmp-wrap').hidden, 'models are not a dimension of a single run');
    const grid = document.getElementById('tr-mode-grid');
    grid.checked = true;
    grid.dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.equal(compare.closest('.tr-cmp-wrap').hidden, false);
    const count = document.querySelector('[data-testid="tr-count"]');
    const start = document.querySelector('#tr-start');
    assert.equal(count.textContent, 'Give two values.');
    assert.equal(start.disabled, true);
    const tick = (id, on = true) => { const box = compare.querySelector(`input[value="${id}"]`); box.checked = on; box.dispatchEvent(new window.Event('change', { bubbles: true })); };
    tick('nets');
    assert.equal(count.textContent, '2 trainings');
    tick('netm');
    assert.equal(count.textContent, '3 trainings');
    const rate = document.getElementById('tr-p-lr');
    rate.value = '0.01, 0.001';
    rate.dispatchEvent(new window.Event('input'));
    assert.equal(count.textContent, '6 trainings = 3 models × 2 values of learning rate');
    assert.ok(count.classList.contains('ok'));
    rate.value = '0.01, 0.001, 0.0001';
    rate.dispatchEvent(new window.Event('input'));
    assert.equal(count.textContent, '9 trainings = 3 models × 3 values of learning rate · Close to 12.');
    assert.ok(count.classList.contains('warn'));
    assert.equal(start.disabled, false);
    rate.value = '0.01, 0.001, 0.0001, 0.00001';
    rate.dispatchEvent(new window.Event('input'));
    assert.match(count.textContent, /^12 trainings/);
    tick('netn', false);   // the chosen model stays: it cannot be unticked
    assert.equal(compare.querySelector('input[value="netn"]').disabled, true);
    rate.value = '0.01, 0.001, 0.0001, 0.00001, 0.000001';
    rate.dispatchEvent(new window.Event('input'));
    assert.match(count.textContent, /Over 12\.$/);
    assert.equal(start.disabled, true, 'over the limit keeps Start off');
    rate.value = '0.01, 0.001';
    rate.dispatchEvent(new window.Event('input'));
    await until(() => document.querySelector('[data-testid="tr-estimate"]').textContent === 'Time: 1 h 10 min to 1 h 55 min', { message: 'the estimate follows the new rates' });
    assert.equal(document.querySelector('[data-testid="tr-estimate"]').textContent, 'Time: 1 h 10 min to 1 h 55 min');
    const asked = posts.filter((p) => p.url.endsWith('/training/plan')).pop();
    assert.deepEqual(asked.body.models, ['netn', 'nets', 'netm']);
    assert.deepEqual(asked.body.grid, { lr: [0.01, 0.001] });
    assert.equal('epochs' in asked.body.params, false, 'a value left at the default stays out so every model keeps its own');
    await until(() => !document.querySelector('[data-testid="tr-review"]').hidden, { message: 'the review of the plan, folded under the steps (#957, #4098)' });
    start.click();   // one click starts the run (#4098): no review step before it
    await settle();
    const made = posts.find((p) => p.url === '/api/projects/5/runs');
    assert.equal(made.body.mode, 'grid');
    assert.deepEqual(made.body.models, ['netn', 'nets', 'netm']);
  } finally {
    globalThis.fetch = real;
    ANSWERS['/api/training/catalog'] = saved;
    panel.node.remove();
  }
});

test('a grid that compared models names them in the ranking, marks a partial result and says where it stopped (#730)', async () => {
  setMessages({
    'tr.detail_title': 'Run {n}', 'tr.models_count_other': '{n} models', 'tr.partial': 'Partial', 'tr.partial_help': 'Only finished trainings are ranked.', 'tr.model': 'Model', 'tr.params_m': 'Parameters (M)',
    'tr.stopped_at_one': 'Stopped at {name}: {n} not started.', 'tr.stopped_at_other': 'Stopped at {name}: {n} not started.', 'tr.st_skipped': 'Not started', 'tr.ranking': 'Ranking',
    'tr.trainings_one': '{n} training', 'tr.trainings_other': '{n} trainings',
  }, 'en');
  const child = (id, combo, mdl, status, extra = {}) => ({ id, combo, fold: null, model: mdl, values: { model: mdl }, status, ...extra });
  const kids = [child('c1', 0, 'frcnn', 'done', { best: { value: 0.5 } }), child('c2', 1, 'retina', 'failed', { error: 'boom' }), child('c3', 2, 'yolo', 'skipped')];
  const run = { number: 4, status: 'failed', model: 'frcnn', models: ['frcnn', 'retina', 'yolo'], mode: 'grid', fold: null, trainings: 3, warnings: [], stopped_at: 'c2', best_child: 'c1',
    children: kids, results: { partial: true, metric: 'map', best_combo: 0, ranking: [{ combo: 0, rank: 1, mean: 0.5, std: 0, children: ['c1'], scores: { c1: 0.5 }, values: { model: 'frcnn' }, model: 'frcnn', params_m: 41.8 }] },
    config: { models: ['frcnn', 'retina', 'yolo'], mode: 'grid' } };
  ANSWERS['/api/projects/5/runs'] = { runs: [run] };
  ANSWERS['/api/projects/5/runs/4'] = run;
  const panel = trainingPanel({ ctx, projectId: 5, renderStepper: () => {} });
  document.body.appendChild(panel.node);
  await withApi(async () => {
    panel.mount();
    await settle();
    assert.match(panel.node.querySelector('tr[data-key="4"]').textContent, /3/);
    const open = panel.node.querySelector('tr[data-key="4"] [data-act="detail"]');
    open.click();
    await settle();
  });
  const detail = panel.node.querySelector('.tr-run-detail');
  assert.ok(detail.querySelector('[data-testid="tr-partial"]'));
  assert.match(detail.querySelector('[data-testid="tr-stopped"]').textContent, /Stopped at frcnn|Stopped at retina/);
  assert.match(detail.querySelector('[data-testid="tr-stopped"]').textContent, /1 not started/);
  const heads = [...detail.querySelectorAll('table.tr-rank th')].map((th) => th.textContent);
  assert.ok(heads.includes('Model') && heads.includes('Parameters (M)'));
  assert.match(detail.querySelector('table.tr-rank tbody').textContent, /41\.8/);
  closeRunDetail();
  delete ANSWERS['/api/projects/5/runs/4'];
  ANSWERS['/api/projects/5/runs'] = { runs: [] };
  panel.node.remove();
});

test('#866: the runs show as a table, filtered by tag, with the CSV of the runs', async () => {
  setMessages({ 'rt.count_of_one': '{matched} of {n} run', 'rt.count_of_other': '{matched} of {n} runs' }, 'en');
  const runs = [
    { number: 1, status: 'done', model: 'yolo', name: 'baseline', tags: ['a'], best: { value: 0.5 } },
    { number: 2, status: 'done', model: 'yolo', name: 'second', tags: ['b'], best: { value: 0.6 } },
  ];
  const saved = ANSWERS['/api/projects/5/runs'];
  ANSWERS['/api/projects/5/runs'] = { runs };
  try {
    await withApi(async () => {
      const panel = trainingPanel({ ctx, projectId: 5, renderStepper: () => {} });
      document.body.replaceChildren(panel.node);
      panel.mount();
      await settle();
      const rows = () => [...panel.node.querySelectorAll('.rt-table tbody tr')].map((tr) => tr.dataset.key);
      assert.deepEqual(rows(), ['2', '1']);
      assert.match(panel.node.querySelector('#tr-runs-csv').getAttribute('href'), /\/api\/projects\/5\/runs\.csv\?lang=/);
      panel.node.querySelector('.rt-tag-filter [data-tag="a"]').click();
      await settle();   // the server filters (#1775)
      assert.deepEqual(rows(), ['1']);
      assert.equal(panel.node.querySelector('.rt-count').textContent, '1 of 2 runs');
      assert.match(panel.node.querySelector('#tr-runs-csv').getAttribute('href'), /&sort=number&desc=true&tag=a$/, 'the CSV keeps the runs of the table');
      assert.equal(panel.node.querySelector('[data-view]'), null);   // the cards are gone: one view
      panel.node.remove();
    });
  } finally {
    ANSWERS['/api/projects/5/runs'] = saved;
  }
});

test('#980: the best result of a run over the folds says why its mean is optimistic', async () => {
  setMessages({ 'tr.mean_of_folds': 'mean over the folds', 'tr.folds_optimistic': 'Optimistic.' }, 'en');
  const runs = [{ number: 1, status: 'done', model: 'yolo', fold: 'all', tags: [], best: { value: 0.5 } }, { number: 2, status: 'done', model: 'yolo', tags: [], best: { value: 0.6 } }];
  const saved = ANSWERS['/api/projects/5/runs'];
  ANSWERS['/api/projects/5/runs'] = { runs };
  try {
    await withApi(async () => {
      const panel = trainingPanel({ ctx, projectId: 5, renderStepper: () => {} });
      document.body.replaceChildren(panel.node);
      panel.mount();
      await settle();
      const best = (n) => panel.node.querySelector(`tr[data-key="${n}"] .rt-fold`);
      assert.match(best(1).title, /mean over the folds\. Optimistic\./);
      assert.equal(best(2), null);
      panel.node.remove();
    });
  } finally {
    ANSWERS['/api/projects/5/runs'] = saved;
  }
});

test('#1045: the strip and the table name the metric the runs used, with the same decimals on every row', async () => {
  setMessages({ 'rs.best': 'Best {metric}', 'rt.best': 'Best result', 'tr.metric.map': 'mAP50-95', 'tr.metric.map50': 'mAP50', 'rt.run': 'Run', 'run.name': 'run-{n}' }, 'en');
  const runs = [
    { number: 1, status: 'done', model: 'yolo', metric: 'map50', tags: [], best: { value: 0.41 } },
    { number: 2, status: 'done', model: 'yolo', metric: 'map50', tags: [], best: { value: 0.612 } },
  ];
  const saved = ANSWERS['/api/projects/5/runs'];
  ANSWERS['/api/projects/5/runs'] = { runs };
  try {
    await withApi(async () => {
      const panel = trainingPanel({ ctx, projectId: 5, renderStepper: () => {} });
      document.body.replaceChildren(panel.node);
      panel.mount();
      await settle();
      assert.match(panel.node.querySelector('[data-stat="best"] .rt-stat-k').textContent, /Best mAP50$/);   // not the model's default, mAP50-95
      assert.match(panel.node.querySelector('[data-stat="best"] .rt-stat-v').textContent, /^0\.612$/);
      assert.ok([...panel.node.querySelectorAll('.rt-table th')].some((th) => th.textContent.includes('mAP50') && !th.textContent.includes('50-95')));
      const cells = [...panel.node.querySelectorAll('.rt-table tbody td')].map((td) => td.textContent.trim()).filter((x) => /^0\.\d+/.test(x)).map((x) => x.slice(0, 5));
      assert.deepEqual(cells.sort(), ['0.410', '0.612']);
      panel.node.remove();
    });
  } finally {
    ANSWERS['/api/projects/5/runs'] = saved;
  }
});

test('#986: an instance project opens with the instance models and a Tipo; the semantic ones only after the change', async () => {
  setMessages({ 'field.task': 'Type', 'tr.kind.instance': 'Instance', 'tr.kind.semantic': 'Semantic', 'tr.family.smp': 'smp',
    'tr.kind_semantic_note': 'The mask of each class is made from the annotated objects.' }, 'en');
  const saved = ANSWERS['/api/training/catalog'];
  const seg = (id, family, kind) => ({ ...model(id, family), task_kind: kind, metrics: [kind === 'instance' ? 'map' : 'miou'], default_metric: kind === 'instance' ? 'map' : 'miou' });
  ANSWERS['/api/training/catalog'] = { models: [seg('maskrcnn', 'torchvision', 'instance'), seg('yoloseg', 'ultralytics', 'instance'),
    seg('deeplab', 'torchvision', 'semantic'), seg('unet', 'smp', 'semantic')], common: [], metrics: {} };
  const urls = [];
  const real = globalThis.fetch;
  for (const mode of ['instance', 'semantic']) {
    const sctx = { ...ctx, project: { id: 5, task: 'segmentation', capabilities: CAPABILITIES.segmentation, segmentation_mode: mode, classes: ['a'] } };
    const panel = trainingPanel({ ctx: sctx, projectId: 5, renderStepper: () => {} });
    document.body.appendChild(panel.node);
    try {
      await withApi(async () => {
        const answer = globalThis.fetch;
        globalThis.fetch = async (url, init) => { urls.push(url); return answer(url, init); };
        panel.startWith(1);
        await settle();
      });
      const families = () => [...document.querySelectorAll('input[name="tr-family"]')].map((o) => o.value);
      const archs = () => [...document.querySelectorAll('input[name="tr-arch"]')].map((o) => o.value);
      const metrics = () => [...document.getElementById('tr-metric').options].map((o) => o.value);
      if (mode === 'instance') {
        assert.equal(document.getElementById('tr-kind-instance').checked, true);
        assert.equal(document.getElementById('tr-kind-note').hidden, true);
        assert.deepEqual(families(), ['torchvision', 'ultralytics']);
        assert.deepEqual(archs(), ['maskrcnn']);
        assert.deepEqual(metrics(), ['map']);
        const semantic = document.getElementById('tr-kind-semantic');
        semantic.checked = true;
        semantic.dispatchEvent(new window.Event('change'));
        assert.equal(document.getElementById('tr-kind-note').hidden, false);
        assert.deepEqual(families(), ['torchvision', 'smp']);   // never one list with both kinds
        assert.deepEqual(archs(), ['deeplab']);
        assert.deepEqual(metrics(), ['miou']);
      } else {
        assert.equal(document.getElementById('tr-kind-field'), null, 'a semantic project has no Tipo');
        assert.ok(urls.some((u) => u.includes('segmentation_mode=semantic')), 'the catalogue is asked for the mode');
      }
    } finally {
      await closeNew();
      panel.node.remove();
    }
  }
  globalThis.fetch = real;
  ANSWERS['/api/training/catalog'] = saved;
});

test('#1090: a refused Start (licence not accepted) shows its reason beside the button, in view (#4098)', async () => {
  const panel = trainingPanel({ ctx, projectId: 5, renderStepper: () => {} });
  document.body.appendChild(panel.node);
  const real = globalThis.fetch;
  try {
    await withApi(async () => {
      panel.startWith(1);
      await settle();
    });
    globalThis.fetch = async () => ({ ok: false, status: 400, text: async () => JSON.stringify({ code: 'licence_not_accepted', detail: 'The AGPL-3.0 licence must be accepted.', params: {} }) });
    const form = document.querySelector('.tr-new-view form');
    form.dispatchEvent(new window.Event('submit', { cancelable: true }));
    await settle();
    const error = form.querySelector('.tr-side-actions > .tr-form-error:not(.tr-blocked)');
    assert.ok(error, 'the message sits under the button, in the column "This run"');
    assert.equal(error.hidden, false);
    assert.match(error.textContent, /licence/i);
  } finally {
    globalThis.fetch = real;
    await closeNew();
    panel.node.remove();
  }
});

test('#1106: the detail of a finished run has "Save as model" and "Repeat", or the link to the model it became', async () => {
  setMessages({ 'md.save': 'Save as model', 'tr.reproduce': 'Repeat run', 'md.saved_as': 'Saved as m{n}' }, 'en');
  const run = (number, extra = {}) => ({ number, status: 'done', model: 'frcnn', mode: 'single', warnings: [], config: { model: 'frcnn', dataset: 1 }, ...extra });
  ANSWERS['/api/projects/5/runs'] = { runs: [run(1), run(2, { model_number: 3 })] };
  ANSWERS['/api/projects/5/runs/1'] = run(1);
  ANSWERS['/api/projects/5/runs/2'] = run(2, { model_number: 3 });
  const panel = trainingPanel({ ctx, projectId: 5, renderStepper: () => {} });
  document.body.appendChild(panel.node);
  try {
    await withApi(async () => {
      panel.mount();
      await settle();
      panel.node.querySelector('tr[data-key="1"] [data-act="detail"]').click();
      await settle();
      const first = panel.node.querySelector('.tr-run-detail');
      assert.ok(first.querySelector('.tr-detail-actions [data-act="save"]'));
      assert.ok(first.querySelector('.tr-detail-actions .tr-repeat-menu'), 'Repeat ▾ holds Repeat run and Repeat with 5 seeds (#4105)');
      assert.equal(panel.node.querySelector('tr[data-key="1"]').classList.contains('is-open'), true, 'the row of the run shown is marked');
      panel.node.querySelector('tr[data-key="2"] [data-act="detail"]').click();   // another run replaces the one shown
      await settle();
      const second = panel.node.querySelector('.tr-run-detail');
      assert.equal(second.dataset.run, '2');
      assert.equal(panel.node.querySelectorAll('.tr-run-detail').length, 1);
      assert.equal(second.querySelector('.tr-detail-actions [data-act="save"]'), null);
      assert.match(second.querySelector('.tr-detail-actions [data-act="model"]').textContent, /Saved as m3/);
      closeRunDetail();
    });
  } finally {
    delete ANSWERS['/api/projects/5/runs/1'];
    delete ANSWERS['/api/projects/5/runs/2'];
    ANSWERS['/api/projects/5/runs'] = { runs: [] };
    panel.node.remove();
  }
});

test('#4624: a running and a paused run have the same Repeat ▾ as a finished one; the seeds say why they are off; a paused run can be deleted from its detail', async () => {
  setMessages({ 'tr.reproduce': 'Repeat run', 'tr.repeat_menu': 'Repeat', 'tr.replicas_repeat_one': 'Repeat with {n} seed', 'tr.replicas_repeat_other': 'Repeat with {n} seeds', 'tr.replicas_repeat_off': 'Only for a finished single run.', 'tr.delete': 'Delete run' }, 'en');
  const run = (number, extra = {}) => ({ number, model: 'frcnn', mode: 'single', warnings: [], config: { model: 'frcnn', dataset: 1 }, ...extra });
  ANSWERS['/api/projects/5/runs'] = { runs: [run(1, { status: 'running', epoch: 2, epochs: 9 }), run(2, { status: 'cancelled', paused: true, checkpoint_epoch: 2 })] };
  ANSWERS['/api/projects/5/runs/1'] = run(1, { status: 'running', epoch: 2, epochs: 9 });
  ANSWERS['/api/projects/5/runs/2'] = run(2, { status: 'cancelled', paused: true, checkpoint_epoch: 2 });
  const panel = trainingPanel({ ctx, projectId: 5, renderStepper: () => {} });
  document.body.appendChild(panel.node);
  try {
    await withApi(async () => {
      panel.mount();
      await settle();
      for (const n of ['1', '2']) {
        panel.node.querySelector(`tr[data-key="${n}"] [data-act="detail"]`).click();
        await settle();
        const detail = panel.node.querySelector('.tr-run-detail');
        const menu = detail.querySelector('.tr-detail-actions .tr-repeat-menu');
        assert.ok(menu, `run ${n}: Repeat ▾, as a finished run`);
        menu.click();
        const seeds = [...detail.querySelectorAll('[role="menuitem"]')].find((x) => /seeds/.test(x.textContent));
        assert.equal(seeds.getAttribute('aria-disabled') === 'true' || seeds.disabled === true, true, 'the seeds need a finished single run');
        assert.equal(detail.querySelector('[data-act="delete"]') != null, n === '2', 'Delete run only once it stopped');
        closeRunDetail();
      }
    });
  } finally {
    delete ANSWERS['/api/projects/5/runs/1'];
    delete ANSWERS['/api/projects/5/runs/2'];
    ANSWERS['/api/projects/5/runs'] = { runs: [] };
    panel.node.remove();
  }
});

test('#1110: in a grid the number fields say how to separate the values, and "two values" is under the field', async () => {
  setMessages({ 'tr.grid_need': 'Give two values.', 'tr.grid_field_help': 'Separate with commas, e.g. {example}.' }, 'en');
  const saved = ANSWERS['/api/training/catalog'];
  const lr = { name: 'lr', kind: 'float', default: 0.01, min: 0, max: 1, help: 'Rate' };
  ANSWERS['/api/training/catalog'] = { models: [{ ...model('frcnn', 'torchvision'), params: [SPEC, lr] }], common: [], metrics: {} };
  const panel = trainingPanel({ ctx, projectId: 5, renderStepper: () => {} });
  document.body.appendChild(panel.node);
  try {
    await withApi(async () => {
      panel.startWith(1);
      await settle();
      assert.equal(document.getElementById('tr-list-help'), null, 'a single run takes one value');
      const grid = document.getElementById('tr-mode-grid');
      grid.checked = true;
      grid.dispatchEvent(new window.Event('change', { bubbles: true }));
      assert.equal(document.querySelectorAll('#tr-list-help').length, 1, 'said once, not under every field');
      assert.match(document.getElementById('tr-list-help').textContent, /Separate with commas, e\.g\. 0\.1, 0\.2\./);
      assert.match(document.getElementById('tr-p-lr').getAttribute('aria-describedby'), /tr-list-help/);
      assert.equal(document.getElementById('tr-p-epochs-err').textContent, '', 'said once, in the footer (#2521)');
      assert.equal(document.querySelector('.tr-new-view .tr-count-foot').textContent, 'Give two values.');
      assert.equal(document.querySelector('.tr-new-view .tr-combos:not(.tr-count-foot)').hidden, true);
      assert.equal(document.getElementById('tr-p-epochs').getAttribute('aria-invalid'), null, 'no red before the person acts (#3177)');
      assert.equal(document.querySelector('.tr-new-view .tr-count-foot').classList.contains('bad'), false);
      document.getElementById('tr-p-lr').dispatchEvent(new window.Event('focusout', { bubbles: true }));   // leaves a field
      assert.equal(document.querySelector('.tr-new-view .tr-count-foot').classList.contains('bad'), true, 'red once a field was left');
      assert.equal(document.getElementById('tr-p-epochs').getAttribute('aria-invalid'), 'true');
      await closeNew();
    });
  } finally {
    ANSWERS['/api/training/catalog'] = saved;
    panel.node.remove();
  }
});

test('#1772: a read while a row menu is open keeps the menu and updates only the progress; the header splits the queue', async () => {
  setMessages({ 'rs.running': '{n} running', 'rs.queued': '{n} queued', 'tr.cancel': 'Cancel run' }, 'en');
  const run = (epoch, best) => ({ number: 2, status: 'running', phase: 'training', model: 'frcnn', mode: 'single', epoch, epochs: 10, started: '2026-01-01T00:00:00Z', best, warnings: [] });
  const queued = { number: 3, status: 'queued', model: 'frcnn', mode: 'single', warnings: [] };
  ANSWERS['/api/projects/5/runs'] = { runs: [queued, run(1, null)] };
  const panel = trainingPanel({ ctx, projectId: 5, renderStepper: () => {} });
  document.body.appendChild(panel.node);
  try {
    await withApi(async () => {
      panel.mount();
      await settle();
      assert.match(panel.node.querySelector('[data-stat="runs"]').textContent, /1 running · 1 queued/);
      openMenu(panel, 2);
      ANSWERS['/api/projects/5/runs'] = { runs: [queued, run(3, { epoch: 3, value: 0.5 })] };
      await panel.show();
      assert.ok(menuItem(panel, 2, 'Cancel run'), 'the menu stays open');
      assert.equal(panel.node.querySelector('tr[data-key="2"] progress').value, 30);
      openMenu(panel, 2);   // closes it: the whole table is drawn a moment later, with the new best result
      await until(() => /0\.5/.test(panel.node.querySelector('tr[data-key="2"] td[data-col="best"]').textContent), { message: 'the table is drawn again with the best result' });
      assert.match(panel.node.querySelector('tr[data-key="2"] td[data-col="best"]').textContent, /0\.5/);
    });
  } finally {
    ANSWERS['/api/projects/5/runs'] = { runs: [] };
    panel.node.remove();
  }
});

test('#1958: of the queued runs only the next one is announced to screen readers', async () => {
  setMessages({ 'tr.run_n': 'Run {n}', 'queue.position': 'Waiting · #{n}' }, 'en');
  const waiting = (number, position) => ({ number, status: 'queued', queue_position: position, model: 'frcnn', mode: 'single', warnings: [] });
  ANSWERS['/api/projects/5/runs'] = { runs: [waiting(3, 1), waiting(2, 2), waiting(1, 3)] };
  const panel = trainingPanel({ ctx, projectId: 5, renderStepper: () => {} });
  document.body.appendChild(panel.node);
  try {
    await withApi(async () => {
      panel.mount();
      await settle();
      assert.equal(panel.node.querySelector('.sr-only[aria-live]').textContent, 'Run 3: Waiting · #1');
    });
  } finally {
    ANSWERS['/api/projects/5/runs'] = { runs: [] };
    panel.node.remove();
  }
});

test('#1987: the language switch draws the cards and the table again, so their numbers take the separators of the language', async () => {
  const runs = [{ number: 1, status: 'done', model: 'yolo', name: 'baseline', tags: [], best: { value: 0.5 } }];
  const saved = ANSWERS['/api/projects/5/runs'];
  ANSWERS['/api/projects/5/runs'] = { runs };
  try {
    await withApi(async () => {
      const panel = trainingPanel({ ctx, projectId: 5, renderStepper: () => {} });
      document.body.replaceChildren(panel.node);
      panel.mount();
      await settle();
      assert.match(panel.node.textContent, /0\.500/);
      setMessages({}, 'pt-BR');
      document.dispatchEvent(new window.CustomEvent('al-language', { detail: { language: 'pt' } }));
      assert.match(panel.node.textContent, /0,500/);
      assert.doesNotMatch(panel.node.textContent, /0\.500/);
      setMessages({}, 'en');
      panel.node.remove();
    });
  } finally {
    ANSWERS['/api/projects/5/runs'] = saved;
  }
});

test('#2304: an address #training/run/N opens the detail of that run, and closing it leaves the step', async () => {
  setMessages({ 'tr.detail_title': 'Run {n}' }, 'en');
  const run = { number: 3, status: 'done', model: 'frcnn', mode: 'single', fold: null, alerts: [], warnings: [], config: {} };
  ANSWERS['/api/projects/5/runs'] = { runs: [run, { ...run, number: 4 }] };
  ANSWERS['/api/projects/5/runs/3'] = run;
  window.location.hash = '#training/run/3';
  const panel = trainingPanel({ ctx: { ...ctx, tab: 'training' }, projectId: 5, renderStepper: () => {} });
  document.body.appendChild(panel.node);
  await withApi(async () => {
    panel.mount();
    await settle();
    await settle();
  });
  const detail = () => panel.node.querySelector('.tr-run-detail');
  assert.ok(detail(), 'the link opened the detail');
  assert.equal(window.location.hash, '#training/run/3');
  const other = { ...run, number: 4 };
  ANSWERS['/api/projects/5/runs/4'] = other;
  window.location.hash = '#training/run/4';   // Back or Forward to the address of another run while a detail is open
  window.dispatchEvent(new window.HashChangeEvent('hashchange'));
  await withApi(async () => { await settle(); await settle(); });
  assert.equal(detail()?.dataset.run, '4', 'the detail follows the address');
  window.location.hash = '#training/run/3';
  window.dispatchEvent(new window.HashChangeEvent('hashchange'));
  await withApi(async () => { await settle(); await settle(); });
  assert.equal(detail()?.dataset.run, '3');
  /* ↑ on the name of run 3 in the list (newest first): the detail follows to run 4, the address is replaced (#4105) */
  const name = (n) => panel.node.querySelector(`tr[data-key="${n}"] .rt-open`);
  name(3).dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
  await withApi(async () => { await settle(); await settle(); });
  assert.equal(detail()?.dataset.run, '4', 'the arrows move the detail');
  assert.equal(window.location.hash, '#training/run/4');
  assert.equal(document.activeElement, name(4), 'the focus stays on the list');
  detail().querySelector('[data-act="close"]').click();
  await settle();
  assert.equal(detail(), null);
  assert.equal(window.location.hash, '#training', 'the address no longer names the run');
  ANSWERS['/api/projects/5/runs'] = { runs: [] };
  panel.node.remove();
});

test('#2490: a line says what the star means, and once a run is saved as a model the step says the way on, which stays', async () => {
  setMessages({ 'rt.star_legend': 'Best value among the finished runs shown.', 'next.label': 'Next step', 'next.go': 'Go to {step}', 'step.models': 'Models' }, 'en');
  const done = (number, extra = {}) => ({ number, status: 'done', model: 'frcnn', mode: 'single', warnings: [], best: { value: 0.5 }, ...extra });
  const opened = [];
  const panel = trainingPanel({ ctx, projectId: 5, renderStepper: () => {}, showTab: (tab, scroll) => opened.push([tab, scroll]) });
  document.body.appendChild(panel.node);
  ANSWERS['/api/projects/5/runs'] = { runs: [done(1)] };
  await withApi(async () => { panel.mount(); await settle(); });
  assert.equal(panel.node.querySelector('.rt-star-legend'), null, 'one run alone is not the best of anything (#2521)');
  assert.equal(panel.node.querySelector('.dt-best'), null);
  ANSWERS['/api/projects/5/runs'] = { runs: [done(1), done(2, { best: { value: 0.4 } })] };
  await withApi(async () => { panel.show(); await settle(); });
  assert.equal(panel.node.querySelector('.rt-star-legend').textContent.trim(), '★ Best value among the finished runs shown.');
  assert.equal(panel.node.querySelector('.rt-next .next-step'), null, 'nothing saved yet: no way on');
  ANSWERS['/api/projects/5/runs'] = { runs: [done(1, { model_number: 1 }), done(2)] };
  await withApi(async () => { panel.show(); await settle(); });
  panel.node.querySelector('.rt-next [data-act="next-step"]').click();
  assert.deepEqual(opened, [['models', true]]);
  ANSWERS['/api/projects/5/runs'] = { runs: [] };
  panel.node.remove();
});

test('#4048: on a phone the runs table fits the screen and the X of a run stays on the line of its title', () => {
  const css = ['training.css', 'training-results.css']
    .map((name) => readFileSync(new URL(`../../../../src/activelabel/web/static/css/${name}`, import.meta.url), 'utf8')).join('\n');
  const phone = css.split('@media (max-width: 767px)').slice(1).join('\n');
  assert.match(phone, /\.rt-table th\[data-col="status"\], \.rt-table td\[data-col="status"\] \{ min-width: 0; \}/);
  assert.match(phone, /\.rt-table td\[data-col="status"\] \.rt-status \{ flex-wrap: wrap;/);
  assert.match(phone, /\.rt-table th\[data-col="best"\], \.rt-table td\[data-col="best"\] \{ min-width: 4\.5rem; \}/);
  assert.match(phone, /\.tr-detail-head > \.icon-btn \{ order: 1; \}/);
  assert.match(phone, /\.tr-detail-head > \.tr-detail-actions \{ order: 2; flex-basis: 100%; \}/);
});
