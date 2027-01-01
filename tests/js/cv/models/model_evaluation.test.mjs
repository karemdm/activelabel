import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { tick } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
window.HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
window.HTMLDialogElement.prototype.close = function close() { this.open = false; this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const ev = await import('../../../../src/activelabel/web/static/js/cv/models/model_evaluation.js');

setMessages({
  'md.evaluate': 'Evaluate',
  'md.eval_again': 'Evaluate again',
  'md.eval_help': 'Help',
  'md.eval_tooltip': 'Run it on a part',
  'md.eval_other': 'm{n} is being evaluated',
  'md.eval_cancel': 'Cancel',
  'queue.waiting': 'Waiting',
  'queue.position': 'Waiting · #{n}',
  'md.eval_environment': 'Preparing',
  'md.eval_predicting_other': 'Evaluating {done} of {n}',
  'md.eval_fiftyone': 'Computing in FiftyOne',
  'md.installing': 'Installing {pkg}',
  'md.eval_started': 'Started',
  'md.eval_failed': 'Failed: {error}',
  'md.interrupted': 'Interrupted',
  'md.eval_cancelled': 'Cancelled',
  'md.eval_title': 'Evaluation of m{n}',
  'md.eval_conf_all': 'every prediction counts', 'md.eval_conf_from': 'minimum confidence {c}',
  'md.eval_where': '{part} of version {version}', 'md.eval_where_task': 'Task: {task}',
  'md.eval_where_deleted': '{part} of version {version} (deleted)',
  'md.eval_images_n_one': '{n} image',
  'md.eval_images_n_other': '{n} images',
  'md.eval_unreadable_n_one': '{n} unreadable',
  'md.eval_unreadable_n_other': '{n} unreadable',
  'md.eval_counts': '{tp} found, {fp} wrong, {fn} missed',
  'md.eval_classes': 'Metrics of each class',
  'md.eval_class': 'Class',
  'md.eval_support_images': 'Images',
  'md.eval_other_classes': '(other)',
  'md.eval_none': '(none)',
  'md.eval_none_help': 'About none',
  'md.eval_worst': 'See the worst images ({n})',
  'md.eval_no_worst': 'No errors',
  'md.eval_open_fo': 'Open in FiftyOne',
  'md.eval_fo_starting': 'Opening',
  'md.eval_fo_hint': 'Choose {key}',
  'tr.metric.accuracy': 'Accuracy',
  'tr.metric.macro_f1': 'Macro F1',
  'tr.metric.precision': 'Precision',
  'tr.metric.recall': 'Recall',
  'tr.metric.f1': 'F1',
  'tr.metric.map50_95': 'mAP50-95',
  'tr.support.objects': 'Objects',
  'tr.confusion': 'Confusion matrix',
  'tr.confusion_help': 'Rows are real',
  'tr.actual_vs_pred': 'Real \\ Predicted',
  'ds.part_test': 'Test',
  'ds.part_val': 'Val',
  'ds.fold': 'Fold {n}',
}, 'en');

const text = (node) => node.textContent;

const DETECTION = {
  kind: 'detection', version: 3, part: 'test', fold: null, images: 12, evaluated: '2026-11-27T10:00:00+00:00', unreadable: [], view: 'evaluation m1',
  metrics: { precision: 0.8, recall: 0.5, f1: 0.615385, map: 0.4, tp: 8, fp: 2, fn: 8 },
  classes: [{ class: 'car', precision: 0.9, recall: 0.5, f1: 0.64, support: 10 }, { class: 'bus', precision: 0.5, recall: 0.5, f1: 0.5, support: 6 }],
  confusion: { classes: ['car', 'bus'], other: false, missing: true, matrix: [[5, 0, 5], [1, 3, 2], [2, 0, 0]] },
  worst: ['a', 'b'], fields: [],
};
const CLASSIFICATION = {
  kind: 'classification', version: 1, part: 'val', fold: 1, images: 4, evaluated: '2026-11-27T10:00:00+00:00', unreadable: ['x'], view: 'evaluation m2',
  metrics: { accuracy: 0.75, macro_f1: 0.7 }, classes: [{ class: 'a', precision: 1, recall: 1, f1: 1, support: 2 }],
  confusion: { classes: ['a'], other: true, missing: false, matrix: [[2, 0], [0, 0]] }, worst: [], fields: [],
};

test('the status line follows the phase of the evaluation', () => {
  assert.equal(ev.statusText({ status: 'queued' }), 'Waiting');
  assert.equal(ev.statusText({ status: 'queued', queue_position: 2 }), 'Waiting · #2', '#1762: its place, said as Activity says it');
  assert.equal(ev.statusText({ status: 'done' }), '');
  assert.equal(ev.statusText({ status: 'running', phase: 'environment' }), 'Preparing');
  assert.equal(ev.statusText({ status: 'running', phase: 'environment', message: 'train_env_install:torch' }), 'Installing torch');
  assert.equal(ev.statusText({ status: 'running', phase: 'predicting', done: 3, total: 12 }), 'Evaluating 3 of 12');
  assert.equal(ev.statusText({ status: 'running', phase: 'predicting', total: 0 }), 'Preparing');
  assert.equal(ev.statusText({ status: 'running', phase: 'fiftyone' }), 'Computing in FiftyOne');
});

test('the part is named with its version, a fold with its number', () => {
  assert.equal(ev.whereText(DETECTION), 'Test of version 3');
  assert.equal(ev.whereText(CLASSIFICATION), 'Fold 2 of version 1');
  assert.equal(ev.whereText({ part: 'test', fold: 0, version: 2 }), 'Test of version 2');
  assert.equal(ev.whereText({ part: 'test', version: 2, version_deleted: true }), 'Test of version 2 (deleted)'); // #1827
  assert.equal(ev.whereText({ part: 'task', task: 4, task_name: 'Field', version: null }), 'Task: Field'); // #4204
});

test('the main metrics are those of the kind of evaluation', () => {
  assert.deepEqual(ev.mainMetrics(DETECTION).map(([label]) => label), ['Precision', 'Recall', 'F1', 'mAP50-95']);
  assert.deepEqual(ev.mainMetrics(CLASSIFICATION), [['Accuracy', 0.75], ['Macro F1', 0.7]]);
});

test('the class table lists each class, and its last column counts objects or images', () => {
  const objects = ev.classTable(DETECTION.classes, 'detection');
  assert.equal(objects.querySelectorAll('tbody tr').length, 2);
  assert.match(text(objects.querySelector('thead')), /Objects/);
  assert.match(text(objects.querySelector('tbody tr')), /^car0\.900\b.*0\.500\b.*0\.64010$/);   // each with its interval (#4102)
  assert.match(text(ev.classTable(CLASSIFICATION.classes, 'classification').querySelector('thead')), /Images/);
  assert.equal(ev.classTable([], 'detection'), null);
});

test('the confusion matrix names the extra row and column and shades by the share of the row', () => {
  const table = ev.confusionTable(DETECTION.confusion);
  const heads = [...table.querySelectorAll('thead th')].map((h) => h.textContent);
  assert.deepEqual(heads, ['Real \\ Predicted', 'car', 'bus', '(none)']);
  assert.equal(table.querySelectorAll('tbody tr').length, 3);
  assert.match(text(table), /About none/);
  const cells = table.querySelectorAll('tbody tr')[0].querySelectorAll('td');
  assert.ok(cells[0].classList.contains('diag') && cells[1].classList.contains('zero'));
  assert.equal(cells[0].style.getPropertyValue('--share'), '28%');
  assert.equal(cells[1].textContent, '·');
  const other = ev.confusionTable(CLASSIFICATION.confusion);
  assert.deepEqual([...other.querySelectorAll('thead th')].map((h) => h.textContent).slice(1), ['a', '(other)']);
  assert.doesNotMatch(text(other), /About none/);
  assert.equal(ev.confusionTable({ classes: [], matrix: [] }), null);
});

/** Runs fn with the API answering by `answer(method, url, body)`; returns what was asked. */
async function withApi(answer, fn) {
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const method = (opts && opts.method) || 'GET';
    const body = opts && opts.body ? JSON.parse(opts.body) : undefined;
    asked.push([method, url, body]);
    const out = answer(method, url, body);
    if (out && out.status === 404) return { ok: false, status: 404, text: async () => JSON.stringify({ detail: 'x', code: 'c' }) };
    if (out && out.fail) return { ok: false, status: 409, text: async () => JSON.stringify({ detail: 'x', code: 'evaluation_running' }) };
    return { ok: true, status: 200, text: async () => JSON.stringify(out) };
  };
  try { await fn(); } finally { globalThis.fetch = real; }
  return asked;
}

test('the store reads each model once, then only the running ones, and tells which one is active', async () => {
  const states = { 1: { status: 'running', active: 1, job: 'j' }, 2: { active: 1 } };
  let changes = 0;
  const store = ev.evaluationStore(5, () => { changes += 1; });
  let asked = await withApi((m, url) => states[url.match(/models\/(\d+)/)[1]], () => store.sync([1, 2]));
  assert.deepEqual(asked.map((a) => a[1]).sort(), ['/api/projects/5/models/1/evaluation', '/api/projects/5/models/2/evaluation']);
  assert.equal(store.active(), 1);
  assert.ok(store.busy());
  states[1] = { status: 'done', active: null, result: DETECTION };
  asked = await withApi((m, url) => states[url.match(/models\/(\d+)/)[1]], () => store.sync([1, 2]));
  assert.deepEqual(asked.map((a) => a[1]), ['/api/projects/5/models/1/evaluation']);  // only the running one
  assert.ok(!store.busy() && store.active() === null);
  assert.equal(store.get(1).result.images, 12);
  assert.deepEqual(store.get(7), {});
  const before = store.signature();
  await withApi(() => ({}), () => store.sync([2]));  // model 1 was deleted
  assert.notEqual(store.signature(), before);
  assert.deepEqual(store.get(1), {});
  assert.equal(changes, 0);
});

test('a model that is not found is left without a state', async () => {
  const store = ev.evaluationStore(5, () => {});
  await withApi(() => ({ status: 404 }), () => store.sync([9]));
  assert.deepEqual(store.get(9), {});
});

test('starting posts the request, marks the model active and redraws; cancelling cancels its job and reads the state', async () => {
  let changes = 0;
  const store = ev.evaluationStore(5, () => { changes += 1; });
  let asked = await withApi(() => ({ status: 'queued', job: 'j', active: 1 }), () => store.start(1));
  assert.deepEqual(asked[0], ['POST', '/api/projects/5/models/1/evaluation', { device: 'auto' }]);
  assert.equal(store.get(1).status, 'queued');
  assert.equal(store.active(), 1);
  assert.equal(changes, 1);
  asked = await withApi(() => ({ status: 'cancelled', active: null }), () => store.cancel(1));
  assert.deepEqual(asked.map((a) => a.slice(0, 2)), [['POST', '/api/jobs/j/cancel'], ['GET', '/api/projects/5/models/1/evaluation']]);
  assert.equal(store.get(1).status, 'cancelled');
  assert.equal(store.active(), null);
  assert.equal(changes, 2);
});

test('a refused start shows the error and reads the state again', async () => {
  const store = ev.evaluationStore(5, () => {});
  const asked = await withApi((m) => (m === 'POST' ? { fail: true } : { status: 'done', active: null }), () => store.start(1));
  assert.deepEqual(asked.map((a) => a[0]), ['POST', 'GET']);
  assert.equal(store.get(1).status, 'done');
});

test('the card offers Evaluate, then Evaluate again, and the progress with Cancel while it runs', async () => {
  const states = { 1: { active: 3 }, 2: { status: 'done', result: DETECTION, active: 3 }, 3: { status: 'running', phase: 'predicting', done: 1, total: 4, active: 3, job: 'j3' } };
  const store = ev.evaluationStore(5, () => {});
  await withApi((m, url) => states[url.match(/models\/(\d+)/)[1]], () => store.sync([1, 2, 3]));
  assert.equal(store.active(), 3);
  const idle = ev.evaluateControl({ number: 1 }, store);
  assert.equal(idle.textContent, 'Evaluate');
  assert.equal(idle.getAttribute('aria-disabled'), 'true');          // m3 is running
  assert.equal(idle.title, 'm3 is being evaluated');
  assert.equal(ev.evaluateControl({ number: 2 }, store).textContent, 'Evaluate again');
  const busy = ev.evaluateControl({ number: 3 }, store);
  assert.match(busy.textContent, /Evaluating 1 of 4/);
  assert.equal(busy.getAttribute('role'), 'status');
  const asked = await withApi(() => ({ status: 'cancelled', active: null }), async () => { busy.querySelector('[data-act="eval-cancel"]').click(); await tick(); });
  assert.deepEqual(asked[0].slice(0, 2), ['POST', '/api/jobs/j3/cancel']);
  const free = ev.evaluateControl({ number: 1 }, store);
  assert.equal(free.hasAttribute('aria-disabled'), false);
  assert.equal(free.title, 'Run it on a part');
  document.body.appendChild(free);
  const opened = await withApi(() => ({ versions: [{ version: 1, sizes: { train: 8, val: 2, test: 2 } }] }), async () => { free.click(); await tick(); });
  assert.deepEqual(opened.map((a) => a[1]), ['/api/projects/5/datasets', '/api/projects/5/tasks?remote_state=false&jobs=false'], 'the button opens the choice of a part of a version or a task (#1762, #4204)');
  const dlg = document.querySelector('[data-testid="md-eval-dialog"]');
  const started = await withApi(() => ({ status: 'queued', active: 1 }), async () => { dlg.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true })); await tick(); });
  assert.deepEqual(started[0], ['POST', '/api/projects/5/models/1/evaluation', { device: 'auto', version: 1, part: 'test' }]);
  free.remove();
});

test('a finished evaluation shows its numbers, tables and the two ways on', () => {
  const calls = [];
  const ways = { worst: (ids, n) => calls.push(['worst', ids, n]), openApp: (r, n) => calls.push(['open', r.view, n]) };
  const node = ev.evaluationResult({ number: 1 }, { status: 'done', result: DETECTION }, ways);
  assert.match(text(node), /Evaluation of m1/);
  assert.match(text(node), /Test of version 3 · 12 images/);
  assert.equal(node.querySelectorAll('.tr-stat').length, 4);
  assert.match(text(node.querySelector('.tr-stats')), /Precision0\.800.*Recall0\.500.*F10\.615.*mAP50-950\.400/);   // each with its n (#4102)
  assert.match(text(node), /8 found, 2 wrong, 8 missed/);
  assert.ok(node.querySelector('.md-eval-classes') && node.querySelector('.md-eval-matrix'));
  assert.match(text(node), /Choose eval_m1/);
  node.querySelector('[data-act="eval-worst"]').click();
  node.querySelector('[data-act="eval-open"]').click();
  assert.deepEqual(calls, [['worst', ['a', 'b'], 1], ['open', 'evaluation m1', 1]]);
  assert.match(text(node.querySelector('[data-act="eval-worst"]')), /See the worst images \(2\)/);
});

test('a classification with no errors has nothing to look at, and unreadable images are told', () => {
  const node = ev.evaluationResult({ number: 2 }, { status: 'done', result: CLASSIFICATION }, {});
  assert.equal(node.querySelector('[data-act="eval-worst"]'), null);
  assert.match(text(node), /No errors/);
  assert.match(text(node), /Fold 2 of version 1 · 4 images .* 1 unreadable/);
  assert.equal(node.querySelectorAll('.tr-stat').length, 2);
  assert.doesNotMatch(text(node), /found, .* wrong/);
});

test('a failed or cancelled evaluation says so and keeps the earlier result', () => {
  const failed = ev.evaluationResult({ number: 1 }, { status: 'failed', error: 'interrupted', result: DETECTION }, {});
  assert.match(text(failed), /Failed: Interrupted/);
  assert.match(text(failed), /Evaluation of m1/);
  const other = ev.evaluationResult({ number: 1 }, { status: 'failed', error: 'boom' }, {});
  assert.match(text(other), /Failed: boom/);
  assert.equal(other.querySelector('.md-eval-grid'), null);
  assert.match(text(ev.evaluationResult({ number: 1 }, { status: 'cancelled' }, {})), /Cancelled/);
  assert.equal(ev.evaluationResult({ number: 1 }, {}, {}), null);
  assert.equal(ev.evaluationResult({ number: 1 }, { status: 'running' }, {}), null);
});

test('opening the App asks for the saved view and registers the tab for the job', async () => {
  const ctx = { openWhenDone: new Map() };
  const started = [];
  const page = { ctx, projectId: 5, jobStarted: async (job) => started.push(job.id) };
  const asked = await withApi(() => ({ id: 'job1', status: 'queued' }), () => ev.openApp(page, DETECTION));
  assert.deepEqual(asked[0], ['POST', '/api/projects/5/fiftyone', { view: 'evaluation m1' }]);
  assert.ok(ctx.openWhenDone.has('job1'));
  assert.deepEqual(started, ['job1']);
});

test('a classification matrix with unpredicted images explains its (none) column', () => {
  setMessages({ 'md.eval_none': '(none)', 'md.eval_none_help': 'objects', 'md.eval_none_help_class': 'no class given' }, 'en');
  const table = ev.confusionTable({ classes: ['a', 'b'], other: false, missing: true, matrix: [[1, 0, 0], [0, 0, 1], [0, 0, 0]] }, 'classification');
  assert.match(table.textContent, /no class given/);
  assert.match(ev.confusionTable({ classes: ['a'], other: false, missing: true, matrix: [[1, 0], [0, 0]] }).textContent, /objects/);
});

test('#325: test-time augmentation chosen in the dialog is sent with the start and told in the result', async () => {
  setMessages({ 'md.eval_with_tta': 'with TTA', 'md.eval_started': 'Started', 'md.eval_where': '{part} of version {version}', 'md.eval_title': 'Evaluation of m{n}', 'md.eval_images_n_other': '{n} images', 'ds.part_test': 'Test' }, 'en');
  const store = ev.evaluationStore(5, () => {});
  const asked = await withApi(() => ({ status: 'running', active: 1 }), () => store.start(1, { device: 'auto', version: 3, part: 'test', tta: true }));
  assert.deepEqual(asked[0][2], { device: 'auto', version: 3, part: 'test', tta: true });
  const node = ev.evaluationResult({ number: 1 }, { status: 'done', result: { ...DETECTION, tta: true } }, {});
  assert.match(text(node), /Test of version 3 · 12 images · with TTA/);
});

test('#331: the result of a model evaluated on tiles says their size; whole images say nothing', () => {
  setMessages({ 'md.eval_with_tiles': 'on tiles of {n} px', 'md.eval_where': '{part} of version {version}', 'md.eval_title': 'Evaluation of m{n}', 'md.eval_images_n_other': '{n} images', 'ds.part_test': 'Test' }, 'en');
  const tiled = ev.evaluationResult({ number: 1 }, { status: 'done', result: { ...DETECTION, tiles: 512 } }, {});
  assert.match(text(tiled), /Test of version 3 · 12 images · on tiles of 512 px/);
  const whole = ev.evaluationResult({ number: 1 }, { status: 'done', result: { ...DETECTION, tiles: 0 } }, {});
  assert.doesNotMatch(text(whole), /tiles/);
});

test('#1107: the result says which confidence the predictions had to reach, none for an older result', () => {
  setMessages({ 'md.eval_conf_all': 'every prediction counts', 'md.eval_conf_from': 'minimum confidence {c}' }, 'en');
  assert.equal(ev.confidenceText({ confidence: 0 }), 'every prediction counts');
  assert.equal(ev.confidenceText({ confidence: 0.05 }), 'minimum confidence 0.05');
  assert.equal(ev.confidenceText({}), '');
});

test('#1761: precision, recall and F1 of objects say the confidence they were counted at and where it comes from', () => {
  setMessages({
    'md.eval_conf_all': 'every prediction counts', 'md.eval_counts': '{tp} found, {fp} wrong, {fn} missed',
    'md.eval_threshold': 'counted at {c} ({source}); mAP uses all', 'md.eval_threshold_validation': 'validation',
    'md.eval_threshold_default': 'default',
  }, 'en');
  const r = { ...DETECTION, confidence: 0, metrics: { ...DETECTION.metrics, threshold: 0.42, threshold_source: 'validation' } };
  assert.equal(ev.thresholdText(r), 'counted at 0.42 (validation); mAP uses all');
  assert.equal(ev.thresholdText({ metrics: { threshold: 0.25, threshold_source: 'default' } }), 'counted at 0.25 (default); mAP uses all');
  assert.equal(ev.confidenceText(r), ''); // not "every prediction counts": the cards count only the confident ones
  assert.equal(ev.thresholdText(DETECTION), ''); // a result saved before
  const node = ev.evaluationResult({ number: 1 }, { status: 'done', result: r }, { worst() {}, openApp() {} });
  assert.match(node.textContent, /missed counted at 0\.42 \(validation\)/);
  assert.doesNotMatch(node.textContent, /every prediction counts/);
});

test('#1760: a semantic segmentation shows mIoU, Dice and pixel accuracy, the IoU of each class and the pixel matrix', () => {
  setMessages({
    'tr.metric.miou': 'mIoU', 'tr.metric.dice': 'Dice', 'tr.metric.pixel_accuracy': 'Pixel accuracy', 'tr.metric.iou': 'IoU',
    'tr.support.pixels': 'Pixels', 'px.background': 'Background', 'md.eval_class': 'Class', 'md.eval_classes': 'Metrics of each class',
    'md.eval_pixels': '{n} pixels compared', 'md.eval_worst_semantic': 'Lowest mean IoU', 'md.eval_fo_hint_semantic': 'Sort by {key}',
    'md.eval_conf_all': 'every prediction counts', 'tr.confusion': 'Confusion matrix', 'tr.confusion_help': 'Rows are real',
    'md.eval_worst': 'See the worst images ({n})',
  }, 'en');
  const r = {
    kind: 'semantic', version: 1, part: 'test', fold: null, images: 2, evaluated: '2026-12-20T10:00:00+00:00', unreadable: [], view: 'evaluation m2',
    confidence: 0, metrics: { miou: 0.5, dice: 0.666667, pixel_accuracy: 0.92, pixels: 200 }, worst: ['i1'], fields: [],
    classes: [{ class: 'background', iou: 0.9, dice: 0.95, support: 168, predicted: 184 }, { class: 'leaf', iou: 0.5, dice: 0.666667, support: 32, predicted: 16 }],
    confusion: { classes: ['leaf'], other: false, missing: false, background: true, matrix: [[16, 16], [0, 168]] },
  };
  assert.deepEqual(ev.mainMetrics(r).map(([k]) => k), ['mIoU', 'Dice', 'Pixel accuracy']);
  assert.equal(ev.confidenceText(r), ''); // every pixel has a class: no minimum confidence to tell
  const node = ev.evaluationResult({ number: 2, classes: ['leaf'] }, { status: 'done', result: r }, { worst() {}, openApp() {} });
  const text = node.textContent;
  assert.match(text, /200 pixels compared/);
  assert.match(text, /Lowest mean IoU/);
  assert.match(text, /Sort by eval_m2/);
  assert.doesNotMatch(text, /every prediction counts|Precision/);
  const heads = [...node.querySelectorAll('.md-eval-classes th[scope="col"]')].map((th) => th.textContent);
  assert.deepEqual(heads, ['Class', 'IoU', 'Dice', 'Pixels']);
  const firstRow = [...node.querySelectorAll('.md-eval-classes tbody tr')][0].textContent;
  assert.match(firstRow, /^Background0.9000.950168$/);
  assert.match(node.querySelector('.md-eval-matrix').textContent, /leaf.*Background/);
});

const REGRESSION = {
  kind: 'regression', version: 2, part: 'test', fold: null, images: 3, evaluated: '2026-11-27T10:00:00+00:00', unreadable: [], view: 'evaluation m3',
  confidence: 0.05, metrics: { mae_norm: 0.4, r2: 0.6 }, worst: ['c', 'a'], fields: [],
  targets: [{ target: 'age', mae: 1.5, rmse: 2, r2: 0.7, mae_norm: 0.3, images: 3 }, { target: 'kg', mae: 4, rmse: 5, r2: 0.5, mae_norm: 0.5, images: 2 }],
};

test('a regression evaluation shows the errors of each target and its worst images (#960)', () => {
  setMessages({
    'tr.metric.mae': 'MAE', 'tr.metric.rmse': 'RMSE', 'tr.metric.r2': 'R²', 'tr.metric.mae_norm': 'Normalised MAE', 'md.eval_support_images': 'Images',
    'tr.metric.rmse_norm': 'Normalised RMSE',
    'md.eval_target': 'Target', 'md.eval_targets': 'Errors of each target', 'md.eval_worst_regression': 'Largest error first',
    'md.eval_fo_hint_regression': 'Sort by {key}', 'md.eval_worst': 'See the worst images ({n})',
  }, 'en');
  assert.deepEqual(ev.mainMetrics(REGRESSION), [['Normalised MAE', 0.4], ['R²', 0.6]]);
  const one = { ...REGRESSION, metrics: { mae: 1.5, rmse: 2, mae_norm: 0.3, r2: 0.7 } };
  assert.deepEqual(ev.mainMetrics(one).map(([label]) => label), ['MAE', 'RMSE', 'Normalised MAE', 'R²']);
  assert.equal(ev.confidenceText(REGRESSION), ''); // a predicted value has no confidence
  const shown = [];
  const node = ev.evaluationResult({ number: 3 }, { status: 'done', result: REGRESSION }, { worst: (ids, n) => shown.push([ids, n]) });
  const rows = [...node.querySelectorAll('.md-eval-classes tbody tr')].map((tr) => tr.querySelector('th').textContent);
  assert.deepEqual(rows, ['age', 'kg']);
  assert.match(text(node.querySelector('.md-eval-classes thead')), /Target.*MAE.*RMSE.*R².*Normalised MAE.*Images/);
  assert.equal(node.querySelector('.md-eval-matrix'), null);
  assert.match(text(node), /Largest error first/);
  assert.match(text(node.querySelector('.hint')), /Sort by eval_m3/);
  node.querySelector('[data-act="eval-worst"]').click();
  assert.deepEqual(shown, [[['c', 'a'], 3]]);
  assert.equal(ev.targetTable([]), null);
  // newer results also give the normalized RMSE, the metric a training of several targets is chosen by
  const norm = { ...REGRESSION, metrics: { rmse_norm: 0.5, mae_norm: 0.4, r2: 0.6 }, targets: REGRESSION.targets.map((r) => ({ ...r, rmse_norm: 0.45 })) };
  assert.deepEqual(ev.mainMetrics(norm).map(([label]) => label), ['Normalised RMSE', 'Normalised MAE', 'R²']);
  assert.match(text(ev.targetTable(norm.targets).querySelector('thead')), /R².*Normalised RMSE.*Normalised MAE/);
  assert.match(text(ev.targetTable(norm.targets).querySelector('tbody tr')), /0\.450.*0\.300/);
  // a target whose values do not vary has no R² (#4346): a dash, not 0.000
  const flat = ev.targetTable([{ ...REGRESSION.targets[0], r2: null }]).querySelector('tbody tr');
  assert.equal(flat.querySelectorAll('td')[2].textContent, '–');
});

test('a keypoints evaluation shows the mean OKS, the poses and its worst images (#960)', () => {
  setMessages({
    'md.eval_oks': 'Mean OKS', 'md.eval_found': 'Poses found', 'md.eval_poses_other': '{n} poses',
    'md.eval_worst_keypoints': 'Lowest OKS first', 'md.eval_fo_hint_keypoints': 'Sort by {key} (OKS)', 'md.eval_worst': 'See the worst images ({n})',
  }, 'en');
  const r = { ...REGRESSION, kind: 'keypoints', metrics: { oks: 0.72, found: 0.8, poses: 5 }, worst: ['b'] };
  delete r.targets;
  assert.deepEqual(ev.mainMetrics(r), [['Mean OKS', 0.72], ['Poses found', 0.8]]);
  const shown = [];
  const node = ev.evaluationResult({ number: 4 }, { status: 'done', result: r }, { worst: (ids, n) => shown.push([ids, n]) });
  assert.match(text(node), /5 poses/);
  assert.match(text(node), /Lowest OKS first/);
  assert.match(text(node.querySelector('.hint')), /Sort by eval_m4 \(OKS\)/);
  assert.equal(node.querySelector('.md-eval-classes'), null);
  assert.equal(node.querySelector('.md-eval-matrix'), null);
  node.querySelector('[data-act="eval-worst"]').click();
  assert.deepEqual(shown, [[['b'], 4]]);
});

test('#1762: the class table follows the order of the project, as the matrix does, and is titled once', () => {
  setMessages({ 'md.eval_classes': 'Metrics of each class' }, 'en');
  const rows = [{ class: 'dog', precision: 1, recall: 1, f1: 1, support: 5 }, { class: 'gone', precision: 0, recall: 0, f1: 0, support: 1 }, { class: 'cat', precision: 0.5, recall: 0.5, f1: 0.5, support: 3 }];
  const table = ev.classTable(rows, 'classification', ['cat', 'dog']);
  assert.deepEqual([...table.querySelectorAll('tbody th')].map((th) => th.firstChild.textContent), ['cat', 'dog', 'gone']);
  /* #4102: every class here has fewer than 10 images: marked in its place, the values still there */
  assert.equal(table.querySelectorAll('tbody tr.is-short').length, 3);
  assert.equal(table.querySelectorAll('tbody th .ci-mark').length, 3);
  assert.equal(table.querySelectorAll('tbody td .ci-grey').length, 9);
  assert.equal(table.querySelector('caption'), null);
  assert.equal(table.querySelectorAll('h4').length, 1);
  assert.equal(table.querySelector('table').getAttribute('aria-label'), 'Metrics of each class');
});

test('#1762: the worst images are listed with what the model said on each, the first ones only', () => {
  setMessages({ 'md.eval_worst_title': 'Worst images', 'md.eval_worst_image': 'Image', 'md.eval_worst_truth': 'Real', 'md.eval_worst_pred': 'Predicted', 'md.eval_worst_score': 'Score',
    'md.eval_worst_fp': 'False positives', 'md.eval_worst_fn': 'Missed', 'md.eval_worst_more': 'First {n} of {total}', 'md.eval_none': '(none)' }, 'en');
  const thumb = (id) => `/thumb/${id}`;
  const ids = Array.from({ length: 10 }, (_, i) => `i${i}`);
  const notes = Object.fromEntries(ids.map((id) => [id, { truth: 'cat', prediction: 'dog', score: 0.9 }]));
  notes.i1 = { truth: 'cat', prediction: null, score: null };
  const table = ev.worstTable({ kind: 'classification', worst: ids, worst_notes: notes }, thumb);
  assert.deepEqual([...table.querySelectorAll('thead th')].map((h) => h.textContent), ['Image', 'Real', 'Predicted', 'Score']);
  assert.equal(table.querySelectorAll('tbody tr').length, ev.WORST_SHOWN);
  assert.equal(table.querySelector('img').getAttribute('src'), '/thumb/i0');
  assert.equal(table.querySelector('img').getAttribute('loading'), 'lazy');
  assert.match(text(table.querySelectorAll('tbody tr')[0]), /catdog0\.900/);
  assert.match(text(table.querySelectorAll('tbody tr')[1]), /cat\(none\)–/);
  assert.match(text(table), /First 8 of 10/);
  const objects = ev.worstTable({ kind: 'detection', worst: ['a'], worst_notes: { a: { fp: 2, fn: 1 } } }, thumb);
  assert.deepEqual([...objects.querySelectorAll('thead th')].map((h) => h.textContent), ['Image', 'False positives', 'Missed']);
  assert.match(text(objects.querySelector('tbody')), /21/);
  const named = ev.worstTable({ kind: 'detection', worst: ['a'], worst_notes: { a: { fp: 1, fn: 0, name: 'cat.jpg' } } }, thumb);
  assert.equal(named.querySelector('img').getAttribute('alt'), 'cat.jpg', 'the thumbnail is named by its file');
  assert.equal(objects.querySelector('img').getAttribute('title'), 'a', 'an image gone from the project keeps its id');
  assert.equal(ev.worstTable({ kind: 'detection', worst: ['a'] }, thumb), null, 'a result saved before has no notes');
  const node = ev.evaluationResult({ number: 1 }, { status: 'done', result: { ...DETECTION, worst_notes: { a: { fp: 1, fn: 0 } } } }, { thumb });
  assert.ok(node.querySelector('.md-eval-worst'));
});

test('#1637: the matrix of an evaluation lists the classes in the order of the project, the extra ones last', () => {
  const moved = ev.inProjectOrder(['dog', 'cat', 'bird'], [[1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12], [13, 14, 15, 16]], ['bird', 'cat', 'dog']);
  assert.deepEqual(moved.classes, ['bird', 'cat', 'dog']);
  assert.deepEqual(moved.matrix, [[11, 10, 9, 12], [7, 6, 5, 8], [3, 2, 1, 4], [15, 14, 13, 16]]);
  const table = ev.confusionTable({ classes: ['b', 'a'], other: false, missing: false, matrix: [[1, 2], [3, 4]] }, 'classification', ['a', 'b']);
  assert.deepEqual([...table.querySelectorAll('tbody th')].map((th) => th.textContent.trim().split('\n')[0]).slice(0, 2).map((x) => x[0]), ['a', 'b']);
});

test('#2360: a class with no image in the part shows — and a note; a classification has no minimum confidence', () => {
  setMessages({ 'md.eval_no_images_class': 'No images: —, out of the macro F1.', 'md.eval_conf_from': 'minimum confidence {c}' }, 'en');
  const rows = [{ class: 'a', precision: 1, recall: 0.5, f1: 0.667, support: 2 }, { class: 'pug', precision: null, recall: null, f1: null, support: 0 }];
  const table = ev.classTable(rows, 'classification', ['a', 'pug']);
  assert.equal(text(table.querySelectorAll('tbody tr')[1]), 'pug———0');
  assert.match(text(table), /No images: —, out of the macro F1\./);
  assert.doesNotMatch(text(ev.classTable([rows[0]], 'classification')), /macro F1/);
  assert.equal(ev.confidenceText({ kind: 'classification', confidence: 0.05 }), '');
  assert.equal(ev.confidenceText({ kind: 'detection', confidence: 0.05 }), 'minimum confidence 0.05');
});

test('#2360: a result on fewer images than the training trusts says so', () => {
  setMessages({ 'md.eval_few_images_one': 'Only {n} image', 'md.eval_few_images_other': 'Only {n} images' }, 'en');
  assert.equal(text(ev.fewImagesNote({ images: 3 })), 'Only 3 images');
  assert.equal(ev.fewImagesNote({ images: ev.FEW_IMAGES }), null);
  assert.equal(ev.fewImagesNote({}), null);
});

test('#2818: a result of the test part with near duplicates in other parts shows the alert of the runs', () => {
  setMessages({ 'tr.alert.test_leaks': 'Test of version {version}: {pairs} pairs' }, 'en');
  const alert = { code: 'test_leaks', params: { pairs: 6, version: 2 } };
  const notes = ev.leakNotes({ alerts: [alert] });
  assert.deepEqual(notes.map(text), ['Test of version 2: 6 pairs']);
  assert.equal(notes[0].getAttribute('role'), 'note');
  assert.deepEqual(ev.leakNotes({}), []);
});

test('a stopped evaluation that kept its predictions offers Resume with the images left (#3437)', async () => {
  setMessages({
    'md.eval_resume_one': 'Resume ({n} image left)', 'md.eval_resume_other': 'Resume ({n} images left)', 'md.eval_resume_reason': 'Goes on',
    'md.eval_cancelled_kept': 'Evaluation canceled. What was already predicted is kept', 'md.eval_started': 'Started',
    'md.eval_interrupted_kept': 'The evaluation stopped when ActiveLabel stopped.', 'md.eval_other': 'm{n} is being evaluated',
  }, 'en');
  const states = { 1: { status: 'cancelled', left: 3, active: null }, 2: { status: 'failed', error: 'interrupted', left: 1, active: null }, 3: { status: 'cancelled', left: 0, active: null } };
  const store = ev.evaluationStore(5, () => {});
  await withApi((m, url) => states[url.match(/models\/(\d+)/)[1]], () => store.sync([1, 2, 3]));
  const resume = ev.resumeControl({ number: 1 }, store);
  assert.equal(resume.textContent, 'Resume (3 images left)');
  assert.equal(ev.resumeControl({ number: 2 }, store).textContent, 'Resume (1 image left)');
  assert.equal(ev.resumeControl({ number: 3 }, store), null);
  assert.match(text(ev.evaluationResult({ number: 1 }, states[1], {})), /What was already predicted is kept/);
  const interrupted = ev.evaluationResult({ number: 2 }, states[2], {});
  assert.match(text(interrupted), /stopped when ActiveLabel stopped/);
  assert.equal(interrupted.querySelector('.tr-fail'), null);   // not a failure: it can go on
  const asked = await withApi(() => ({ status: 'queued', job: 'j', active: 1 }), async () => { resume.click(); await tick(); });
  assert.deepEqual(asked[0].slice(0, 2), ['POST', '/api/projects/5/models/1/evaluation/resume']);
  assert.equal(ev.resumeControl({ number: 1 }, store), null);   // queued: the card shows its progress
  const blocked = ev.resumeControl({ number: 2 }, store);
  assert.equal(blocked.getAttribute('aria-disabled'), 'true');   // m1 is being evaluated
});

test('#4107: each class row has Show errors, which opens only the wrong images of that class', () => {
  setMessages({ 'md.eval_errors': 'Errors', 'md.eval_show_errors': 'Show errors ({n})', 'md.eval_no_errors': 'No errors',
    'md.eval_show_errors_title_one': 'Opens Images with the {n} image where the model got {class} wrong',
    'md.eval_show_errors_title_other': 'Opens Images with the {n} images where the model got {class} wrong' }, 'en');
  const calls = [];
  const result = {
    ...CLASSIFICATION, worst: ['w1'],
    classes: [{ class: 'carnation', precision: 0.5, recall: 0.5, f1: 0.5, support: 4 }, { class: 'rose', precision: 1, recall: 1, f1: 1, support: 3 }, { class: 'tulip', support: 0 }],
    class_errors: { carnation: ['c1', 'c2'] },
  };
  const ways = { errors: (ids, n, cls) => calls.push([ids, n, cls]) };
  const node = ev.evaluationResult({ number: 1, classes: ['carnation', 'rose', 'tulip'] }, { status: 'done', result }, ways);
  const rows = [...node.querySelectorAll('.md-eval-classes tbody tr')];
  assert.match(text(node.querySelector('.md-eval-classes thead')), /Errors$/);
  const button = rows[0].querySelector('[data-act="eval-errors"]');
  assert.equal(button.textContent, 'Show errors (2)');
  assert.equal(button.getAttribute('aria-label'), 'Opens Images with the 2 images where the model got carnation wrong');
  assert.equal(rows[1].lastChild.textContent, 'No errors');   // a class the model always got right
  assert.equal(rows[2].lastChild.textContent, '');   // a class with no image in the part
  button.click();
  assert.deepEqual(calls, [[['c1', 'c2'], 1, 'carnation']]);
});

test('#4107: a result saved before the wrong images of each class has no Show errors column', () => {
  const node = ev.evaluationResult({ number: 1 }, { status: 'done', result: CLASSIFICATION }, { errors: () => {} });
  assert.equal(node.querySelector('[data-act="eval-errors"]'), null);
  assert.doesNotMatch(text(node.querySelector('.md-eval-classes thead')), /Errors/);
});
