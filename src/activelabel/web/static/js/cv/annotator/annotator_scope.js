// @ts-check
/* The queue of the annotator's top bar (#1701): a task picker with a search, its recent tasks and a page of tasks at a
 * time, and a job picker when the task has several jobs, in place of a select with every task and job of the project.
 * The task named by the address is read by its id when the bar needs its name; a round of the next images, or the images chosen in the gallery, show as the
 * value of the task picker. */
import { api } from '../../shell/api.js';
import { jobCount, jobPicker, taskPicker, tasksById } from '../../shell/task_picker.js';
import { el } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { listPath } from './annotator_queue.js';

/** @typedef {{task: number|null, job: number|null, round?: number|null, ids?: string[]}} Scope */

/**
 * The scope control.
 * @param {object} o
 * @param {number} o.projectId The project.
 * @param {Scope} o.scope The queue now.
 * @param {(scope: Scope) => string} o.scopeName The name of a queue ("Task 2", "Round 4"…), shown until the task's own
 *   name comes.
 * @param {(scope: Scope) => void} o.onScope Called with the queue picked.
 * @returns {{node: HTMLElement, setScope: (scope: Scope) => void}} The control and how to show another queue.
 */
export function scopeControl({ projectId, scope, scopeName, onScope }) {
  const s = { projectId, scopeName, now: scope, known: new Map(), tasks: null, jobs: null, node: null };
  s.tasks = taskPicker({ projectId, id: 'annot-task', allText: t('annotator.scope_all'), allCount: () => allImages(projectId),
    onPick: (task) => { if (task) s.known.set(task.id, task); onScope({ task: task ? task.id : null, job: null }); } });
  s.jobs = jobPicker({ projectId, id: 'annot-job', task: () => s.now.task, allText: t('tasks.filter_all_jobs'),
    onPick: (job) => onScope({ task: s.now.task, job: job ? job.n : null }) });
  s.node = el('span', { class: 'annot-scope', role: 'group', 'aria-label': t('annotator.scope') }, s.tasks.node, s.jobs.node);
  setScope(s, scope);
  return { node: s.node, setScope: (now) => setScope(s, now) };
}

/**
 * Shows a queue: the task by its name when known (else read by its id), and the job picker for a task of several jobs.
 * @param {*} s The state of the control (its pickers, the tasks known and the queue now).
 * @param {{task: number|null, job: number|null, round?: number|null, ids?: string[]|null}} now The queue to show.
 */
function setScope(s, now) {
  s.now = now;
  const task = now.task != null ? s.known.get(now.task) : null;
  s.tasks.setValue(now.round != null || !!(now.ids && now.ids.length) || (now.task != null && !task) ? { name: s.scopeName({ ...now, job: null }) } : task);
  s.jobs.setValue(now.job != null ? { n: now.job } : null);
  s.jobs.node.hidden = now.job == null && jobCount(task) < 2;
  if (now.task != null && !task) readTask(s, now.task);
}

/**
 * Reads a task named by the address, then shows its name (unless another queue was chosen meanwhile).
 * @param {*} s The state of the control.
 * @param {number} id The task.
 * @returns {Promise<void>} Resolves when the name is shown (or the task could not be read).
 */
async function readTask(s, id) {
  let found;
  try { [found] = await tasksById(s.projectId, [id]); } catch { return; }   // the bar keeps "Task 2"
  if (!found) return;
  s.known.set(id, found);
  if (s.now.task === id && s.now.round == null) setScope(s, s.now);
}

/**
 * Reads how many images the whole project has, for the count of "All images" (#3423).
 * @param {number} projectId The project.
 * @returns {Promise<number>} The count.
 */
async function allImages(projectId) {
  return Number((await api('GET', listPath(projectId, { task: null, job: null }, 0, 1))).total) || 0;
}
