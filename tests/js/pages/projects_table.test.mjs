import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { CAPABILITIES } from '../helpers/capabilities.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { annotatedCell, annotatedOf, classesCell, modelShort, progressCell, projectsTable, summaryLine, updatedParts } = await import('../../../src/activelabel/web/static/js/pages/projects_table.js');

setMessages({
  'task.detection': 'Detection', 'task.regression': 'Regression', 'projects.all_done': 'All steps done', 'projects.pending': 'Pending: {step}', 'projects.steps_done': '{n} of {total} steps done', 'projects.step_done': 'done', 'projects.step_todo': 'to do', 'projects.col_model': 'Current model', 'projects.col_progress': 'Progress',
  'projects.row_summary_other': '{n} images · {pct}% annotated · {step}', 'projects.row_summary_one': '{n} image · {pct}% annotated · {step}', 'projects.next': 'Next: {step}', 'projects.col_name': 'Name', 'projects.col_images': 'Images',
  'step.images': 'Images', 'step.annotations': 'Annotations', 'projects.annotated_of': '{n} of {total} ({pct}%)',
  'ps.targets_heading_one': '{n} target', 'ps.targets_heading_other': '{n} targets',
}, 'en');

const STEPS = [{ step: 'images', state: 'done' }, { step: 'annotations', state: 'todo' }];
const P = { id: 7, name: 'Cats', task: 'detection', capabilities: CAPABILITIES.detection, classes: ['a', 'b', 'c', 'd', 'e'], counts: { active: 40, annotated: 10 }, updated: '2026-03-01T14:05:00' };

test('#1572, #2160: updatedParts gives the date and the time as the other screens write them, and the exact moment for the tooltip', () => {
  const same = updatedParts('2026-03-01T14:05:09');
  assert.equal(same.date, 'Mar 1, 2026');
  assert.equal(same.time, '2:05 PM');
  assert.ok(same.full.includes('2026') && same.full.includes('2:05:09'));
  assert.deepEqual(updatedParts(''), { date: '', time: '', full: '' });
});

test('#4062: the Annotated cell reads "N of M (P%)", a dash without images', () => {
  assert.equal(annotatedCell(P), '10 of 40 (25%)');
  assert.equal(annotatedCell({ counts: { active: 0 } }), '—');
});

test('#1383: annotatedOf is the count and the share of the images (0 without images)', () => {
  assert.deepEqual(annotatedOf(P), { n: 10, pct: 25 });
  assert.deepEqual(annotatedOf({ counts: {} }), { n: 0, pct: 0 });
});

test('#1572, #4062: classesCell draws up to six colour swatches with their names and the total with every name, and its number of targets for regression and a dash for none', () => {
  const cell = classesCell(P);
  const dots = [...cell.querySelectorAll('.pt-dots .picker-chip')];
  assert.deepEqual(dots.map((d) => d.getAttribute('title')), ['a', 'b', 'c', 'd', 'e']);
  assert.equal(dots[1].getAttribute('style'), '--c: var(--cat-2);');
  assert.equal(cell.querySelector('.pt-total').textContent, '5');
  assert.equal(cell.querySelector('.pt-total').getAttribute('title'), 'a, b, c, d, e');
  assert.equal(cell.querySelector('.sr-only').textContent, 'a, b, c, d, e', 'the names are text too: a tooltip is out of reach of keyboard and touch');
  const targets = classesCell({ task: 'regression', capabilities: CAPABILITIES.regression, classes: ['age', 'size'] });
  assert.equal(targets.textContent, '2 targets (age, size)');
  assert.equal(targets.getAttribute('title'), 'age, size');
  assert.equal(classesCell({ task: 'regression', capabilities: CAPABILITIES.regression, classes: [] }), '—');
  assert.equal(classesCell({ task: 'detection', capabilities: CAPABILITIES.detection, classes: [] }), '—');
  const names = Array.from({ length: 46 }, (_, i) => `c${i}`);
  const many = classesCell({ task: 'detection', capabilities: CAPABILITIES.detection, classes: names });
  assert.equal(many.querySelectorAll('.pt-dots .picker-chip').length, 6);
  assert.equal(many.querySelector('.pt-total').textContent, '46');
  assert.equal(many.querySelector('.pt-total').getAttribute('title'), names.join(', '));
});

test('#4186: modelShort keeps the number and the value, the metric name goes to the tooltip', () => {
  assert.equal(modelShort('#3 · mAP50 0.812'), '#3 · 0.812');
  assert.equal(modelShort('#1 · RMSE normalizado 1,114'), '#1 · 1,114');
  assert.equal(modelShort('#3'), '#3');
  assert.equal(modelShort('#3 · latest'), '#3 · latest');
  assert.equal(modelShort(''), '');
});

test('#4186: progressCell is one line with the bar of the steps, the next one or "Pending: X", the model, and the whole text in the tooltip', () => {
  const cell = progressCell(STEPS, 'annotations', '#3 · mAP50 0.812');
  assert.equal(cell.querySelectorAll('.pt-bar span').length, 2);
  assert.equal(cell.querySelector('.pt-next').textContent, 'Annotations');
  assert.equal(cell.querySelector('.pt-model').textContent, '#3 · 0.812');
  assert.equal(cell.getAttribute('title'), '1 of 2 steps done: Annotations\nImages: done\nAnnotations: to do\nCurrent model: #3 · mAP50 0.812');
  assert.equal(progressCell(STEPS, 'annotations', '').querySelector('.pt-model'), null);
  assert.equal(progressCell(STEPS, '', '').querySelector('.pt-next').textContent, 'All steps done');
  const trained = [{ step: 'images', state: 'done' }, { step: 'annotations', state: 'todo' }, { step: 'images', state: 'done' }];
  assert.equal(progressCell(trained, 'annotations', '').querySelector('.pt-next').textContent, 'Pending: Annotations');
});

test('#1383: the phone line says the images, the share annotated and the next step', () => {
  assert.equal(summaryLine({ counts: { active: 1, annotated: 1 } }, ''), '1 image · 100% annotated · All steps done');
  assert.equal(summaryLine(P, 'images'), '40 images · 25% annotated · Next: Images');
});

test('#4045: the phone line and the wide table say Pending for the same step when a later step is done', () => {
  const trained = [{ step: 'images', state: 'done' }, { step: 'annotations', state: 'todo' }, { step: 'images', state: 'done' }];
  assert.equal(summaryLine(P, 'annotations', trained), '40 images · 25% annotated · Pending: Annotations');
  assert.equal(progressCell(trained, 'annotations', '').querySelector('.pt-next').textContent, 'Pending: Annotations');
  assert.equal(summaryLine(P, 'annotations', STEPS), '40 images · 25% annotated · Next: Annotations');
});

test('#4062: projectsTable has the columns of Continuous Learning, the #id and the description under the name, and sorts by the heads', () => {
  const calls = [];
  const detailsOf = () => ({ steps: STEPS, next: 'annotations', model: '#3 · mAP50 0.812' });
  const box = projectsTable({
    projects: [{ ...P, description: 'Cats at home' }, { ...P, id: 8, name: 'Dogs', classes: [] }], sort: { key: 'images', dir: 'descending' },
    onSort: (s) => calls.push(s), detailsOf, actions: { onChange: () => {}, onDelete: () => {} },
  });
  assert.equal(box.querySelectorAll('tbody tr').length, 2);
  assert.deepEqual([...box.querySelectorAll('thead th')].map((th) => th.dataset.col), ['name', 'type', 'classes', 'images', 'annotated', 'progress', 'updated', 'menu']);
  assert.equal(box.querySelector('tr[data-key="7"] .pt-id').textContent, '#7');
  assert.equal(box.querySelector('tr[data-key="7"] .pt-desc').textContent, 'Cats at home');
  assert.equal(box.querySelector('tr[data-key="8"] .pt-desc'), null, 'no description, no empty line');
  assert.equal(box.querySelector('tr[data-key="7"] td[data-col="annotated"]').textContent, '10 of 40 (25%)');
  assert.equal(box.querySelector('tr[data-key="7"] td[data-col="progress"] .pt-model').textContent, '#3 · 0.812');
  assert.equal(box.querySelectorAll('tr[data-key="7"] td[data-col="progress"] > *').length, 1, 'one element, one line');
  assert.equal(box.querySelector('th[aria-sort]').getAttribute('aria-sort'), 'descending');
  box.querySelector('.dt-sort[data-sort="name"]').click();
  assert.deepEqual(calls, [{ key: 'name', dir: 'ascending' }]);
});
