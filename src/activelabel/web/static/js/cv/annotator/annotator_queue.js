// @ts-check
/* The queue of the full-screen annotator (#1419), as plain functions: which images the address asks for (a task, one
 * of its jobs, a round of active learning, or every active image of the project), how many of them have a confirmed label (a model's guess waits
 * for review and does not count; the progress is worked out from the labels each time, never stored), the rows the queue filter keeps and where "next" and "previous" go. */
import { isPrediction } from '../common/labels.js';

/** The queue filters: every image, not annotated, annotated, annotated with no objects, annotated with objects (complete,
 *  #4076), with a problem found by the curation checks, and annotated with labels nobody checked yet (#4077). */
export const FILTERS = ['all', 'todo', 'done', 'empty', 'complete', 'issues', 'check', 'geometry'];
/** The project types the annotator labels: a class per image, boxes, polygons, or poses. */
export const ANNOTATOR_TYPES = ['classification', 'detection', 'segmentation', 'keypoints'];
/** The images asked per call of the image list (its largest page). */
export const PAGE = 500;
/** The most images a queue of chosen images holds (they travel in the address). */
export const MAX_IDS = 200;
/** The images asked first, so the screen opens at once; the rest of the queue is read after it (#2104). */
export const FIRST_PAGE = 100;

/**
 * A queue image as the image list gives it.
 * @typedef {{id: string, name: string, width?: number, height?: number, labels?: number, suggestions?: number, reviewed?: boolean, in_progress?: boolean, classes?: string[], issues?: string[]}} QueueItem
 */

/**
 * A whole positive number of the address, or null.
 * @param {string|null} text The value.
 * @returns {number|null} The number.
 */
function positive(text) {
  return text && /^\d+$/.test(text) && Number(text) > 0 ? Number(text) : null;
}

/** The screens of the project page the annotator may be opened from, and so "Back" may return to (`#<step>/<tab>`,
 *  or a bare step that opens its last tab): the Summary (#3400) and Curation (#3425, one screen since #3973) too. */
export const BACK_PLACES = ['images/gallery', 'images/tasks', 'annotations/summary', 'annotations/preannotate', 'annotations/rounds',
  'curation'];

/** The parameters of the project page that "Back" must not bring back: they open an image or an editor once. */
const ONE_SHOT = ['image', 'edit'];

/**
 * The screen of the project page an address shows, as "Back" names it.
 * @param {string} hash The hash of the project page (`#images`, `#images/tasks`).
 * @returns {string} One of `BACK_PLACES`, or '' for another screen.
 */
export function placeOf(hash) {
  const place = hash.replace(/^#/, '');
  if (place === 'images') return 'images/gallery';
  return backPlace(place);
}

/**
 * The place "Back" returns to for a `from` value: an old tab of Explore or Curation is the one Curation screen (#3973),
 * and the old tab of the tasks and jobs (`annotations/annotate`) is the Summary that holds them now (#4075).
 * @param {string} from The screen named by the address (`curation`, `explore/map`, `images/tasks`).
 * @returns {string} One of `BACK_PLACES`, or '' for another screen.
 */
export function backPlace(from) {
  if (/^(explore|curation)(\/|$)/.test(from)) return 'curation';
  if (from === 'annotations/annotate') return 'annotations/summary';
  return BACK_PLACES.includes(from) ? from : '';
}

/**
 * The query of the project page kept for "Back" (the filters, order and page of the gallery), without what opens
 * an image once.
 * @param {string} search The query of the project page, or the value of `back`.
 * @returns {string} The query, with its `?`, or ''.
 */
export function backQuery(search) {
  const q = new URLSearchParams(search);
  for (const name of ONE_SHOT) q.delete(name);
  const text = q.toString();
  return text ? `?${text}` : '';
}

/**
 * Where "Back" goes: the screen the annotator was opened from, with the filters it had (`back`), else the Gallery.
 * @param {number|string} projectId The project.
 * @param {string} search The query of the address (`?task=2&from=images/tasks`, `?ids=a&from=images/gallery&back=class%3Dcat`).
 * @returns {string} For example `/projects/3#images/tasks` or `/projects/3?class=cat#images/gallery`.
 */
export function backPath(projectId, search) {
  const q = new URLSearchParams(search);
  const from = backPlace(q.get('from') || '');
  if (!from) return `/projects/${projectId}#images`;
  return `/projects/${projectId}${backQuery(q.get('back') || '')}#${from}`;
}

/**
 * The queue the address asks for.
 * @param {string} search The query of the address (`?task=2&job=3&image=ab12`).
 * @returns {{task: number|null, job: number|null, round: number|null, ids: string[], image: string|null}} The images chosen
 *   (they win over all), else the round (it wins over a task), or the task and job (a job without its task is left out, as
 *   the server refuses it), and the image to open first.
 */
export function queueScope(search) {
  const q = new URLSearchParams(search);
  const ids = (q.get('ids') || '').split(',').filter((id) => /^[\w-]+$/.test(id)).slice(0, MAX_IDS);
  const round = ids.length ? null : positive(q.get('round'));
  const task = round === null && !ids.length ? positive(q.get('task')) : null;
  return { task, job: task === null ? null : positive(q.get('job')), round, ids, image: q.get('image') || null };
}

/**
 * The address of one page of the queue in the image list.
 * @param {number|string} projectId The project.
 * @param {{task: number|null, job: number|null, round?: number|null, ids?: string[]}} scope The queue.
 * @param {number} offset The images to skip.
 * @param {number} [limit] The images of the page (the largest page by default).
 * @returns {string} The API path (active images only, in task or round order).
 */
export function listPath(projectId, scope, offset, limit = PAGE) {
  const q = new URLSearchParams({ status: 'active', limit: String(limit), offset: String(offset) });
  if (scope.task !== null) q.set('task', String(scope.task));
  if (scope.job !== null) q.set('job', String(scope.job));
  if (scope.round != null) q.set('round', String(scope.round));
  if (scope.ids && scope.ids.length) q.set('ids', scope.ids.join(','));
  return `/projects/${projectId}/images?${q}`;
}

/**
 * The address that counts the images of a queue by state and by class (the facets of the image list), without
 * reading its images: the review reads its counts there, as its own list holds only the images that wait.
 * @param {number|string} projectId The project.
 * @param {{task: number|null, job: number|null, round?: number|null, ids?: string[]}} scope The queue.
 * @returns {string} The API path (one image asked, with `facets`).
 */
export const facetsPath = (projectId, scope) => `${listPath(projectId, scope, 0, 1)}&facets=true`;

/**
 * Whether an image is annotated: it has a confirmed label, or it was reviewed and has no objects (#2720), and
 * nothing is left to review. The image list gives `classes` from the ground truth only, and an image with a
 * pre-annotation still waiting is not annotated, even when some of its labels were accepted (#1806); an image whose
 * shapes are still in progress is not annotated until it is finished (#3563), as Continuous Learning lists it "to label".
 * @param {QueueItem} item The image.
 * @returns {boolean} True when it has a confirmed class or is confirmed empty, no suggestion and is not in progress.
 */
export const isLabelled = (item) => Boolean((item.reviewed || (item.classes && item.classes.length)) && !item.suggestions && !item.in_progress);

/**
 * Whether an image is not annotated at all: no confirmed label, not reviewed as empty and no suggestion waiting
 * (#2921). An image with a suggestion waits for review and is counted in "Review", never here.
 * @param {QueueItem} item The image.
 * @returns {boolean} True when nothing was annotated or suggested.
 */
export const isUnannotated = (item) => !isLabelled(item) && !item.suggestions;

/**
 * Whether an image is annotated with no objects: marked complete with nothing on it (#2720).
 * @param {QueueItem} item The image.
 * @returns {boolean} True when it is annotated and has no confirmed class.
 */
export const isEmptyDone = (item) => isLabelled(item) && !(item.classes && item.classes.length);

/**
 * Whether an image is complete with objects: annotated, with a confirmed class (#4076, "Complete" under Annotated).
 * @param {QueueItem} item The image.
 * @returns {boolean} True when it is annotated and has a confirmed class.
 */
export const isCompleteDone = (item) => isLabelled(item) && Boolean(item.classes && item.classes.length);

/**
 * Whether the curation checks flagged an image (blurry, dark, a duplicate…).
 * @param {QueueItem} item The image.
 * @returns {boolean} True with at least one problem.
 */
export const hasIssues = (item) => Boolean(item.issues && item.issues.length);

/**
 * Whether an image waits for Check labels (#4077): annotated and its labels not checked since they last changed.
 * @param {QueueItem & {checked_at?: string|null}} item The image.
 * @returns {boolean} True when the walk of Check labels keeps it.
 */
export const waitsCheck = (item) => isLabelled(item) && !item.checked_at;

/**
 * Whether the geometry checks flag a label of the person on an image (#4079): the server counts them over the whole
 * queue with the limits of the project, and a save counts them again.
 * @param {QueueItem & {geometry?: number}} item The image.
 * @returns {boolean} True with at least one geometry issue.
 */
export const hasGeometry = (item) => (item.geometry ?? 0) > 0;

/** What each filter keeps. @type {Record<string, (item: QueueItem) => boolean>} */
const KEEP = { todo: isUnannotated, done: isLabelled, empty: isEmptyDone, complete: isCompleteDone, issues: hasIssues, check: waitsCheck, geometry: hasGeometry };

/**
 * How many images of the queue each filter keeps, for the counts of the status chips.
 * @param {QueueItem[]} items The queue (the images read so far).
 * @returns {{done: number, empty: number, issues: number, suggested: number, geometry: number}} Annotated, annotated with
 *   no objects, with a problem, waiting for review (with a suggestion), and with a geometry issue (#4079).
 */
export function queueCounts(items) {
  return { suggested: items.filter((item) => !isLabelled(item) && item.suggestions).length, done: items.filter(isLabelled).length, empty: items.filter(isEmptyDone).length, issues: items.filter(hasIssues).length, geometry: items.filter(hasGeometry).length };
}

/**
 * The progress of the queue, from the confirmed labels of its images.
 * @param {QueueItem[]} items The queue.
 * @returns {{done: number, total: number}} Images with a confirmed label, and images.
 */
export function progressOf(items) {
  return { done: items.filter(isLabelled).length, total: items.length };
}

/**
 * The places of the queue the filter keeps.
 * @param {QueueItem[]} items The queue.
 * @param {string} filter `all`, `todo` (no labels and no suggestions), `done` (with labels), `empty` (annotated with no objects),
 *   `complete` (annotated with objects) or `issues` (flagged by the curation checks).
 * @returns {number[]} The places, in queue order.
 */
export function visibleRows(items, filter) {
  const keep = KEEP[filter] ?? (() => true);
  return items.flatMap((item, at) => (keep(item) ? [at] : []));
}

/**
 * Whether an image is kept by a chip and by the class filter of the queue (#4092, as Continuous Learning: the classes
 * combine with the chip instead of replacing it).
 * @param {QueueItem} item The image.
 * @param {string} filter The chip pressed (`all` keeps every image).
 * @param {string|null} [cls] The class of the filter of the queue, or null for every class.
 * @returns {boolean} True when the image is in the list.
 */
export function keeps(item, filter, cls = null) {
  return (KEEP[filter] ?? (() => true))(item) && (cls === null || Boolean(item.classes && item.classes.includes(cls)));
}

/**
 * The rows a status chip keeps, frozen when the chip was pressed (#3440, as Continuous Learning): an image annotated
 * under "Not annotated" stays in them with its new mark, so the position does not shrink and ← goes back to it. Only
 * the images read after the slice was made (the later pages of the queue) are added, by the rule of the chip.
 * @param {{rows: number[], seen: number}} slice The rows kept so far and how many images of the queue they looked at
 *   (`{rows: [], seen: 0}` for a new slice: a chip pressed, a class chosen, the page opened, another queue).
 * @param {QueueItem[]} items The queue (the images read so far).
 * @param {string} filter The chip pressed (`all` keeps every image).
 * @param {string|null} [cls] The class of the filter of the queue (#4092), or null for every class.
 * @returns {{rows: number[], seen: number}} The slice, the same object when no new image was read.
 */
export function grownSlice(slice, items, filter, cls = null) {
  if (slice.seen >= items.length) return slice;
  const rows = [...slice.rows];
  for (let at = slice.seen; at < items.length; at += 1) if (keeps(items[at], filter, cls)) rows.push(at);
  return { rows, seen: items.length };
}

/**
 * The place a move goes to inside the rows a status chip keeps (#3089): the image now may be outside them (the
 * chip was pressed on another image), so "next" is the first row after it and "previous" the
 * last row before it. Inside them a step goes to the row beside it, also when the rows are in another order than the
 * queue ("Most useful first", #4075).
 * @param {number[]} rows The places kept, in queue order (`visibleRows`) or in the order chosen.
 * @param {number} at The place now.
 * @param {'first'|'prev'|'next'|'last'} where The move.
 * @returns {number} The place, or -1 when there is none or it is the one now.
 */
export function rowFor(rows, at, where) {
  const i = rows.indexOf(at);
  const next = i >= 0 ? rows[i + 1] : rows.find((r) => r > at);
  const prev = i >= 0 ? rows[i - 1] : rows.findLast((r) => r < at);
  const to = { first: rows[0], last: rows[rows.length - 1], next, prev }[where];
  return to === undefined || to === at ? -1 : to;
}

/**
 * The place one step away, kept inside the queue.
 * @param {number} at The place now.
 * @param {number} delta +1 for next, -1 for previous.
 * @param {number} total The images in the queue.
 * @returns {number} The new place (the same one at an end).
 */
export function stepTo(at, delta, total) {
  if (total <= 0) return 0;
  return Math.min(total - 1, Math.max(0, at + delta));
}

/**
 * The place a move goes to, when it goes anywhere.
 * @param {'first'|'prev'|'next'|'last'|number} where A step, an end of the queue or a place.
 * @param {number} at The place now.
 * @param {number} count The images read so far.
 * @returns {number} The place, or -1 when it is the one now or outside the queue.
 */
export function placeFor(where, at, count) {
  const to = typeof where === 'number' ? where : { first: 0, prev: at - 1, next: at + 1, last: count - 1 }[where];
  return to !== at && to >= 0 && to < count ? to : -1;
}

/**
 * The images per class in the queue, for the counts of the class list.
 * @param {QueueItem[]} items The queue.
 * @returns {Record<string, number>} Class name to images.
 */
export function classCounts(items) {
  /** @type {Record<string, number>} */
  const out = {};
  for (const item of items) for (const name of item.classes || []) out[name] = (out[name] || 0) + 1;
  return out;
}

/**
 * The labels of a classification image after a class is chosen: the image keeps only that class (as the bulk
 * "replace" does on the server), a person's label with no model or score.
 * @param {string} name The class.
 * @returns {{label: string}[]} The new labels.
 */
export const classLabels = (name) => [{ label: name }];

/**
 * The class an image shows: the first confirmed label's (a classification image has one).
 * @param {{label: string, score?: number|null, model?: string|null}[]} labels The labels of the image.
 * @returns {string|null} The class, or null without a confirmed label.
 */
export const classOf = (labels) => labels.find((lb) => !isPrediction(lb))?.label ?? null;

/**
 * The sorted class names of the confirmed labels of an image, as the image list gives them.
 * @param {{label: string, score?: number|null, model?: string|null}[]} labels The labels of the image.
 * @returns {string[]} The class names.
 */
export const confirmedClasses = (labels) => [...new Set(labels.filter((lb) => !isPrediction(lb)).map((lb) => lb.label))].sort();

/**
 * The address with another queue in it: the task, job, round and chosen images are replaced and the image is dropped.
 * @param {string} href The address now.
 * @param {{task: number|null, job: number|null, round?: number|null, ids?: string[]}} scope The queue.
 * @returns {string} The address of the same screen on that queue.
 */
export function withScope(href, scope) {
  const url = new URL(href);
  url.searchParams.delete('image');
  for (const name of ['task', 'job', 'round']) {
    const value = scope[/** @type {'task'|'job'|'round'} */ (name)];
    if (value == null) url.searchParams.delete(name);
    else url.searchParams.set(name, String(value));
  }
  if (scope.ids && scope.ids.length) url.searchParams.set('ids', scope.ids.join(','));
  else url.searchParams.delete('ids');
  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * The address without a filter or a mode the annotator does not know, so a typed or stale link is cleaned (#3173).
 * @param {string} href The address now.
 * @returns {string} The address, path, query and hash, with only valid `filter` and `mode` values.
 */
export function validAddress(href) {
  const url = new URL(href);
  const filter = url.searchParams.get('filter');
  if (filter !== null && !FILTERS.includes(filter)) url.searchParams.delete('filter');
  const mode = url.searchParams.get('mode');
  if (mode !== null && mode !== 'review') url.searchParams.delete('mode');
  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * The address with the image now in it, so a reload opens the same image.
 * @param {string} href The address now.
 * @param {string} imageId The image shown.
 * @returns {string} The address with `image=<id>`.
 */
export function withImage(href, imageId) {
  const url = new URL(href);
  url.searchParams.set('image', imageId);
  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * The address of the annotator (or of its review mode) on a queue.
 * @param {number|string} projectId The project.
 * @param {{task?: number|null, job?: number|null, round?: number|null, ids?: string[], image?: string|null}} [scope] The queue
 *   (every image when empty; a job needs its task; a round or a list of chosen images stands alone) and the image to open first.
 * @param {boolean} [review] True for the review of pre-annotations.
 * @param {string} [from] The screen it is opened from (one of `BACK_PLACES`), where "Back" returns to.
 * @param {string} [back] The query of that screen (its filters), kept for "Back".
 * @returns {string} For example `/projects/3/annotate?task=2&job=1`.
 */
export function annotatorPath(projectId, scope = {}, review = false, from = '', back = '') {
  const q = new URLSearchParams();
  if (scope.ids && scope.ids.length) q.set('ids', scope.ids.slice(0, MAX_IDS).join(','));
  else if (scope.round) q.set('round', String(scope.round));
  else if (scope.task) {
    q.set('task', String(scope.task));
    if (scope.job) q.set('job', String(scope.job));
  }
  if (scope.image) q.set('image', scope.image);
  if (review) q.set('mode', 'review');
  const place = backPlace(from);
  if (place) q.set('from', place);
  const kept = place ? backQuery(back).slice(1) : '';
  if (kept) q.set('back', kept);
  const query = q.toString();
  return `/projects/${projectId}/annotate${query ? `?${query}` : ''}`;
}
