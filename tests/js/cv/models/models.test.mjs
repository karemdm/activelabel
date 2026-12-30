import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle, until } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { deleteWhat, exportCheck, modelsPanel, publicLicenceKey, publicStats } = await import('../../../../src/activelabel/web/static/js/cv/models/models.js');

setMessages({ 'step.models': 'Models', 'md.add_model': 'Add model', 'md.add_public': 'Public' }, 'en');

/** The list opens folded (#2274): the tests that read a card unfold every row first. */
function unfoldAll(panel) {
  panel.node.querySelectorAll('.md-toggle[aria-expanded="false"]').forEach((b) => b.click());
}

/** Opens the menu of a model's row (#2636: Edit note, then Delete) and gives its entries. */
function rowEntries(panel, n) {
  const trigger = panel.node.querySelector(`tr[data-key="${n}"] .md-menu`);
  trigger.focus();
  trigger.click();
  return [...panel.node.querySelectorAll(`tr[data-key="${n}"] [role="menuitem"]`)];
}

/** Opens the public-model dialog through the "Add model" menu (#1430). */
function openPublic(panel) {
  panel.node.querySelector('.add-model-menu').click();
  panel.node.querySelector('[role="menuitem"]').click();
}

test('the Models step counts the saved models for the step bar', async () => {
  let stepper = 0;
  const ctx = { project: { id: 8, task: 'detection' }, jobs: [], panels: {}, watchers: [], weightless: new Set() };
  const panel = modelsPanel({ ctx, projectId: 8, renderStepper: () => { stepper += 1; }, showTab: () => {} });
  assert.equal(panel.node.id, 'panel-models');
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(url);
    return { ok: true, status: 200, text: async () => JSON.stringify({ models: [{ number: 1 }, { number: 2 }], current: 2 }) };
  };
  try {
    await panel.count();
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual(asked, ['/api/projects/8/models']);
  assert.equal(ctx.modelCount, 2);
  assert.equal(ctx.currentModel, 2);
  assert.equal(stepper, 1);
});

test('the public-model dialog lets several categories name one class', async () => {
  const proto = window.HTMLDialogElement.prototype;
  if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
  if (!proto.close) proto.close = function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
  const ctx = { project: { id: 8, task: 'detection' }, jobs: [], panels: {}, watchers: [], weightless: new Set() };
  const panel = modelsPanel({ ctx, projectId: 8, renderStepper: () => {}, showTab: () => {} });
  const catalog = { models: [{ id: 'm', label: 'M', note: '', box_map: 0.4, size_mb: 10, classes: ['car', 'truck', 'bus'], suggested: { car: 'car' } }], project_classes: ['car', 'bike'] };
  const posted = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (init && init.method === 'POST') posted.push(JSON.parse(init.body));
    const body = String(url).endsWith('public-catalog') ? catalog : { models: [], number: 1 };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    document.body.appendChild(panel.node);
    openPublic(panel);
    await settle();
    const dlg = document.querySelector('dialog');
    /* #650: car comes suggested as a chip; truck is added from the list, without Ctrl */
    const add = dlg.querySelector('#md-map-0');
    assert.equal(add.multiple, false);
    assert.deepEqual([...dlg.querySelectorAll('.md-map-row')[0].querySelectorAll('.chip')].map((c) => c.firstChild.textContent), ['car']);
    add.value = 'truck';
    add.dispatchEvent(new window.Event('change'));
    assert.equal(dlg.querySelectorAll('.md-map-row')[0].querySelectorAll('.chip').length, 1, 'choosing in the list adds nothing by itself');
    dlg.querySelector('.md-map-addbtn').click();
    assert.equal(document.activeElement.id, 'md-map-0', 'the focus goes back to the list of the class');
    /* bike: car is taken by car, so it is listed disabled with that class */
    const taken = [...dlg.querySelector('#md-map-1').options].find((o) => o.value === 'car');
    assert.equal(taken.disabled, true);
    dlg.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await settle();
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual(posted[0].mapping, { car: 'car', truck: 'car' });
});

test('a category is taken out with its own button and a class is cleared at once (#650)', async () => {
  setMessages({ 'md.mapping_remove': 'Remove {category} from {cls}' }, 'en');
  const ctx = { project: { id: 9, task: 'detection' }, jobs: [], panels: {}, watchers: [], weightless: new Set() };
  const panel = modelsPanel({ ctx, projectId: 9, renderStepper: () => {}, showTab: () => {} });
  const catalog = { models: [{ id: 'm', label: 'M', note: '', box_map: 0.4, size_mb: 10, classes: ['car', 'truck', 'bus'], suggested: { car: 'car', truck: 'car', bus: 'car' } }], project_classes: ['car'] };
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const body = String(url).endsWith('public-catalog') ? catalog : { models: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    document.body.appendChild(panel.node);
    openPublic(panel);
    await settle();
    const dlg = document.querySelector('dialog[open]');
    const names = () => [...dlg.querySelectorAll('.md-map-row .chip')].map((c) => c.firstChild.textContent);
    assert.deepEqual(names(), ['car', 'truck', 'bus']);
    dlg.querySelector('.chip-x[aria-label*="truck"]').click();
    assert.deepEqual(names(), ['car', 'bus']);
    assert.ok([...dlg.querySelector('#md-map-0').options].some((o) => o.value === 'truck' && !o.disabled), 'truck can be added again');
    dlg.querySelector('.md-map-clear').click();
    assert.deepEqual(names(), []);
    assert.ok(dlg.querySelector('.md-map-none'));
    assert.equal(dlg.querySelector('.md-map-clear'), null);
    dlg.close();
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('an open-vocabulary public model is added without a mapping (#625)', async () => {
  setMessages({ 'md.public_open_vocab_one': 'No mapping: {n} classes by name', 'md.public_open_vocab_other': 'No mapping: {n} classes by name', 'md.public_size': '{mb} MB download', 'md.public_license_open': 'Apache-2.0', 'md.public_license': 'BSD-3' }, 'en');
  const ctx = { project: { id: 10, task: 'detection' }, jobs: [], panels: {}, watchers: [], weightless: new Set() };
  const panel = modelsPanel({ ctx, projectId: 10, renderStepper: () => {}, showTab: () => {} });
  const catalog = { models: [
    { id: 'coco', label: 'COCO', note: '', box_map: 0.4, size_mb: 10, classes: ['car'], suggested: {} },
    { id: 'owl', label: 'OWL', note: '', box_map: null, size_mb: 620, classes: [], suggested: {}, open_vocabulary: true },
  ], project_classes: ['cat', 'traffic light'] };
  const posted = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (init && init.method === 'POST') posted.push(JSON.parse(init.body));
    const body = String(url).endsWith('public-catalog') ? catalog : { models: [], number: 1 };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    document.body.appendChild(panel.node);
    openPublic(panel);
    await settle();
    const dlg = document.querySelector('dialog[open]');
    assert.ok(dlg.querySelector('.md-map-rows'), 'a COCO model has the mapping');
    assert.ok(dlg.textContent.includes('620 MB download') && dlg.textContent.includes('BSD-3'));
    const owl = dlg.querySelector('#md-pub-owl');
    owl.checked = true;
    owl.dispatchEvent(new window.Event('change'));
    assert.equal(dlg.querySelector('.md-map-rows'), null, 'no mapping for an open-vocabulary model');
    assert.equal(dlg.querySelector('.md-open-vocab').textContent, 'No mapping: 2 classes by name');
    assert.ok(dlg.textContent.includes('Apache-2.0'));
    dlg.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await settle();
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
  assert.deepEqual(posted[0], { public: 'owl', mapping: {}, note: '' });
});

test('a model card offers Evaluate and shows the result across the row, with the way to the worst images (#611)', async () => {
  setMessages({
    'md.evaluate': 'Evaluate', 'md.eval_help': 'Help', 'md.eval_title': 'Evaluation of m{n}', 'md.eval_where': '{part} of version {version}',
    'md.eval_worst': 'Worst ({n})', 'md.eval_images_n_one': '{n} image', 'md.eval_images_n_other': '{n} images', 'ds.part_test': 'Test',
    'md.eval_started': 'Started', 'queue.waiting': 'Waiting', 'queue.position': 'Waiting · #{n}', 'md.eval_cancel': 'Cancel', 'tr.metric.accuracy': 'Accuracy', 'tr.metric.macro_f1': 'Macro F1',
    'md.eval_classes': 'Classes', 'md.eval_class': 'Class', 'md.eval_support_images': 'Images', 'md.eval_open_fo': 'Open', 'md.eval_fo_hint': '{key}',
    'tr.metric.precision': 'P', 'tr.metric.recall': 'R', 'tr.metric.f1': 'F1', 'tr.confusion': 'Confusion', 'tr.confusion_help': 'Rows', 'tr.actual_vs_pred': 'R/P',
    'md.gradcam_aria': 'Heat maps of model m{n}',
  }, 'en');
  const shown = [];
  const tabs = [];
  const ctx = { project: { id: 4, task: 'classification' }, jobs: [], watchers: [], weightless: new Set(), panels: { images: { showIds: (ids, n) => shown.push([ids, n]) } } };
  const panel = modelsPanel({ ctx, projectId: 4, renderStepper: () => {}, showTab: (step) => tabs.push(step) });
  const result = {
    kind: 'classification', version: 2, part: 'test', fold: null, images: 3, evaluated: '2026-11-27T10:00:00+00:00', unreadable: [], view: 'evaluation m1',
    metrics: { accuracy: 0.5, macro_f1: 0.4 }, classes: [{ class: 'a', precision: 1, recall: 1, f1: 1, support: 2 }],
    confusion: { classes: ['a'], other: false, missing: false, matrix: [[2]] }, worst: ['x', 'y'], fields: [],
  };
  const evaluations = { 1: { status: 'done', result, active: null }, 2: { active: null } };
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    asked.push([(init && init.method) || 'GET', String(url)]);
    const m = String(url).match(/models\/(\d+)\/evaluation/);
    let body = { models: [] };
    if (m && init && init.method === 'POST') body = { status: 'queued', job: 'j', active: Number(m[1]) };
    else if (m) body = evaluations[m[1]];
    else if (String(url).endsWith('/datasets')) body = { versions: [{ version: 2, sizes: { train: 6, val: 2, test: 3 } }] };
    else if (String(url).endsWith('/models')) body = { models: [{ number: 1, model: 'resnet18', source: 'run', run: 1, dataset: 2, start: 'transfer', metric: 'accuracy', size: 10, evaluation: { status: 'done', evaluated: true } }, { number: 2, model: 'resnet18', task_kind: 'classification', can_explain: true, source: 'run', run: 2, dataset: 2, start: 'transfer', metric: 'accuracy', size: 10 }], current: 1 };
    else if (String(url).includes('public-catalog')) body = { models: [] };
    else if (String(url).includes('/training/catalog')) body = { models: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    document.body.appendChild(panel.node);
    panel.mount();
    await settle();
    unfoldAll(panel);
    await settle();
    const first = panel.node.querySelector('#model-1');
    const second = panel.node.querySelector('#model-2');
    assert.ok(first.classList.contains('has-eval') && !second.classList.contains('has-eval'));
    // the list says which models have an evaluation: only those are read (#1765)
    assert.deepEqual([...new Set(asked.filter((x) => x[1].includes('/evaluation')).map((x) => x[1]))], ['/api/projects/4/models/1/evaluation']);
    assert.ok(asked.some((x) => x[1] === '/api/training/catalog?type=classification&brief=true'), 'the catalogue without hyperparameters');
    assert.ok(asked.some((x) => x[1] === '/api/projects/4/models/public-catalog?count=true'), 'only whether there are public models');
    assert.match(first.textContent, /Evaluation of m1/);
    assert.equal(second.querySelector('[data-act="evaluate"]').textContent, 'Evaluate');
    assert.ok(second.querySelector('[data-act="gradcam"]'), 'a classifier trained here offers heat maps (#959)');
    assert.equal(second.querySelector('[data-act="gradcam"]').getAttribute('aria-label'), 'Heat maps of model m2', 'each button names its model (#1763)');
    assert.equal(first.querySelector('[data-act="gradcam"]'), null, 'the server does not offer them: no heat maps');
    first.querySelector('[data-act="eval-worst"]').click();
    assert.deepEqual(shown, [[['x', 'y'], 1]]);
    assert.deepEqual(tabs, ['images']);
    second.querySelector('[data-act="evaluate"]').click();
    await settle();
    document.querySelector('[data-testid="md-eval-dialog"] form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await settle();
    assert.deepEqual(asked.find((a) => a[0] === 'POST'), ['POST', '/api/projects/4/models/2/evaluation']);
    assert.match(panel.node.querySelector('#model-2').textContent, /Waiting/);
    assert.equal(panel.node.querySelector('#model-1 [data-act="evaluate"]').getAttribute('aria-disabled'), 'true', 'only one evaluation at a time');
  } finally {
    panel.node.hidden = true;  // the page stops polling
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('a model card says which classes were renamed since training (#521)', async () => {
  setMessages({ 'md.renamed': 'Renamed: {list}', 'tr.dataset_short': 'v{n}', 'md.from_run': 'run {n}' }, 'en');
  const ctx = { project: { id: 6, task: 'classification' }, jobs: [], panels: {}, watchers: [], weightless: new Set() };
  const panel = modelsPanel({ ctx, projectId: 6, renderStepper: () => {}, showTab: () => {} });
  const trained = { number: 1, model: 'resnet18', source: 'run', run: 1, dataset: 1, start: 'transfer', metric: 'accuracy', size: 10 };
  const models = [
    { ...trained, classes: ['felino', 'cão'], trained_classes: ['gato', 'cão'] },
    { ...trained, number: 2, classes: ['gato', 'cão'] },
  ];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const body = String(url).endsWith('/models') ? { models, current: 1 } : { models: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    document.body.appendChild(panel.node);
    panel.mount();
    await settle();
    unfoldAll(panel);
    await settle();
    assert.match(panel.node.querySelector('#model-1 .md-renamed').textContent, /Renamed: gato → felino/);
    assert.equal(panel.node.querySelector('#model-2 .md-renamed'), null);
  } finally {
    panel.node.hidden = true;
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('a regression model whose score mixes the units of its targets says so (#3180)', async () => {
  setMessages({ 'md.mixed_units': 'Mixed units.', 'tr.dataset_short': 'v{n}', 'md.from_run': 'run {n}' }, 'en');
  const ctx = { project: { id: 6, task: 'regression' }, jobs: [], panels: {}, watchers: [], weightless: new Set() };
  const panel = modelsPanel({ ctx, projectId: 6, renderStepper: () => {}, showTab: () => {} });
  const trained = { number: 1, model: 'reg', source: 'run', run: 1, dataset: 1, start: 'transfer', metric: 'rmse', value: 10.8, size: 10, classes: ['a', 'b'] };
  const models = [{ ...trained, mixed_units: true }, { ...trained, number: 2, metric: 'rmse_norm', value: 1.1 }];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const body = String(url).endsWith('/models') ? { models, current: 1 } : { models: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    document.body.appendChild(panel.node);
    panel.mount();
    await settle();
    unfoldAll(panel);
    await settle();
    assert.match(panel.node.querySelector('#model-1 .md-mixed-units').textContent, /Mixed units\./);
    assert.equal(panel.node.querySelector('#model-2 .md-mixed-units'), null);
  } finally {
    panel.node.hidden = true;
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('a model card offers each export format it has and downloads the finished ones (#326)', async () => {
  setMessages({
    'md.export_as': 'Export {format}', 'md.retry_export': 'Export {format} again', 'md.export_queued': '{format} export queued',
    'md.exporting': 'Exporting {format}…', 'md.export_none': 'These models cannot be exported', 'tr.dataset_short': 'v{n}', 'md.from_run': 'run {n}', 'md.export_failed': '{format} failed: {error}',
  }, 'en');
  const ctx = { project: { id: 5, task: 'detection' }, jobs: [], panels: {}, watchers: [], weightless: new Set() };
  const panel = modelsPanel({ ctx, projectId: 5, renderStepper: () => {}, showTab: () => {} });
  const trained = { model: 'maskrcnn_resnet50_fpn', source: 'run', run: 1, dataset: 1, start: 'transfer', metric: 'map50', size: 10 };
  const models = [
    { ...trained, number: 1, export_formats: ['onnx', 'torchscript'], exports: { onnx: { status: 'done', size: 2048, onnx_check: { passed: true }, onnx_ms: 5 }, torchscript: { status: 'failed', error: 'boom' } } },
    { ...trained, number: 2, model: 'reg_resnet18', export_formats: [], exports: {} },
    { ...trained, number: 3, export_formats: ['onnx', 'torchscript'], exports: { torchscript: { status: 'queued' } } },
  ];
  const posted = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (init && init.method === 'POST') posted.push([String(url), JSON.parse(init.body)]);
    const body = String(url).endsWith('/models') ? { models, current: 1 } : { models: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    document.body.appendChild(panel.node);
    panel.mount();
    await settle();
    unfoldAll(panel);
    await settle();
    const first = panel.node.querySelector('#model-1');
    const menuLabels = (card) => { card.querySelector('.md-export-menu').click(); const labels = [...card.querySelectorAll('[role="menuitem"] .menu-label')].map((x) => x.textContent); return labels; };
    const closeMenu = (card) => card.querySelector('.md-export-menu').click();
    assert.equal(first.querySelectorAll('[data-act="onnx"], [data-act="export-torchscript"], [data-act="pt"], [data-act="package"]').length, 0, 'no export button outside the menu');
    const labels = menuLabels(first);
    assert.match(labels.join('|'), /md\.download_pt · 10 B\|ONNX · 2.*\|.*TorchScript.*\|md\.download_package/);
    assert.match(first.textContent, /TorchScript failed: boom/);
    closeMenu(first);
    assert.match(panel.node.querySelector('#model-2').textContent, /These models cannot be exported/);
    const third = panel.node.querySelector('#model-3');
    assert.match(third.querySelector('[data-format="torchscript"]').textContent, /TorchScript export queued/);
    // a queued export reads the weights only later: the actions that read them stay, and it can be canceled (#1759)
    for (const act of ['preannotate', 'export-cancel-torchscript', 'batch-predict']) assert.ok(third.querySelector(`[data-act="${act}"]`), act);
    assert.equal(third.querySelectorAll('.md-export-menu').length, 1, 'one Export menu per model (#2085)');
    closeMenu(third);
    const del3 = rowEntries(panel, 3)[1];
    assert.equal(del3.getAttribute('aria-disabled') === 'true' || del3.disabled === true || del3.classList.contains('is-disabled'), true, 'a model being exported cannot be deleted (#1759)');
    panel.node.querySelector('tr[data-key="3"] .md-menu').click();
    assert.equal(panel.node.querySelector('.md-help'), null, 'the help of each format is in its menu entry (#2364)');
    first.querySelector('.md-export-menu').click();
    [...first.querySelectorAll('[role="menuitem"]')].find((x) => /TorchScript/.test(x.textContent)).click();
    await settle();
    assert.deepEqual(posted, [['/api/projects/5/models/1/export', { format: 'torchscript' }]]);
  } finally {
    panel.node.hidden = true;
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('a K-fold model card says its value is the best fold and shows the mean over the folds (#257)', async () => {
  setMessages({ 'md.best_fold': 'best fold', 'md.mean_folds_value': 'mean {v}', 'tr.metric.accuracy': 'Accuracy', 'tr.dataset_short': 'v{n}', 'md.from_run': 'run {n}', 'md.test_value': 'test {v}', 'md.val_label': 'validation', 'md.test_no_selection': 'no selection', 'tr.folds_optimistic': 'Optimistic.', 'tr.folds_test_plain': 'Trust the test.' }, 'en');
  const ctx = { project: { id: 6, task: 'classification' }, jobs: [], panels: {}, watchers: [], weightless: new Set() };
  const panel = modelsPanel({ ctx, projectId: 6, renderStepper: () => {}, showTab: () => {} });
  const base = { model: 'resnet18', source: 'run', run: 1, dataset: 1, start: 'transfer', metric: 'accuracy', size: 10, classes: ['a'] };
  const models = [
    { ...base, number: 1, fold: 'all', value: 0.897, results: { val: { accuracy: 0.912 }, test: { accuracy: 0.85 } } },
    { ...base, number: 2, fold: null, value: 0.9, results: { val: { accuracy: 0.9 } } },
  ];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => ({ ok: true, status: 200, text: async () => JSON.stringify(String(url).endsWith('/models') ? { models, current: 1 } : { models: [] }) });
  try {
    document.body.appendChild(panel.node);
    panel.mount();
    await settle();
    unfoldAll(panel);
    await settle();
    assert.match(panel.node.querySelector('#model-1 .tr-facts').textContent, /Accuracy: validation 0\.912 \(best fold\) · mean 0\.897 (?:\([^)]*\) )?· test 0\.850 \(no selection\)/, '#2360: the metric named once, each number with its part');
    // the mean says why it is optimistic, and that the test value is the one to trust (#980)
    assert.equal(panel.node.querySelector('#model-1 [data-testid="md-folds-mean"]').title, 'Optimistic. Trust the test.');
    assert.doesNotMatch(panel.node.querySelector('#model-2 .tr-facts').textContent, /best fold|mean/);
  } finally {
    panel.node.hidden = true;
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('an own model card offers its settings and check, no download, and pre-annotates only when ready (#728)', async () => {
  setMessages({ 'md.own_badge': 'Own', 'md.own_settings': 'Settings', 'md.own_check': 'Check', 'md.own_check_again': 'Check again', 'md.preannotate': 'Pre-annotate' }, 'en');
  const ctx = { project: { id: 6, task: 'detection', classes: ['car'] }, jobs: [], panels: {}, watchers: [], weightless: new Set() };
  const panel = modelsPanel({ ctx, projectId: 6, renderStepper: () => {}, showTab: () => {} });
  const ownCard = (number, blocker, status) => ({ number, source: 'own', format: 'onnx', model: '', licence: 'MIT', mapping: { car: 'car' }, check: { status }, blocker, settings: {}, kinds: ['detection'] });
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    let body = { models: [] };
    if (String(url).endsWith('/models')) body = { models: [ownCard(1, 'check', 'pending'), ownCard(2, '', 'done')], current: 1 };
    else if (/evaluation/.test(String(url))) body = { active: null };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    document.body.appendChild(panel.node);
    panel.mount();
    await settle();
    unfoldAll(panel);
    await settle();
    const first = panel.node.querySelector('#model-1');
    const second = panel.node.querySelector('#model-2');
    assert.ok(first.querySelector('[data-act="own-settings"]') && first.querySelector('[data-act="own-check"]'));
    assert.equal(first.querySelector('[data-act="preannotate"]'), null, 'not checked: no pre-annotation yet');
    assert.equal(first.querySelector('[data-act="batch-predict"]'), null, 'not checked: no batch prediction yet');
    assert.ok(second.querySelector('[data-act="preannotate"]'));
    assert.ok(second.querySelector('[data-act="batch-predict"]'));
    assert.equal(second.querySelector('[data-act="gradcam"]'), null, 'own models have no heat maps');
    assert.equal(second.querySelector('[data-act="own-check"]').textContent, 'Check again');
    assert.equal(panel.node.querySelector('.md-export-menu'), null, 'nothing to download');
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('#336: "Pre-annotate with this one" is filled only on the current model, and so is what an own model still needs', async () => {
  setMessages({ 'md.preannotate': 'Pre-annotate', 'md.own_settings': 'Settings', 'md.own_check': 'Check' }, 'en');
  const ctx = { project: { id: 6, task: 'classification', classes: ['a'] }, jobs: [], panels: {}, watchers: [], weightless: new Set() };
  const panel = modelsPanel({ ctx, projectId: 6, renderStepper: () => {}, showTab: () => {} });
  const base = { model: 'resnet18', source: 'run', run: 1, dataset: 1, start: 'transfer', metric: 'accuracy', size: 10, classes: ['a'], results: {} };
  const own = (number, current) => ({ number, current, source: 'own', format: 'onnx', model: '', licence: 'MIT', mapping: { a: 'a' }, check: { status: 'pending' }, blocker: 'check', settings: {}, kinds: ['classification'] });
  let models = [{ ...base, number: 2, current: true }, { ...base, number: 1, current: false }, own(3, false)];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    let body = { models: [] };
    if (String(url).endsWith('/models')) body = { models, current: models.find((m) => m.current).number };
    else if (/evaluation/.test(String(url))) body = { active: null };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const filled = () => [...panel.node.querySelectorAll('.md-detail .btn.primary')].map((b) => `${b.closest('.md-detail').id}:${b.dataset.act}`);
  try {
    document.body.appendChild(panel.node);
    panel.mount();
    await settle();
    unfoldAll(panel);
    await settle();
    assert.deepEqual(filled(), ['model-2:preannotate']);
    models = [{ ...base, number: 2, current: false }, own(3, true)];   // the current model is an own one that needs its check
    panel.show();
    await settle();
    assert.deepEqual(filled(), ['model-3:own-check']);
  } finally {
    panel.node.hidden = true;
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('a public model says its accuracy when known and the licence of its family (#728)', () => {
  setMessages({ 'step.models': 'Models', 'md.public_stats': 'mAP {map} · {mb} MB', 'md.public_stats_top1': 'top-1 {acc}% · {mb} MB', 'md.public_size': '{mb} MB' }, 'en');
  assert.equal(publicStats({ box_map: 32.8, size_mb: 74 }), 'mAP 32.8 · 74 MB');
  assert.equal(publicStats({ box_map: null, top1: 80.858, size_mb: 98 }), 'top-1 80.9% · 98 MB');
  assert.equal(publicStats({ box_map: null, top1: null, size_mb: 21 }), '21 MB');
  assert.equal(publicLicenceKey({ family: 'timm' }), 'md.public_license_timm');
  assert.equal(publicLicenceKey({ family: 'torchvision', open_vocabulary: false }), 'md.public_license_torchvision');
  assert.equal(publicLicenceKey({ family: null, open_vocabulary: true }), 'md.public_license_open');
  assert.equal(publicLicenceKey({ family: null, open_vocabulary: false }), 'md.public_license');
});

test('a public segmentation model says its mask mAP or mIoU, and the VOC weights their licence (#728)', () => {
  setMessages({ 'step.models': 'Models', 'md.public_stats_mask': 'mask {mask} box {map} · {mb} MB', 'md.public_stats_miou': 'mIoU {miou}% · {mb} MB' }, 'en');
  assert.equal(publicStats({ box_map: 47.4, mask_map: 41.8, size_mb: 178 }), 'mask 41.8 box 47.4 · 178 MB');
  assert.equal(publicStats({ box_map: null, top1: null, miou: 60.3, size_mb: 42 }), 'mIoU 60.3% · 42 MB');
  assert.equal(publicLicenceKey({ task_kind: 'semantic', family: 'torchvision' }), 'md.public_license_voc');
  assert.equal(publicLicenceKey({ task_kind: 'instance', family: null, open_vocabulary: false }), 'md.public_license');
});

test('#867: a model row says its kind in a chip, with its result in a column', async () => {
  setMessages({ 'md.trained_badge': 'Trained', 'md.public_badge': 'Public', 'md.own_badge': 'Own', 'tr.metric.map50_95': 'mAP50-95' }, 'en');
  const ctx = { project: { id: 8, task: 'detection', classes: ['car'] }, jobs: [], panels: {}, watchers: [], weightless: new Set() };
  const panel = modelsPanel({ ctx, projectId: 8, renderStepper: () => {}, showTab: () => {} });
  const trained = { number: 1, current: true, model: 'yolo11n', metric: 'map50_95', results: { val: { map50_95: 0.612 } }, dataset: 1, run: 1, size: 10 };
  const pub = { number: 2, source: 'public', model: 'yolo11n', mapping: { car: 'car' } };
  const own = { number: 3, source: 'own', format: 'onnx', model: '', licence: 'MIT', mapping: { car: 'car' }, check: { status: 'done' }, blocker: '', settings: {}, kinds: ['detection'] };
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    let body = { models: [] };
    if (String(url).endsWith('/models')) body = { models: [trained, pub, own], current: 1 };
    else if (/evaluation/.test(String(url))) body = { active: null };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    document.body.appendChild(panel.node);
    panel.mount();
    await settle();
    unfoldAll(panel);
    await settle();
    const kind = (n) => panel.node.querySelector(`tr[data-key="${n}"] .md-kind`);
    assert.deepEqual([1, 2, 3].map((n) => [kind(n).dataset.kind, kind(n).textContent]), [['trained', 'Trained'], ['public', 'Public'], ['own', 'Own']]);
    assert.equal(panel.node.querySelector('#model-1 .tr-facts .md-metric-v'), null, 'the plain value is the Result column (#2636)');
    assert.match(panel.node.querySelector('tr[data-key="1"]').textContent, /0\.612/);
    assert.ok(!panel.node.querySelector('#model-2 .tr-meta').textContent.includes('Public'), 'the kind is said once, in the chip');
    /* #1433: the row has the name, the compare box (trained only) and Current or Make current */
    assert.deepEqual([1, 2, 3].map((n) => panel.node.querySelector(`tr[data-key="${n}"] .md-name strong`).textContent), ['m1', 'm2', 'm3']);
    assert.ok(panel.node.querySelector('tr[data-key="1"] .cmp-check'));
    assert.equal(panel.node.querySelector('tr[data-key="2"] .cmp-check'), null);
    assert.ok(panel.node.querySelector('tr[data-key="2"] [data-act="current"]'));
    assert.ok(panel.node.querySelector('tr[data-key="1"] .md-current'));
    assert.equal(panel.node.querySelector('tr[data-key="1"] td.num').textContent, '0.612 (mAP50-95)', 'the result of the model has its own column');
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('a YOLO model pre-annotates, is evaluated and can lead like the others; an own model not ready cannot', async () => {
  setMessages({ 'md.preannotate': 'Pre-annotate' }, 'en');
  const ctx = { project: { id: 7, task: 'detection', classes: ['car'] }, jobs: [], panels: {}, watchers: [], weightless: new Set() };
  const panel = modelsPanel({ ctx, projectId: 7, renderStepper: () => {}, showTab: () => {} });
  const trained = (number, extra) => ({ number, model: 'yolo26n', task_kind: 'detection', metric: 'map50_95', classes: ['car'], results: {}, ...extra });
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    let body = { models: [] };
    if (String(url).endsWith('/models')) body = { models: [trained(1, { blocker: 'check' }), trained(2, {}), trained(3, {})], current: 2 };
    else if (/evaluation/.test(String(url))) body = { active: null };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    document.body.appendChild(panel.node);
    panel.mount();
    await settle();
    unfoldAll(panel);
    await settle();
    const blocked = panel.node.querySelector('#model-1');
    const fine = panel.node.querySelector('#model-2');
    for (const act of ['preannotate', 'evaluate']) {
      assert.equal(blocked.querySelector(`[data-act="${act}"]`), null, act);
      assert.ok(fine.querySelector(`[data-act="${act}"]`), act);
    }
    assert.equal(panel.node.querySelector('tr[data-key="3"] [data-act="current"]').disabled, false, 'a YOLO model can lead');
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('exportCheck: checked with its time, a difference as a warning, a check that could not run, nothing on old exports (#979)', () => {
  setMessages({
    'md.onnx_checked': '{format} checked', 'md.onnx_ms': '{ms} ms', 'md.onnx_unchecked': 'Not checked: {error}',
    'md.onnx_differs': 'Differs ({output}: {diff}, tolerance {tolerance})', 'md.onnx_differs_shape': 'Differs ({output}: count)',
    'md.onnx_empty': '{format} not checked: nothing detected',
  }, 'en');
  assert.equal(exportCheck({ status: 'done', size: 10 }), null);
  const passed = exportCheck({ onnx_check: { passed: true, max_diff: 0.0001 }, onnx_ms: 12.345 });
  assert.equal(passed.dataset.check, 'passed');
  assert.equal(passed.textContent.trim(), 'ONNX checked · 12 ms');   // whole milliseconds (#2364)
  const failed = exportCheck({ onnx_check: { passed: false, output: 'boxes', max_diff: 0.4567, tolerance: 0.1 } });
  assert.equal(failed.dataset.check, 'failed');
  assert.equal(failed.textContent, 'Differs (boxes: 0.46, tolerance 0.10)');
  assert.equal(exportCheck({ onnx_check: { passed: false, output: 'scores', max_diff: null, tolerance: 0.01 } }).textContent, 'Differs (scores: count)');
  assert.equal(exportCheck({ onnx_check: { passed: null, error: 'no onnxruntime' } }).textContent.trim(), 'Not checked: no onnxruntime');
  const empty = exportCheck({ torchscript_check: { passed: null, empty: true, max_diff: null } }, 'torchscript');   // #3842: nothing compared is not "checked"
  assert.equal(empty.dataset.check, 'unchecked');
  assert.equal(empty.textContent.trim(), 'TorchScript not checked: nothing detected');
  const script = exportCheck({ torchscript_check: { passed: true }, torchscript_ms: 3.2 }, 'torchscript');   // #3179: a TorchScript file has its check too
  assert.equal(script.textContent.trim(), 'TorchScript checked · 3 ms');
  assert.equal(exportCheck({ onnx_check: { passed: true } }, 'torchscript'), null, 'the check of another format is not shown');
});

test('#1765: a large project shows a page of models with the search, and while one is busy reads only that one', async () => {
  setMessages({ 'grid.range': '{from}–{to} of {total}', 'md.search_count': '{n} of {total}', 'md.exporting': 'Exporting {format}…' }, 'en');
  const ctx = { project: { id: 7, task: 'classification' }, jobs: [], panels: {}, watchers: [], weightless: new Set() };
  const panel = modelsPanel({ ctx, projectId: 7, renderStepper: () => {}, showTab: () => {} });
  const base = { model: 'resnet18', source: 'run', run: 1, dataset: 1, start: 'transfer', metric: 'accuracy', size: 10, export_formats: ['onnx'] };
  const models = Array.from({ length: 30 }, (_, i) => ({ ...base, number: 30 - i, exports: i === 0 ? { onnx: { status: 'running' } } : {} }));
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    const only = String(url).match(/models\?numbers=([\d,]+)$/);
    const body = only ? { models: models.filter((m) => only[1].split(',').includes(String(m.number))), current: null }
      : String(url).endsWith('/models') ? { models, current: null } : { models: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    document.body.appendChild(panel.node);
    panel.mount();
    await settle();
    assert.equal(panel.node.querySelectorAll('.models-table tbody tr[data-key]').length, 25);
    assert.match(panel.node.querySelector('#md-pager').textContent, /1–25 of 30/);
    assert.equal(panel.node.querySelector('.md-toolbar').hidden, false, 'the search, from some models on');
    assert.equal(asked.filter((u) => u.includes('/evaluation')).length, 0, 'no evaluation is read for models without one');
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });  // jsdom counts the page as hidden: the poll would wait
    await until(() => asked.includes('/api/projects/7/models?numbers=30'), { message: 'the poll reads the exporting model' });
    assert.ok(asked.includes('/api/projects/7/models?numbers=30'), 'the poll reads only the model being exported');
  } finally {
    delete document.hidden;
    panel.node.hidden = true;
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('#1766: one title, the family beside the architecture, the note gives the focus back, Delete names the evaluation', async () => {
  const proto = window.HTMLDialogElement.prototype;
  const shown = { showModal: proto.showModal, close: proto.close };
  proto.showModal = function showModal() { this.setAttribute('open', ''); };
  proto.close = function close(value) { if (value !== undefined) this.returnValue = value; this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
  setMessages({ 'step.models': 'Models', 'tr.family.timm': 'timm', 'md.delete_text': 'Its weights go.', 'md.delete_text_eval': 'Its evaluation and heat maps go too.', 'common.cancel': 'Cancel' }, 'en');
  const ctx = { project: { id: 9, task: 'classification', classes: ['a'] }, jobs: [], panels: {}, watchers: [], weightless: new Set() };
  const panel = modelsPanel({ ctx, projectId: 9, renderStepper: () => {}, showTab: () => {} });
  const m1 = { number: 1, current: true, model: 'mnv3', metric: 'accuracy', results: { val: { accuracy: 0.9 } }, dataset: 1, run: 1, size: 10 };
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    let body = { models: [] };
    if (String(url).endsWith('/models')) body = { models: [m1], current: 1 };
    else if (String(url).includes('/training/catalog')) body = { models: [{ id: 'mnv3', arch: 'MobileNetV3', variant: 'Small 1.0', family: 'timm' }] };
    else if (/evaluation/.test(String(url))) body = { active: null };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    document.body.appendChild(panel.node);
    panel.mount();
    await settle();
    unfoldAll(panel);
    await settle();
    assert.equal(panel.node.querySelector('h2'), null, 'the page h1 is the title');
    assert.equal(panel.node.getAttribute('aria-label'), 'Models');
    assert.equal(panel.node.querySelector('tr[data-key="1"] .md-arch-cell').textContent, 'MobileNetV3 Small 1.0 (timm)');
    const menu = panel.node.querySelector('tr[data-key="1"] .md-menu');
    rowEntries(panel, 1)[0].click();
    const dlg = document.querySelector('dialog[open]');
    dlg.querySelector('.form-actions .btn:not(.primary)').click();
    assert.equal(document.activeElement, menu, 'the focus is back on the menu of the row');
    rowEntries(panel, 1)[1].click();
    const ask = document.querySelector('dialog[open]');
    assert.match(ask.textContent, /Its weights go\. Its evaluation and heat maps go too\./);
    ask.querySelector('.form-actions .btn:not(.danger)').click();
  } finally {
    Object.assign(proto, shown);
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('deleting a model takes its run\'s weights: the run is remembered as weightless, and the question says the project loses its current model (#2106)', async () => {
  const proto = window.HTMLDialogElement.prototype;
  const shown = { showModal: proto.showModal, close: proto.close };
  proto.showModal = function showModal() { this.setAttribute('open', ''); };
  proto.close = function close(value) { if (value !== undefined) this.returnValue = value; this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
  setMessages({ 'step.models': 'Models', 'md.delete_text': 'Its weights go.', 'md.delete_text_norun': 'Weights only.', 'md.delete_text_current': 'It is the current model.', 'common.cancel': 'Cancel' }, 'en');
  const weightless = new Set();
  const ctx = { project: { id: 9, task: 'classification', classes: ['a'] }, jobs: [], panels: { training: { count() {}, refresh() {} } }, watchers: [], weightless };
  const panel = modelsPanel({ ctx, projectId: 9, renderStepper: () => {}, showTab: () => {} });
  const base = { model: 'mnv3', metric: 'accuracy', results: { val: { accuracy: 0.9 } }, dataset: 1, size: 10 };
  const models = [{ ...base, number: 1, run: 5, current: true }, { ...base, number: 2, run: 6, current: false, run_deleted: true }];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    let body = { models: [] };
    if (init.method === 'DELETE') body = {};
    else if (String(url).endsWith('/models')) body = { models, current: 1 };
    else if (/evaluation/.test(String(url))) body = { active: null };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    document.body.appendChild(panel.node);
    panel.mount();
    await settle();
    unfoldAll(panel);
    await settle();
    rowEntries(panel, 2)[1].click();
    const other = document.querySelector('dialog[open]');
    assert.doesNotMatch(other.textContent, /current model/);
    assert.match(other.textContent, /Weights only\./);   // its run is gone: no line sending the person to Training (#1826)
    assert.doesNotMatch(other.textContent, /Its weights go/);
    other.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await settle();
    assert.deepEqual([...weightless], [6]);
    rowEntries(panel, 1)[1].click();
    const current = document.querySelector('dialog[open]');
    assert.match(current.textContent, /It is the current model\./);
    current.querySelector('.form-actions .btn:not(.danger)').click();
    await settle();
    assert.deepEqual([...weightless], [6], 'cancelling deletes nothing');
  } finally {
    Object.assign(proto, shown);
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('#1827: a model whose data split version was deleted says so on its card', async () => {
  setMessages({ 'tr.dataset_short': 'Split v{n}', 'md.dataset_deleted': 'Split v{n} (deleted)', 'md.from_run': 'from run #{n}' }, 'en');
  const ctx = { project: { id: 8, task: 'classification', classes: ['a'] }, jobs: [], panels: {}, watchers: [], weightless: new Set() };
  const panel = modelsPanel({ ctx, projectId: 8, renderStepper: () => {}, showTab: () => {} });
  const base = { model: 'resnet18', source: 'run', start: 'transfer', metric: 'accuracy', size: 10, classes: ['a'], results: {} };
  const models = [{ ...base, number: 1, run: 1, dataset: 2, dataset_deleted: true }, { ...base, number: 2, run: 2, dataset: 3, dataset_deleted: false }];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    let body = { models: [] };
    if (String(url).endsWith('/models')) body = { models, current: 2 };
    else if (/evaluation/.test(String(url))) body = { active: null };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    document.body.appendChild(panel.node);
    panel.mount();
    await settle();
    unfoldAll(panel);
    await settle();
    assert.match(panel.node.querySelector('#model-1 .tr-meta').textContent, /^Split v2 \(deleted\) · /);
    assert.match(panel.node.querySelector('#model-2 .tr-meta').textContent, /^Split v3 · /);
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('#1987: the language switch draws the models again, so the metric names and the numbers take the new language', async () => {
  setMessages({ 'tr.metric.accuracy': 'Accuracy', 'md.result': 'Result ({metric})' }, 'en');
  const ctx = { project: { id: 6, task: 'classification' }, jobs: [], watchers: [], weightless: new Set(), panels: {} };
  const panel = modelsPanel({ ctx, projectId: 6, renderStepper: () => {}, showTab: () => {} });
  const model = { number: 1, model: 'resnet18', source: 'run', run: 1, dataset: 1, start: 'transfer', metric: 'accuracy', value: 0.5, size: 10, current: true, results: { val: { accuracy: 0.5 }, test: null }, evaluation: {}, classes: ['a'] };
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const path = String(url);
    const body = path.endsWith('/models') ? { models: [model], current: 1 } : path.includes('/datasets') ? { versions: [] } : { models: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    document.body.appendChild(panel.node);
    panel.mount();
    await settle();
    unfoldAll(panel);
    await settle();
    assert.match(panel.node.querySelector('tr[data-key="1"]').textContent, /0\.500/);
    setMessages({}, 'pt-BR');
    document.dispatchEvent(new window.CustomEvent('al-language', { detail: { language: 'pt' } }));
    assert.match(panel.node.querySelector('tr[data-key="1"]').textContent, /0,500/);
    assert.doesNotMatch(panel.node.querySelector('tr[data-key="1"]').textContent, /0\.500/);
  } finally {
    setMessages({}, 'en');
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('#2112: the step bar count and the first read of the panel share one request, and showing the step meanwhile adds none', async () => {
  const ctx = { project: { id: 8, task: 'detection' }, jobs: [], panels: {}, watchers: [], weightless: new Set() };
  const panel = modelsPanel({ ctx, projectId: 8, renderStepper: () => {}, showTab: () => {} });
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    const body = String(url).includes('public-catalog') ? { models: [], project_classes: [] } : { models: [{ number: 1 }], current: 1 };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    document.body.appendChild(panel.node);
    const counting = panel.count();
    const opening = panel.mount();
    panel.show();   // the page shows the step again at once
    await Promise.all([counting, opening]);
    await settle();
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(asked.filter((u) => u === '/api/projects/8/models').length, 1);
});

/** The Models step over a stand-in API: `models` is the list, `publicCount` what the public catalog holds. */
async function openModels(models, publicCount, showTab = () => {}, annotations = {}) {
  const ctx = { project: { id: 4, task: 'detection', classes: ['car'] }, jobs: [], panels: { annotations }, watchers: [], weightless: new Set() };
  const panel = modelsPanel({ ctx, projectId: 4, renderStepper: () => {}, showTab });
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const body = String(url).includes('public-catalog') ? { models: [], count: publicCount }
      : String(url).endsWith('/models') ? { models, current: models.length ? models[0].number : null } : { active: null, models: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  document.body.appendChild(panel.node);
  panel.mount();
  await settle();
  return { panel, restore: () => { globalThis.fetch = real; panel.node.remove(); } };
}

test('with no model, the empty state carries the ways to get one, and says when the type has no public model (#860)', async () => {
  setMessages({ 'md.empty_title': 'No model yet', 'md.empty': 'Train one or add one.', 'md.empty_no_public': 'No public model for this type.', 'md.go_training': 'Go to Training' }, 'en');
  const open = await openModels([], 3);
  try {
    const box = open.panel.node.querySelector('.ds-empty');
    assert.equal(box.querySelector('p').textContent, 'Train one or add one.');
    assert.ok(box.querySelector('.add-model-menu'), 'the add menu is in the empty state');
    assert.equal(box.querySelector('a.btn').getAttribute('href'), '#training');
  } finally { open.restore(); }
  const none = await openModels([], 0);
  try {
    assert.equal(none.panel.node.querySelector('.ds-empty p').textContent, 'No public model for this type.');
    none.panel.node.querySelector('.add-model-menu').click();
    assert.equal(none.panel.node.querySelector('[role="menuitem"]').getAttribute('aria-disabled'), 'true', 'the Public entry is off');
  } finally { none.restore(); }
});

test('a public model card keeps its class list closed behind a count, and Pre-annotate opens that model there (#728)', async () => {
  setMessages({ 'md.classes_n_one': '{n} class', 'md.classes_n_other': '{n} classes', 'md.mapping': 'Mapping', 'md.preannotate': 'Pre-annotate' }, 'en');
  const opened = [];
  const steps = [];
  const model = { number: 1, source: 'public', model: 'yolo', current: true, mapping: { car: 'vehicle', truck: 'vehicle', bus: 'bus' }, kinds: ['detection'], created: '2026-11-28T10:00:00Z' };
  const open = await openModels([model], 1, (step) => steps.push(step), { preannotateWith: (n) => opened.push(n) });
  try {
    const details = open.panel.node.querySelector('#model-1 details.md-mapping');
    assert.equal(details.open, false, 'the list opens on demand');
    assert.equal(details.querySelector('summary').textContent, '2 classes', 'the categories counted once each');
    open.panel.node.querySelector('#model-1 [data-act="preannotate"]').click();
    assert.deepEqual(steps, ['annotations']);
    assert.deepEqual(opened, [1]);
  } finally { open.restore(); }
});

test('#2274: the list opens folded with the current model unfolded, and no size shows as a dash', async () => {
  const models = [{ number: 2, current: true, size: 2048, created: '2026-12-02T10:00:00Z', metric: 'map50', value: 0.6, label: 'b' }, { number: 1, current: false, size: 0, created: '2026-12-01T10:00:00Z', metric: 'map50', value: 0.5, label: 'a' }];
  const open = await openModels(models, 0);
  try {
    const toggles = [...open.panel.node.querySelectorAll('.md-toggle')].map((b) => b.getAttribute('aria-expanded'));
    assert.deepEqual(toggles.sort(), ['false', 'true']);
    assert.equal(open.panel.node.querySelector('tr[data-key="1"] td[data-col="size"]').textContent, '—');
  } finally { open.restore(); }
});

test('#2351: a double click on "Check" of an own model asks for one check', async () => {
  setMessages({ 'md.own_check': 'Check' }, 'en');
  const ctx = { project: { id: 6, task: 'classification', classes: ['a'] }, jobs: [], panels: {}, watchers: [], weightless: new Set() };
  const panel = modelsPanel({ ctx, projectId: 6, renderStepper: () => {}, showTab: () => {} });
  const own = { number: 3, current: true, source: 'own', format: 'onnx', model: '', licence: 'MIT', mapping: { a: 'a' }, check: { status: 'pending' }, blocker: 'check', settings: {}, kinds: ['classification'], metric: 'accuracy', size: 10, classes: ['a'], results: {} };
  const posts = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    let body = { models: [] };
    if (init.method === 'POST') posts.push(String(url));
    else if (String(url).endsWith('/models')) body = { models: [own], current: 3 };
    else if (/evaluation/.test(String(url))) body = { active: null };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    document.body.appendChild(panel.node);
    panel.mount();
    await settle();
    unfoldAll(panel);
    await settle();
    const check = panel.node.querySelector('[data-act="own-check"]');
    check.click();
    check.click();
    await settle();
    assert.equal(posts.filter((u) => u.endsWith('/check')).length, 1);
  } finally {
    panel.node.hidden = true;
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('deleting an imported model says its package can be imported again, not that its training run stays', () => {
  setMessages({ 'md.delete_text': 'The run stays.', 'md.delete_text_imported': 'The package can be imported again.', 'md.delete_text_norun': 'The run was deleted.' }, 'en');
  assert.equal(deleteWhat({ number: 1, source: 'imported', run: 1 }), 'The package can be imported again.');
  assert.equal(deleteWhat({ number: 2, run: 1 }), 'The run stays.');
  assert.equal(deleteWhat({ number: 3, run: 1, run_deleted: true }), 'The run was deleted.');
});

test('a refresh keeps the catalogue names until the new catalogue is read: a redraw meanwhile never shows the bare model id', async () => {
  setMessages({ 'step.models': 'Models', 'tr.family.timm': 'timm' }, 'en');
  const ctx = { project: { id: 9, task: 'classification', classes: ['a'] }, jobs: [], panels: {}, watchers: [], weightless: new Set() };
  const panel = modelsPanel({ ctx, projectId: 9, renderStepper: () => {}, showTab: () => {} });
  const m1 = { number: 1, current: true, model: 'mnv3', metric: 'accuracy', results: { val: { accuracy: 0.9 } }, dataset: 1, run: 1, size: 10 };
  const gate = { hold: false, release: null };
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    let body = { models: [] };
    if (String(url).endsWith('/models')) body = { models: [m1], current: 1 };
    else if (String(url).includes('/training/catalog')) {
      if (gate.hold) { gate.hold = false; await new Promise((resolve) => { gate.release = resolve; }); }
      body = { models: [{ id: 'mnv3', arch: 'MobileNetV3', variant: 'Small 1.0', family: 'timm' }] };
    } else if (/evaluation/.test(String(url))) body = { active: null };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    document.body.appendChild(panel.node);
    panel.mount();
    panel.mounted = true;   // the page marks it
    await settle();
    const cell = () => panel.node.querySelector('tr[data-key="1"] .md-arch-cell').textContent;
    assert.equal(cell(), 'MobileNetV3 Small 1.0 (timm)');
    gate.hold = true;
    panel.refresh();   // the catalog is read again and waits
    await settle();
    panel.node.querySelector('.md-toggle').click();   // the table is drawn again meanwhile
    await settle();
    assert.equal(cell(), 'MobileNetV3 Small 1.0 (timm)');
    if (gate.release) gate.release();   // the same project type: the names already read are kept, no second read
    await settle();
    assert.equal(cell(), 'MobileNetV3 Small 1.0 (timm)');
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});
