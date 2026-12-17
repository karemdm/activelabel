import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { annotatedOf, classesCell, projectsTable, refreshRow, stepsCell, summaryLine, tableDate } = await import('../../../src/activelabel/web/static/js/pages/projects_table.js');

setMessages({
  'task.detection': 'Detection', 'task.regression': 'Regression', 'projects.steps_done': '{n} of {total} steps done', 'projects.all_done': 'All steps done',
  'projects.row_summary_other': '{n} images · {pct}% annotated · Next: {step}', 'projects.row_summary_one': '{n} image · {pct}% annotated · Next: {step}', 'projects.col_name': 'Name', 'projects.col_images': 'Images',
  'step.images': 'Images', 'step.annotations': 'Annotations', 'projects.step_done': 'done', 'projects.step_todo': 'to do', 'projects.settings': 'Settings',
}, 'en');

const STEPS = [{ step: 'images', state: 'done' }, { step: 'annotations', state: 'todo' }];
const P = { id: 7, name: 'Cats', task: 'detection', classes: ['a', 'b', 'c', 'd', 'e'], counts: { active: 40, annotated: 10 }, updated: '2026-03-01T14:05:00' };

test('#1383: tableDate gives day, time and the full text, and the year only when it is another one', () => {
  const now = new Date('2026-12-14T10:00:00');
  const same = tableDate('2026-03-01T14:05:00', now);
  assert.match(same.date, /^(01\/03|03\/01)$/);
  assert.match(same.time, /^14:05$/);
  assert.ok(same.full.includes('2026'));
  assert.match(tableDate('2025-03-01T14:05:00', now).date, /2025/);
  assert.deepEqual(tableDate('', now), { date: '', time: '', full: '' });
});

test('#1383: annotatedOf is the count and the share of the images (0 without images)', () => {
  assert.deepEqual(annotatedOf(P), { n: 10, pct: 25 });
  assert.deepEqual(annotatedOf({ counts: {} }), { n: 0, pct: 0 });
});

test('#1383: classesCell shows three named chips with the palette colour, a +N pill with every name, and a dash for regression', () => {
  const cell = classesCell(P);
  const chips = [...cell.querySelectorAll('.pt-chips-full .pt-chip')];
  assert.deepEqual(chips.map((c) => c.textContent), ['a', 'b', 'c']);
  assert.equal(chips[1].querySelector('.picker-chip').getAttribute('style'), '--c:var(--cat-2)');
  assert.equal(cell.querySelector('.pt-more').textContent, '+2');
  assert.equal(cell.getAttribute('title'), 'a, b, c, d, e');
  assert.equal(cell.querySelectorAll('.pt-chips-compact .picker-chip').length, 5);
  assert.equal(cell.querySelector('.pt-total').textContent, '5');
  assert.equal(classesCell({ task: 'regression', classes: ['age'] }), '—');
  const many = classesCell({ task: 'detection', classes: Array.from({ length: 13 }, (_, i) => `c${i}`) });
  assert.equal(many.querySelectorAll('.pt-chips-compact .picker-chip.is-dashed').length, 0);  // only 6 squares drawn
});

test('#1383: stepsCell has one segment per step, the next one by name and a tooltip with every state', () => {
  const cell = stepsCell(STEPS, 'annotations');
  assert.equal(cell.querySelectorAll('.pt-bar span').length, 2);
  assert.equal(cell.querySelector('.pt-next').textContent, 'Annotations');
  assert.equal(cell.getAttribute('title'), 'Images: done\nAnnotations: to do');
  assert.equal(cell.getAttribute('aria-label'), '1 of 2 steps done');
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
