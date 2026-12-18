// @ts-check
/* The filter of the gallery of step 1: one tab per task, the job of the task, and the chips of a dataset part or of a
 * list of images; each chip takes its part of the filter away. */
import { partName } from '../common/names.js';
import { el, fill, icon } from '../../shell/dom.js';
import { num, t } from '../../shell/i18n.js';

/** @typedef {import('./images.js').ImagesStep} ImagesStep */

/** The task of this id, if the project has it.
 *  @param {ImagesStep} step */
export function taskById(step, id) {
  return step.tasks.find((x) => x.id === id);
}
/** After a chip went away: the focus goes to the tab of every task, or to the title of the grid.
 *  @param {ImagesStep} step */
export function focusTasks(step) {
  const all = document.getElementById('filter-task-all');
  if (all && !step.taskTabs.hidden) all.focus(); else step.gridTitle.focus();
}
/** Filters the gallery by a task or job (and a dataset part); `reveal` shows the gallery and goes to it.
 *  @param {ImagesStep} step */
export function setFilter(step, task, job, { reveal = false, dataset = null } = {}) {
  step.filter = { task, job, dataset };
  drawFilter(step);
  step.grid.reload();
  if (reveal) {
    step.imageTabs.select('gallery');
    step.gridTitle.scrollIntoView({ behavior: 'smooth', block: 'start' });
    step.gridTitle.focus({ preventScroll: true });
  }
}
/** Draws the task tabs, the job choice and the chips of the filter, keeping the focus where it was.
 *  @param {ImagesStep} step */
export function drawFilter(step) {
  const task = taskById(step, step.filter.task);
  const focused = document.activeElement && document.activeElement.closest && document.activeElement.closest('.task-filter') ? document.activeElement.id : null;
  const tabFocused = document.activeElement && step.taskTabs.contains(document.activeElement) ? document.activeElement.id : null;
  const everyTask = { id: null, name: t('tasks.filter_all_tasks'), images: step.tasks.reduce((n, x) => n + (x.images || 0), 0) };
  fill(step.taskTabs, ...[everyTask, ...step.tasks].map((x) => el('button', {
    type: 'button', class: 'task-tab', id: x.id == null ? 'filter-task-all' : `filter-task-${x.id}`,
    'aria-pressed': String(step.filter.task === x.id), onclick: () => setFilter(step, x.id, null, { dataset: step.filter.dataset }),
  }, el('span', { class: 'task-tab-name' }, x.name), el('span', { class: 'count' }, num(x.images || 0)))));
  step.taskTabs.hidden = step.tasks.length < 2;   // one task: the tab would say the same as "every task"
  if (tabFocused) { const again = document.getElementById(tabFocused); if (again) again.focus(); }
  const jobSelect = task && task.jobs.length > 1
    ? el('select', {
      id: 'filter-job',
      onchange: (e) => setFilter(step, step.filter.task, e.target.value === '' ? null : Number(e.target.value), { dataset: step.filter.dataset }),
    },
    el('option', { value: '' }, t('tasks.filter_all_jobs')),
    ...task.jobs.map((j) => el('option', { value: String(j.n), selected: j.n === step.filter.job }, t('tasks.job_option', { n: j.n, first: num(j.first), last: num(j.last) }))))
    : null;
  const chipText = task && (step.filter.job != null || step.taskTabs.hidden)
    ? (step.filter.job != null ? t('tasks.filter_chip_job', { name: task.name, n: step.filter.job }) : t('tasks.filter_chip', { name: task.name }))
    : null;
  fill(step.filterBox,
    el('div', { class: 'task-filter-row' },
      jobSelect ? el('div', { class: 'field inline' }, el('label', { for: 'filter-job', class: 'sr-only' }, t('tasks.filter_job')), jobSelect) : null,
      chipText
        ? el('span', { class: 'chip filter-chip', role: 'status' }, chipText,
          el('button', { type: 'button', class: 'chip-x', id: 'filter-clear', 'aria-label': t('tasks.filter_clear'), title: t('tasks.filter_clear'), onclick: () => { setFilter(step, null, null, { dataset: step.filter.dataset }); focusTasks(step); } }, icon('close', 14)))
        : null,
      step.filter.dataset
        ? el('span', { class: 'chip filter-chip', role: 'status', id: 'filter-dataset-chip' },
          t('ds.filter_chip', { n: step.filter.dataset.n, part: step.filter.dataset.fold != null ? t('ds.fold', { n: step.filter.dataset.fold + 1 }) : partName(step.filter.dataset.part) }),
          el('button', { type: 'button', class: 'chip-x', id: 'filter-dataset-clear', 'aria-label': t('ds.filter_clear'), title: t('ds.filter_clear'), onclick: () => { setFilter(step, step.filter.task, step.filter.job); focusTasks(step); } }, icon('close', 14)))
        : null,
      step.filter.ids
        ? el('span', { class: 'chip filter-chip', role: 'status', id: 'filter-ids-chip' },
          step.filter.ids.text || t('md.eval_worst_chip', { n: step.filter.ids.model, count: step.filter.ids.list.length }),
          el('button', { type: 'button', class: 'chip-x', id: 'filter-ids-clear', 'aria-label': t('md.eval_worst_clear'), title: t('md.eval_worst_clear'), onclick: () => { setFilter(step, step.filter.task, step.filter.job, { dataset: step.filter.dataset }); focusTasks(step); } }, icon('close', 14)))
        : null));
  if (focused) { const f = document.getElementById(focused); if (f) f.focus(); }
}
