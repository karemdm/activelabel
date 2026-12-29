// @ts-check
/* The task and job pickers of the gallery and of the annotator (#1701): the tasks of a project and the jobs of a task,
 * read from the server a page at a time with a search (shell/item_picker.js), the tasks used last first. CVAT is not
 * asked: only the names and the counts are listed. */
import { api } from './api.js';
import { itemPicker } from './item_picker.js';
import { num, rangeText, t, tn } from './i18n.js';

/** How many tasks or jobs one page of a picker reads. */
export const PICKER_PAGE = 50;

/**
 * The address of a page of tasks for a picker (no jobs, no CVAT state).
 * @param {number} projectId The project.
 * @param {string} query What was typed.
 * @param {number} offset Tasks skipped.
 * @returns {string} The address.
 */
export function tasksPath(projectId, query, offset) {
  const params = new URLSearchParams({ jobs: 'false', remote_state: 'false', offset: String(offset), limit: String(PICKER_PAGE) });
  if (query.trim()) params.set('q', query.trim());
  return `/projects/${projectId}/tasks?${params}`;
}

/**
 * The address of a page of the jobs of a task.
 * @param {number} projectId The project.
 * @param {number} taskId The task.
 * @param {string} query Digits of the job number.
 * @param {number} offset Jobs skipped.
 * @returns {string} The address.
 */
export function jobsPath(projectId, taskId, query, offset) {
  const params = new URLSearchParams({ offset: String(offset), limit: String(PICKER_PAGE) });
  if (query.trim()) params.set('q', query.trim());
  return `/projects/${projectId}/tasks/${taskId}/jobs?${params}`;
}

/**
 * Some tasks by id, as the pickers list them (the ones deleted since are left out).
 * @param {number} projectId The project.
 * @param {(string|number)[]} ids The task ids.
 * @returns {Promise<object[]>} The tasks, in the order of `ids`.
 */
export async function tasksById(projectId, ids) {
  if (!ids.length) return [];
  const params = new URLSearchParams({ ids: ids.join(','), jobs: 'false', remote_state: 'false' });
  return (await api('GET', `/projects/${projectId}/tasks?${params}`)).tasks || [];
}

/**
 * How many jobs a task has: `job_count` of a page of tasks (#1701), else its list of jobs (0 when not known).
 * @param {any} task The task (null when none).
 * @returns {number} The count.
 */
export const jobCount = (task) => (task ? Number(task.job_count ?? (task.jobs || []).length) || 0 : 0);

/**
 * The text of a job in a picker: "Job 3 · 5–6" (the images it holds), or "Job 3" when they are not known.
 * @param {{n: number, first?: number|null, last?: number|null}} job The job.
 * @returns {string} The text.
 */
export const jobText = (job) => (job.first != null ? t('tasks.job_option', { n: job.n, range: rangeText(job.first, job.last) }) : t('tasks.job_name', { n: job.n }));

/**
 * The task picker.
 * @param {object} o
 * @param {number} o.projectId The project.
 * @param {string} o.id Names the parts of the picker.
 * @param {string|null} o.allText The choice of every task, or null for none.
 * @param {(task: object|null) => void} o.onPick Called with the task picked (null: every task).
 * @param {() => Promise<number>} [o.allCount] Reads the images of every task, once, with the first page: shown after
 *   the choice of every task like the count of a task (#3423); none when it is not given or cannot be read.
 * @returns {ReturnType<typeof itemPicker>} The picker.
 */
export function taskPicker({ projectId, id, allText, onPick, allCount }) {
  const all = { n: /** @type {number|null} */ (null) };
  return itemPicker({
    id, label: t('tasks.filter_task'), allText, onPick, hover: true,
    allMeta: () => (all.n == null ? '' : tn('tasks.meta_images', all.n)),
    load: async (query, offset) => {
      const counting = allCount && all.n == null ? allCount().then((n) => { all.n = n; }, () => {}) : null;
      const [page] = await Promise.all([api('GET', tasksPath(projectId, query, offset)), counting]);
      return { items: page.tasks || [], total: Number(page.total) || 0 };
    },
    text: (task) => task.name,
    key: (task) => String(task.id),
    meta: (task) => tn('tasks.meta_images', task.active ?? task.images),
    recentKey: `tasks.${projectId}`,
    fresh: (keys) => tasksById(projectId, keys),
  });
}

/**
 * The job picker of one task.
 * @param {object} o
 * @param {number} o.projectId The project.
 * @param {string} o.id Names the parts of the picker.
 * @param {() => number|null} o.task The task whose jobs are listed.
 * @param {string|null} o.allText The choice of every job, or null for none.
 * @param {(job: object|null) => void} o.onPick Called with the job picked (null: every job).
 * @returns {ReturnType<typeof itemPicker>} The picker.
 */
export function jobPicker({ projectId, id, task, allText, onPick }) {
  return itemPicker({
    id, label: t('tasks.filter_job'), allText, onPick, placeholder: t('item_picker.job_search'),
    load: async (query, offset) => {
      const taskId = task();
      if (taskId == null) return { items: [], total: 0 };
      const page = await api('GET', jobsPath(projectId, taskId, query, offset));
      return { items: page.jobs || [], total: Number(page.total) || 0 };
    },
    text: jobText,
    key: (job) => String(job.n),
    meta: (job) => `${num(job.annotated)}/${num(job.active)}`,
  });
}
