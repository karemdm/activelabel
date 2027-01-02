import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { jobResult, lineResult, paramFields } = await import('../../../src/activelabel/web/static/js/pages/job_result.js');

setMessages({
  'jobs.result_project_export_one': '{n} image, {files} files', 'jobs.result_project_export_other': '{n} images, {files} files',
  'jobs.result_dataset_export_other': 'v{version}: {n} images ({format})', 'jobs.result_dataset_export_labels_other': 'v{version}: {n} images, labels only ({format})', 'activity.result_images': 'images',
  'activity.param_dataset_export_number': 'Version', 'activity.param_training_number': 'Training', 'activity.param_images': 'With the images', 'activity.param_format': 'Format',
  'jobs.result_annotations_import': '{mode}: {labels} in {images}.', 'jobs.result_annotations_labels_one': '{n} label', 'jobs.result_annotations_labels_other': '{n} labels', 'ann.impact_images_one': '{n} image', 'ann.impact_images_other': '{n} images', 'jobs.result_annotations_backup': 'Backup kept.', 'ann.mode_replace': 'Replace',
  'jobs.result_evaluation': 'm{model} on {part}: {metric} {value}', 'ds.part_val': 'validation', 'tr.metric.accuracy': 'Accuracy', 'tr.metric.map50_95': 'mAP50-95',
  'activity.param_true': 'yes', 'activity.param_false': 'no', 'error.server_restarted': 'Interrupted when ActiveLabel stopped.',
}, 'en');

test('#1693: a finished export says what it wrote in words, not raw keys', () => {
  assert.equal(jobResult({ kind: 'project_export', result: { images: 40, files: 83 } }), '40 images, 83 files');
  assert.equal(jobResult({ kind: 'dataset_export', params: { number: 2 }, result: { images: 5, format: 'coco' } }), 'v2: 5 images (COCO)');
  assert.equal(jobResult({ kind: 'dataset_export', params: { number: 2, images: false }, result: { images: 5, format: 'coco' } }), 'v2: 5 images, labels only (COCO)', '#2570: an export of the labels alone says so');
  assert.equal(jobResult({ kind: 'similarity', result: { images: 3 } }), '');
});

test('#3583: an evaluation says the model, the part and the main metric it measured', () => {
  const job = { kind: 'evaluation', params: { model: 1 }, result: { version: 2, part: 'val', images: 16, metric: 'accuracy', value: 0.75 } };
  assert.equal(jobResult(job), 'm1 on validation: Accuracy 0.750');
  assert.equal(jobResult({ ...job, result: { ...job.result, metric: 'map', value: 0.3 } }), 'm1 on validation: mAP50-95 0.300');
  assert.equal(jobResult({ ...job, result: {} }), '', 'an evaluation recorded before has nothing to say');
  assert.equal(jobResult({ ...job, result: { ...job.result, part: 'task', version: null, task_name: 'Field' } }), 'm1 on Field: Accuracy 0.750', '#4204: a task is named');
  assert.equal(jobResult({ ...job, result: { ...job.result, value: null } }), '');
});

test('#3577: an import of annotations says its mode, its counts and the backup', () => {
  const job = { kind: 'annotations_import', params: { mode: 'replace' }, result: { labels_imported: 3000, images_imported: 3000, backup: 'annotations.x.bak.json' } };
  assert.equal(jobResult(job), 'Replace: 3,000 labels in 3,000 images. Backup kept.');
  assert.equal(jobResult({ ...job, result: { ...job.result, backup: '' } }), 'Replace: 3,000 labels in 3,000 images.');
  assert.equal(jobResult({ ...job, result: { labels_imported: 1, images_imported: 1, backup: '' } }), 'Replace: 1 label in 1 image.');
});

test('#1693: a line says its error, the words of its kind, else its numbers with their names', () => {
  assert.equal(lineResult({ kind: 'project_export', status: 'failed', error: 'Disk full', result: { images: 1 } }), 'Disk full');
  assert.equal(lineResult({ kind: 'preannotate', status: 'failed', error: 'interrupted', error_code: 'server_restarted' }), 'Interrupted when ActiveLabel stopped.');   // #3559
  assert.equal(lineResult({ kind: 'project_export', type: 'export', status: 'done', result: { images: 40, files: 83 } }), '40 images, 83 files');
  assert.equal(lineResult({ kind: 'similarity', type: 'map', status: 'done', result: { images: 3, other: 9 } }), '3 images');
  assert.equal(lineResult({ kind: 'similarity', type: 'map', status: 'cancelled', result: {} }), '');
});

test('#1693: the parameters are label/value pairs, only those the interface has a name for', () => {
  assert.deepEqual(paramFields({ number: 2, images: false, format: 'yolo', request: { a: 1 }, unknown_key: 3 }, 'dataset_export'), [['Version', '2'], ['With the images', 'no'], ['Format', 'yolo']]);
  assert.deepEqual(paramFields({ number: 4 }, 'training'), [['Training', '4']], 'the number of a training is the run, not a version');
  assert.deepEqual(paramFields({ number: 4 }, 'similarity'), [], 'a number with no name for its kind is left out');
  assert.deepEqual(paramFields(undefined), []);
});

test('#1703: a sync counts images only, a task by its images', () => {
  setMessages({ 'jobs.result_sync_plan': 'bring {pull}, send {push}, conflicts {conflicts}', 'jobs.result_sync_apply': 'brought {pull}, sent {push}' }, 'en');
  assert.equal(jobResult({ kind: 'sync_plan', result: { plan_id: 'p', pull: 1, images_new: 12, labels_new: 5, tasks_create: [{ images: 10 }], conflicts: [] } }), 'bring 1, send 12, conflicts 0');
  assert.equal(jobResult({ kind: 'sync_apply', result: { pulled: 2, pushed: 1, images_new: 12, labels_new: 5, tasks_created: 2 } }), 'brought 2, sent 13');
});

test('a sync plan counts the images of the tasks it brings, creates and deletes, and a list of values is shown joined', () => {
  setMessages({ 'jobs.result_sync_plan': 'bring {pull}, send {push}, conflicts {conflicts}', 'jobs.result_sync_plan_none': 'nothing to do', 'activity.param_classes': 'Classes' }, 'en');
  const plan = { plan_id: 'p', pull: [1], tasks_new: [{ images: 4 }, { images: 2 }], add: [1, 2], tasks_create: [{ images: 3 }], tasks_delete: [{ images: 5 }], conflicts: [] };
  assert.equal(jobResult({ kind: 'sync_plan', result: plan }), 'bring 7, send 10, conflicts 0');
  assert.equal(jobResult({ kind: 'sync_plan', result: { plan_id: 'p', tasks_new: 'x' } }), 'nothing to do');
  assert.deepEqual(paramFields({ classes: ['cat', 'dog'], other: { a: 1 } }), [['Classes', 'cat, dog']]);
});

test('#4581: the map, its clusters, the label check and the uniqueness say what they gave', () => {
  setMessages({ 'jobs.result_similarity_one': '{n} image on the map; clusters: {groups}.', 'jobs.result_similarity_other': '{n} images on the map; clusters: {groups}.', 'lc.summary_one': '{n} image checked, {found} under suspicion.', 'lc.summary_other': '{n} images checked, {found} under suspicion.', 'jobs.result_uniqueness_one': '{n} image scored.', 'jobs.result_uniqueness_other': '{n} images scored.' }, 'en');
  assert.equal(jobResult({ kind: 'similarity', result: { images: 92, groups: 7 } }), '92 images on the map; clusters: 7.');
  assert.equal(jobResult({ kind: 'clustering', result: { images: 1, groups: 2 } }), '1 image on the map; clusters: 2.');
  assert.equal(jobResult({ kind: 'mistakenness', result: { images: 40, suspects: 3 } }), '40 images checked, 3 under suspicion.');
  assert.equal(jobResult({ kind: 'uniqueness', result: { images: 92 } }), '92 images scored.');
  assert.equal(jobResult({ kind: 'similarity', result: {} }), '', 'a map recorded before has no numbers');
});

test('#4613: a training says its best value and epochs, a paused one what it kept, a version the images of each part', async () => {
  const { savedResult } = await import('../../../src/activelabel/web/static/js/pages/job_result.js');
  setMessages({
    'activity.training_best': 'Best {metric}: {value}', 'tr.est_epochs_one': '{n} epoch', 'tr.est_epochs_other': '{n} epochs', 'tr.metric.accuracy': 'Accuracy',
    'activity.training_kept_other': 'Kept {done} of {n} epochs; Resume starts at epoch {next}', 'activity.resumed_restart': 'Resumed after a restart',
    'ds.part_train': 'Train', 'ds.part_val': 'Validation', 'ds.part_test': 'Test',
  }, 'en');
  const done = { kind: 'training', type: 'training', status: 'done', result: { number: 1, best: 0.8125, metric: 'accuracy', epochs: 9 } };
  assert.equal(savedResult(done), 'Best Accuracy: 0.813 · 9 epochs');
  assert.equal(lineResult({ ...done, params: { resumed: 'restart' } }), 'Resumed after a restart · Best Accuracy: 0.813 · 9 epochs');
  assert.equal(savedResult({ kind: 'training', status: 'done', result: { number: 1, epochs: 1 } }), '1 epoch');
  const paused = { kind: 'training', status: 'cancelled', params: { paused: true }, result: { number: 2, kept: 6, epochs: 40 } };
  assert.equal(lineResult(paused), 'Kept 6 of 40 epochs; Resume starts at epoch 7');
  assert.equal(savedResult({ kind: 'training', status: 'cancelled', params: {}, result: { kept: 6, epochs: 40 } }), '', 'canceled, not paused: nothing kept to say');
  assert.equal(lineResult({ kind: 'version', type: 'version', status: 'done', result: { version: 1, parts: { train: 56, val: 16, test: 8 } } }), 'Train 56 · Validation 16 · Test 8');
});
