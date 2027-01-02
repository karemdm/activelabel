import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { CAPABILITIES, TASKS } = await import('../../helpers/capabilities.mjs');
const { busyFormats, downloadFinished, exportFormats, exportRow, exportUrl, formatName, markExporting } = await import('../../../../src/activelabel/web/static/js/cv/datasets/export.js');

setMessages({
  'ds.export': 'Export', 'ds.export_aria': 'Export version {n} as {format}', 'ds.exporting': 'Preparing {format} of v{n}', 'ds.exporting_labels': 'Preparing {format} of v{n}, annotations only', 'ds.export_labels': 'Annotations only', 'ds.export_labels_help': 'help',
  'error.export_images_missing': '{count} images are gone.', 'ds.fmt_class_folders': 'Class folders',
  'ds.fmt_mot': 'MOT', 'ds.fmt_cvat_video': 'CVAT for video 1.1', 'ds.export_mot_help': 'mot help', 'ds.export_cvat_video_help': 'cvat help', 'ds.export_queued': 'queued',
}, 'en');

test('a classification export is named by its class folders, not YOLO (#1771)', () => {
  assert.equal(formatName('yolo', { single_class: CAPABILITIES.classification.single_class }), 'Class folders');
  assert.equal(formatName('yolo', { single_class: CAPABILITIES.detection.single_class }), 'YOLO');
  assert.equal(formatName('coco', {}), 'COCO');
  const row = exportRow({ projectId: 1 }, { version: 2, type: 'classification', export_formats: CAPABILITIES.classification.export_formats, single_class: true });
  assert.deepEqual([...row.querySelectorAll('button')].map((b) => [b.dataset.format, b.textContent]), [['yolo', 'Class folders']]);
});

test('each task has the formats that can hold it, as the server says (#1915)', () => {
  const expected = { classification: ['yolo'], detection: ['yolo', 'coco'], segmentation: ['yolo', 'coco'], keypoints: ['yolo', 'coco'], regression: ['csv'] };
  for (const task of TASKS) assert.deepEqual(exportFormats({ type: task, export_formats: CAPABILITIES[task].export_formats }), expected[task], task);
  assert.deepEqual(exportFormats({ type: 'detection' }), []);   // a summary without formats offers none
  assert.equal(exportUrl(3, 2, 'ab12'), '/api/projects/3/datasets/2/export/ab12');
});

test('each version shows one button per format: CSV for regression', () => {
  const csv = exportRow({ projectId: 1 }, { version: 1, type: 'regression', export_formats: CAPABILITIES.regression.export_formats });
  assert.deepEqual([...csv.querySelectorAll('button')].map((b) => b.textContent), ['CSV']);
  const row = exportRow({ projectId: 1 }, { version: 4, type: 'detection', export_formats: CAPABILITIES.detection.export_formats });
  const buttons = [...row.querySelectorAll('button')];
  assert.deepEqual(buttons.map((b) => b.dataset.format), ['yolo', 'coco']);
  assert.equal(buttons[1].getAttribute('aria-label'), 'Export version 4 as COCO');
  assert.ok(exportRow({ projectId: 1 }, { version: 4, type: 'detection', export_formats: CAPABILITIES.detection.export_formats, incomplete: true }).querySelector('button').disabled);
});

test('an export starts a job and its zip is downloaded only when the job is done', async () => {
  const asked = [];
  const clicked = [];
  const started = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    asked.push([url, options.method, options.body]);
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'j1', kind: 'dataset_export', status: 'queued', params: { number: 2 } }) };
  };
  window.HTMLAnchorElement.prototype.click = function click() { clicked.push(this.getAttribute('href')); };
  try {
    const row = exportRow({ projectId: 5, jobStarted: async (job) => { started.push(job.id); } }, { version: 2, type: 'detection', export_formats: CAPABILITIES.detection.export_formats });
    document.body.appendChild(row);
    row.querySelector('[data-format="coco"]').click();
    await settle();
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual(asked, [['/api/projects/5/datasets/2/export', 'POST', JSON.stringify({ format: 'coco' })]]);
  assert.deepEqual(started, ['j1']);
  assert.deepEqual(clicked, []);
  downloadFinished(5, [{ id: 'j1', status: 'running', params: { number: 2 } }, { id: 'other', status: 'done', params: { number: 1 } }]);
  assert.deepEqual(clicked, []);   // still running, and a job not started here is never downloaded
  downloadFinished(5, [{ id: 'j1', status: 'done', params: { number: 2 } }]);
  downloadFinished(5, [{ id: 'j1', status: 'done', params: { number: 2 } }]);
  assert.deepEqual(clicked, ['/api/projects/5/datasets/2/export/j1']);   // once
});

test('a refusal is shown as a message and no job starts', async () => {
  const clicked = [];
  const started = [];
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 400, text: async () => JSON.stringify({ detail: 'x', code: 'export_images_missing', params: { count: 2 } }) });
  window.HTMLAnchorElement.prototype.click = function click() { clicked.push(this.getAttribute('href')); };
  try {
    const row = exportRow({ projectId: 5, jobStarted: async (job) => { started.push(job); } }, { version: 2, type: 'detection', export_formats: CAPABILITIES.detection.export_formats });
    document.body.appendChild(row);
    row.querySelector('[data-format="yolo"]').click();
    await settle();
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual(clicked, []);
  assert.deepEqual(started, []);
  assert.match(document.getElementById('toasts').textContent, /2 images are gone\./);
});

test('#2385: a finished YOLO export downloads its zip without a holes warning (holes are kept)', async () => {
  const clicked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ id: 'j9', kind: 'dataset_export', status: 'queued', params: { number: 3 } }) });
  window.HTMLAnchorElement.prototype.click = function click() { clicked.push(this.getAttribute('href')); };
  try {
    const row = exportRow({ projectId: 5, jobStarted: async () => {} }, { version: 3, type: 'segmentation', export_formats: CAPABILITIES.segmentation.export_formats });
    document.body.appendChild(row);
    row.querySelector('[data-format="yolo"]').click();
    await settle();
  } finally {
    globalThis.fetch = real;
  }
  downloadFinished(5, [{ id: 'j9', status: 'done', params: { number: 3 }, result: { images: 1 } }]);
  assert.deepEqual(clicked, ['/api/projects/5/datasets/3/export/j9']);
  assert.equal(document.querySelector('#toasts .toast-warning'), null);
});

test('#3579: with "Annotations only" ticked the export asks for no images, and unticked it asks for them', async () => {
  const bodies = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    bodies.push(JSON.parse(options.body));
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: `j${bodies.length}`, kind: 'dataset_export', status: 'queued', params: { number: 2 } }) };
  };
  try {
    const row = exportRow({ projectId: 5, jobStarted: async () => {} }, { version: 2, type: 'detection', export_formats: CAPABILITIES.detection.export_formats });
    document.body.appendChild(row);
    row.querySelector('[data-format="coco"]').click();
    await settle();
    const box = row.querySelector('input[type="checkbox"]');
    assert.equal(box.id, 'ds-export-labels-2');
    box.checked = true;
    row.querySelector('[data-format="coco"]').click();
    await settle();
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual(bodies, [{ format: 'coco' }, { format: 'coco', images: false }]);
});

test('a detection version with frames of a video offers MOT and CVAT for video 1.1 after its formats (#4468)', async () => {
  const video = { version: 3, type: 'detection', export_formats: CAPABILITIES.detection.export_formats, track_formats: ['mot', 'cvat_video'] };
  assert.deepEqual(exportFormats(video), ['yolo', 'coco', 'mot', 'cvat_video']);
  assert.equal(formatName('cvat_video', video), 'CVAT for video 1.1');
  const buttons = [...exportRow({ projectId: 1 }, video).querySelectorAll('button')];
  assert.deepEqual(buttons.map((b) => [b.dataset.format, b.textContent, b.getAttribute('title')]), [
    ['yolo', 'YOLO', null], ['coco', 'COCO', null], ['mot', 'MOT', 'mot help'], ['cvat_video', 'CVAT for video 1.1', 'cvat help'],
  ]);
  const plain = exportRow({ projectId: 1 }, { ...video, track_formats: [] });
  assert.deepEqual([...plain.querySelectorAll('button')].map((b) => b.dataset.format), ['yolo', 'coco']);   // no video: no track format
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    asked.push([url, options.body]);
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'j9', kind: 'dataset_export', status: 'queued', params: { number: 3 } }) };
  };
  try {
    const row = exportRow({ projectId: 5, jobStarted: async () => {} }, video);
    document.body.appendChild(row);
    row.querySelector('[data-format="cvat_video"]').click();
    await settle();
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual(asked, [['/api/projects/5/datasets/3/export', JSON.stringify({ format: 'cvat_video' })]]);
});

test('#4570: the button of a format with an export queued or running is off and says so, until the job ends', () => {
  const job = (status, number = 4, format = 'coco') => ({ id: 1, kind: 'dataset_export', status, params: { number, format } });
  assert.deepEqual([...busyFormats([job('queued'), job('running', 4, 'yolo'), job('done', 4, 'mot'), job('queued', 5, 'csv')], 4)].sort(), ['coco', 'yolo']);
  const v = { version: 4, type: 'detection', export_formats: CAPABILITIES.detection.export_formats, track_formats: ['mot'] };
  const row = exportRow({ projectId: 1, ctx: { jobs: [job('queued')] } }, v);
  const coco = row.querySelector('[data-format="coco"]');
  const mot = row.querySelector('[data-format="mot"]');
  assert.equal(coco.disabled, true);
  assert.equal(coco.title, 'queued');
  assert.equal(row.querySelector('[data-format="yolo"]').disabled, false);
  markExporting(row, [job('done'), job('running', 4, 'mot')]);
  assert.equal(coco.disabled, false);
  assert.equal(coco.hasAttribute('title'), false);
  assert.equal(mot.disabled, true);
  markExporting(row, []);
  assert.equal(mot.disabled, false);
  assert.equal(mot.title, 'mot help', 'the help of the format comes back');
  const incomplete = exportRow({ projectId: 1 }, { ...v, incomplete: true });
  markExporting(incomplete, []);
  assert.equal(incomplete.querySelector('[data-format="coco"]').disabled, true, 'an incomplete version stays off');
});
