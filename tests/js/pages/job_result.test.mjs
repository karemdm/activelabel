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
  'jobs.result_dataset_export_other': 'v{version}: {n} images ({format})', 'activity.result_images': 'images',
  'activity.param_dataset_export_number': 'Version', 'activity.param_training_number': 'Training', 'activity.param_images': 'With the images', 'activity.param_format': 'Format',
  'activity.param_true': 'yes', 'activity.param_false': 'no',
}, 'en');

test('#1693: a finished export says what it wrote in words, not raw keys', () => {
  assert.equal(jobResult({ kind: 'project_export', result: { images: 40, files: 83 } }), '40 images, 83 files');
  assert.equal(jobResult({ kind: 'dataset_export', params: { number: 2 }, result: { images: 5, format: 'coco' } }), 'v2: 5 images (COCO)');
  assert.equal(jobResult({ kind: 'similarity', result: { images: 3 } }), '');
});

test('#1693: a line says its error, the words of its kind, else its numbers with their names', () => {
  assert.equal(lineResult({ kind: 'project_export', status: 'failed', error: 'Disk full', result: { images: 1 } }), 'Disk full');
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
