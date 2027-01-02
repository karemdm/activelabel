import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const names = await import('../../../../src/activelabel/web/static/js/cv/common/names.js');

const { FOLD_COLOURS, metricName, startName, TASKS, ISSUES, SKIP_FILES, taskName, issueName, issueTag, partName, taskPicker, taskBadge } = names;

setMessages({
  'task.detection': 'Detection', 'task.detection.help': 'Boxes', 'issue.blurry': 'Blurry images', 'tag.dark': 'Dark',
  'issue.dark': 'Dark images', 'ds.part_train': 'Training', 'ds.part_val': 'Validation', 'ds.part_test': 'Test',
}, 'en');

test('the five task types and the ten curation issues (two about the stored file), in the order the screens show them', () => {
  assert.deepEqual(TASKS, ['classification', 'detection', 'segmentation', 'keypoints', 'regression']);
  assert.equal(ISSUES.length, 10);
  assert.deepEqual(ISSUES.slice(-2), ['file_missing', 'file_changed']);   // #620
  assert.ok(SKIP_FILES.has('thumbs.db'));
});

test('names fall back to the raw id when the text is missing', () => {
  assert.equal(taskName('detection'), 'Detection');
  assert.equal(taskName('unknown'), 'unknown');
  assert.equal(taskName(undefined), '?');
  assert.equal(issueTag('dark'), 'Dark');
  assert.equal(issueTag('blurry'), 'Blurry images');  // no tag text: the issue name
  assert.equal(issueName('odd'), 'odd');
  assert.deepEqual(['train', 'val', 'test', 'other', null].map(partName), ['Training', 'Validation', 'Test', 'other', '']);
});

test('taskPicker is a radio group of five cards; set and a change move the selection', () => {
  const picker = taskPicker('t', 'classification');
  document.body.appendChild(picker.node);
  assert.equal(picker.node.getAttribute('role'), 'radiogroup');
  assert.equal(picker.node.querySelectorAll('input[type="radio"]').length, 5);
  assert.equal(picker.get(), 'classification');
  const input = picker.node.querySelector('input[value="detection"]');
  input.checked = true;
  input.dispatchEvent(new window.Event('change'));
  assert.equal(picker.get(), 'detection');
  assert.ok(picker.node.querySelector('label.selected[for="t-detection"]'));
  picker.set('keypoints');
  assert.ok(picker.node.querySelector('input[value="keypoints"]').checked);
  assert.equal(taskPicker('u').get(), 'detection');  // the default
  picker.node.remove();
});

test('taskBadge shows the icon and the name of the task', () => {
  const badge = taskBadge('detection');
  assert.equal(badge.className, 'badge task-badge task-detection');
  assert.ok(badge.querySelector('.icon-detection'));
  assert.equal(badge.textContent, 'Detection');
});

test('annotationStatus says how many images are annotated, or empty, or none', () => {
  setMessages({ 'status.annotated_one': '{n} annotated', 'status.annotated_other': '{n} annotated', 'status.empty_one': '{n} empty',
    'status.empty_other': '{n} empty', 'status.annotations_none': 'No annotations' }, 'en');
  assert.equal(names.annotationStatus({ annotated: 2, empty: 1 }), '2 annotated');
  assert.equal(names.annotationStatus({ annotated: 0, empty: 3 }), '3 empty');
  assert.equal(names.annotationStatus({}), 'No annotations');
});

test('deviceName names the devices of the training environment', () => {
  setMessages({ 'tr.device_auto': 'Automatic', 'tr.device_cpu': 'CPU', 'tr.device_gpu': 'GPU {n}', 'tr.device_mps': 'Apple GPU (MPS)' }, 'en');
  assert.deepEqual(['auto', 'cpu', 'cuda:1', 'mps', 'tpu'].map(names.deviceName), ['Automatic', 'CPU', 'GPU 1', 'Apple GPU (MPS)', 'tpu']);
});

test('breakableName lets a long image name wrap after "_", "-", "." and "/" and keeps the text whole (#338)', () => {
  const holder = document.createElement('h2');
  holder.append(...names.breakableName('cd79343c2b716645_frame_000045.jpg'));
  assert.equal(holder.textContent, 'cd79343c2b716645_frame_000045.jpg');   // nothing is added to the visible name
  assert.equal(holder.querySelectorAll('wbr').length, 3);
  assert.deepEqual([...holder.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent), ['cd79343c2b716645_', 'frame_', '000045.', 'jpg']);
  assert.deepEqual(names.breakableName('x'), ['x']);
  assert.deepEqual(names.breakableName(null), ['']);
});

test('#342: images per job may be empty or a whole number from 1 to the server limit', () => {
  const { jobSizeProblem, JOB_SIZE_MAX } = names;
  assert.equal(JOB_SIZE_MAX, 100000);
  for (const ok of ['', '  ', '1', '25', '100000']) assert.equal(jobSizeProblem(ok), false, ok);
  for (const bad of ['0', '-5', 'abc', '2.5', '100001', '99999999999999999999', '1e3']) assert.equal(jobSizeProblem(bad), true, bad);
  assert.equal(jobSizeProblem('', true), true);   // a number field holding text the browser could not read ("abc" reads as empty)
});

test('#1080: the Segmentation card describes regions by class in a semantic project, and its badge names the mode', () => {
  setMessages({
    'task.segmentation': 'Segmentation', 'task.segmentation.help': 'Outline of each object', 'task.segmentation.help.semantic': 'Region of each class',
    'segmode.instance.badge': 'Objects', 'segmode.semantic.badge': 'Regions',
  }, 'en');
  const picker = taskPicker('s', 'segmentation');
  const help = () => picker.node.querySelector('.task-segmentation .task-card-help').textContent;
  assert.equal(help(), 'Outline of each object');
  picker.setMode('semantic');
  assert.equal(help(), 'Region of each class');
  picker.setMode('instance');
  assert.equal(help(), 'Outline of each object');
  assert.match(taskBadge('segmentation', 'semantic').textContent, /Segmentation · Regions/);
  assert.equal(taskBadge('segmentation').textContent, 'Segmentation');
});

test('metricName: the metric text, else the column text, else the key spaced; startName: the text, else the key', () => {
  setMessages({ 'tr.metric.map50': 'mAP50', 'tr.col.epochs': 'Epochs', 'tr.start_scratch': 'From scratch' }, 'en');
  assert.equal(metricName('map50'), 'mAP50');
  assert.equal(metricName('epochs'), 'Epochs');
  assert.equal(metricName('top_5_acc'), 'top 5 acc');
  assert.equal(metricName(null), '');
  assert.equal(startName('scratch'), 'From scratch');
  assert.equal(startName('other'), 'other');
});

test('FOLD_COLOURS: the folds cycle through six series colours', () => {
  assert.equal(FOLD_COLOURS, 6);
});

test('#4592: nameParts splits a name after its last "/", "_" or "-": the end keeps the number and the extension', () => {
  assert.deepEqual(names.nameParts('carnation/train_00068.jpg'), { head: 'carnation/train_', tail: '00068.jpg' });
  assert.deepEqual(names.nameParts('cd79343c2b716645_frame_000045.jpg'), { head: 'cd79343c2b716645_frame_', tail: '000045.jpg' });
  assert.deepEqual(names.nameParts('clip/a-b.png'), { head: 'clip/a-', tail: 'b.png' });
  assert.deepEqual(names.nameParts('photo.jpg'), { head: '', tail: 'photo.jpg' });
  assert.deepEqual(names.nameParts('_x.jpg'), { head: '', tail: '_x.jpg' }, 'a separator at the start splits nothing');
  assert.deepEqual(names.nameParts('dir/'), { head: '', tail: 'dir/' }, 'nor one at the end');
  assert.deepEqual(names.nameParts(null), { head: '', tail: '' });
});
