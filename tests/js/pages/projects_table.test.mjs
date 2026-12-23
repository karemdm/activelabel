import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { CAPABILITIES } from '../helpers/capabilities.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { annotatedOf, classesCell, modelCell, projectsTable, refreshRow, stepsCell, summaryLine, updatedParts } = await import('../../../src/activelabel/web/static/js/pages/projects_table.js');

setMessages({
  'task.detection': 'Detection', 'task.regression': 'Regression', 'projects.steps_done': '{n} of {total} steps done', 'projects.all_done': 'All steps done', 'projects.pending': 'Pending: {step}',
  'projects.row_summary_other': '{n} images · {pct}% annotated · Next: {step}', 'projects.row_summary_one': '{n} image · {pct}% annotated · Next: {step}', 'projects.col_name': 'Name', 'projects.col_images': 'Images',
  'step.images': 'Images', 'step.annotations': 'Annotations', 'projects.step_done': 'done', 'projects.step_todo': 'to do', 'projects.settings': 'Settings',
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

test('#1383: annotatedOf is the count and the share of the images (0 without images)', () => {
  assert.deepEqual(annotatedOf(P), { n: 10, pct: 25 });
  assert.deepEqual(annotatedOf({ counts: {} }), { n: 0, pct: 0 });
});

test('#1572: classesCell draws up to eight colour dots with their names and the total with every name, and a dash for regression', () => {
  const cell = classesCell(P);
  const dots = [...cell.querySelectorAll('.pt-dots .picker-chip')];
  assert.deepEqual(dots.map((d) => d.getAttribute('title')), ['a', 'b', 'c', 'd', 'e']);
  assert.equal(dots[1].getAttribute('style'), '--c: var(--cat-2);');
  assert.equal(cell.querySelector('.pt-total').textContent, '5');
  assert.equal(cell.querySelector('.pt-total').getAttribute('title'), 'a, b, c, d, e');
  assert.equal(cell.querySelector('.sr-only').textContent, 'a, b, c, d, e', 'the names are text too: a tooltip is out of reach of keyboard and touch');
  assert.equal(classesCell({ task: 'regression', capabilities: CAPABILITIES.regression, classes: ['age'] }), '—');
  const names = Array.from({ length: 46 }, (_, i) => `c${i}`);
  const many = classesCell({ task: 'detection', capabilities: CAPABILITIES.detection, classes: names });
  assert.equal(many.querySelectorAll('.pt-dots .picker-chip').length, 8);
  assert.equal(many.querySelector('.pt-total').textContent, '46');
  assert.equal(many.querySelector('.pt-total').getAttribute('title'), names.join(', '));
});

test('#2261: modelCell writes the metric name and the value like the card, a grey bar while it is read and a dash without a model', () => {
  assert.equal(modelCell('#3 · mAP50-95 0.812').textContent, '#3 · mAP50-95 0.812');
  assert.equal(modelCell('#3').textContent, '#3');
  assert.equal(modelCell('').textContent, '—');
  const loading = modelCell(null);
  assert.ok(loading.classList.contains('skeleton'));
  assert.equal(loading.textContent, '');
});

test('#2262: a step left behind by a later one that is done reads "Pending", not as the stage the project is at', () => {
  const trained = [{ step: 'images', state: 'done' }, { step: 'annotations', state: 'todo' }, { step: 'training', state: 'done' }];
  assert.equal(stepsCell(trained, 'annotations').querySelector('.pt-next').textContent, 'Pending: Annotations');
  assert.equal(stepsCell(STEPS, 'annotations').querySelector('.pt-next').textContent, 'Annotations');
});

test('#1383: stepsCell has one segment per step, the next one by name and a tooltip with every state', () => {
  const cell = stepsCell(STEPS, 'annotations');
  assert.equal(cell.querySelectorAll('.pt-bar span').length, 2);
  assert.equal(cell.querySelector('.pt-next').textContent, 'Annotations');
  assert.equal(cell.getAttribute('title'), 'Images: done\nAnnotations: to do');
  assert.equal(cell.getAttribute('aria-label'), '1 of 2 steps done: Images: done · Annotations: to do');
  assert.equal(stepsCell(STEPS, '').querySelector('.pt-next').textContent, 'All steps done');
  assert.equal(summaryLine({ counts: { active: 1, annotated: 1 } }, ''), '1 image · 100% annotated · Next: All steps done');
  assert.equal(summaryLine(P, 'images'), '40 images · 25% annotated · Next: Images');
});

test('#1383: projectsTable has a row per project, sorts by the heads, and refreshRow fills the model and steps in place', () => {
  const calls = [];
  const detailsOf = () => ({ steps: STEPS, next: 'annotations', model: '' });
  const box = projectsTable({
    projects: [P, { ...P, id: 8, name: 'Dogs', classes: [] }], sort: { key: 'images', dir: 'descending' },
    onSort: (s) => calls.push(s), detailsOf, actions: { onChange: () => {}, onDelete: () => {} },
  });
  assert.equal(box.querySelectorAll('tbody tr').length, 2);
  assert.equal(box.querySelector('tr[data-key="7"] .pt-id').textContent, '#7');
  assert.equal(box.querySelector('tr[data-key="7"] .pt-model').textContent, '—');
  assert.equal(box.querySelector('th[aria-sort]').getAttribute('aria-sort'), 'descending');
  box.querySelector('.dt-sort[data-sort="name"]').click();
  assert.deepEqual(calls, [{ key: 'name', dir: 'ascending' }]);
  refreshRow(box, P, { steps: STEPS, next: 'images', model: '#1 · F1 0.91' });
  assert.equal(box.querySelector('tr[data-key="7"] .pt-model').textContent, '#1 · F1 0.91');
  assert.equal(box.querySelector('tr[data-key="7"] .pt-next').textContent, 'Images');
  assert.ok(box.querySelector('tr[data-key="7"] .pt-sub').textContent.endsWith('Next: Images'));
});
