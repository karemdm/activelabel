import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
window.HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
window.HTMLDialogElement.prototype.close = function close() { this.open = false; this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const dx = await import('../../../../src/activelabel/web/static/js/cv/models/model_evaluate_dialog.js');

const BASE = {
  'md.eval_dialog_title': 'Evaluate m{n}', 'md.eval_help': 'Help', 'md.eval_version': 'Data version', 'md.eval_part': 'Part',
  'md.eval_version_trained': 'Split v{n} (the training one)', 'tr.dataset_short': 'Split v{n}',
  'md.eval_version_trained_deleted': 'Split v{n} (the training one, deleted)', 'error.evaluation_version_deleted': 'v{version} was deleted',
  'md.eval_part_images_one': '{part} · {n} image', 'md.eval_part_images_other': '{part} · {n} images',
  'md.eval_no_part': 'No part', 'error.no_dataset_version': 'No version', 'md.eval_tta': 'Mirror (TTA)', 'md.eval_tta_help': 'Twice as long',
  'md.eval_other_version': 'Trained on v{n}', 'md.eval_imported_note': 'Imported', 'md.eval_start': 'Start evaluation', 'common.cancel': 'Cancel',
  'ds.part_test': 'Test', 'ds.part_val': 'Val', 'ds.fold': 'Fold {n}',
};
setMessages(BASE, 'en');

const SPLIT = { version: 2, sizes: { train: 25, val: 7, test: 4 } };
const NO_TEST = { version: 1, sizes: { train: 30, val: 6, test: 0 } };
const KFOLD = { version: 3, sizes: { test: 5, folds: [8, 8, 0] } };

async function withVersions(versions, fn) {
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ versions }) });
  try { return await fn(); } finally { globalThis.fetch = real; }
}

test('the parts of a version are its test and validation parts with images', () => {
  assert.deepEqual(dx.partChoices(SPLIT, { dataset: 2 }), [{ part: 'test', fold: null, images: 4 }, { part: 'val', fold: null, images: 7 }]);
  assert.deepEqual(dx.partChoices(NO_TEST, { dataset: 2 }), [{ part: 'val', fold: null, images: 6 }]);
});

test('a K-fold version offers its test part and each fold; a fold model on it only its own fold', () => {
  assert.deepEqual(dx.partChoices(KFOLD, { dataset: 1 }).map((c) => [c.part, c.fold]), [['test', null], ['val', 0], ['val', 1]]);
  assert.deepEqual(dx.partChoices(KFOLD, { dataset: 3, fold: 1 }), [{ part: 'val', fold: 1, images: 8 }]);
  assert.deepEqual(dx.partChoices(KFOLD, { dataset: 3, fold: 'all' }), [{ part: 'test', fold: null, images: 5 }]);
});

test('the first version is the one the model was trained on, else the newest', () => {
  assert.equal(dx.defaultVersion([SPLIT, NO_TEST], { dataset: 1 }), 1);
  assert.equal(dx.defaultVersion([SPLIT, NO_TEST], { dataset: 9 }), 2);
  assert.equal(dx.defaultVersion([SPLIT], {}), 2);
  assert.equal(dx.defaultVersion([], { dataset: 1 }), null);
});

test('another version than the training one is warned about; an imported model is told', () => {
  assert.equal(dx.versionNote({ dataset: 2 }, 2, false), '');
  assert.equal(dx.versionNote({ dataset: 2 }, 1, false), 'Trained on v2');
  assert.equal(dx.versionNote({}, 1, true), 'Imported');
});

test('the body sends the version, the part, its fold and TTA only when chosen', () => {
  assert.deepEqual(dx.startBody(2, 'test', false), { device: 'auto', version: 2, part: 'test' });
  assert.deepEqual(dx.startBody(3, 'val:1', true), { device: 'auto', version: 3, part: 'val', fold: 1, tta: true });
});

test('#1762: the dialog chooses the version and part with their images, then starts and gives the focus back', async () => {
  const trigger = document.createElement('button');
  document.body.appendChild(trigger);
  const started = [];
  const opened = await withVersions([SPLIT, NO_TEST], () => dx.openEvaluate({ projectId: 5, model: { number: 4, dataset: 2 }, imported: false, trigger, onStart: (b) => started.push(b) }));
  const dlg = document.querySelector('[data-testid="md-eval-dialog"]');
  assert.ok(opened && dlg.open);
  assert.match(dlg.textContent, /Evaluate m4/);
  assert.deepEqual([...dlg.querySelectorAll('#md-eval-version option')].map((o) => o.textContent), ['Split v2 (the training one)', 'Split v1']);
  assert.deepEqual([...dlg.querySelectorAll('.md-eval-parts label')].map((l) => l.textContent), ['Test · 4 images', 'Val · 7 images']);
  assert.ok(dlg.querySelector('[data-testid="md-eval-note"]').hidden, 'no note on the training version');
  assert.match(dlg.textContent, /Twice as long/, 'TTA is explained on the screen');
  assert.equal(document.activeElement, dlg.querySelector('input[value="test"]'), 'the keyboard starts on the part chosen');
  const select = dlg.querySelector('#md-eval-version');
  select.value = '1';
  select.dispatchEvent(new window.Event('change'));
  assert.deepEqual([...dlg.querySelectorAll('.md-eval-parts label')].map((l) => l.textContent), ['Val · 6 images']);
  assert.equal(dlg.querySelector('[data-testid="md-eval-note"]').textContent, 'Trained on v2');
  dlg.querySelector('#md-eval-tta').checked = true;
  dlg.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  assert.deepEqual(started, [{ device: 'auto', version: 1, part: 'val', tta: true }]);
  assert.equal(document.querySelector('[data-testid="md-eval-dialog"]'), null);
  assert.equal(document.activeElement, trigger);
  trigger.remove();
});

test('without a version the dialog says so and cannot start', async () => {
  await withVersions([], () => dx.openEvaluate({ projectId: 5, model: { number: 1 }, imported: true, trigger: null, onStart: () => assert.fail('no start') }));
  const dlg = document.querySelector('[data-testid="md-eval-dialog"]');
  assert.match(dlg.textContent, /No version/);
  assert.equal(dlg.querySelector('[data-act="eval-go"]').textContent, 'Start evaluation', 'the open button and the send button have different names');
  assert.equal(dlg.querySelector('[data-act="eval-go"]').disabled, true);
  assert.equal(dlg.querySelector('.md-eval-parts').hidden, true); // no "this version has no part" next to it
  assert.equal(dlg.querySelector('.md-eval-tta').hidden, true);
  dlg.close();
});

test('#1827: a model whose version was deleted is offered its kept parts first, never another version in silence', async () => {
  const model = { number: 1, dataset: 7, dataset_deleted: true, dataset_kept: { version: 7, sizes: { train: 9, val: 3, test: 2 } } };
  const started = [];
  await withVersions([SPLIT], () => dx.openEvaluate({ projectId: 5, model, imported: false, trigger: null, onStart: (b) => started.push(b) }));
  const dlg = document.querySelector('[data-testid="md-eval-dialog"]');
  assert.deepEqual([...dlg.querySelectorAll('#md-eval-version option')].map((o) => o.textContent), ['Split v7 (the training one, deleted)', 'Split v2']);
  assert.equal(dlg.querySelector('#md-eval-version').value, '7');
  assert.deepEqual([...dlg.querySelectorAll('.md-eval-parts label')].map((l) => l.textContent), ['Test · 2 images', 'Val · 3 images']);
  dlg.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  assert.deepEqual(started, [{ device: 'auto', version: 7, part: 'test' }]);
});

test('#1827: a model whose version was deleted before its parts were kept cannot start, and says why', async () => {
  const model = { number: 1, dataset: 7, dataset_deleted: true, dataset_kept: null };
  await withVersions([SPLIT], () => dx.openEvaluate({ projectId: 5, model, imported: false, trigger: null, onStart: () => assert.fail('no start') }));
  const dlg = document.querySelector('[data-testid="md-eval-dialog"]');
  assert.equal(dlg.querySelector('[data-testid="md-eval-note"]').textContent, 'v7 was deleted');
  assert.equal(dlg.querySelector('[data-act="eval-go"]').disabled, true);
  assert.equal(dx.legacy(model), true);
  assert.equal(dx.legacy({ dataset: 7, dataset_deleted: false }), false);
  dlg.close();
});

async function withVersionsAndTasks(versions, tasks, fn) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => ({ ok: true, status: 200, text: async () => JSON.stringify(String(url).includes('/tasks') ? { tasks } : { versions }) });
  try { return await fn(); } finally { globalThis.fetch = real; }
}

test('#4204: the body of a task sends the task and TTA only when chosen', () => {
  assert.deepEqual(dx.taskBody(3, false), { device: 'auto', task: 3 });
  assert.deepEqual(dx.taskBody(3, true), { device: 'auto', task: 3, tta: true });
});

test('#4204: a task with annotated images can be chosen instead of a part, and only it is sent', async () => {
  setMessages({
    ...BASE, 'md.eval_on': 'Evaluate on', 'md.eval_on_version': 'A version', 'md.eval_on_task': 'A task', 'md.eval_task': 'Task',
    'md.eval_no_task': 'No task', 'md.eval_task_help': 'Only reviewed labels',
    'md.eval_task_images_one': '{task} · {n} annotated image', 'md.eval_task_images_other': '{task} · {n} annotated images',
  }, 'en');
  const tasks = [{ id: 1, name: 'Field', annotated: 12 }, { id: 2, name: 'Empty', annotated: 0 }, { id: 3, name: 'Night', annotated: 1 }];
  const started = [];
  await withVersionsAndTasks([SPLIT], tasks, () => dx.openEvaluate({ projectId: 5, model: { number: 4, dataset: 2 }, imported: false, trigger: null, onStart: (b) => started.push(b) }));
  const dlg = document.querySelector('[data-testid="md-eval-dialog"]');
  const box = dlg.querySelector('.md-eval-task');
  assert.equal(box.hidden, true, 'the version comes first when there is one');
  assert.deepEqual([...dlg.querySelectorAll('#md-eval-task option')].map((o) => o.textContent), ['Field · 12 annotated images', 'Night · 1 annotated image'], 'a task with no annotated image is not offered');
  const onTask = dlg.querySelector('[data-act="eval-on-task"]');
  onTask.checked = true;
  onTask.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(box.hidden, false);
  assert.equal(dlg.querySelector('.md-eval-version').hidden, true);
  assert.match(box.textContent, /Only reviewed labels/);
  dlg.querySelector('#md-eval-task').value = '3';
  dlg.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  assert.deepEqual(started, [{ device: 'auto', task: 3 }]);
});

test('#4204: without a version the task is chosen first; without a task it says so and cannot start', async () => {
  await withVersionsAndTasks([], [{ id: 1, name: 'Field', annotated: 2 }], () => dx.openEvaluate({ projectId: 5, model: { number: 1 }, imported: true, trigger: null, onStart: () => {} }));
  let dlg = document.querySelector('[data-testid="md-eval-dialog"]');
  assert.equal(dlg.querySelector('[data-act="eval-on-task"]').checked, true);
  assert.equal(dlg.querySelector('.md-eval-task').hidden, false);
  assert.equal(dlg.querySelector('[data-act="eval-go"]').disabled, false);
  dlg.close();
  await withVersionsAndTasks([SPLIT], [], () => dx.openEvaluate({ projectId: 5, model: { number: 1, dataset: 2 }, imported: false, trigger: null, onStart: () => assert.fail('no start') }));
  dlg = document.querySelector('[data-testid="md-eval-dialog"]');
  const onTask = dlg.querySelector('[data-act="eval-on-task"]');
  onTask.checked = true;
  onTask.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.match(dlg.querySelector('.md-eval-task').textContent, /No task/);
  assert.equal(dlg.querySelector('[data-act="eval-go"]').disabled, true);
  dlg.close();
});
