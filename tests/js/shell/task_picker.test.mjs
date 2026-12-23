import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle } from '../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { jobCount, jobPicker, jobsPath, jobText, PICKER_PAGE, taskPicker, tasksById, tasksPath } = await import('../../../src/activelabel/web/static/js/shell/task_picker.js');

setMessages({ 'tasks.job_option': 'Job {n} · {range}', 'tasks.job_name': 'Job {n}', 'tasks.filter_task': 'Task', 'tasks.filter_job': 'Job', 'tasks.meta_images_one': '{n} image', 'tasks.meta_images_other': '{n} images' }, 'en');

/** Answers the reads of the pickers and records the addresses. */
function serve(body) {
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => { asked.push(url); return { ok: true, status: 200, text: async () => JSON.stringify(body) }; };
  return { asked, done: () => { globalThis.fetch = real; } };
}

test('#1701: the pickers read a page without jobs nor CVAT, with the search', () => {
  assert.equal(tasksPath(2, ' rua ', 50), `/projects/2/tasks?jobs=false&remote_state=false&offset=50&limit=${PICKER_PAGE}&q=rua`);
  assert.equal(jobsPath(2, 7, '', 0), `/projects/2/tasks/7/jobs?offset=0&limit=${PICKER_PAGE}`);
  assert.equal(jobText({ n: 3, first: 5, last: 6 }), 'Job 3 · 5–6');
  assert.equal(jobText({ n: 3 }), 'Job 3');
});

test('#1701: tasks by id read only those tasks, and nothing for no id', async () => {
  const { asked, done } = serve({ tasks: [{ id: 3, name: 'C' }] });
  try {
    assert.deepEqual(await tasksById(2, []), []);
    assert.deepEqual((await tasksById(2, ['3', 9])).map((x) => x.id), [3]);
    assert.match(asked[0], /ids=3%2C9/);
  } finally { done(); }
});

test('#1701: the task picker lists the tasks with their images; the job picker the jobs of the task', async () => {
  const { asked, done } = serve({ tasks: [{ id: 3, name: 'C', active: 4 }], jobs: [{ n: 1, first: 1, last: 2, active: 2, annotated: 1 }], total: 1 });
  try {
    const tasks = taskPicker({ projectId: 2, id: 'tp', allText: 'All tasks', onPick: () => {} });
    document.body.replaceChildren(tasks.node);
    tasks.open();
    await settle();
    assert.deepEqual([...tasks.node.querySelectorAll('[role=option]')].map((o) => o.textContent), ['All tasks', 'C4 images']);
    tasks.close();
    let task = null;
    const jobs = jobPicker({ projectId: 2, id: 'jp', task: () => task, allText: 'All jobs', onPick: () => {} });
    document.body.replaceChildren(jobs.node);
    jobs.open();
    await settle();
    assert.equal(asked.length, 1, 'no task: nothing to read');
    task = 3;
    jobs.close();
    jobs.open();
    await settle();
    assert.match(asked.at(-1), /\/tasks\/3\/jobs/);
    assert.deepEqual([...jobs.node.querySelectorAll('[role=option]')].map((o) => o.textContent), ['All jobs', 'Job 1 · 1–21/2']);
    jobs.close();
  } finally { done(); }
});

test('a task has job_count jobs, else the length of its list of jobs, else 0', () => {
  assert.equal(jobCount({ job_count: 4, jobs: [1] }), 4);
  assert.equal(jobCount({ job_count: 0, jobs: [1, 2] }), 0);
  assert.equal(jobCount({ jobs: [1, 2] }), 2);
  assert.equal(jobCount({}), 0);
  assert.equal(jobCount(null), 0);
  assert.equal(jobCount(undefined), 0);
});
