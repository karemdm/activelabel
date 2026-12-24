// @ts-check
/* The Tasks and jobs tab a page at a time (#1701): the search, the progress filter, the sort and the page live in the
 * address (`?tq=&tprogress=&tsort=&tdesc=1&tpage=2`), so a reload or coming back keeps them; the list is read without
 * CVAT and the state of CVAT comes after, for the tasks of the page; the jobs of a task are read when it unfolds. */
import { api } from '../../shell/api.js';
import { el } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';

/** Tasks per page of the table. */
export const TASKS_PAGE = 50;
/** Jobs read at a time under an unfolded task. */
const JOBS_PAGE = 50;
/** How long typing in the search waits before reading the tasks (ms). */
export const SEARCH_DELAY = 250;
const PROGRESS = ['todo', 'partial', 'done'];

/**
 * @typedef {{q: string, progress: string, sort: string, desc: boolean, page: number}} TaskQuery
 */

/**
 * The search, filter, sort and page of the table, as the address keeps them.
 * @param {string} [search] The query string of the address.
 * @returns {TaskQuery} The query (defaults for what the address lacks or gets wrong).
 */
export function readTaskQuery(search = window.location.search) {
  const params = new URLSearchParams(search);
  const progress = params.get('tprogress') || '';
  const page = Number(params.get('tpage') || '1');
  return {
    q: params.get('tq') || '',
    progress: PROGRESS.includes(progress) ? progress : '',
    sort: params.get('tsort') || '',
    desc: params.get('tdesc') === '1',
    page: Number.isInteger(page) && page > 1 ? page - 1 : 0,
  };
}

/**
 * The address with the query of the table in it (the defaults are left out; the rest of the address is kept).
 * @param {TaskQuery} query The query.
 * @param {string} [href] The address now.
 * @returns {string} The new address.
 */
export function withTaskQuery(query, href = window.location.href) {
  const url = new URL(href);
  const values = { tq: query.q.trim(), tprogress: query.progress, tsort: query.sort, tdesc: query.desc ? '1' : '', tpage: query.page ? String(query.page + 1) : '' };
  for (const [key, value] of Object.entries(values)) {
    if (value) url.searchParams.set(key, value); else url.searchParams.delete(key);
  }
  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * The tasks whose jobs were unfolded, as the address keeps them (`?topen=3,7`).
 * @param {string} [search] The query string of the address.
 * @returns {number[]} The task ids.
 */
export function readOpenTasks(search = window.location.search) {
  return (new URLSearchParams(search).get('topen') || '').split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0);
}

/**
 * The address with the unfolded tasks in it (none: the parameter is left out; the rest of the address is kept).
 * @param {Iterable<number>} open The task ids.
 * @param {string} [href] The address now.
 * @returns {string} The new address.
 */
export function withOpenTasks(open, href = window.location.href) {
  const url = new URL(href);
  const ids = [...open].join(',');
  if (ids) url.searchParams.set('topen', ids); else url.searchParams.delete('topen');
  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * The address of a page of the table (no jobs; CVAT is read apart).
 * @param {number} projectId The project.
 * @param {TaskQuery} query The query.
 * @returns {string} The address.
 */
export function pagePath(projectId, query) {
  const params = new URLSearchParams({ remote_state: 'false', jobs: 'false', offset: String(query.page * TASKS_PAGE), limit: String(TASKS_PAGE) });
  if (query.q.trim()) params.set('q', query.q.trim());
  if (query.progress) params.set('progress', query.progress);
  if (query.sort) params.set('sort', query.sort);
  if (query.desc) params.set('desc', 'true');
  return `/projects/${projectId}/tasks?${params}`;
}

/**
 * The sort of the table's heads for a query, and back.
 * @param {TaskQuery} query The query.
 * @returns {{key: string, dir: 'ascending'|'descending'}|null} The sort of the heads.
 */
export const headSort = (query) => (query.sort ? { key: query.sort, dir: query.desc ? 'descending' : 'ascending' } : null);

/**
 * Reads what CVAT says about some tasks and writes it on them (`remote`, `cvat`).
 * @param {number} projectId The project.
 * @param {object[]} tasks The tasks of the page (changed in place).
 * @param {boolean} refresh Ask CVAT again instead of reusing a read of the last minute.
 * @returns {Promise<boolean>} Whether any task of the project is linked with CVAT.
 */
export async function addRemote(projectId, tasks, refresh) {
  if (!tasks.length) return false;
  const params = new URLSearchParams({ ids: tasks.map((x) => x.id).join(',') });
  if (refresh) params.set('refresh', 'true');
  const answer = await api('GET', `/projects/${projectId}/tasks/remote?${params}`);
  for (const task of tasks) Object.assign(task, (answer.tasks || {})[String(task.id)] || {});
  return Boolean(answer.linked);
}

/**
 * Reads a page of the jobs of a task, with their state in CVAT.
 * @param {number} projectId The project.
 * @param {number} taskId The task.
 * @param {number} offset Jobs skipped.
 * @param {{q: string, progress: string}} [query] The job number typed and the progress filter.
 * @returns {Promise<{jobs: object[], total: number, count: number}>} The page, how many jobs match and how many the task has.
 */
export async function readJobs(projectId, taskId, offset, query = { q: '', progress: '' }) {
  const params = new URLSearchParams({ offset: String(offset), limit: String(JOBS_PAGE), remote_state: 'true' });
  if (query.q.trim()) params.set('q', query.q.trim());
  if (query.progress) params.set('progress', query.progress);
  const page = await api('GET', `/projects/${projectId}/tasks/${taskId}/jobs?${params}`);
  const total = Number(page.total) || 0;
  return { jobs: page.jobs || [], total, count: Number(page.count ?? total) || 0 };
}

/**
 * Whether a task has so many jobs that they need a search (a page of the jobs is all that is listed at once).
 * @param {{count: number}} page The jobs read of a task.
 * @returns {boolean} True when the jobs do not fit in one page.
 */
export const needsJobSearch = (page) => page.count > JOBS_PAGE;

/**
 * The options of the progress filter (the same for tasks and jobs).
 * @param {string} current The filter now.
 * @returns {HTMLElement[]} The options.
 */
const progressOptions = (current) => [['', 'tasks.progress_all'], ['todo', 'tasks.progress_todo'], ['partial', 'tasks.progress_partial'], ['done', 'tasks.progress_done']]
  .map(([value, key]) => el('option', { value, selected: value === current }, t(key)));

/**
 * The job number box and the progress filter over the jobs of an unfolded task; typing waits a moment.
 * @param {{id: number, name: string}} task The task.
 * @param {{q: string, progress: string}} query The query now.
 * @param {(change: Partial<{q: string, progress: string}>) => void} onChange Called with what changed.
 * @returns {HTMLElement} The bar.
 */
export function jobToolbar(task, query, onChange) {
  let timer = 0;
  const search = el('input', { type: 'search', id: `jobs-search-${task.id}`, class: 'jobs-search', inputmode: 'numeric', value: query.q, autocomplete: 'off',
    placeholder: t('tasks.job_search'), 'aria-label': t('tasks.job_search_label', { name: task.name }) });
  search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => onChange({ q: search.value }), SEARCH_DELAY); });
  const progress = el('select', { id: `jobs-progress-${task.id}`, 'aria-label': t('tasks.job_progress_label', { name: task.name }), onchange: (e) => onChange({ progress: e.target.value }) }, ...progressOptions(query.progress));
  return el('div', { class: 'tasks-toolbar jobs-toolbar', role: 'search' }, search, progress);
}

/**
 * The search box and the progress filter over the table; made once, so typing keeps the focus while the table is drawn
 * again.
 * @param {TaskQuery} query The query (read for the first values).
 * @param {(change: Partial<TaskQuery>) => void} onChange Called with what changed (typing waits a moment).
 * @returns {HTMLElement} The bar.
 */
export function taskToolbar(query, onChange) {
  let timer = 0;
  const search = el('input', { type: 'search', id: 'tasks-search', value: query.q, autocomplete: 'off', placeholder: t('tasks.search'), 'aria-label': t('tasks.search') });
  search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => onChange({ q: search.value }), SEARCH_DELAY); });
  const progress = el('select', { id: 'tasks-progress', 'aria-label': t('tasks.progress_filter'), onchange: (e) => onChange({ progress: e.target.value }) }, ...progressOptions(query.progress));
  return el('div', { class: 'tasks-toolbar', role: 'search' }, search, progress);
}
