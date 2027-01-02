// @ts-check
/* The state of the gallery in the address (#1870): the side filters, the order and the page, so a reload (F5), Back and
 * Forward, or a link reopen the gallery as it was. Each value is one parameter of the query string (a group with several
 * values repeats its key); the task and job have theirs in task_filter.js, and what is not ours (`lang`, `image`...) is
 * kept as it is. A value that is not one the gallery knows is ignored. */
import { SIZES, OBJECT_KEYS, noFilters } from './gallery_filters.js';
import { ALL } from '../map/cluster_scope.js';

/** The parameters of the gallery, in the order they are written. */
const KEYS = ['annotated', 'issue', 'flagged', 'class', 'tag', 'size', 'objects', 'scope', 'name', 'split', 'sort', 'page'];

/** The status values and the orders the server knows. */
const STATUSES = ['yes', 'progress', 'no', 'pre'];
const SORTS = ['added', 'added_desc', 'name', 'objects'];

/** A scope: every image, the ones without a cluster, a cluster of the map or a group drawn on it. */
const SCOPE = /^(none|cluster:\d+|group:.+)$/;

/**
 * What the gallery keeps in the address.
 * @typedef {{filters: ReturnType<typeof noFilters>, sort: string, page: number, split?: {n: number, part: string|null, fold: number|null}|null}} GalleryAddress
 *   `page` counts from 0, as the grid does; `split` is the part of a dataset version the gallery shows (#4394).
 */

/** A part of a dataset version as text: `3:train`, `3:val`, `3:test`, `3:fold1` (the folds count from 1) or `3:none` (the
 *  images outside the version, #4600). */
const SPLIT = /^(\d+):(train|val|test|none|fold(\d+))$/;

/**
 * A part of a dataset version as the address and the saved filters keep it.
 * @param {{n: number, part?: string|null, fold?: number|null}|null|undefined} part The part, or none.
 * @returns {string|null} `3:train`, `3:fold1`..., or null without a part.
 */
export function splitKey(part) {
  if (!part) return null;
  return `${part.n}:${part.fold != null ? `fold${part.fold + 1}` : part.part}`;
}

/**
 * The part of a dataset version a text names.
 * @param {string|null|undefined} text What `splitKey` wrote.
 * @returns {{n: number, part: string|null, fold: number|null}|null} The part, or null when the text is not one.
 */
export function splitOf(text) {
  const found = SPLIT.exec(String(text || ''));
  if (!found) return null;
  if (found[3] !== undefined) return Number(found[3]) > 0 ? { n: Number(found[1]), part: null, fold: Number(found[3]) - 1 } : null;
  return { n: Number(found[1]), part: found[2], fold: null };
}

/**
 * The query string with the gallery's parameters set from its state (and the old ones taken out).
 * @param {string} search The query string now (`location.search`).
 * @param {GalleryAddress} state The filters, the order and the page (counted from 0) of the gallery.
 * @returns {string} The query string: empty, or starting with `?`.
 */
export function withGallery(search, state) {
  const params = new URLSearchParams(search);
  KEYS.forEach((key) => params.delete(key));
  const f = state.filters;
  f.annotated.forEach((v) => params.append('annotated', v));
  if (f.issue) params.set('issue', '1');
  if (f.flagged) params.set('flagged', '1');
  f.classes.forEach((v) => params.append('class', v));
  f.tags.forEach((v) => params.append('tag', v));
  f.size.forEach((v) => params.append('size', v));
  if (f.objects != null) params.set('objects', f.objects);
  if (f.scope && f.scope !== ALL) params.set('scope', f.scope);
  if (f.name) params.set('name', f.name);
  const split = splitKey(state.split);
  if (split) params.set('split', split);
  if (state.sort) params.set('sort', state.sort);
  if (state.page > 0) params.set('page', String(state.page + 1));
  const text = params.toString();
  return text ? `?${text}` : '';
}

/** What only the gallery reads from the address besides its filters: the task and job, the list of images of a link or a
 *  search, its text and how many of it the address left out (task_filter.js), the saved filter (saved_filters.js) and
 *  the image open in the window. */
const GALLERY_ONLY = ['task', 'job', 'ids', 'text', 'more', 'view', 'image'];

/**
 * The query string without what only the gallery reads, for a step opened from it: View excluded opens Curation
 * without the page, the filters or the saved filter of the gallery (#4597).
 * @param {string} search The query string now (`location.search`).
 * @returns {string} The query string: empty, or starting with `?`.
 */
export function withoutGallery(search) {
  const params = new URLSearchParams(search);
  [...KEYS, ...GALLERY_ONLY].forEach((key) => params.delete(key));
  const text = params.toString();
  return text ? `?${text}` : '';
}

/**
 * The state of the gallery an address asks for.
 * @param {string} search The query string (`location.search`).
 * @returns {GalleryAddress} The filters, the order and the page; what the address does not say is the default.
 */
export function galleryFromSearch(search) {
  const params = new URLSearchParams(search);
  const some = (key, allowed) => [...new Set(params.getAll(key))].filter((v) => allowed.includes(v));
  const objects = params.get('objects');
  const scope = params.get('scope') || '';
  const sort = params.get('sort') || '';
  const page = Number(params.get('page'));
  return {
    filters: {
      ...noFilters(),
      annotated: some('annotated', STATUSES),
      issue: params.has('issue'),
      flagged: params.has('flagged'),
      classes: [...new Set(params.getAll('class'))].filter(Boolean),
      tags: [...new Set(params.getAll('tag'))].filter(Boolean),
      size: some('size', SIZES),
      objects: objects != null && OBJECT_KEYS.includes(objects) ? objects : null,
      scope: SCOPE.test(scope) ? scope : ALL,
      name: (params.get('name') || '').trim(),
    },
    split: splitOf(params.get('split')),
    sort: SORTS.includes(sort) ? sort : '',
    page: Number.isInteger(page) && page > 1 ? page - 1 : 0,
  };
}

/**
 * Writes the state of the gallery into the address (the history entry is replaced: filtering does not pile up pages
 * to go Back through, and Back from the next page still returns here as left).
 * @param {GalleryAddress} state The filters, the order and the page of the gallery.
 */
export function galleryToUrl(state) {
  const search = withGallery(window.location.search, state);
  if (search === window.location.search) return;
  window.history.replaceState(window.history.state, '', `${window.location.pathname}${search}${window.location.hash}`);
}
