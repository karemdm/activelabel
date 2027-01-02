// @ts-check
/* The filter of the gallery of step 1: a task picker and, for a task of several jobs, a job picker (#1701: searched and
 * read from the server a page at a time, the tasks used last first; "All tasks" clears the filter), and the chips of a dataset part or of a list of
 * images; each chip takes its part of the filter away. */
import { jobCount, jobPicker, taskPicker, tasksById } from '../../shell/task_picker.js';
import { partName } from '../common/names.js';
import { el, fill, icon } from '../../shell/dom.js';
import { scrollToNode } from '../../shell/motion.js';
import { num, t, tn } from '../../shell/i18n.js';

/** @typedef {import('./images.js').ImagesStep} ImagesStep */

/**
 * Puts the task and job of the filter in the address (`?task=2&job=3`), so a reload or Back keeps the gallery filtered.
 * @param {number|null} task The task, or null for none.
 * @param {number|null} job The job, or null for none.
 */
export function filterToUrl(task, job) {
  const params = new URLSearchParams(window.location.search);
  for (const [key, value] of /** @type {[string, number|null][]} */ ([['task', task], ['job', task == null ? null : job]])) {
    if (value == null) params.delete(key); else params.set(key, String(value));
  }
  params.delete('ids');   // a task replaces the list of images of a search or a link (#3984)
  params.delete('text');
  params.delete('more');
  const query = params.toString();
  window.history.replaceState(window.history.state, '', `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`);
}

/** The most ids an address keeps: an address fails past some kilobytes (id_lists.js). The image list takes many more in
 *  the body of a POST (ID_LIST_MAX), so a longer list still filters the open gallery; its address keeps the first
 *  IDS_MAX and, in `more`, how many were left out, which the chip says (#4591). */
export const IDS_MAX = 500;

/**
 * Puts the images of a search by text in the address (`?ids=a,b&text=dog`, #3984), as in the Continuous Learning
 * (components/ids-chip.js), so a reload or a link keeps the gallery on them, best first.
 * @param {string[]} ids The images, best first.
 * @param {string} text The text searched.
 * @returns {number} How many images did not fit in the address (`more`, past IDS_MAX).
 */
export function searchToUrl(ids, text) {
  const params = new URLSearchParams(window.location.search);
  ['task', 'job'].forEach((key) => params.delete(key));
  params.set('ids', ids.slice(0, IDS_MAX).join(','));
  if (text) params.set('text', text); else params.delete('text');
  const more = Math.max(0, ids.length - IDS_MAX);
  if (more) params.set('more', String(more)); else params.delete('more');
  window.history.replaceState(window.history.state, '', `${window.location.pathname}?${params.toString()}${window.location.hash}`);
  return more;
}

/**
 * The images the address asks the gallery to show (`?ids=a,b`), and the search by text that found them (`&text=`).
 * @param {string} search The query of the address.
 * @returns {{list: string[], text: string, more: number}|null} The ids without blanks or repeats (the first IDS_MAX),
 *   the text ('' for a link) and how many of the list the address left out; null when the address names no image.
 */
export function searchFromUrl(search) {
  const params = new URLSearchParams(search);
  const every = [...new Set((params.get('ids') || '').split(',').map((id) => id.trim()).filter(Boolean))];
  const said = Number(params.get('more'));
  const more = (Number.isInteger(said) && said > 0 ? said : 0) + Math.max(0, every.length - IDS_MAX);
  return every.length ? { list: every.slice(0, IDS_MAX), text: (params.get('text') || '').trim(), more } : null;
}

/**
 * The text of the chip of a list of images: the worst images of a model, a list another step named, a search by
 * text ("Search "dog": 20 images", #3984) or the images of a link. A list read from the address counts the images
 * the project still shows, and says how many of the list are gone (#4590).
 * @param {{list: string[], model?: *, text?: string, search?: string, found?: number|null, more?: number}} ids The
 *   list; `found` is how many of its images the gallery finds, once counted; `more`, how many did not fit in the
 *   address (#4591).
 * @returns {string} The text.
 */
export function idsChipText(ids) {
  const n = ids.found ?? ids.list.length;
  const gone = ids.list.length - n;
  const left = ids.more || 0;
  const missing = (gone > 0 ? ` · ${tn('images.ids_missing', gone, { n: num(gone) })}` : '')
    + (left > 0 ? ` · ${tn('images.ids_more', left, { n: num(left), max: num(IDS_MAX) })}` : '');
  if (ids.search) return tn('images.search_chip', n, { n: num(n), query: ids.search }) + missing;
  if (ids.text) return ids.text;
  if (ids.model != null) return t('md.eval_worst_chip', { n: ids.model, count: n });
  return tn('images.ids_chip', n, { n: num(n) }) + missing;
}

/**
 * The task and job the address asks the gallery to be filtered by.
 * @param {string} search The query of the address.
 * @returns {{task: number, job: number|null}|null} The filter, or null when the address names no task.
 */
export function filterFromUrl(search) {
  const params = new URLSearchParams(search);
  const whole = (text) => (text && /^\d+$/.test(text) && Number(text) > 0 ? Number(text) : null);
  const task = whole(params.get('task'));
  return task == null ? null : { task, job: whole(params.get('job')) };
}

/**
 * The task of this id among the ones the step has read (the chosen one, or one of the table's page).
 * @param {ImagesStep} step
 * @param {number|null|undefined} id The task id.
 * @returns {Record<string, any>|undefined} The task, or undefined when the step has not read it.
 */
export function taskById(step, id) {
  if (id == null) return undefined;
  if (step.chosenTask && step.chosenTask.id === id) return step.chosenTask;
  return step.tasks.find((x) => x.id === id);
}
/** After a chip went away: the focus goes to the task picker, or to the title of the grid.
 *  @param {ImagesStep} step */
function focusTasks(step) {
  const button = document.getElementById('filter-task-btn');
  if (button && !step.taskTabs.hidden) button.focus(); else step.gridTitle.focus();
}
/**
 * Filters the gallery by a task or job (and a dataset part); `reveal` shows the gallery and goes to it. `task` and
 * `job` are ids; `taskItem` and `jobItem` the ones a picker gave, when it gave them; `load` false leaves the grid to
 * the caller (the page opening reads it once, on the page its address names).
 * @param {ImagesStep} step
 * @param {number|null} task The task id, or null for every task.
 * @param {number|null} job The job number inside the task, or null for every job.
 * @param {object} [options] What else to do.
 * @param {boolean} [options.reveal] Whether to show the gallery and move the focus to it.
 * @param {{n: number, fold?: number|null, part?: string}|null} [options.dataset] The dataset version and part (or fold) to filter by.
 * @param {Record<string, any>|null} [options.taskItem] The task a picker gave.
 * @param {Record<string, any>|null} [options.jobItem] The job a picker gave.
 * @param {boolean} [options.load] Whether to read the grid again.
 */
export function setFilter(step, task, job, { reveal = false, dataset = null, taskItem = null, jobItem = null, load = true } = {}) {
  step.filter = { task, job, dataset };
  filterToUrl(task, job);
  step.chosenTask = taskItem || taskById(step, task) || null;
  step.chosenJob = jobItem || (job != null ? ((step.chosenTask && step.chosenTask.jobs) || []).find((j) => j.n === job) || { n: job } : null);
  drawFilter(step);
  if (load) step.grid.reload();
  if (task != null && !step.chosenTask) resolveTask(step, task);
  if (reveal) {
    step.imageTabs.select('gallery', false, true);
    scrollToNode(step.gridTitle);
    step.gridTitle.focus({ preventScroll: true });
  }
}
/**
 * Reads the chosen task when the step did not have it (another page of the table, a link): its name and jobs.
 * @param {ImagesStep} step
 * @param {number} id The task id.
 * @returns {Promise<void>} Settles when the task was read and the filter drawn.
 */
async function resolveTask(step, id) {
  try {
    const [found] = await tasksById(step.projectId, [id]);
    if (step.filter.task !== id) return;
    step.chosenTask = found || null;
    drawFilter(step);
  } catch { /* the picker shows the task by its id until the list is read again */ }
}
/**
 * The two pickers of the step, made once.
 * @param {ImagesStep} step
 * @returns {{tasks: *, jobs: *}} The task picker and the job picker.
 */
function pickers(step) {
  if (!step.taskPicker) {
    step.taskPicker = taskPicker({ projectId: step.projectId, id: 'filter-task', allText: t('tasks.filter_all_tasks'),
      onPick: (task) => setFilter(step, task ? task.id : null, null, { dataset: step.filter.dataset, taskItem: task }) });
    step.jobPicker = jobPicker({ projectId: step.projectId, id: 'filter-job', task: () => step.filter.task, allText: t('tasks.filter_all_jobs'),
      onPick: (job) => setFilter(step, step.filter.task, job ? job.n : null, { dataset: step.filter.dataset, taskItem: step.chosenTask, jobItem: job }) });
  }
  return { tasks: step.taskPicker, jobs: step.jobPicker };
}

/**
 * A chip that clears part of the filter.
 * @param {string} id The id of the chip.
 * @param {string} text The text of the chip.
 * @param {string} clearId The id of its button.
 * @param {string} clearLabel The label of its button.
 * @param {() => void} onClear Called when the button is pressed.
 * @returns {HTMLElement} The chip.
 */
function chip(id, text, clearId, clearLabel, onClear) {
  return el('span', { class: 'chip filter-chip', role: 'status', id },
    text, el('button', { type: 'button', class: 'chip-x', id: clearId, 'aria-label': clearLabel, title: clearLabel, onclick: onClear }, icon('close', 14)));
}
/** Draws the pickers and the chips of the filter.
 *  @param {ImagesStep} step */
export function drawFilter(step) {
  const { tasks, jobs } = pickers(step);
  const task = step.chosenTask;
  tasks.setValue(task || (step.filter.task != null ? { name: `#${step.filter.task}` } : null));
  jobs.setValue(step.chosenJob);
  const several = jobCount(task) > 1;
  fill(step.taskTabs, tasks.node, several ? jobs.node : null);
  const count = step.taskCount != null ? step.taskCount : step.tasks.length;
  step.taskTabs.hidden = count < 2 && step.filter.task == null;   // one task: "every task" says the same; a task chosen shows in the picker
  const dataset = step.filter.dataset;
  fill(step.filterBox,
    el('div', { class: 'task-filter-row' },
      dataset
        ? chip('filter-dataset-chip', t('ds.filter_chip', { n: dataset.n, part: dataset.fold != null ? t('ds.fold', { n: dataset.fold + 1 }) : partName(dataset.part) }),
          'filter-dataset-clear', t('ds.filter_clear'), () => { setFilter(step, step.filter.task, step.filter.job, { taskItem: step.chosenTask, jobItem: step.chosenJob }); focusTasks(step); })
        : null,
      step.filter.ids
        ? chip('filter-ids-chip', idsChipText(step.filter.ids),
          'filter-ids-clear', t('md.eval_worst_clear'), () => { setFilter(step, step.filter.task, step.filter.job, { dataset: step.filter.dataset, taskItem: step.chosenTask, jobItem: step.chosenJob }); focusTasks(step); })
        : null));
}
