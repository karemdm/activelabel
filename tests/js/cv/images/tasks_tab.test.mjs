import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { settle, until } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/project/2?tq=lote#images/tasks' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event, localStorage: window.localStorage, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { drawTasks, initTasksTab, loadTasks } = await import('../../../../src/activelabel/web/static/js/cv/images/tasks_tab.js');
const { SEARCH_DELAY } = await import('../../../../src/activelabel/web/static/js/cv/images/tasks_list.js');

const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
setMessages(en, 'en');
const ALL = Array.from({ length: 120 }, (_, i) => ({ id: i + 1, name: `Task lote ${i + 1}`, images: 4, active: 4, annotated: 0, job_count: i === 0 ? 60 : 1 }));
const JOBS = Array.from({ length: 60 }, (_, i) => ({ n: i + 1, first: i + 1, last: i + 1, images: 1, active: 1, annotated: 0 }));

/** A server of 120 tasks (the first with 60 jobs) that pages, searches and records the addresses asked. */
function serve({ linked = false, cvat = { id: 9 } } = {}) {
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(url);
    const u = new URL(url, 'http://localhost');
    const p = u.searchParams;
    let body;
    if (u.pathname.endsWith('/remote')) body = { tasks: { 1: { cvat } }, linked };
    else if (u.pathname.endsWith('/jobs')) {
      const found = JOBS.filter((j) => String(j.n).includes(p.get('q') || ''));
      body = { jobs: found.slice(Number(p.get('offset')), Number(p.get('offset')) + 50), total: found.length, count: JOBS.length };
    }
    else {
      const ids = p.get('ids') ? p.get('ids').split(',').map(Number) : null;
      const found = ALL.filter((x) => x.name.includes(p.get('q') || '') && (!ids || ids.includes(x.id)));
      const offset = Number(p.get('offset') || 0);
      body = { tasks: found.slice(offset, offset + Number(p.get('limit') || 1000)), total: found.length, count: ALL.length, next_number: 121 };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  return asked;
}

/** A step with what the tab asks of it. */
function makeStep(keepAddress = false) {
  if (!keepAddress) window.history.replaceState(null, '', '/project/2?tq=lote#images/tasks');   // what an earlier test wrote in the address is not this test's
  const step = {
    projectId: 2, tasks: [], expanded: new Set(), filter: { task: null, job: null, dataset: null, ids: null },
    view: { renaming: null, renameDraft: null, focusAfter: null }, tasksBox: document.createElement('div'),
    taskTabs: document.createElement('div'), filterBox: document.createElement('div'), counts: {}, placeholder: '',
    newTask: { setNamePlaceholder: (text) => { step.placeholder = text; } }, imageTabs: { setCount: (id, n) => { step.counts[id] = n; } },
    openNewTask: () => {}, openItems: () => {},
  };
  step.tasksEnv = { projectId: 2, view: step.view, expanded: step.expanded, openItems: () => {}, canAnnotate: () => true, filter: () => step.filter,
    select: () => {}, redraw: () => drawTasks(step), reload: (refresh) => loadTasks(step, refresh), remove: () => {}, changed: async () => false };
  document.body.replaceChildren(step.tasksBox);
  initTasksTab(step);
  return step;
}
const rows = (step) => step.tasksBox.querySelectorAll('tbody tr[data-key]');

test('the tab starts from the search in the address, reads one page without CVAT, then CVAT for that page only', async () => {
  const asked = serve({ linked: true });
  const step = makeStep();
  assert.equal(step.tasksBox.querySelector('#tasks-search').value, 'lote');
  await loadTasks(step);
  await settle();
  const first = new URL(asked[0], 'http://localhost').searchParams;
  assert.deepEqual([first.get('q'), first.get('limit'), first.get('jobs'), first.get('remote_state')], ['lote', '50', 'false', 'false']);
  assert.equal(rows(step).length, 50);
  assert.equal(step.counts.tasks, 120);
  assert.match(step.placeholder, /121/);
  assert.ok(asked[1].includes('/tasks/remote?ids=1%2C2'), 'CVAT after the list');
  assert.ok(step.tasksBox.querySelector('#tasks-refresh'), 'a linked project can read CVAT again');
  assert.equal(step.tasksBox.querySelector('#tasks-pager .pager-range').textContent, '1–50 of 120');
});

test('the pager reads another page and writes it in the address; a search goes back to the first page', async () => {
  const asked = serve();
  const step = makeStep();
  await loadTasks(step);
  [...step.tasksBox.querySelectorAll('#tasks-pager button')].find((b) => b.textContent === '3').click();
  await settle();
  assert.equal(new URL(asked.at(-2), 'http://localhost').searchParams.get('offset'), '100');
  assert.equal(rows(step).length, 20);
  assert.match(window.location.search, /tpage=3/);
  assert.equal(document.activeElement, step.tasksBox.querySelector('#tasks-pager .current'), 'the keyboard goes on from the new page (#3057)');
  const search = step.tasksBox.querySelector('#tasks-search');
  search.value = 'lote 11';
  search.dispatchEvent(new Event('input'));
  await until(() => !/tpage/.test(window.location.search), { message: 'the search goes back to the first page' });
  assert.doesNotMatch(window.location.search, /tpage/);
  assert.match(window.location.search, /tq=lote\+11/);
  assert.equal(rows(step).length, 11);
  assert.equal(step.tasksBox.querySelector('#tasks-pager'), null, 'one page needs no pager');
  assert.equal(step.tasksBox.querySelector('.tasks-count').textContent, 'Showing 11 of 120 tasks', 'what the search leaves, out of all the tasks (#2515)');
});

test('a search that finds nothing says so and clears; a project without tasks shows the drop zone', async () => {
  serve();
  const step = makeStep();
  step.taskQuery.q = 'nothing like this';
  await loadTasks(step);
  assert.ok(step.tasksBox.querySelector('.tasks-no-match'));
  step.tasksBox.querySelector('#tasks-clear-search').click();
  await settle();
  assert.equal(step.taskQuery.q, '');
  assert.equal(rows(step).length, 50);
  step.taskCount = 0;
  step.tasks = [];
  drawTasks(step);
  assert.ok(step.tasksBox.querySelector('.empty-tasks'));
  assert.equal(step.tasksToolbar.hidden, true);
  const opened = [];
  step.openNewTask = (...args) => opened.push(args);
  step.tasksBox.querySelector('#tasks-import-video').click();
  assert.deepEqual(opened, [[undefined, 'tasks.new_title', 'video']], 'the empty state also imports a video, as in Continuous Learning (#4499)');
});

test('unfolding a task reads its first page of jobs, and "Show more jobs" the next', async () => {
  const asked = serve();
  const step = makeStep();
  step.taskQuery.q = '';
  await loadTasks(step);
  step.tasksBox.querySelector('tr[data-key="1"] .task-toggle').click();
  assert.ok(step.tasksBox.querySelector('tr.dt-sub'), 'a loading line first');
  await settle();
  assert.equal(step.tasksBox.querySelectorAll('.job-row').length, 50);
  assert.ok(asked.some((u) => u.includes('/tasks/1/jobs?offset=0')));
  step.tasksBox.querySelector('.job-more button').click();
  await settle();
  assert.equal(step.tasksBox.querySelectorAll('.job-row').length, 60);
  assert.equal(step.tasksBox.querySelector('.job-more'), null);
});

test('a task with many jobs has a job number box under it; typing reads the jobs with q and keeps the focus (#2514)', async () => {
  const asked = serve();
  const step = makeStep();
  step.taskQuery.q = '';
  await loadTasks(step);
  step.tasksBox.querySelector('tr[data-key="1"] .task-toggle').click();
  await until(() => step.tasksBox.querySelector('.job-row'));
  const box = /** @type {HTMLInputElement} */ (step.tasksBox.querySelector('#jobs-search-1'));
  assert.ok(box, 'the box is under the task');
  assert.equal(step.tasksBox.querySelectorAll('#jobs-search-1').length, 1);
  box.value = '5';
  box.dispatchEvent(new window.Event('input'));
  await until(() => asked.some((u) => u.includes('/tasks/1/jobs') && u.includes('q=5')));
  await settle();
  assert.equal(step.tasksBox.querySelectorAll('.job-row').length, 15, 'jobs with a 5 in the number');
  assert.equal(document.activeElement && document.activeElement.id, 'jobs-search-1');
  const again = /** @type {HTMLInputElement} */ (step.tasksBox.querySelector('#jobs-search-1'));
  again.value = '999';
  again.dispatchEvent(new window.Event('input'));
  await until(() => step.tasksBox.querySelector('.job-more .muted'), { timeout: 3000 });
  assert.match(step.tasksBox.textContent, /No job matches/);
  assert.ok(step.tasksBox.querySelector('#jobs-search-1'), 'the box stays to clear it');
});

test('the tasks that were open before a reload are open again, and the address names them (#2514)', async () => {
  serve();
  window.history.replaceState(null, '', '/project/2?topen=1#images/tasks');
  const step = makeStep(true);
  step.taskQuery.q = '';
  await loadTasks(step);
  await settle();
  assert.ok(step.expanded.has(1));
  assert.equal(step.tasksBox.querySelectorAll('.job-row').length, 50);
  step.tasksBox.querySelector('tr[data-key="1"] .task-toggle').click();
  assert.equal(new URL(window.location.href).searchParams.get('topen'), null);
});

test('an unfolded id of a task that does not exist leaves the address; one of another page stays (#3284)', async () => {
  serve();
  window.history.replaceState(null, '', '/project/2?topen=1,150,100,120#images/tasks');
  const step = makeStep(true);
  step.taskQuery.q = '';
  await loadTasks(step);
  await settle();
  assert.deepEqual([...step.expanded].sort((a, b) => a - b), [1, 100, 120]);   // 150 does not exist; 100 and 120 are on other pages
  assert.equal(new URL(window.location.href).searchParams.get('topen'), '1,100,120');
  window.history.replaceState(null, '', '/project/2?topen=1,999#images/tasks');
  const again = makeStep(true);
  again.taskQuery.q = '';
  await loadTasks(again);
  await settle();
  assert.equal(new URL(window.location.href).searchParams.get('topen'), '1');
});

test('a filter on a task not in the page is read by id; one that is gone is dropped', async () => {
  const asked = serve();
  const step = makeStep();
  step.taskQuery.q = '';
  step.filter.task = 99;
  await loadTasks(step);
  assert.ok(asked.some((u) => u.includes('ids=99')));
  assert.equal(step.chosenTask.id, 99);
  step.filter.task = 500;
  await loadTasks(step);
  assert.equal(step.filter.task, null);
});

test('Update warns, instead of saying the states were read, when CVAT does not answer (#3048)', async () => {
  try {
    serve({ linked: true, cvat: 'unreachable' });
    const step = makeStep();
    document.body.insertAdjacentHTML('beforeend', '<div id="toasts"></div>');
    step.taskQuery.q = '';
    await loadTasks(step);
    await settle();
    step.tasksBox.querySelector('#tasks-refresh').click();
    await until(() => document.querySelector('#toasts .toast'), { message: 'the answer to the click' });
    assert.equal(document.querySelector('#toasts .toast').dataset.text, en['tasks.refresh_down']);
  } finally { document.getElementById('toasts')?.remove(); }
});

test('Update reads CVAT again (refresh=true) and answers with a toast; a project not linked to CVAT has no such button (#423, #461)', async () => {
  try {
    const plain = serve({ linked: false });
    const unlinked = makeStep();
    unlinked.taskQuery.q = '';
    await loadTasks(unlinked);
    await settle();
    assert.equal(unlinked.tasksBox.querySelector('#tasks-refresh'), null, 'no CVAT wording on a project without CVAT');
    assert.ok(!plain.some((u) => u.includes('refresh=true')), 'the first read does not force CVAT');
    const asked = serve({ linked: true });
    const step = makeStep();
    document.body.insertAdjacentHTML('beforeend', '<div id="toasts"></div>');   // makeStep replaces the body
    step.taskQuery.q = '';
    await loadTasks(step);
    await settle();
    assert.ok(!asked.some((u) => u.includes('refresh=true')));
    step.tasksBox.querySelector('#tasks-refresh').click();
    await until(() => document.querySelector('#toasts .toast'), { message: 'the answer to the click' });
    assert.ok(asked.some((u) => u.includes('/tasks/remote?') && u.includes('refresh=true')));
    assert.equal(document.querySelector('#toasts .toast').dataset.text, en['tasks.refreshed']);
  } finally { document.getElementById('toasts')?.remove(); }
});
