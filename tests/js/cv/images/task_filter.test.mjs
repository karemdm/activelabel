import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
globalThis.history = window.history; globalThis.location = window.location;
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { IDS_MAX, drawFilter, filterFromUrl, filterToUrl, idsChipText, searchFromUrl, searchToUrl, setFilter, taskById } = await import('../../../../src/activelabel/web/static/js/cv/images/task_filter.js');

setMessages({ 'images.search_chip_one': 'Search "{query}": {n} image', 'images.search_chip_other': 'Search "{query}": {n} images', 'images.ids_chip_one': '{n} image from a link', 'images.ids_chip_other': '{n} images from a link', 'images.ids_missing_one': '{n} is gone', 'images.ids_missing_other': '{n} are gone', 'images.ids_more_one': '{n} left out of {max}', 'images.ids_more_other': '{n} left out of {max}', 'md.eval_worst_chip': 'Worst of m{n} · {count}', 'tasks.filter_all_tasks': 'All tasks', 'tasks.job_name': 'Job {n}', 'tasks.job_option': 'Job {n} · {range}' }, 'en');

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
  assert.equal(step.taskTabs.querySelector('#filter-job .ipk-value').textContent, 'Job 2 · 3');
  assert.equal(document.getElementById('filter-clear'), null, 'one control: no chip repeats the task');
});

test('the task and job of the filter live in the address, so a reload keeps them', () => {
  window.history.replaceState(null, '', '/projects/2?tq=x#images/tasks');
  filterToUrl(2, 1);
  assert.equal(window.location.search, '?tq=x&task=2&job=1');
  assert.equal(window.location.hash, '#images/tasks');
  assert.deepEqual(filterFromUrl(window.location.search), { task: 2, job: 1 });
  filterToUrl(null, 1);
  assert.equal(window.location.search, '?tq=x');
  assert.equal(filterFromUrl('?job=3'), null, 'a job without its task is left out');
  assert.deepEqual(filterFromUrl('?task=4&job=abc'), { task: 4, job: null });
  assert.equal(filterFromUrl('?task=0'), null);
});

test('#3984: the images of a search by text live in the address (`?ids=&text=`); a task takes their place', () => {
  window.history.replaceState(null, '', '/projects/2?tq=x&task=3#images/gallery');
  searchToUrl(['b', 'a'], 'red flower');
  assert.equal(window.location.search, '?tq=x&ids=b%2Ca&text=red+flower');
  assert.equal(window.location.hash, '#images/gallery');
  assert.deepEqual(searchFromUrl(window.location.search), { list: ['b', 'a'], text: 'red flower', more: 0 });
  assert.deepEqual(searchFromUrl('?ids=a,,b,a'), { list: ['a', 'b'], text: '', more: 0 }, 'blanks and repeats go; a link has no text');
  assert.equal(searchFromUrl('?ids=&text=dog'), null);
  filterToUrl(2, null);
  assert.equal(window.location.search, '?tq=x&task=2');
});

test('#3984: the chip names the search, a list another step named, the worst images of a model or a link', () => {
  assert.equal(idsChipText({ list: ['a', 'b'], model: null, text: '', search: 'dog' }), 'Search "dog": 2 images');
  assert.equal(idsChipText({ list: ['a'], model: null, search: 'dog' }), 'Search "dog": 1 image');
  assert.equal(idsChipText({ list: ['a', 'b'], model: null, text: 'Round 2' }), 'Round 2');
  assert.equal(idsChipText({ list: ['a', 'b'], model: 3, text: '' }), 'Worst of m3 · 2');
  assert.equal(idsChipText({ list: ['a', 'b'], model: null, text: '' }), '2 images from a link');
});

test('#4590: a list read from the address counts the images found and says how many are gone', () => {
  assert.equal(idsChipText({ list: ['a', 'b', 'x'], model: null, text: '', found: 2 }), '2 images from a link · 1 is gone');
  assert.equal(idsChipText({ list: ['a', 'x', 'y'], model: null, text: '', found: 1 }), '1 image from a link · 2 are gone');
  assert.equal(idsChipText({ list: ['a', 'b', 'x'], model: null, search: 'dog', found: 2 }), 'Search "dog": 2 images · 1 is gone');
  assert.equal(idsChipText({ list: ['a', 'b'], model: null, text: '', found: 2 }), '2 images from a link', 'nothing gone: no second part');
  assert.equal(idsChipText({ list: ['a', 'b', 'x'], model: null, text: '', found: null }), '3 images from a link', 'not counted yet: the list');
});

test('#4591: a list longer than the address keeps its first IDS_MAX and says, in `more`, how many were left out', () => {
  window.history.replaceState(null, '', '/projects/2#images/gallery');
  const ids = Array.from({ length: IDS_MAX + 7 }, (_, i) => `i${i}`);
  assert.equal(searchToUrl(ids, 'dog'), 7);
  const params = new URLSearchParams(window.location.search);
  assert.equal(params.get('ids').split(',').length, IDS_MAX);
  assert.equal(params.get('more'), '7');
  const back = searchFromUrl(window.location.search);   // F5: the list is cut, and the chip says so
  assert.equal(back.list.length, IDS_MAX);
  assert.equal(back.more, 7);
  assert.equal(idsChipText({ ...back, model: null, search: 'dog' }), 'Search "dog": 500 images · 7 left out of 500');
  assert.equal(searchFromUrl(`?ids=${ids.join(',')}`).more, 7, 'a link written by hand past IDS_MAX says it too');
  assert.equal(searchFromUrl('?ids=a&more=x').more, 0, 'a bad count is no count');
  assert.equal(searchToUrl(['a'], 'dog'), 0);
  assert.equal(new URLSearchParams(window.location.search).get('more'), null, 'a short list: no count');
  searchToUrl(ids, 'dog');
  filterToUrl(2, null);
  assert.equal(window.location.search, '?task=2', 'a task takes the count out with the list');
});

test('choosing a task in the step writes it in the address', () => {
  window.history.replaceState(null, '', '/projects/2');
  const step = makeStep();
  setFilter(step, 1, 2);
  assert.equal(window.location.search, '?task=1&job=2');
  setFilter(step, null, null);
  assert.equal(window.location.search, '');
});
