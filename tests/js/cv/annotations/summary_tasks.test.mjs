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
const { labelsPanel, taskImages } = await import('../../../../src/activelabel/web/static/js/cv/annotations/summary_tasks.js');

setMessages({
  'ann.sum_labels': 'Labels', 'ann.sum_by_person': 'Annotated by a person', 'ann.sum_to_review': 'Pre-annotations to review', 'ann.sum_to_label': 'To annotate',
}, 'en');

const TASKS = [
  { id: 1, name: 'Task 1', active: 80, annotated: 80, waiting: 0, job_count: 1 },
  { id: 2, name: 'Task 2', active: 12, annotated: 1, waiting: 10, job_count: 3 },
];

test('#3318: the Labels panel keeps a person and the model apart, and what is left to annotate', () => {
  const panel = labelsPanel({ person: 81, review: 10, total: 92 });
  const rows = Object.fromEntries([...panel.querySelectorAll('.labels-row')].map((r) => [r.dataset.kind, r.querySelector('dd').textContent]));
  assert.deepEqual(rows, { person: '81', review: '10', todo: '1' });
  assert.equal(panel.querySelector('button'), null, '#3958: the review opens from the summary\'s one button, the panel only counts');
});

test('#3318: nothing to review is a plain number, and an unknown total leaves "To annotate" out', () => {
  const panel = labelsPanel({ person: 5, review: 0, total: null });
  assert.equal(panel.querySelector('[data-kind=todo]'), null);
  assert.equal(labelsPanel({ person: 9, review: 4, total: 10 }).querySelector('[data-kind=todo] dd').textContent, '0', 'never below zero');
});

test('#3318: the images of the tasks add the active ones, unknown when the page misses tasks', () => {
  assert.equal(taskImages({ tasks: TASKS, total: 2 }), 92);
  assert.equal(taskImages({ tasks: TASKS, total: 3 }), null);
});
