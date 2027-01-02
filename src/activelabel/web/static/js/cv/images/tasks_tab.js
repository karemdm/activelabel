// @ts-check
/* The Tasks and jobs tab of the Images step (#1701): one page of tasks at a time with a search, a progress filter, a
 * sort on the server and a pager; the state of CVAT is read after the list (a slow CVAT never holds it), and the jobs of
 * a task when it unfolds. The search, filter, sort and page stay in the address (tasks_list.js). */
import { tasksById } from '../../shell/task_picker.js';
import { drawFilter, filterToUrl } from './task_filter.js';
import { tasksTable } from './tasks_table.js';
import { addRemote, headSort, pagePath, readJobs, readOpenTasks, readTaskQuery, taskToolbar, TASKS_PAGE, withOpenTasks, withTaskQuery } from './tasks_list.js';
import { dropEntries } from './upload_report.js';
import { api } from '../../shell/api.js';
import { add, el, fill, icon } from '../../shell/dom.js';
import { num, t } from '../../shell/i18n.js';
import { pager } from '../../shell/pager.js';
import { toast, toastError } from '../../shell/toast.js';
import { dropZone } from '../../shell/widgets.js';

/** @typedef {import('./images.js').ImagesStep} ImagesStep */

/**
 * Prepares the tab: the query from the address, the search bar and what the table asks of the step.
 * @param {ImagesStep} step The step (its `tasksBox` and `tasksEnv` exist).
 */
export function initTasksTab(step) {
  step.taskQuery = readTaskQuery();
  step.taskGen = 0;
  step.taskTotal = 0;
  step.taskCount = 0;
  step.linked = false;
  step.jobsOf = new Map();
  step.jobQuery = new Map();
  for (const id of readOpenTasks()) step.expanded.add(id);   // the tasks open before a reload stay open
  step.tasksHead = el('div', { class: 'tasks-head' });
  step.newTaskBtn = el('button', { type: 'button', class: 'btn primary', id: 'tasks-new', hidden: true, onclick: () => step.openNewTask() }, icon('plus', 16), t('tasks.new_title'));   // in the tab row (#2086)
  step.tasksToolbar = taskToolbar(step.taskQuery, (change) => changeQuery(step, { ...change, page: 0 }));
  step.tasksBody = el('div', { class: 'tasks-body' });
  fill(step.tasksBox, step.tasksHead, step.tasksToolbar, step.tasksBody);
  Object.assign(step.tasksEnv, {
    onSort: (sort) => changeQuery(step, { sort: sort.key, desc: sort.dir === 'descending', page: 0 }),
    jobsOf: (task) => jobsOf(step, task),
    moreJobs: (task) => moreJobs(step, task),
    jobQuery: (task) => jobQueryOf(step, task),
    onJobQuery: (task, change) => changeJobQuery(step, task, change),
  });
}

/**
 * Changes the query, writes it in the address and reads the tasks again.
 * @param {ImagesStep} step
 * @param {Record<string, any>} change The parts of the query that change (`q`, `progress`, `sort`, `desc`, `page`).
 * @returns {Promise<void>} Settles when the tasks were read.
 */
function changeQuery(step, change) {
  step.taskQuery = { ...step.taskQuery, ...change };
  window.history.replaceState(window.history.state, '', withTaskQuery(step.taskQuery));
  return loadTasks(step);
}

/**
 * Reads the page of tasks of the query, draws it and then reads what CVAT says about those tasks.
 * @param {ImagesStep} step The step.
 * @param {boolean} [refresh] Ask CVAT again instead of reusing a read of the last minute.
 * @returns {Promise<void>}
 */
export async function loadTasks(step, refresh = false) {
  const gen = ++step.taskGen;
  let page;
  try {
    page = await api('GET', pagePath(step.projectId, step.taskQuery));
  } catch (err) {
    toastError(err);
    return;
  }
  if (gen !== step.taskGen) return;   // a newer search was typed meanwhile
  const listed = (page.tasks || []).length;
  const total = Number(page.total ?? listed) || 0;
  if (!(page.tasks || []).length && total && step.taskQuery.page > 0) {   // the last page emptied (a task deleted): the one before
    await changeQuery(step, { page: Math.ceil(total / TASKS_PAGE) - 1 });
    return;
  }
  step.tasks = page.tasks || [];
  step.taskTotal = total;
  step.taskCount = Number(page.count ?? total) || 0;   // every task of the project, whatever the search
  step.jobsOf.clear();
  if (!step.tasks.some((x) => x.id === step.view.renaming)) step.view.renaming = null;
  step.newTask.setNamePlaceholder(t('tasks.name_placeholder', { id: page.next_number || 1 }));
  drawTasks(step);
  await dropMissingOpen(step);
  await checkFilter(step);
  drawFilter(step);
  step.imageTabs.setCount('tasks', step.taskCount);
  const remote = loadRemote(step, gen, refresh);
  if (refresh) await remote;   // Update answers after CVAT did, not before
}

/** An unfolded task that does not exist (a typed address, a deleted task) leaves the address instead of staying in it
 *  for ever (#3284). Tasks of other pages are looked up, not assumed gone.
 *  @param {ImagesStep} step */
async function dropMissingOpen(step) {
  const unseen = [...step.expanded].filter((id) => !step.tasks.some((x) => x.id === id));
  if (!unseen.length) return;
  let found;
  try { found = await tasksById(step.projectId, unseen); } catch { return; }   // not known: nothing is dropped
  const known = new Set(found.map((x) => x.id));
  const gone = unseen.filter((id) => !known.has(id));
  if (!gone.length) return;
  gone.forEach((id) => step.expanded.delete(id));
  drawTasks(step);   // writes the address without them
}

/** The task the gallery is filtered by may be gone (deleted here or in another tab): the filter then goes.
 *  @param {ImagesStep} step */
async function checkFilter(step) {
  const id = step.filter.task;
  if (id == null) return;
  let found = step.tasks.find((x) => x.id === id);
  if (!found) {
    try { [found] = await tasksById(step.projectId, [id]); } catch { return; }
  }
  if (!found) {
    step.filter = { task: null, job: null, dataset: step.filter.dataset, ids: step.filter.ids };
    step.chosenTask = null;
    step.chosenJob = null;
    filterToUrl(null, null);   // the task is gone: the address stops naming it
    return;
  }
  step.chosenTask = found;   // fresh counts
  if (step.filter.job != null && step.filter.job > (found.job_count || 0)) { step.filter.job = null; step.chosenJob = null; }
}

/**
 * Reads what CVAT says about the tasks of the page and draws them again; the table works without it.
 * @param {ImagesStep} step
 * @param {number} gen The generation of the read of tasks it belongs to: an answer of an older one is dropped.
 * @param {boolean} refresh Ask CVAT again instead of reusing a read of the last minute.
 * @returns {Promise<void>} Settles when the rows were drawn again.
 */
async function loadRemote(step, gen, refresh) {
  try {
    const linked = await addRemote(step.projectId, step.tasks, refresh);
    if (gen !== step.taskGen) return;
    step.linked = linked;
    redrawKeepingFocus(step);
  } catch { /* no state of CVAT: the rows say nothing about it */ }
}

/**
 * The job number and progress filter typed under a task.
 * @param {ImagesStep} step
 * @param {Record<string, any>} task The task (`id`).
 * @returns {{q: string, progress: string}} The search typed (empty when none).
 */
function jobQueryOf(step, task) {
  return step.jobQuery.get(task.id) || { q: '', progress: '' };
}

/**
 * Changes the search of the jobs of a task and reads them again; the box keeps the focus. The old rows stay until the
 * answer comes, and an answer to words typed over since is kept without drawing (the next read draws).
 * @param {ImagesStep} step
 * @param {Record<string, any>} task The task (`id`).
 * @param {{q?: string, progress?: string}} change The part of the search that changed.
 * @returns {Promise<void>} Settles when the jobs were read.
 */
async function changeJobQuery(step, task, change) {
  const query = { ...jobQueryOf(step, task), ...change };
  step.jobQuery.set(task.id, query);
  try {
    const page = await readJobs(step.projectId, task.id, 0, query);
    if (jobQueryOf(step, task) !== query) return;   // a newer search was typed meanwhile
    step.jobsOf.set(task.id, page);
  } catch (err) { toastError(err); return; }
  const box = /** @type {HTMLInputElement|null} */ (step.tasksBox.querySelector(`#jobs-search-${task.id}`));
  if (box && box.value.trim() !== query.q.trim()) return;
  step.view.focusAfter = `#${'q' in change ? 'jobs-search' : 'jobs-progress'}-${task.id}`;
  redrawKeepingFocus(step);
}

/**
 * The jobs read so far of an unfolded task; the first page is read the first time (null until it comes).
 * @param {ImagesStep} step
 * @param {Record<string, any>} task The task (`id`).
 * @returns {{jobs: object[], total: number, count: number}|null|undefined} The jobs read so far, or null while the first page is on its way.
 */
function jobsOf(step, task) {
  if (step.jobsOf.has(task.id)) return step.jobsOf.get(task.id);
  step.jobsOf.set(task.id, null);
  readJobs(step.projectId, task.id, 0, jobQueryOf(step, task))
    .then((page) => { step.jobsOf.set(task.id, page); redrawKeepingFocus(step); })
    .catch((err) => { step.jobsOf.delete(task.id); toastError(err); });
  return null;
}

/**
 * Reads the next page of the jobs of a task, under the ones listed.
 * @param {ImagesStep} step
 * @param {Record<string, any>} task The task (`id`).
 * @returns {Promise<void>} Settles when the page was added.
 */
async function moreJobs(step, task) {
  const now = step.jobsOf.get(task.id);
  if (!now) return;
  try {
    const page = await readJobs(step.projectId, task.id, now.jobs.length, jobQueryOf(step, task));
    step.jobsOf.set(task.id, { jobs: [...now.jobs, ...page.jobs], total: page.total, count: page.count });
    redrawKeepingFocus(step);
  } catch (err) { toastError(err); }
}

/** Draws the table again with the focus where it was (a row's control keeps it by its class).
 *  @param {ImagesStep} step */
function redrawKeepingFocus(step) {
  const active = /** @type {HTMLElement|null} */ (document.activeElement);
  const row = active && step.tasksBody.contains(active) ? active.closest('tr[data-key]') : null;
  if (active && active.closest('#tasks-pager') && !step.view.focusAfter) step.view.focusAfter = '#tasks-pager .current';   // CVAT answered after the page was drawn
  if (row && !step.view.focusAfter && active.classList.length) step.view.focusAfter = `tr[data-key="${row.getAttribute('data-key')}"] .${active.classList[active.classList.length - 1]}`;
  drawTasks(step);
}

/** The Update button: reads the tasks again, CVAT job states included, and keeps the focus on it.
 *  @param {ImagesStep} step */
async function refreshTasks(step) {
  step.view.focusAfter = '#tasks-refresh';
  await loadTasks(step, true);
  const down = step.tasks.some((x) => x.cvat === 'unreachable');   // CVAT did not answer: the states shown are not new
  if (down) toast(t('tasks.refresh_down'), 'warning', 8000);
  else toast(t('tasks.refreshed'), 'success', 2500);   // a visible answer even when nothing changed
}

/**
 * The New task button of the empty state (the tab row has the one of a list).
 * @param {ImagesStep} step
 * @returns {HTMLElement} The button.
 */
const newTaskButton = (step) => el('button', { type: 'button', class: 'btn primary', id: 'new-task-btn', onclick: () => step.openNewTask() }, icon('plus', 16), t('tasks.new_title'));

/**
 * Draws the head, the table of the page and the pager (the search bar stays, so typing keeps the focus).
 * @param {ImagesStep} step The step.
 */
export function drawTasks(step) {
  const open = withOpenTasks(step.expanded);
  if (open !== withOpenTasks(readOpenTasks())) window.history.replaceState(window.history.state, '', open);
  const any = step.taskCount > 0;
  fill(step.tasksHead,
    el('h3', { class: 'tasks-title sr-only' }, t('tasks.title'), any ? el('span', { class: 'count-badge' }, num(step.taskCount)) : null),   // the tab already names and counts them
    any && step.linked   // only tasks linked to CVAT have job states to read again
      ? el('div', { class: 'tasks-head-actions' }, el('button', { type: 'button', class: 'btn', id: 'tasks-refresh', title: t('tasks.refresh_help'), onclick: () => refreshTasks(step) }, icon('refresh', 16), t('tasks.refresh')))
      : null);
  step.newTaskBtn.hidden = !any;   // with no task the empty state has the button
  step.tasksToolbar.hidden = step.taskCount < 2 && !step.taskQuery.q && !step.taskQuery.progress;   // one task needs no search
  if (!any) {
    fill(step.tasksBody, dropZone({ iconName: 'images', title: t('tasks.none'), className: 'empty-tasks' },
      dropEntries((entries) => step.openNewTask(entries)), newTaskButton(step),
      el('button', { type: 'button', class: 'btn', id: 'tasks-import-video', onclick: () => step.openNewTask(undefined, 'tasks.new_title', 'video') }, icon('video', 16), t('tasks.import_video'))));   // as the empty Data screen of Continuous Learning (#4499)
  } else if (!step.tasks.length) {
    fill(step.tasksBody, el('div', { class: 'empty-state tasks-no-match' }, el('p', null, t('tasks.no_match')),
      el('button', { type: 'button', class: 'btn', id: 'tasks-clear-search', onclick: () => clearQuery(step) }, t('tasks.clear_search'))));
  } else {
    step.tasksEnv.view.sort = headSort(step.taskQuery);
    fill(step.tasksBody, tasksTable(step.tasks, step.tasksEnv));
    const searching = Boolean(step.taskQuery.q.trim() || step.taskQuery.progress);
    if (searching && step.taskTotal <= TASKS_PAGE) add(step.tasksBody, el('p', { class: 'muted small tasks-count', role: 'status' }, t('tasks.showing_of', { shown: num(step.taskTotal), total: num(step.taskCount) })));   // the pager says it from 50 on
    if (step.taskTotal > TASKS_PAGE) add(step.tasksBody, pager({ id: 'tasks-pager', page: step.taskQuery.page, size: TASKS_PAGE, total: step.taskTotal, onGo: (p) => goTo(step, p) }));
  }
  if (step.view.focusAfter) {
    const f = /** @type {HTMLElement|null} */ (step.tasksBox.querySelector(step.view.focusAfter));
    step.view.focusAfter = null;
    if (f) {
      f.focus();
      const box = /** @type {HTMLInputElement} */ (f);
      if (f.tagName === 'INPUT' && box.type === 'search') box.setSelectionRange(box.value.length, box.value.length);   // the caret after what was typed
    }
  }
}

/**
 * Goes to a page of the table and brings its top into view.
 * @param {ImagesStep} step
 * @param {number} page The page (from 0).
 * @returns {Promise<void>} Settles when the page was read.
 */
async function goTo(step, page) {
  step.view.focusAfter = '#tasks-pager .current';   // the pager is drawn again: the keys go on from the new page
  await changeQuery(step, { page });
  step.tasksBox.scrollIntoView?.({ block: 'start' });
}

/** Clears the search and the filter.
 *  @param {ImagesStep} step */
function clearQuery(step) {
  const search = /** @type {HTMLInputElement} */ (step.tasksToolbar.querySelector('#tasks-search'));
  const progress = /** @type {HTMLSelectElement} */ (step.tasksToolbar.querySelector('#tasks-progress'));
  search.value = '';
  progress.value = '';
  search.focus();
  changeQuery(step, { q: '', progress: '', page: 0 });
}
