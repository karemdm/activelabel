// @ts-check
/* The filters of the Activity page (#1590): the chip (which jobs) and the project, kept in the address as
 * /activity?status=running&project=3, and the query that reads the finished events for a chip. The old addresses
 * /activity#running and /activity#history (the tabs of before) open the chips that replaced them. */

/** The chips, in order; the first is the default. */
export const STATUSES = ['all', 'running', 'done', 'failed', 'versions'];

/** Events read per page. */
export const PAGE = 50;

/** What the server filters the history by for each chip (`failed` is "failed or canceled"). */
const HISTORY_FILTER = { done: 'status=done', failed: 'status=stopped', versions: 'type=version' };

/** The chip an old hash maps to. */
const LEGACY_HASH = { '#running': 'running', '#history': 'all' };

/**
 * The filters in an address.
 * @param {string} search The query string (`?status=done&project=3`).
 * @param {string} [hash] The hash; an old tab name (`#running`, `#history`) stands for its chip when the query has none.
 * @returns {{status: string, project: string}} The chip (an unknown one is `all`) and the project id ('' for all).
 */
export function readFilters(search, hash = '') {
  const query = new URLSearchParams(search);
  const named = query.get('status') || '';
  const status = STATUSES.includes(named) ? named : (!query.has('status') && LEGACY_HASH[hash]) || 'all';
  const project = query.get('project') || '';
  return { status, project: /^\d+$/.test(project) ? project : '' };
}

/**
 * The address of some filters (what is the default is left out).
 * @param {{status: string, project: string}} filters The chip and the project.
 * @returns {string} For example `/activity?status=running&project=3`.
 */
export function filtersHref(filters) {
  const query = new URLSearchParams();
  if (filters.status !== 'all') query.set('status', filters.status);
  if (filters.project) query.set('project', filters.project);
  const text = query.toString();
  return text ? `/activity?${text}` : '/activity';
}

/**
 * The query that reads a page of finished events.
 * @param {{status: string, project: string}} filters The chip and the project.
 * @param {number} offset The events to skip.
 * @returns {string} The path with its query string.
 */
export function historyPath(filters, offset) {
  const query = new URLSearchParams({ limit: String(PAGE), offset: String(offset), hide_internal: 'true' });   // not the jobs the app starts by itself (#4067)
  const extra = HISTORY_FILTER[/** @type {keyof typeof HISTORY_FILTER} */ (filters.status)];
  if (extra) new URLSearchParams(extra).forEach((value, key) => query.set(key, value));
  if (filters.project) query.set('project', filters.project);
  return `/activity/history?${query}`;
}
