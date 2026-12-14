// @ts-check
/* The queue of the full-screen annotator (#1419), as plain functions: which images the address asks for (a task, one
 * of its jobs, or every active image of the project), how many of them have labels (the progress is worked out from
 * the labels each time, never stored), the rows the queue filter keeps and where "next" and "previous" go. */

/** The queue filters, in the order of the menu. */
export const FILTERS = ['all', 'todo', 'done'];
/** The images asked per call of the image list (its largest page). */
export const PAGE = 500;

/**
 * A queue image as the image list gives it.
 * @typedef {{id: string, name: string, width?: number, height?: number, labels?: number, classes?: string[]}} QueueItem
 */

/**
 * A whole positive number of the address, or null.
 * @param {string|null} text The value.
 * @returns {number|null} The number.
 */
function positive(text) {
  return text && /^\d+$/.test(text) && Number(text) > 0 ? Number(text) : null;
}

/**
 * The queue the address asks for.
 * @param {string} search The query of the address (`?task=2&job=3&image=ab12`).
 * @returns {{task: number|null, job: number|null, image: string|null}} The task and job (a job without its task is
 *   left out, as the server refuses it) and the image to open first.
 */
export function queueScope(search) {
  const q = new URLSearchParams(search);
  const task = positive(q.get('task'));
  return { task, job: task === null ? null : positive(q.get('job')), image: q.get('image') || null };
}

/**
 * The address of one page of the queue in the image list.
 * @param {number|string} projectId The project.
 * @param {{task: number|null, job: number|null}} scope The queue.
 * @param {number} offset The images to skip.
 * @returns {string} The API path (active images only, in task order).
 */
export function listPath(projectId, scope, offset) {
  const q = new URLSearchParams({ status: 'active', limit: String(PAGE), offset: String(offset) });
  if (scope.task !== null) q.set('task', String(scope.task));
  if (scope.job !== null) q.set('job', String(scope.job));
  return `/projects/${projectId}/images?${q}`;
}

/**
 * Whether an image has a label.
 * @param {QueueItem} item The image.
 * @returns {boolean} True when it has a class or any label.
 */
export const isLabelled = (item) => Boolean((item.classes && item.classes.length) || item.labels);

/**
 * The progress of the queue, from the labels of its images.
 * @param {QueueItem[]} items The queue.
 * @returns {{done: number, total: number}} Images with a label, and images.
 */
export function progressOf(items) {
  return { done: items.filter(isLabelled).length, total: items.length };
}

/**
 * The places of the queue the filter keeps.
 * @param {QueueItem[]} items The queue.
 * @param {string} filter `all`, `todo` (without labels) or `done` (with labels).
 * @returns {number[]} The places, in queue order.
 */
export function visibleRows(items, filter) {
  const keep = filter === 'todo' ? (/** @type {QueueItem} */ i) => !isLabelled(i) : filter === 'done' ? isLabelled : () => true;
  return items.flatMap((item, at) => (keep(item) ? [at] : []));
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
 * The class an image shows: the first label's (a classification image has one).
 * @param {{label: string}[]} labels The labels of the image.
 * @returns {string|null} The class, or null without labels.
 */
export const classOf = (labels) => (labels.length ? labels[0].label : null);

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
