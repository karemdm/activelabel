// @ts-check
/* The queue of the annotator's top bar (#1701): a task picker with a search, its recent tasks and a page of tasks at a
 * time, and a job picker when the task has several jobs, in place of a select with every task and job of the project.
 * The task named by the address is read by its id when the bar needs its name; a round of the next images, or the images chosen in the gallery, show as the
 * value of the task picker. In a job, as Continuous Learning (docs/UX.md 3.3.1, Label scope, #4093): the previous and
 * next job beside the job picker, "Job k of m" between them (or Completed once every image of the job is annotated),
 * and the task and job chosen are remembered per project, so the annotator opens on them again. */
import { api } from '../../shell/api.js';
import { jobCount, jobPicker, taskPicker, tasksById } from '../../shell/task_picker.js';
import { el } from '../../shell/dom.js';
import { num, t } from '../../shell/i18n.js';
import { readItem, writeItem } from '../../shell/storage.js';
import { listPath, withScope } from './annotator_queue.js';

/**
 * Where the task and job last chosen in the annotator of a project are kept.
 * @param {number|string} projectId The project.
 * @returns {string} The key of the local storage.
 */
export const SCOPE_KEY = (projectId) => `activelabel.annotator.scope.${projectId}`;

/** @typedef {{task: number|null, job: number|null, round?: number|null, ids?: string[]}} Scope */

/**
 * The scope control.
 * @param {object} o
 * @param {number} o.projectId The project.
 * @param {Scope} o.scope The queue now.
 * @param {(scope: Scope) => string} o.scopeName The name of a queue ("Task 2", "Round 4"…), shown until the task's own
 *   name comes.
 * @param {(scope: Scope) => void} o.onScope Called with the queue picked.
 * @returns {{node: HTMLElement, setScope: (scope: Scope) => void, setDone: (done: boolean) => void, nextJob: () => (() => void)|null}}
 *   The control, how to show another queue, how to say the job is completed, and the move to the next job of the task
 *   (null outside a job or in its last job).
 */
export function scopeControl({ projectId, scope, scopeName, onScope }) {
  const s = { projectId, scopeName, now: scope, known: new Map(), tasks: null, jobs: null, node: null };
  s.tasks = taskPicker({ projectId, id: 'annot-task', allText: t('annotator.scope_all'), allCount: () => allImages(projectId),
    onPick: (task) => { if (task) s.known.set(task.id, task); onScope({ task: task ? task.id : null, job: null }); } });
  s.jobs = jobPicker({ projectId, id: 'annot-job', task: () => s.now.task, allText: t('tasks.filter_all_jobs'),
    onPick: (job) => onScope({ task: s.now.task, job: job ? job.n : null }) });
  const step = (/** @type {number} */ by) => () => { if (s.now.job != null) onScope({ task: s.now.task, job: s.now.job + by }); };
  s.prev = el('button', { type: 'button', class: 'icon-btn small annot-job-step', 'aria-label': t('annotator.job_prev'), title: t('annotator.job_prev'), onclick: step(-1) }, '‹');
  s.next = el('button', { type: 'button', class: 'icon-btn small annot-job-step', 'aria-label': t('annotator.job_next'), title: t('annotator.job_next'), onclick: step(1) }, '›');
  s.where = el('span', { class: 'annot-job-where muted' });
  s.done = false;
  s.steps = el('span', { class: 'annot-job-steps', hidden: true }, s.prev, s.where, s.next);
  s.node = el('span', { class: 'annot-scope', role: 'group', 'aria-label': t('annotator.scope') }, s.tasks.node, s.jobs.node, s.steps);
  setScope(s, scope);
  return {
    node: s.node,
    setScope: (now) => setScope(s, now),
    setDone: (done) => { s.done = done; drawSteps(s); },
    nextJob: () => (s.now.job != null && s.now.job < jobCount(s.known.get(s.now.task)) ? step(1) : null),
  };
}

/**
 * Draws the steps between the jobs of a task: shown in a job of a task of several jobs, each arrow off at its end, and
 * between them "Job k of m" or, once every image of the job is annotated, Completed.
 * @param {*} s The state of the control.
 */
function drawSteps(s) {
  const count = s.now.job != null ? jobCount(s.known.get(s.now.task)) : 0;
  s.steps.hidden = count < 2;
  if (s.steps.hidden) return;
  s.prev.disabled = s.now.job <= 1;
  s.next.disabled = s.now.job >= count;
  s.where.textContent = s.done ? t('annotator.job_done') : t('annotator.job_of', { n: num(s.now.job), total: num(count) });
  s.where.classList.toggle('is-done', s.done);
}

/**
 * Keeps the task and job of the queue for the next visit (#4093); a round or chosen images are not kept (they are
 * opened from their own screens).
 * @param {number} projectId The project.
 * @param {Scope} now The queue now.
 */
function remember(projectId, now) {
  if (now.round != null || (now.ids && now.ids.length)) return;
  writeItem(SCOPE_KEY(projectId), JSON.stringify({ task: now.task, job: now.job }));
}

/**
 * The address the annotator opens on: one that names no queue gets the task and job chosen last in the project
 * (#4093, as Continuous Learning remembers the scope per project), else it is kept as it is.
 * @param {number} projectId The project.
 * @param {string} href The address now.
 * @returns {string} The address, path, query and hash.
 */
export function rememberedAddress(projectId, href) {
  const url = new URL(href);
  if (['task', 'round', 'ids', 'image'].some((name) => url.searchParams.has(name))) return `${url.pathname}${url.search}${url.hash}`;
  let kept = null;
  try { kept = JSON.parse(readItem(SCOPE_KEY(projectId)) || 'null'); } catch { kept = null; }
  const task = Number(kept?.task) > 0 ? Number(kept.task) : null;
  const job = task !== null && Number(kept?.job) > 0 ? Number(kept.job) : null;
  return task === null ? `${url.pathname}${url.search}${url.hash}` : withScope(url.href, { task, job });
}

/**
 * Puts the remembered task and job in the address of the annotator when it names no queue, so Back and a reload keep
 * them (#4093).
 * @param {number} projectId The project.
 * @returns {string} The query of the address now, the queue in it.
 */
export function restoreScope(projectId) {
  const address = rememberedAddress(projectId, location.href);
  if (address !== `${location.pathname}${location.search}${location.hash}`) history.replaceState(history.state, '', address);
  return location.search;
}

/**
 * Shows a queue: the task by its name when known (else read by its id), and the job picker for a task of several jobs.
 * @param {*} s The state of the control (its pickers, the tasks known and the queue now).
 * @param {{task: number|null, job: number|null, round?: number|null, ids?: string[]|null}} now The queue to show.
 */
function setScope(s, now) {
  if (now.task !== s.now.task || now.job !== s.now.job) s.done = false;   // another job is not known to be completed yet
  s.now = now;
  const task = now.task != null ? s.known.get(now.task) : null;
  s.tasks.setValue(now.round != null || !!(now.ids && now.ids.length) || (now.task != null && !task) ? { name: s.scopeName({ ...now, job: null }) } : task);
  s.jobs.setValue(now.job != null ? { n: now.job } : null);
  s.jobs.node.hidden = now.job == null && jobCount(task) < 2;
  drawSteps(s);
  remember(s.projectId, now);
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
