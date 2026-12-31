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

test('#4094: each row of the Labels panel links to its images, none when the count is 0', () => {
  setMessages({ 'ann.sum_link_person': 'Show annotated', 'ann.sum_link_review': 'Review', 'ann.sum_link_todo': 'Show to annotate' }, 'en');
  const asked = [];
  const ways = { showStatus: (s) => asked.push(s), review: () => asked.push('review') };
  const panel = labelsPanel({ person: 81, review: 10, total: 92 }, ways);
  const links = [...panel.querySelectorAll('.labels-link button')];
  assert.deepEqual(links.map((b) => b.textContent), ['Show annotated', 'Review', 'Show to annotate']);
  links.forEach((b) => b.click());
  assert.deepEqual(asked, [['yes'], 'review', ['no', 'progress']]);
  const none = labelsPanel({ person: 5, review: 0, total: 5 }, ways);
  assert.equal(none.querySelector('[data-kind=review] button'), null, 'nothing to review: no link to an empty list');
  assert.equal(none.querySelector('[data-kind=todo] button'), null);
});

test('#4077: the Labels panel says the annotated images not checked yet and opens Check labels', () => {
  setMessages({ 'ann.sum_not_checked': 'Not checked yet', 'ann.sum_link_check': 'Check' }, 'en');
  let asked = 0;
  const panel = labelsPanel({ person: 8, review: 0, total: 8, unchecked: 3 }, { showStatus: () => {}, review: () => {}, check: () => { asked += 1; } });
  assert.equal(panel.querySelector('[data-kind=check] dd').textContent, '3');
  panel.querySelector('[data-act=labels-check]').click();
  assert.equal(asked, 1);
  assert.equal(labelsPanel({ person: 8, review: 0, total: 8 }).querySelector('[data-kind=check]'), null, 'unknown: no row');
});
