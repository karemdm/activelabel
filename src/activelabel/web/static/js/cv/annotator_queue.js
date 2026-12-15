// @ts-check
/* The queue of the full-screen annotator (#1419), as plain functions: which images the address asks for (a task, one
 * of its jobs, a round of active learning, or every active image of the project), how many of them have a confirmed label (a model's guess waits
 * for review and does not count; the progress is worked out from the labels each time, never stored), the rows the queue filter keeps and where "next" and "previous" go. */

/** The queue filters, in the order of the menu. */
export const FILTERS = ['all', 'todo', 'done'];
/** The project types the annotator labels: a class per image, boxes, polygons, or poses. */
export const ANNOTATOR_TYPES = ['classification', 'detection', 'segmentation', 'keypoints'];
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
 * @returns {{task: number|null, job: number|null, round: number|null, image: string|null}} The round (it wins over a
 *   task), or the task and job (a job without its task is left out, as the server refuses it), and the image to open first.
 */
export function queueScope(search) {
  const q = new URLSearchParams(search);
  const round = positive(q.get('round'));
  const task = round === null ? positive(q.get('task')) : null;
  return { task, job: task === null ? null : positive(q.get('job')), round, image: q.get('image') || null };
}

/**
 * The address of one page of the queue in the image list.
 * @param {number|string} projectId The project.
 * @param {{task: number|null, job: number|null, round?: number|null}} scope The queue.
 * @param {number} offset The images to skip.
 * @returns {string} The API path (active images only, in task or round order).
 */
export function listPath(projectId, scope, offset) {
  const q = new URLSearchParams({ status: 'active', limit: String(PAGE), offset: String(offset) });
  if (scope.task !== null) q.set('task', String(scope.task));
  if (scope.job !== null) q.set('job', String(scope.job));
  if (scope.round != null) q.set('round', String(scope.round));
  return `/projects/${projectId}/images?${q}`;
}

/**
 * Whether a label is a model's guess waiting for review (it has a score or a model).
 * @param {{score?: number|null, model?: string|null}} label The label.
 * @returns {boolean} True for a pre-annotation.
 */
export const isPrediction = (label) => label.score != null || label.model != null;

/**
 * Whether an image has a confirmed label. The image list gives `classes` from the ground truth only, so a
 * pre-annotation waiting for review does not make an image labelled.
 * @param {QueueItem} item The image.
 * @returns {boolean} True when it has a confirmed class.
 */
export const isLabelled = (item) => Boolean(item.classes && item.classes.length);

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
 * A task of the task list, as far as the scope needs it.
 * @typedef {{id: number, name: string, images: number, jobs: {n: number}[]}} ScopeTask
 */

/**
 * The queues the scope selector offers: every image, then each task and each of its jobs.
 * @param {ScopeTask[]} tasks The tasks of the project.
 * @returns {{task: number|null, job: number|null}[]} The scopes, in menu order (tasks without images are left out).
 */
export function scopeChoices(tasks) {
  const out = [{ task: null, job: null }];
  for (const task of tasks) {
    if (!task.images) continue;
    out.push({ task: task.id, job: null });
    if (task.jobs.length > 1) for (const job of task.jobs) out.push({ task: task.id, job: job.n });
  }
  return out;
}

/**
 * The text that stands for a scope in the selector (`''` all images, `2` a task, `2.3` a job of it, `r4` a round).
 * @param {{task: number|null, job: number|null, round?: number|null}} scope The scope.
 * @returns {string} The key.
 */
export const scopeKey = (scope) => (scope.round != null ? `r${scope.round}` : scope.task === null ? '' : scope.job === null ? String(scope.task) : `${scope.task}.${scope.job}`);

/**
 * The scope a key stands for.
 * @param {string} key A key made by {@link scopeKey}.
 * @returns {{task: number|null, job: number|null, round?: number|null}} The scope.
 */
export function scopeOfKey(key) {
  if (key.startsWith('r')) return { task: null, job: null, round: positive(key.slice(1)) };
  const [task, job] = key.split('.');
  return { task: positive(task || null), job: positive(job || null) };
}

/**
 * The address with another queue in it: the task, job and round are replaced and the image is dropped.
 * @param {string} href The address now.
 * @param {{task: number|null, job: number|null, round?: number|null}} scope The queue.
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
 * @param {{task?: number|null, job?: number|null, round?: number|null, image?: string|null}} [scope] The queue (every image
 *   when empty; a job needs its task; a round stands alone) and the image to open first.
 * @param {boolean} [review] True for the review of pre-annotations.
 * @returns {string} For example `/projects/3/annotate?task=2&job=1`.
 */
export function annotatorPath(projectId, scope = {}, review = false) {
  const q = new URLSearchParams();
  if (scope.round) q.set('round', String(scope.round));
  else if (scope.task) {
    q.set('task', String(scope.task));
    if (scope.job) q.set('job', String(scope.job));
  }
  if (scope.image) q.set('image', scope.image);
  if (review) q.set('mode', 'review');
  const query = q.toString();
  return `/projects/${projectId}/annotate${query ? `?${query}` : ''}`;
}
