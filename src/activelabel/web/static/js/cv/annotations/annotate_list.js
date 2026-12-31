// @ts-check
/* What the "Annotate in the app" tab reads and keeps so it works with many tasks (#2296): the search and the filter
 * of the list (kept in the address as `?aq=&aprogress=&apage=`, so a reload or "back" returns to them), the page of
 * tasks and the jobs of an unfolded task, the job opened last, and where "Continue" leads. */
import { api } from '../../shell/api.js';
import { el } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { readItem, writeItem } from '../../shell/storage.js';
import { onTyping, TYPING_PAUSE_MS } from '../../shell/typing.js';

/** Tasks per page of the list. */
export const ANNOT_PAGE = 20;
/** Jobs read at a time under an unfolded task. */
const ANNOT_JOBS_PAGE = 50;
/** How long typing in the search waits before reading the tasks (ms). */
export const SEARCH_DELAY = TYPING_PAUSE_MS;
/** The filters of the list: every task, the ones with images left to annotate, the finished ones. */
const FILTERS = ['', 'missing', 'done'];

/**
 * @typedef {{q: string, progress: string, page: number}} AnnotQuery
 * @typedef {{task: number, job: number|null, name: string}} Resume
 */

/**
 * The search, filter and page of the list, as the address keeps them.
 * @param {string} [search] The query string of the address.
 * @returns {AnnotQuery} The query (the defaults for what the address lacks or gets wrong).
 */
export function readAnnotQuery(search = window.location.search) {
  const params = new URLSearchParams(search);
  const progress = params.get('aprogress') || '';
  const page = Number(params.get('apage') || '1');
  return { q: params.get('aq') || '', progress: FILTERS.includes(progress) ? progress : '', page: Number.isInteger(page) && page > 1 ? page - 1 : 0 };
}

/**
 * The address with the query of the list in it (the defaults are left out; the rest of the address is kept).
 * @param {AnnotQuery} query The query.
 * @param {string} [href] The address now.
 * @returns {string} The new address.
 */
export function withAnnotQuery(query, href = window.location.href) {
  const url = new URL(href);
  const values = { aq: query.q.trim(), aprogress: query.progress, apage: query.page ? String(query.page + 1) : '' };
  for (const [key, value] of Object.entries(values)) {
    if (value) url.searchParams.set(key, value); else url.searchParams.delete(key);
  }
  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * The address of a page of the list (the tasks without their jobs, and without asking CVAT).
 * @param {number|string} projectId The project.
 * @param {AnnotQuery} query The query.
 * @returns {string} The address.
 */
export function pagePath(projectId, query) {
  const params = new URLSearchParams({ remote_state: 'false', jobs: 'false', offset: String(query.page * ANNOT_PAGE), limit: String(ANNOT_PAGE) });
  if (query.q.trim()) params.set('q', query.q.trim());
  if (query.progress) params.set('progress', query.progress);
  return `/projects/${projectId}/tasks?${params}`;
}

/**
 * Reads a page of the jobs of a task.
 * @param {number|string} projectId The project.
 * @param {number} taskId The task.
 * @param {number} offset Jobs skipped.
 * @returns {Promise<{jobs: any[], total: number}>} The page and how many jobs the task has.
 */
export async function readJobs(projectId, taskId, offset) {
  const params = new URLSearchParams({ offset: String(offset), limit: String(ANNOT_JOBS_PAGE), remote_state: 'false' });
  const page = await api('GET', `/projects/${projectId}/tasks/${taskId}/jobs?${params}`);
  return { jobs: page.jobs || [], total: Number(page.total) || 0 };
}

/**
 * The browser storage key of the place the annotator was last opened on, per project.
 * @param {number|string} projectId The project.
 * @returns {string} The key.
 */
const lastKey = (projectId) => `activelabel.annotate.last.${projectId}`;

/**
 * The task or job the annotator was last opened on from the lists.
 * @param {number|string} projectId The project.
 * @returns {Resume|null} Where it was, or null when nothing was opened yet (or what is kept makes no sense).
 */
export function readLast(projectId) {
  try {
    const last = JSON.parse(readItem(lastKey(projectId), 'null') || 'null');
    return last && Number.isInteger(last.task) && typeof last.name === 'string' ? { task: last.task, job: Number.isInteger(last.job) ? last.job : null, name: last.name } : null;
  } catch { return null; }
}

/**
 * Keeps the task or job the annotator is opened on.
 * @param {number|string} projectId The project.
 * @param {Resume} where The task, its job (null for the whole task) and the task's name.
 */
export function writeLast(projectId, where) {
  writeItem(lastKey(projectId), JSON.stringify(where));
}

/**
 * Where "Continue" leads: the task or job opened last, else the first job (or task) with images left to annotate.
 * @param {number|string} projectId The project.
 * @returns {Promise<(Resume & {again: boolean})|null>} The place (`again` is true for the one opened last); null when
 *   nothing is left to annotate.
 */
export async function continueTarget(projectId) {
  const last = readLast(projectId);
  if (last) {   // the task may be gone (deleted, or its job count changed): then the next one is offered
    const [found] = (await api('GET', `/projects/${projectId}/tasks?ids=${last.task}&remote_state=false&jobs=false`)).tasks || [];
    if (found) return { task: found.id, job: last.job !== null && last.job <= found.job_count ? last.job : null, name: found.name, again: true };
  }
  const params = new URLSearchParams({ remote_state: 'false', progress: 'missing', limit: '1' });
  const [task] = (await api('GET', `/projects/${projectId}/tasks?${params}`)).tasks || [];
  if (!task) return null;
  const job = (task.jobs || []).length > 1 ? (task.jobs || []).find((/** @type {any} */ j) => j.annotated < j.active) : null;
  return { task: task.id, job: job ? job.n : null, name: task.name, again: false };
}

/**
 * The search box and the filter over the list; made once, so typing keeps the focus while the list is drawn again.
 * @param {AnnotQuery} query The query (read for the first values).
 * @param {(change: Partial<AnnotQuery>) => void} onChange Called with what changed (typing waits a moment).
 * @param {string} [prefix] Put before the ids, so two lists can be on one page.
 * @returns {HTMLElement} The bar.
 */
export function annotToolbar(query, onChange, prefix = '') {
  const search = el('input', { type: 'search', id: `${prefix}annot-search`, value: query.q, autocomplete: 'off', placeholder: t('tasks.search'), 'aria-label': t('tasks.search') });
  onTyping(search, (q) => onChange({ q }));
  const names = { '': 'tasks.progress_all', missing: 'annot_tab.filter_missing', done: 'tasks.progress_done' };
  const progress = el('select', { id: `${prefix}annot-progress`, 'aria-label': t('tasks.progress_filter'), onchange: (/** @type {Event} */ e) => onChange({ progress: /** @type {HTMLSelectElement} */ (e.target).value }) },
    ...FILTERS.map((value) => el('option', { value, selected: value === query.progress }, t(names[/** @type {'' | 'missing' | 'done'} */ (value)]))));
  return el('div', { class: 'tasks-toolbar', role: 'search' }, search, progress);
}
