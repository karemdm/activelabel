import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage, Event: window.Event,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
window.localStorage.setItem('al-runs-view', 'cards');   // these tests read the cards; the table has its own (#866)
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { trainingPanel, leadRun, scheduleClash, startHelpText, listWithoutSeparator, listExample, effectiveBatch, reproducibilityRows, tilingText } = await import('../../../src/activelabel/web/static/js/cv/training.js');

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

/** Calls fn with the API answering from ANSWERS by path. */
async function withApi(fn) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const body = ANSWERS[url.split('?')[0]];
    return { ok: body !== undefined, status: body !== undefined ? 200 : 404, text: async () => JSON.stringify(body ?? {}) };
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = real;
  }
}

const ctx = { project: { id: 5, task: 'detection', classes: ['a'] }, jobs: [], panels: {}, watchers: [], weightless: new Set() };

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
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  const family = document.getElementById('tr-family');
  assert.ok(family, 'the family list is in the dialog');
  const options = Object.fromEntries([...family.options].map((o) => [o.value, o]));
  assert.equal(options.torchvision.disabled, false);
  assert.equal(options.timm, undefined, 'timm has no detection model here, so it is not listed');
  assert.equal(options.ultralytics.disabled, true);
  assert.match(options.ultralytics.textContent, /needs its AGPL-3.0 licence/);
  assert.equal(document.querySelector('[data-act="licence-ultralytics"]').textContent, 'Accept AGPL-3.0…');
  /* #632: the models without an architecture of their own are one architecture each */
  assert.deepEqual([...document.getElementById('tr-arch').options].map((o) => o.value), ['frcnn', 'retina']);
  document.querySelector('dialog[open]').close();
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
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    const warning = document.getElementById('tr-cpu-warning');
    assert.equal(warning.hidden, false, 'automatic on a computer without a GPU is the CPU');
    assert.match(warning.textContent, /RegNetY 128GF has 644.8 M parameters/);
    const arch = document.getElementById('tr-arch');
    arch.value = 'ResNet';
    arch.dispatchEvent(new window.Event('change'));
    assert.equal(warning.hidden, true, 'a small model: nothing to say');
  } finally {
    ANSWERS['/api/training/catalog'] = saved;
    document.querySelector('dialog[open]') && document.querySelector('dialog[open]').close();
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
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    const epochs = document.getElementById('tr-p-epochs');
    epochs.value = '30';
    epochs.dispatchEvent(new window.Event('input'));
    const m = document.querySelector('input[name="tr-size"][value="netm"]');
    m.checked = true;
    m.dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.equal(document.getElementById('tr-p-epochs').value, '30');
    assert.equal(document.getElementById('tr-model-changes').textContent, '');
    document.querySelector('dialog[open]').close();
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
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  const epochs = document.getElementById('tr-p-epochs');
  const why = document.querySelector('dialog[open] .tr-blocked');
  assert.ok(why.hidden, 'nothing to fix at first');
  epochs.value = '0';
  epochs.dispatchEvent(new window.Event('input'));
  const start = document.querySelector('dialog[open] button[type="submit"]');
  assert.equal(start.disabled, true);
  assert.equal(why.hidden, false);
  assert.equal(why.textContent, 'To start, fix: Epochs.');
  epochs.value = '3';
  epochs.dispatchEvent(new window.Event('input'));
  assert.equal(start.disabled, false);
  assert.ok(why.hidden);
  document.querySelector('dialog[open]').close();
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
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    const size = document.getElementById('tr-p-image_size');
    size.value = '300';
    size.dispatchEvent(new window.Event('input'));
    assert.equal(document.getElementById('tr-p-image_size-err').textContent, '300 is not a multiple of 32.');
    assert.equal(document.querySelector('dialog[open] button[type="submit"]').disabled, true);
    size.value = '320';
    size.dispatchEvent(new window.Event('input'));
    assert.equal(document.querySelector('dialog[open] button[type="submit"]').disabled, false);
  } finally {
    models[0].params = before;
    document.querySelector('dialog[open]')?.close();
    panel.node.remove();
  }
});

test('a failed run says why and warns in the interface language, and offers Resume when it has a checkpoint (#560)', async () => {
  setMessages({
    'error.training_failed': 'The training stopped with an error.', 'tr.warn.batch_halved': 'Batch {from} → {to}.', 'tr.resume': 'Resume',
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
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  const failed = panel.node.querySelector('#run-2');
  assert.equal(failed.querySelector('.tr-fail').textContent, 'The training stopped with an error.');
  assert.deepEqual([...failed.querySelectorAll('.tr-warnings li')].map((li) => li.textContent), ['Batch 16 → 8.', 'old text']);
  assert.equal(failed.querySelector('[data-act="resume"]').textContent, 'Resume');
  assert.equal(panel.node.querySelector('#run-1 [data-act="resume"]'), null);  // a grid resumes later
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
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  const badge = panel.node.querySelector('#run-3 .tr-badge.alert');
  assert.equal(badge.textContent, '2 quality alerts');
  assert.match(badge.title, /Class car was never found\./);
  assert.equal(panel.node.querySelector('#run-2 .tr-badge.alert'), null);
  assert.equal(panel.node.querySelector('#run-1 .tr-badge.alert'), null);  // only a finished run has them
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
    await new Promise((resolve) => setTimeout(resolve, 50));
    const badge = panel.node.querySelector('#run-3 .tr-badge.alert');
    assert.equal(badge.tagName, 'BUTTON');
    badge.click();
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  const dialog = document.querySelector('dialog.tr-dialog');
  assert.ok(dialog, 'the details dialog is open');
  assert.match(dialog.getAttribute('aria-label'), /3/);
  assert.equal(document.activeElement.id, 'trd-alerts');   // focused (and scrolled to) the alerts section
  assert.match(dialog.textContent, /main metric \(map50\) is zero/);
  dialog.close();
  delete ANSWERS['/api/projects/5/runs/3'];
  ANSWERS['/api/projects/5/runs'] = { runs: [] };
  panel.node.remove();
});

test('scheduleClash refuses a warmup or a patience longer than the training, over every grid value (#546)', () => {
  assert.equal(scheduleClash({ epochs: [10], warmup_epochs: [30] }).field, 'warmup_epochs');
  assert.equal(scheduleClash({ epochs: [3, 20], warmup_epochs: [5] }).epochs, 3);
  assert.equal(scheduleClash({ epochs: [3], patience: [50] }).field, 'patience');
  assert.equal(scheduleClash({ epochs: [3], patience: [3] }).key, 'error.patience_exceeds_epochs');
  assert.equal(scheduleClash({ epochs: [10], warmup_epochs: [10], patience: [0] }), null);
  assert.equal(scheduleClash({ warmup_epochs: [5] }), null);
});

test('startHelpText says only what is true of the model for each way of starting (#653)', () => {
  setMessages({
    'tr.start_transfer_help': 'T', 'tr.start_transfer_rcnn': 'R', 'tr.start_transfer_yolo': 'Y',
    'tr.start_finetune_help': 'F', 'tr.start_finetune_factor': 'B', 'tr.start_finetune_layers': 'L', 'tr.start_finetune_yolo': 'FY',
    'tr.start_scratch_help': 'S',
  }, 'en');
  const rcnn = { family: 'torchvision', arch: 'Faster R-CNN', params: [{ name: 'trainable_backbone_layers' }] };
  const classifier = { family: 'torchvision', arch: 'ResNet', params: [] };
  const yolo = { family: 'ultralytics', arch: 'YOLO', params: [] };
  assert.equal(startHelpText(rcnn, 'transfer'), 'T R');
  assert.equal(startHelpText(rcnn, 'finetune'), 'F B L');
  assert.equal(startHelpText(classifier, 'finetune'), 'F B');
  assert.equal(startHelpText(classifier, 'transfer'), 'T');
  assert.equal(startHelpText(yolo, 'transfer'), 'T Y');
  assert.equal(startHelpText(yolo, 'finetune'), 'F FY');
  assert.equal(startHelpText(rcnn, 'scratch'), 'S');
});

test('listWithoutSeparator and listExample follow the decimal sign of the language (#653)', () => {
  setMessages({}, 'pt-BR');
  assert.equal(listWithoutSeparator('0,1,0,2'), true);
  assert.equal(listWithoutSeparator('0,1'), false);
  assert.equal(listWithoutSeparator('0,1; 0,2'), false);
  assert.equal(listExample(), '0,1; 0,2');
  assert.equal(listExample(true), '8; 16');
  setMessages({}, 'en');
  assert.equal(listWithoutSeparator('0,1,0,2'), false);
  assert.equal(listExample(), '0.1, 0.2');
  assert.equal(listExample(true), '8, 16');
});

test('effectiveBatch says the batch of each optimizer step only when batches are accumulated (#319)', () => {
  setMessages({ 'tr.setup_effective_value': '{n} ({batch} × {k})' }, 'en');
  assert.equal(effectiveBatch({ batch_size: 8, effective_batch: 32 }), '32 (8 × 4)');
  assert.equal(effectiveBatch({ batch_size: 8, effective_batch: 8 }), '');
  assert.equal(effectiveBatch({ batch_size: 8 }), '', 'a run made before #319 has no effective batch');
  assert.equal(effectiveBatch(null), '');
});

test('Repeat opens the new-run dialog filled with the configuration of the run (#327)', async () => {
  setMessages({ 'tr.reproduce': 'Repeat', 'tr.repeat_note': 'Same as run {n}.' }, 'en');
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
      await new Promise((resolve) => setTimeout(resolve, 50));
      const again = panel.node.querySelector('#run-3 [data-act="again"]');
      assert.equal(again.textContent, 'Repeat');
      again.click();
      await new Promise((resolve) => setTimeout(resolve, 80));
    });
    const dialog = document.querySelector('dialog[open]');
    assert.ok(dialog, 'the dialog opens instead of starting a run');
    assert.equal(dialog.querySelector('.tr-repeat-note').textContent, 'Same as run 3.');
    assert.equal(document.getElementById('tr-arch').value, 'retina');
    assert.equal(document.getElementById('tr-start-finetune').checked, true);
    assert.equal(document.getElementById('tr-p-epochs').value, '7');
    assert.equal(document.getElementById('tr-p-lr').value, '0.05');
    assert.equal(document.getElementById('tr-p-ema').checked, true);
    assert.equal(document.getElementById('tr-p-sampling').value, 'balanced');
    dialog.close();
  } finally {
    ANSWERS['/api/training/catalog'] = saved;
    ANSWERS['/api/projects/5/runs'] = { runs: [] };
    delete ANSWERS['/api/projects/5/runs/3'];
    panel.node.remove();
  }
});

test('reproducibilityRows names the seed, the mode, the dataset and the software (#327)', () => {
  setMessages({ 'tr.p.seed': 'Seed', 'tr.p.deterministic': 'Deterministic', 'tr.opt.on': 'on', 'tr.opt.off': 'off', 'tr.dataset': 'Dataset',
    'tr.dataset_short': 'v{n}', 'tr.repro_software': 'Software', 'tr.repro_platform': 'System' }, 'en');
  const rows = reproducibilityRows({ seed: 7, deterministic: false, python: '3.12.1', torch: '2.5.0', cuda: null, numpy: '2.1', platform: 'Linux' },
    { dataset: 2, dataset_fingerprint: 'abcdef0123456789' });
  assert.deepEqual(rows, [['Seed', '7'], ['Deterministic', 'off'], ['Dataset', 'v2 · abcdef012345'], ['Software', 'Python 3.12.1 · PyTorch 2.5.0 · NumPy 2.1'], ['System', 'Linux']]);
  assert.deepEqual(reproducibilityRows(undefined, { dataset: 1 }), [['Dataset', 'v1']], 'a run made before the record');
});

test('#336: only the newest finished run not saved yet fills "Save as model"; without one "New run" is the primary', async () => {
  assert.equal(leadRun([]), null);
  const done = (number, extra = {}) => ({ number, status: 'done', model: 'frcnn', mode: 'single', warnings: [], ...extra });
  assert.equal(leadRun([done(3), done(2), done(1)]), 3);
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
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  const primaries = [...panel.node.querySelectorAll('.btn.primary')];
  assert.deepEqual(primaries.map((b) => b.closest('li') && b.closest('li').id), ['run-3']);
  assert.equal(panel.node.querySelector('#run-2 [data-act="save"]').classList.contains('primary'), false);
  assert.equal(panel.node.querySelector('#run-1 [data-act="resume"]').classList.contains('primary'), false);
  assert.equal(panel.node.querySelector('#tr-new').classList.contains('primary'), false);
  ANSWERS['/api/projects/5/runs'] = { runs: [done(3, { model_number: 1 })] };
  await withApi(async () => {
    panel.show();
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  assert.deepEqual([...panel.node.querySelectorAll('.btn.primary')].map((b) => b.id), ['tr-new']);
  ANSWERS['/api/projects/5/runs'] = { runs: [] };
  panel.node.remove();
});

test('tilingText says the tiles a training was cut into, and nothing for whole images (#331)', () => {
  setMessages({ 'tr.setup_tiles_value': '{size} px, overlap {overlap} · {tiles} training tiles from {photos} images' }, 'en');
  const tiling = { size: 640, overlap: 0.2, min_visible: 0.25, photos: { train: 50, val: 10 }, tiles: { train: 1234, val: 300 } };
  assert.equal(tilingText(tiling), '640 px, overlap 0.2 · 1,234 training tiles from 50 images');
  assert.equal(tilingText(null), '');
  assert.equal(tilingText(undefined), '', 'a run made before #331 has no tiling');
  assert.equal(tilingText({ size: 0 }), '');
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
      const body = plan ? { valid: true, error: null, count: 6, epochs: 60, download_mb: 0, estimate: { seconds: 5400, seconds_low: 4300, seconds_high: 7000, basis: 'history', runs: 2 } }
        : init.method === 'POST' ? { number: 9 } : ANSWERS[url.split('?')[0]];
      return { ok: body !== undefined, status: body !== undefined ? 200 : 404, text: async () => JSON.stringify(body ?? {}) };
    };
    panel.startWith(1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const compare = document.querySelector('[data-testid="tr-compare"]');
    assert.ok(compare.closest('.tr-cmp-wrap').hidden, 'models are not a dimension of a single run');
    const grid = document.getElementById('tr-mode-grid');
    grid.checked = true;
    grid.dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.equal(compare.closest('.tr-cmp-wrap').hidden, false);
    const count = document.querySelector('[data-testid="tr-count"]');
    const start = document.querySelector('dialog[open] button[type="submit"]');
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
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(document.querySelector('[data-testid="tr-estimate"]').textContent, 'Time: 1 h 10 min to 1 h 55 min');
    const asked = posts.filter((p) => p.url.endsWith('/training/plan')).pop();
    assert.deepEqual(asked.body.models, ['netn', 'nets', 'netm']);
    assert.deepEqual(asked.body.grid, { lr: [0.01, 0.001] });
    assert.equal('epochs' in asked.body.params, false, 'a value left at the default stays out so every model keeps its own');
    start.click();
    await new Promise((resolve) => setTimeout(resolve, 50));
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
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.match(panel.node.querySelector('#run-4 .tr-model').textContent, /3/);
    const open = panel.node.querySelector('#run-4 [data-act="detail"]');
    open.click();
    await new Promise((resolve) => setTimeout(resolve, 80));
  });
  const dialog = document.querySelector('dialog.tr-dialog');
  assert.ok(dialog.querySelector('[data-testid="tr-partial"]'));
  assert.match(dialog.querySelector('[data-testid="tr-stopped"]').textContent, /Stopped at frcnn|Stopped at retina/);
  assert.match(dialog.querySelector('[data-testid="tr-stopped"]').textContent, /1 not started/);
  const heads = [...dialog.querySelectorAll('table.tr-rank th')].map((th) => th.textContent);
  assert.ok(heads.includes('Model') && heads.includes('Parameters (M)'));
  assert.match(dialog.querySelector('table.tr-rank tbody').textContent, /41\.8/);
  dialog.close();
  delete ANSWERS['/api/projects/5/runs/4'];
  ANSWERS['/api/projects/5/runs'] = { runs: [] };
  panel.node.remove();
});

test('#866: the runs show as a table by default, filtered by tag, with the CSV of the runs', async () => {
  window.localStorage.setItem('al-runs-view', 'table');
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
      await new Promise((resolve) => setTimeout(resolve, 50));
      const rows = () => [...panel.node.querySelectorAll('.rt-table tbody tr')].map((tr) => tr.dataset.key);
      assert.deepEqual(rows(), ['2', '1']);
      assert.equal(panel.node.querySelector('.tr-list').hidden, true);
      assert.match(panel.node.querySelector('#tr-runs-csv').getAttribute('href'), /\/api\/projects\/5\/runs\.csv\?lang=/);
      panel.node.querySelector('.rt-tag-filter [data-tag="a"]').click();
      assert.deepEqual(rows(), ['1']);
      panel.node.querySelector('[data-view="cards"]').click();
      assert.equal(panel.node.querySelector('.rt-box').hidden, true);
      assert.equal(panel.node.querySelectorAll('.tr-run').length, 1);   // the cards keep the filter
      panel.node.remove();
    });
  } finally {
    ANSWERS['/api/projects/5/runs'] = saved;
    window.localStorage.setItem('al-runs-view', 'cards');
  }
});

test('#1045: the strip and the table name the metric the runs used, with the same decimals on every row', async () => {
  window.localStorage.setItem('al-runs-view', 'table');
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
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.match(panel.node.querySelector('[data-stat="best"] .rt-stat-k').textContent, /Best mAP50$/);   // not the model's default, mAP50-95
      assert.match(panel.node.querySelector('[data-stat="best"] .rt-stat-v').textContent, /^0\.612$/);
      assert.ok([...panel.node.querySelectorAll('.rt-table th')].some((th) => th.textContent.includes('mAP50') && !th.textContent.includes('50-95')));
      const cells = [...panel.node.querySelectorAll('.rt-table tbody td')].map((td) => td.textContent.trim()).filter((x) => /^0\.\d+/.test(x)).map((x) => x.slice(0, 5));
      assert.deepEqual(cells.sort(), ['0.410', '0.612']);
      panel.node.remove();
    });
  } finally {
    ANSWERS['/api/projects/5/runs'] = saved;
    window.localStorage.setItem('al-runs-view', 'cards');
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
    const sctx = { ...ctx, project: { id: 5, task: 'segmentation', segmentation_mode: mode, classes: ['a'] } };
    const panel = trainingPanel({ ctx: sctx, projectId: 5, renderStepper: () => {} });
    document.body.appendChild(panel.node);
    try {
      await withApi(async () => {
        const answer = globalThis.fetch;
        globalThis.fetch = async (url, init) => { urls.push(url); return answer(url, init); };
        panel.startWith(1);
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      const families = () => [...document.getElementById('tr-family').options].map((o) => o.value);
      const archs = () => [...document.getElementById('tr-arch').options].map((o) => o.value);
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
      document.querySelector('dialog[open]') && document.querySelector('dialog[open]').close();
      panel.node.remove();
    }
  }
  globalThis.fetch = real;
  ANSWERS['/api/training/catalog'] = saved;
});

test('#1090: a refused Start (licence not accepted) shows its reason in the bar with the buttons, in view', async () => {
  setMessages({ 'tr.start_run': 'Start' }, 'en');
  const panel = trainingPanel({ ctx, projectId: 5, renderStepper: () => {} });
  document.body.appendChild(panel.node);
  const real = globalThis.fetch;
  try {
    await withApi(async () => {
      panel.startWith(1);
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    globalThis.fetch = async () => ({ ok: false, status: 400, text: async () => JSON.stringify({ code: 'licence_not_accepted', detail: 'The AGPL-3.0 licence must be accepted.', params: {} }) });
    const form = document.querySelector('dialog[open] form');
    form.dispatchEvent(new window.Event('submit', { cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const error = form.querySelector('.form-actions > .tr-form-error');
    assert.ok(error, 'the message sits in the bar of the buttons');
    assert.equal(error.hidden, false);
    assert.match(error.textContent, /licence/i);
  } finally {
    globalThis.fetch = real;
    document.querySelector('dialog[open]') && document.querySelector('dialog[open]').close();
    panel.node.remove();
  }
});

test('#1106: the detail of a finished run has "Save as model" and "Repeat", or the link to the model it became', async () => {
  setMessages({ 'md.save': 'Save as model', 'tr.reproduce': 'Repeat', 'md.saved_as': 'Saved as m{n}' }, 'en');
  const run = (number, extra = {}) => ({ number, status: 'done', model: 'frcnn', mode: 'single', warnings: [], config: { model: 'frcnn', dataset: 1 }, ...extra });
  ANSWERS['/api/projects/5/runs'] = { runs: [run(1), run(2, { model_number: 3 })] };
  ANSWERS['/api/projects/5/runs/1'] = run(1);
  ANSWERS['/api/projects/5/runs/2'] = run(2, { model_number: 3 });
  const panel = trainingPanel({ ctx, projectId: 5, renderStepper: () => {} });
  document.body.appendChild(panel.node);
  try {
    await withApi(async () => {
      panel.mount();
      await new Promise((resolve) => setTimeout(resolve, 50));
      panel.node.querySelector('#run-1 [data-act="detail"]').click();
      await new Promise((resolve) => setTimeout(resolve, 80));
      const first = document.querySelector('dialog.tr-dialog');
      assert.ok(first.querySelector('.tr-detail-actions [data-act="save"]'));
      assert.ok(first.querySelector('.tr-detail-actions [data-act="again"]'));
      first.close();
      panel.node.querySelector('#run-2 [data-act="detail"]').click();
      await new Promise((resolve) => setTimeout(resolve, 80));
      const second = document.querySelector('dialog.tr-dialog');
      assert.equal(second.querySelector('.tr-detail-actions [data-act="save"]'), null);
      assert.match(second.querySelector('.tr-detail-actions [data-act="model"]').textContent, /Saved as m3/);
      second.close();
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
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(document.getElementById('tr-p-lr-list-help'), null, 'a single run takes one value');
      const grid = document.getElementById('tr-mode-grid');
      grid.checked = true;
      grid.dispatchEvent(new window.Event('change', { bubbles: true }));
      assert.match(document.getElementById('tr-p-lr-list-help').textContent, /Separate with commas, e\.g\. 0\.1, 0\.2\./);
      assert.match(document.getElementById('tr-p-lr').getAttribute('aria-describedby'), /tr-p-lr-list-help/);
      assert.equal(document.getElementById('tr-p-epochs-err').textContent, 'Give two values.', 'the message is under the first number field');
      assert.equal(document.getElementById('tr-p-epochs').getAttribute('aria-invalid'), 'true');
      document.querySelector('dialog[open]').close();
    });
  } finally {
    ANSWERS['/api/training/catalog'] = saved;
    panel.node.remove();
  }
});
