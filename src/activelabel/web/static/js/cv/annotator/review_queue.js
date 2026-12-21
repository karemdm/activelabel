// @ts-check
/* The review of pre-annotations in the full-screen annotator (#1422), as plain functions: which labels wait for a
 * person (a label with a model or a score), which of them a threshold, a model and a class keep, and the labels an
 * image gets when a person accepts, rejects or changes the class of a prediction. Accepting clears `model` and
 * `score`: the label becomes ground truth and only a person's action does it. Nothing here calls the server. */
import { isPrediction } from './annotator_queue.js';

/** Where the threshold of the screen is kept in the browser, followed by the id of the project (one per project). */
export const THRESHOLD_KEY = 'al-review-threshold';
/** The threshold when none is kept (a score from 0 to 1). */
export const DEFAULT_THRESHOLD = 0.8;
/** The queue filters of the review, in the order of the menu: images still to review, and all of them. */
export const REVIEW_FILTERS = ['todo', 'all'];

/**
 * One label as the labels API gives it, as far as the review needs it.
 * @typedef {{label: string, score?: number|null, model?: string|null, bbox?: number[]|null}} ReviewLabel
 */

/**
 * One image of the review queue as `GET /review` gives it, with the predictions that still wait.
 * @typedef {{id: string, name: string, width?: number, height?: number, classes: string[],
 *   predictions: {index: number, label: string, score: number|null, model: string|null}[]}} ReviewItem
 */

/**
 * Whether the address asks for the review (`?mode=review`).
 * @param {string} search The query of the address.
 * @returns {boolean} True for the review mode.
 */
export const isReviewMode = (search) => new URLSearchParams(search).get('mode') === 'review';

/**
 * The address of the screen in the other mode: the review without `mode`, the labelling with it dropped.
 * @param {string} href The address now.
 * @param {boolean} review Whether the other mode is the review.
 * @returns {string} The same screen, same queue and image, in the other mode.
 */
export function withMode(href, review) {
  const url = new URL(href);
  if (review) url.searchParams.set('mode', 'review');
  else url.searchParams.delete('mode');
  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * The places (in the labels of an image) of the labels that wait for review.
 * @param {ReviewLabel[]} labels The labels of an image.
 * @returns {number[]} The places, in order.
 */
export const pendingIndexes = (labels) => labels.flatMap((lb, i) => (isPrediction(lb) ? [i] : []));

/**
 * The key the threshold of one project is kept under (#1807: one project's choice does not move another's).
 * @param {number|string} projectId The project.
 * @returns {string} The key in the browser storage.
 */
export const thresholdKey = (projectId) => `${THRESHOLD_KEY}:${projectId}`;

/**
 * The threshold saved for a project, or the default when none is saved or the saved text is not a score.
 * @param {number|string} projectId The project.
 * @param {Storage} [storage] Where it is kept.
 * @returns {number} A score from 0 to 1.
 */
export function readThreshold(projectId, storage = localStorage) {
  const text = storage.getItem(thresholdKey(projectId));
  const saved = Number(text);
  return text !== null && text !== '' && saved >= 0 && saved <= 1 ? saved : DEFAULT_THRESHOLD;
}

/**
 * Whether a prediction is above the threshold (one without a score is not: nothing says how sure the model was).
 * @param {{score: number|null}} prediction The prediction.
 * @param {number} threshold The lowest score that counts.
 * @returns {boolean} True when its score is at least the threshold.
 */
export const isAbove = (prediction, threshold) => prediction.score !== null && prediction.score >= threshold;

/**
 * The predictions "Accept" (Enter) takes: the selected one when it waits, otherwise only the ones that wait with a
 * score at or above the threshold (#1807: never the ones the threshold leaves out).
 * @param {ReviewLabel[]} labels The labels of the image.
 * @param {number|null} selected The place selected, or null.
 * @param {number} threshold The lowest score taken without a selection.
 * @returns {number[]} The places, in order.
 */
export function acceptPlaces(labels, selected, threshold) {
  const waiting = pendingIndexes(labels);
  if (selected !== null && waiting.includes(selected)) return [selected];
  return waiting.filter((i) => isAbove({ score: labels[i].score ?? null }, threshold));
}

/**
 * The predictions of an image that the model and class choices keep.
 * @param {ReviewItem} item The image.
 * @param {{model: string, label: string}} choice The model and class chosen ('' keeps all).
 * @returns {ReviewItem['predictions']} The predictions kept.
 */
export const keptPredictions = (item, choice) => item.predictions.filter((p) => (!choice.model || p.model === choice.model) && (!choice.label || p.label === choice.label));

/**
 * How many predictions of the queue are above the threshold, among the ones the choices keep.
 * @param {ReviewItem[]} items The queue.
 * @param {{model: string, label: string}} choice The model and class chosen.
 * @param {number} threshold The lowest score that counts.
 * @returns {number} The count.
 */
export const aboveCount = (items, choice, threshold) => items.reduce((n, item) => n + keptPredictions(item, choice).filter((p) => isAbove(p, threshold)).length, 0);

/**
 * The places of the queue the filter keeps.
 * @param {ReviewItem[]} items The queue.
 * @param {string} filter `todo` (a prediction waits) or `all`.
 * @returns {number[]} The places, in queue order.
 */
export const rowsOf = (items, filter) => items.flatMap((item, at) => (filter === 'all' || item.predictions.length ? [at] : []));

/**
 * Where the next image that still waits is, after a place (it does not wrap round).
 * @param {ReviewItem[]} items The queue.
 * @param {number} at The place now.
 * @returns {number} The place, or -1 when none after this one waits.
 */
export const nextPending = (items, at) => items.findIndex((item, i) => i > at && item.predictions.length > 0);

/**
 * The labels after accepting some predictions: they lose `model` and `score` and may take another class. A
 * classification image has one label, so the accepted one replaces what it had.
 * @param {ReviewLabel[]} labels The labels of the image.
 * @param {number[]} places The places of the predictions accepted.
 * @param {{label?: string|null, single?: boolean}} [how] `label`: the class they get (they keep theirs without it);
 *   `single`: the image keeps only the first accepted label (classification).
 * @returns {ReviewLabel[]} The new labels.
 */
export function acceptLabels(labels, places, { label = null, single = false } = {}) {
  const chosen = new Set(places);
  const out = labels.map((lb, i) => (chosen.has(i) ? { ...lb, model: null, score: null, label: label ?? lb.label } : lb));
  if (!single) return out;
  const first = places.length ? out[places[0]] : null;
  return first ? [first] : out;
}

/**
 * The labels after rejecting some predictions: they are taken away.
 * @param {ReviewLabel[]} labels The labels of the image.
 * @param {number[]} places The places of the predictions rejected.
 * @returns {ReviewLabel[]} The labels left.
 */
export function rejectLabels(labels, places) {
  const gone = new Set(places);
  return labels.filter((_, i) => !gone.has(i));
}

/**
 * The predictions an image still has, from its saved labels, in the shape of the queue.
 * @param {ReviewLabel[]} labels The labels of the image.
 * @returns {ReviewItem['predictions']} The predictions waiting.
 */
export const predictionsOf = (labels) => pendingIndexes(labels).map((index) => ({ index, label: labels[index].label, score: labels[index].score ?? null, model: labels[index].model ?? null }));

/**
 * The address of the review queue.
 * @param {number|string} projectId The project.
 * @param {{task: number|null, job: number|null, round?: number|null}} scope The queue.
 * @returns {string} The API path.
 */
export function reviewPath(projectId, scope) {
  const q = new URLSearchParams();
  if (scope.task !== null) q.set('task', String(scope.task));
  if (scope.job !== null) q.set('job', String(scope.job));
  if (scope.round != null) q.set('round', String(scope.round));
  return `/projects/${projectId}/review${q.size ? `?${q}` : ''}`;
}
