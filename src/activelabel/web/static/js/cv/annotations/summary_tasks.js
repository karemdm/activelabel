// @ts-check
/* The Summary of the Annotate step (#3318), as the Overview of the Continuous Learning: the table of the tasks with
 * their progress, and the panel "Labels" that says where the labels come from (a person, a model to review) and what
 * is left to label. */
import { annotateHere } from './annotate_tab.js';
import { dataTable } from '../../shell/data_table.js';
import { el } from '../../shell/dom.js';
import { num, t } from '../../shell/i18n.js';
import { progressBar } from '../../shell/widgets.js';

/** The tasks the summary lists: a project with more sends to Images › Tasks. */
export const SUMMARY_TASKS = 50;

/**
 * What the summary of the tasks needs from the step.
 * @typedef {object} SummaryEnv
 * @property {number} projectId The project.
 * @property {boolean} canAnnotate Whether the annotator of the application labels this project's type.
 * @property {(taskId: number) => void} showTask Shows the images of a task in the gallery.
 * @property {() => void} showAll Opens Images › Tasks (the list of every task).
 */

/**
 * The progress of a task: a thin bar and "annotated/active".
 * @param {{annotated: number, active: number}} task The task.
 * @returns {HTMLElement} The cell.
 */
function progressCell(task) {
  const text = t('tasks.progress', { done: num(task.annotated), total: num(task.active) });
  const bar = progressBar(task.annotated, task.active, text);
  bar.classList.add('thin');
  return el('span', { class: 'task-progress' }, bar, el('span', { class: 'task-progress-text' }, text));
}

/**
 * The links of a task: its images in the gallery and, when the annotator labels the type, "Annotate here".
 * @param {*} task The task, as the server lists it.
 * @param {SummaryEnv} env What the step gives.
 * @returns {HTMLElement} The cell.
 */
function actionsCell(task, env) {
  const show = el('button', { type: 'button', class: 'link-btn', 'data-act': 'show-task', 'data-task': String(task.id),
    'aria-label': t('ann.sum_show_task', { name: task.name }), onclick: () => env.showTask(task.id) }, t('ann.sum_show'));
  const annotate = task.active && env.canAnnotate ? annotateHere(env.projectId, task, null, 'annotations/summary') : null;   // Back returns to the Summary (#3400)
  return el('span', { class: 'sum-task-actions' }, show, annotate);
}

/**
 * The table of the tasks of the project with their progress (#3318).
 * @param {{tasks: object[], total: number}} page The tasks the server answered (`total` counts them all).
 * @param {SummaryEnv} env What the step gives.
 * @returns {HTMLElement|null} The block, or null when the project has no task.
 */
export function tasksSummary(page, env) {
  const tasks = page.tasks || [];
  if (!tasks.length) return null;
  const table = dataTable({
    caption: t('tasks.caption'), className: 'tasks-table sum-tasks-table', rows: tasks, rowKey: (x) => String(x.id),
    columns: [
      { key: 'name', label: t('tasks.col_name'), cell: (x) => el('span', { class: 'task-name' }, x.name) },
      { key: 'images', label: t('tasks.col_images'), numeric: true, cell: (x) => num(x.active) },
      { key: 'jobs', label: t('tasks.col_jobs'), numeric: true, cell: (x) => num(x.job_count || (x.jobs || []).length || 1) },
      { key: 'progress', label: t('tasks.col_progress'), cell: progressCell },
      { key: 'actions', label: el('span', { class: 'sr-only' }, t('tasks.col_actions')), cell: (x) => actionsCell(x, env) },
    ],
  });
  const more = page.total > tasks.length ? el('p', { class: 'muted' },
    el('button', { type: 'button', class: 'link-btn', 'data-act': 'all-tasks', onclick: env.showAll },
      t('ann.sum_all_tasks', { total: num(page.total) }))) : null;
  return el('section', { class: 'sum-tasks', id: 'ann-sum-tasks', 'aria-labelledby': 'ann-sum-tasks-title' },
    el('h4', { id: 'ann-sum-tasks-title' }, t('ann.sum_tasks')), table, more);
}

/**
 * The numbers of the panel "Labels".
 * @typedef {object} LabelCounts
 * @property {number} person The images a person annotated (with objects or reviewed as empty).
 * @property {number} review The images with a pre-annotation of a model that waits for review.
 * @property {number|null} total The images of the project's tasks, or null when not every task was read.
 */

/**
 * One row of the panel: the name, the number and, when given, the link that opens those images.
 * @param {string} kind The row (`person`, `review`, `todo`).
 * @param {string} name What the number counts.
 * @param {number} count The number.
 * @param {(() => void)|null} open Opens those images, or null.
 * @returns {HTMLElement} The row.
 */
function labelsRow(kind, name, count, open) {
  const value = open && count
    ? el('button', { type: 'button', class: 'link-btn', 'data-act': `labels-${kind}`, onclick: open }, num(count))
    : el('span', null, num(count));
  return el('div', { class: 'labels-row', 'data-kind': kind }, el('dt', null, name), el('dd', null, value));
}

/**
 * The panel "Labels" (#3318): what a person labeled, what a model suggests and waits for review (never added
 * together), and the images still to label.
 * @param {LabelCounts} counts The numbers.
 * @param {(() => void)|null} review Opens the review of the pre-annotations, or null.
 * @returns {HTMLElement} The panel.
 */
export function labelsPanel(counts, review) {
  const todo = counts.total == null ? null : Math.max(0, counts.total - counts.person - counts.review);
  return el('section', { class: 'sum-labels', id: 'ann-sum-labels', 'aria-labelledby': 'ann-sum-labels-title' },
    el('h4', { id: 'ann-sum-labels-title' }, t('ann.sum_labels')),
    el('dl', { class: 'labels-list' },
      labelsRow('person', t('ann.sum_by_person'), counts.person, null),
      labelsRow('review', t('ann.sum_to_review'), counts.review, review),
      todo == null ? null : labelsRow('todo', t('ann.sum_to_label'), todo, null)));
}

/**
 * The images of the tasks: the active ones of every task (the summary reads the first page only).
 * @param {{tasks: object[], total: number}} page The tasks the server answered.
 * @returns {number|null} The images, or null when the project has more tasks than the page.
 */
export function taskImages(page) {
  const tasks = page.tasks || [];
  if (page.total > tasks.length) return null;
  return tasks.reduce((sum, x) => sum + (x.active || 0), 0);
}
