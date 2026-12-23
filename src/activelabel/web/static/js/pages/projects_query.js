// @ts-check
/* What the Projects page asks of the server (#1956): the page, the search, the type and the order, kept in the address
 * (?q=&type=&page=) so that Back, F5 and a link bring the same list; the sorted column of the table and the order of
 * the blocks are one choice here. */

import { readItem, writeItem } from '../shell/storage.js';

/** Where the order (for the session) and the view (for the browser) of the list are kept. */
export const SORT_KEY = 'al-projects-sort';
export const DIR_KEY = 'al-projects-dir';
export const VIEW_KEY = 'al-projects-view';

/** Projects in one page (the server sends at most 200). */
export const PAGE_SIZE = 50;

/** The orders the server knows; the first is the default. `name` goes A-Z, the others largest or latest first. */
export const SORTS = ['updated', 'name', 'images', 'created', 'annotated'];

/**
 * @typedef {object} Choice What is asked of the list.
 * @property {string} query The search text.
 * @property {string} task The type of task ('' for every type).
 * @property {number} page The page, from 0.
 * @property {string} sort One of SORTS.
 * @property {boolean} desc Largest, latest or last in the alphabet first.
 */

/**
 * The direction an order has when first chosen.
 * @param {string} sort One of SORTS.
 * @returns {boolean} True for every order but the name.
 */
export const defaultDesc = (sort) => sort !== 'name';

/**
 * The search, the type and the page written in the address.
 * @param {string} search The query string of the page (`location.search`).
 * @returns {{query: string, task: string, page: number}} The choice; the first page when none (or a wrong one) is given.
 */
export function readAddress(search) {
  const params = new URLSearchParams(search);
  const page = Number.parseInt(params.get('page') || '1', 10);
  return { query: params.get('q') || '', task: params.get('type') || '', page: Number.isInteger(page) && page > 0 ? page - 1 : 0 };
}

/**
 * The query string that brings the page back; empty when nothing is chosen. The other parts of the address stay.
 * @param {string} current The query string now (`location.search`): what is not ours (a `lang`) is kept.
 * @param {Choice} choice What is chosen.
 * @returns {string} For example "?q=gatos&type=detection&page=2".
 */
export function writeAddress(current, choice) {
  const params = new URLSearchParams(current);
  for (const [key, value] of [['q', choice.query.trim()], ['type', choice.task], ['page', choice.page > 0 ? String(choice.page + 1) : '']]) {
    if (value) params.set(key, value); else params.delete(key);
  }
  const text = params.toString();
  return text ? `?${text}` : '';
}

/**
 * The query string of GET /projects for the choice.
 * @param {Choice} choice What is chosen.
 * @returns {string} For example "limit=50&offset=50&q=gatos&task=detection&sort=name&desc=false".
 */
export function listQuery(choice) {
  const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(choice.page * PAGE_SIZE), sort: choice.sort, desc: String(choice.desc) });
  if (choice.query.trim()) params.set('q', choice.query.trim());
  if (choice.task) params.set('task', choice.task);
  return params.toString();
}

/**
 * Whether the list is narrowed by a search or a type.
 * @param {Choice} choice What is chosen.
 * @returns {boolean} True when it is.
 */
export const filtering = (choice) => !!choice.query.trim() || !!choice.task;

/**
 * The sort the table marks (its head buttons) for the order asked.
 * @param {Choice} choice What is chosen.
 * @returns {{key: string, dir: 'ascending'|'descending'}} The column and its direction.
 */
export const tableSort = (choice) => ({ key: choice.sort, dir: choice.desc ? 'descending' : 'ascending' });

/**
 * The page that holds the last project, for a page that went past the end (projects deleted, a narrower search).
 * @param {number} total The projects that pass the search.
 * @returns {number} The last page, from 0.
 */
export const lastPage = (total) => Math.max(0, Math.ceil(total / PAGE_SIZE) - 1);

/**
 * A choice kept in `store` (the session by default), or the first of `allowed` when none (or an unknown one) is kept.
 * @param {string} key Where it is kept.
 * @param {string[]} allowed What it may be; the first is the default.
 * @param {import('../shell/storage.js').Store} [store] Where to read it.
 * @returns {string} The choice.
 */
export function remembered(key, allowed, store = 'session') {
  const value = readItem(key, null, store);
  return allowed.includes(value) ? value : allowed[0];
}

/**
 * Keeps a choice in `store` (the session by default); without storage it lasts as long as the page.
 * @param {string} key Where to keep it.
 * @param {string} value What to keep.
 * @param {import('../shell/storage.js').Store} [store] Where to write it.
 */
export function remember(key, value, store = 'session') {
  writeItem(key, value, store);
}

/**
 * The order of the list: the one kept for the session, else the latest updated first.
 * @returns {{sort: string, desc: boolean}} The order and its direction.
 */
export function rememberedOrder() {
  const sort = remembered(SORT_KEY, SORTS);
  const dir = remembered(DIR_KEY, ['default', 'desc', 'asc']);
  return { sort, desc: dir === 'default' ? defaultDesc(sort) : dir === 'desc' };
}
