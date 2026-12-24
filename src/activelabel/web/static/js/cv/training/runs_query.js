// @ts-check
/* The query of the list of runs (#1775): its filter, order and page as URL parameters. Without imports, so the page
 * can count the runs at its start without loading the Training step (#2463). */

/** Runs in one page of the table. */
export const PAGE_SIZE = 50;

/** The order of the table until the person sorts it: the newest run first. */
export const DEFAULT_SORT = Object.freeze({ key: 'number', dir: /** @type {'descending'} */ ('descending') });

/**
 * The query string of a page of runs.
 *
 * @param {{text?: string, tags?: Iterable<string>, status?: string}} filter The words, tags and status asked for.
 * @param {{key: string, dir: 'ascending'|'descending'}} sort The sorted column.
 * @param {number} page The page (0-based).
 * @returns {string} The query, without the "?".
 */
export function listQuery(filter, sort, page) {
  const params = filterParams(filter, sort);
  params.set('limit', String(PAGE_SIZE));
  params.set('offset', String(page * PAGE_SIZE));
  return params.toString();
}

/**
 * The filter and the order of the table as query parameters (the list and its CSV take the same).
 *
 * @param {{text?: string, tags?: Iterable<string>, status?: string}} filter The words, tags and status asked for.
 * @param {{key: string, dir: 'ascending'|'descending'}} sort The sorted column.
 * @returns {URLSearchParams} The parameters.
 */
export function filterParams(filter, sort) {
  const params = new URLSearchParams({ sort: sort.key, desc: String(sort.dir === 'descending') });
  const text = String(filter.text || '').trim();
  if (text) params.set('q', text);
  if (filter.status) params.set('status', filter.status);
  for (const tag of filter.tags || []) params.append('tag', tag);
  return params;
}
