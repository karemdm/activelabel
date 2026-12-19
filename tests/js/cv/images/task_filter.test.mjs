import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { drawFilter, setFilter, taskById } = await import('../../../../src/activelabel/web/static/js/cv/images/task_filter.js');

setMessages({ 'tasks.filter_all_tasks': 'All tasks', 'tasks.job_name': 'Job {n}', 'tasks.job_option': 'Job {n} · {first}–{last}' }, 'en');

/** A step with two tasks (the first with two jobs) and the grid reloads counted. */
function makeStep() {
  const step = {
    tasks: [{ id: 1, name: 'A', images: 3, jobs: [{ n: 1, first: 1, last: 2 }, { n: 2, first: 3, last: 3 }] }, { id: 2, name: 'B', images: 2, jobs: [{ n: 1, first: 1, last: 2 }] }],
    filter: { task: null, job: null, dataset: null },
    taskTabs: document.createElement('nav'), filterBox: document.createElement('div'),
    gridTitle: document.createElement('h2'), reloads: 0, projectId: 2,
    imageTabs: { select: () => {} },
  };
  step.grid = { reload: () => { step.reloads += 1; } };
  document.body.replaceChildren(step.taskTabs, step.filterBox, step.gridTitle);
  return step;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test('taskById finds the chosen task or one the step read, or nothing', () => {
  const step = makeStep();
  assert.equal(taskById(step, 2).name, 'B');
  assert.equal(taskById(step, 9), undefined);
  step.chosenTask = { id: 9, name: 'Far' };
  assert.equal(taskById(step, 9).name, 'Far');
});

test('#1701: a task picker, not one tab per task; a task of two jobs adds the job picker', async () => {
  const step = makeStep();
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ tasks: step.tasks, total: 2 }) });
  try {
    drawFilter(step);
    assert.equal(step.taskTabs.querySelectorAll('.task-tab').length, 0);
    assert.ok(step.taskTabs.querySelector('#filter-task-btn'));
    assert.equal(step.taskTabs.hidden, false);
    assert.equal(document.getElementById('filter-job-btn'), null);
    document.getElementById('filter-task-btn').click();
    await settle();
    const options = [...step.taskTabs.querySelectorAll('[role=option]')];
    assert.deepEqual(options.map((o) => o.querySelector('.ipk-name').textContent), ['All tasks', 'A', 'B']);
    options[1].click();
    assert.equal(step.filter.task, 1);
    assert.equal(step.reloads, 1);
    assert.ok(document.getElementById('filter-job-btn'));
    assert.equal(step.taskTabs.querySelector('.ipk-value').textContent, 'A');
  } finally { globalThis.fetch = real; }
});

test('#1701: a task the step did not read is read by id for the picker', async () => {
  const step = makeStep();
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => { asked.push(url); return { ok: true, status: 200, text: async () => JSON.stringify({ tasks: [{ id: 40, name: 'Far', job_count: 3 }] }) }; };
  try {
    setFilter(step, 40, null);
    await settle();
    assert.match(asked[0], /ids=40/);
    assert.equal(step.chosenTask.name, 'Far');
    assert.ok(document.getElementById('filter-job-btn'), 'job_count says it has several jobs');
  } finally { globalThis.fetch = real; }
});

test('#1701: with one task the pickers hide; a task chosen from the table shows in the picker', () => {
  const step = makeStep();
  step.tasks = [step.tasks[0]];
  setFilter(step, null, null);
  assert.equal(step.taskTabs.hidden, true);
  setFilter(step, 1, 2);
  assert.equal(step.taskTabs.hidden, false);
  assert.equal(step.taskTabs.querySelector('#filter-task .ipk-value').textContent, 'A');
  assert.equal(step.taskTabs.querySelector('#filter-job .ipk-value').textContent, 'Job 2 · 3–3');
  assert.equal(document.getElementById('filter-clear'), null, 'one control: no chip repeats the task');
});
