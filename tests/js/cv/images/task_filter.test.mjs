import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { drawFilter, setFilter, taskById } = await import('../../../../src/activelabel/web/static/js/cv/images/task_filter.js');

/** A step with two tasks (the first with two jobs) and the grid reloads counted. */
function makeStep() {
  const step = {
    tasks: [{ id: 1, name: 'A', images: 3, jobs: [{ n: 1, first: 1, last: 2 }, { n: 2, first: 3, last: 3 }] }, { id: 2, name: 'B', images: 2, jobs: [{ n: 1, first: 1, last: 2 }] }],
    filter: { task: null, job: null, dataset: null },
    taskTabs: document.createElement('nav'), filterBox: document.createElement('div'),
    gridTitle: document.createElement('h2'), reloads: 0,
    imageTabs: { select: () => {} },
  };
  step.grid = { reload: () => { step.reloads += 1; } };
  document.body.replaceChildren(step.taskTabs, step.filterBox, step.gridTitle);
  return step;
}

test('taskById finds the task, or nothing', () => {
  const step = makeStep();
  assert.equal(taskById(step, 2).name, 'B');
  assert.equal(taskById(step, 9), undefined);
});

test('one tab per task plus every task; a task of two jobs offers the job choice', () => {
  const step = makeStep();
  drawFilter(step);
  assert.deepEqual([...step.taskTabs.querySelectorAll('button')].map((b) => b.id), ['filter-task-all', 'filter-task-1', 'filter-task-2']);
  assert.equal(step.taskTabs.hidden, false);
  assert.equal(document.getElementById('filter-job'), null);
  step.taskTabs.querySelector('#filter-task-1').click();
  assert.equal(step.filter.task, 1);
  assert.equal(step.reloads, 1);
  assert.ok(document.getElementById('filter-job'));
});

test('a job chosen shows a chip that clears the filter', () => {
  const step = makeStep();
  setFilter(step, 1, 2);
  const clear = document.getElementById('filter-clear');
  assert.ok(clear);
  clear.click();
  assert.deepEqual([step.filter.task, step.filter.job], [null, null]);
  assert.equal(step.reloads, 2);
});
