import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, history: window.history, location: window.location, Node: window.Node, localStorage: window.localStorage, sessionStorage: window.sessionStorage,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { labelsPanel, taskImages, tasksSummary } = await import('../../../../src/activelabel/web/static/js/cv/annotations/summary_tasks.js');

setMessages({
  'ann.sum_tasks': 'Tasks', 'ann.sum_show': 'Show images', 'ann.sum_show_task': 'Show the images of {name}', 'ann.sum_all_tasks': 'All tasks ({total})',
  'ann.sum_labels': 'Labels', 'ann.sum_by_person': 'Annotated by a person', 'ann.sum_to_review': 'Pre-annotations to review', 'ann.sum_to_label': 'To annotate',
  'tasks.progress': '{done}/{total} annotated', 'tasks.col_name': 'Name', 'tasks.col_images': 'Images', 'tasks.col_jobs': 'Jobs', 'tasks.col_progress': 'Progress',
}, 'en');

const TASKS = [
  { id: 1, name: 'Task 1', active: 80, annotated: 80, waiting: 0, job_count: 1 },
  { id: 2, name: 'Task 2', active: 12, annotated: 1, waiting: 10, job_count: 3 },
];
const envOf = (over = {}) => ({ projectId: 2, canAnnotate: true, showTask: () => {}, showAll: () => {}, ...over });

test('#3318: the summary lists each task with its images, jobs, progress, "Show images" and "Annotate"', () => {
  const shown = [];
  const box = tasksSummary({ tasks: TASKS, total: 2 }, envOf({ showTask: (id) => shown.push(id) }));
  assert.equal(box.querySelector('h4').textContent, 'Tasks');
  const rows = [...box.querySelectorAll('tbody tr')];
  assert.equal(rows.length, 2);
  const cells = [...rows[1].querySelectorAll('td')].map((c) => c.textContent.trim());
  assert.equal(cells[0], 'Task 2');
  assert.equal(cells[1], '12');
  assert.equal(cells[2], '3');
  assert.match(cells[3], /1\/12 annotated/);
  assert.equal(rows[1].querySelector('.progress').getAttribute('aria-valuenow'), '8');
  assert.match(rows[1].querySelector('a.annotate-here').getAttribute('href'), /^\/projects\/2\/annotate\?task=2/);
  assert.match(rows[1].querySelector('a.annotate-here').getAttribute('href'), /from=annotations%2Fsummary/, '#3400: Back returns to the Summary');
  rows[1].querySelector('[data-act=show-task]').click();
  assert.deepEqual(shown, [2]);
  assert.equal(box.querySelector('[data-act=all-tasks]'), null, 'every task is listed: no link to the full list');
  assert.equal(box.querySelectorAll('thead button').length, 0, 'the short summary is not sortable');
});

test('#3318: no "Annotate" when the annotator does not label the type, nor on a task without images', () => {
  assert.equal(tasksSummary({ tasks: TASKS, total: 2 }, envOf({ canAnnotate: false })).querySelector('a.annotate-here'), null);
  const empty = tasksSummary({ tasks: [{ ...TASKS[0], active: 0, annotated: 0 }], total: 1 }, envOf());
  assert.equal(empty.querySelector('a.annotate-here'), null);
});

test('#3318: a project without tasks has no table, and one with more tasks than the page links to all of them', () => {
  assert.equal(tasksSummary({ tasks: [], total: 0 }, envOf()), null);
  let all = 0;
  const box = tasksSummary({ tasks: TASKS, total: 75 }, envOf({ showAll: () => { all += 1; } }));
  const link = box.querySelector('[data-act=all-tasks]');
  assert.equal(link.textContent, 'All tasks (75)');
  link.click();
  assert.equal(all, 1);
});

test('#3318: the Labels panel keeps a person and the model apart, and what is left to annotate', () => {
  let opened = 0;
  const panel = labelsPanel({ person: 81, review: 10, total: 92 }, () => { opened += 1; });
  const rows = Object.fromEntries([...panel.querySelectorAll('.labels-row')].map((r) => [r.dataset.kind, r.querySelector('dd').textContent]));
  assert.deepEqual(rows, { person: '81', review: '10', todo: '1' });
  panel.querySelector('[data-act=labels-review]').click();
  assert.equal(opened, 1);
});

test('#3318: nothing to review is a plain number, and an unknown total leaves "To annotate" out', () => {
  const panel = labelsPanel({ person: 5, review: 0, total: null }, null);
  assert.equal(panel.querySelector('[data-act=labels-review]'), null);
  assert.equal(panel.querySelector('[data-kind=todo]'), null);
  assert.equal(labelsPanel({ person: 9, review: 4, total: 10 }, null).querySelector('[data-kind=todo] dd').textContent, '0', 'never below zero');
});

test('#3318: the images of the tasks add the active ones, unknown when the page misses tasks', () => {
  assert.equal(taskImages({ tasks: TASKS, total: 2 }), 92);
  assert.equal(taskImages({ tasks: TASKS, total: 3 }), null);
});
