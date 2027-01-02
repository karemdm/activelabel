// @ts-check
/* The review of pre-annotations in the full-screen annotator (#1422), as plain functions: which labels wait for a
 * person (a label with a model or a score), which of them a threshold, a model and a class keep, and the labels an
 * image gets when a person accepts, rejects or changes the class of a prediction. Accepting clears `model` and
 * `score`: the label becomes ground truth and only a person's action does it. The queue comes a page at a time with
 * how many predictions wait in each image; "above the threshold" is counted from the score summary of the whole
 * queue, kept up to date as the person decides (#1810). Nothing here calls the server. */
import { isPrediction } from '../common/labels.js';
import { readItem, removeItem, storedKeys } from '../../shell/storage.js';
import { t, tn } from '../../shell/i18n.js';
import { stepBelow, TYPED_DIGITS } from './score_cutoff.js';

/** Where the threshold of the screen is kept in the browser, followed by the id of the project (one per project). */
export const THRESHOLD_KEY = 'al-review-threshold';
/** Where the choice "hide the predictions under the threshold" is kept, followed by the id of the project. */
export const HIDE_LOW_KEY = 'al-review-hide-low';
/** The threshold when none is kept (a score from 0 to 1). */
export const DEFAULT_THRESHOLD = 0.8;
/** The queue filters of the review, in the order of the menu: images still to review, and all of them. */
export const REVIEW_FILTERS = ['todo', 'all'];
/** The images of the review queue asked per call (the server returns at most 1000). */
export const REVIEW_PAGE = 500;
/** The hundredths of score the summary counts (0.00 to 1.00). */
const BUCKETS = 101;

/**
 * One label as the labels API gives it, as far as the review needs it.
 * @typedef {{label: string, score?: number|null, model?: string|null, bbox?: number[]|null, source?: string|null, track?: number|null}} ReviewLabel
 */

/**
 * One prediction that waits in an image.
 * @typedef {{index: number, label: string, score: number|null, model: string|null}} ReviewPrediction
 */

/**
 * One image of the review queue as `GET /review` gives it: how many predictions wait in it (`pending`) and, once its
 * labels were read on the screen, those predictions (`preds`).
 * @typedef {{id: string, name: string, width?: number, height?: number, pending: number, preds?: ReviewPrediction[],
 *   cleared?: boolean}} ReviewItem `cleared`: every suggestion was rejected and no label is left, so the image is back
 *   in "Not annotated" (#1808); it still counts as reviewed (#3088).
 */

/**
 * The waiting predictions of the queue counted by model, class and hundredth of score: `model\u0000class` → counts.
 * @typedef {Map<string, number[]>} ScoreTable
 */

/**
 * Whether the address asks for the review (`?mode=review`).
 * @param {string} search The query of the address.
 * @returns {boolean} True for the review mode.
 */
export const isReviewMode = (search) => new URLSearchParams(search).get('mode') === 'review';

/**
 * The address of the screen in the other mode: the review without `mode`, the labeling with it dropped. The image
 * and the filter of the screen now stay behind: the image is seldom one that waits for review (it opened a notice "not
 * in this queue" each time), and the filters of the two screens differ, as Continuous Learning opens a segment on its
 * first image.
 * @param {string} href The address now.
 * @param {boolean} review Whether the other mode is the review.
 * @returns {string} The same screen and queue (task, job, round or chosen images), in the other mode.
 */
export function withMode(href, review) {
  const url = new URL(href);
  url.searchParams.delete('image');
  url.searchParams.delete('filter');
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
 * The key the threshold of one project and one model is kept under (#1807: one project's choice does not move
 * another's; #4429: nor does the score typed for one model move another's, as `cutoffKey` of Continuous Learning).
 * @param {number|string} projectId The project.
 * @param {string} [model] The model; left out: the key of the project alone (what was saved before the model counted).
 * @returns {string} The key in the browser storage.
 */
export const thresholdKey = (projectId, model = '') => `${THRESHOLD_KEY}:${projectId}${model ? `:m:${encodeURIComponent(model)}` : ''}`;

/**
 * The key "all the models" keeps its threshold under (its own, apart from the one of the project alone).
 * @param {number|string} projectId The project.
 * @returns {string} The key in the browser storage.
 */
const allModelsKey = (projectId) => `${THRESHOLD_KEY}:${projectId}:all`;

/**
 * The threshold saved for a project and a model (a step of the slider or a typed score, #4283): the one of the model
 * itself, else the one saved for the project before the model counted, so nothing a person saved is lost (#4429), or
 * null when none is saved or the saved text is not a score.
 * @param {number|string} projectId The project.
 * @param {string} [model] The model ('' for all of them).
 * @param {import('../../shell/storage.js').Store} [storage] Where it is kept.
 * @returns {number|null} A score from 0 to 1 with at most four decimals (more are cut, never rounded up), or null.
 */
export function savedThreshold(projectId, model = '', storage = undefined) {
  const own = asScore(readItem(model ? thresholdKey(projectId, model) : allModelsKey(projectId), null, storage));
  return own ?? asScore(readItem(thresholdKey(projectId), null, storage));
}

/**
 * Forgets the thresholds kept for a deleted project, or for a deleted model of a project, so a project or a model
 * that takes its number later does not start from them (#4441).
 * @param {number|string} projectId The project.
 * @param {string} [model] The model ('' for the project and all its models).
 * @param {import('../../shell/storage.js').Store} [storage] Where they are kept.
 */
export function forgetThresholds(projectId, model = '', storage = undefined) {
  if (model) {
    removeItem(thresholdKey(projectId, model), storage);
    return;
  }
  const own = thresholdKey(projectId);
  for (const key of storedKeys(storage)) if (key === own || key.startsWith(`${own}:`)) removeItem(key, storage);
}

/**
 * Reads a saved text as a score.
 * @param {string|null} text The saved text.
 * @returns {number|null} The score (four decimals at most), or null when the text is not one.
 */
function asScore(text) {
  const saved = Number(text);
  return text !== null && text !== '' && saved >= 0 && saved <= 1 ? stepBelow(saved, TYPED_DIGITS) : null;
}

/**
 * The key a threshold chosen now is written under.
 * @param {number|string} projectId The project.
 * @param {string} [model] The model ('' for all of them).
 * @returns {string} The key in the browser storage.
 */
export const writeKey = (projectId, model = '') => (model ? thresholdKey(projectId, model) : allModelsKey(projectId));

/**
 * The threshold a screen starts from when the person has not chosen one: the confidence the validation of the model
 * suggested (#1807), else the default.
 * @param {Record<string, number>|undefined} suggested The suggestion of each model of the queue (`GET /review`).
 * @param {string} model The model chosen ('' for all of them).
 * @returns {number} For one model its own; for all of them the highest of the models (it accepts the fewest); the
 *   default when none has a suggestion. Rounded down to a hundredth (#4283): a step never hides a suggestion the
 *   model gave at that confidence.
 */
export function suggestedThreshold(suggested, model) {
  const values = model ? [suggested?.[model]] : Object.values(suggested ?? {});
  const known = values.filter((v) => typeof v === 'number' && v >= 0 && v <= 1);
  return known.length ? stepBelow(Math.max(...known)) : DEFAULT_THRESHOLD;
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
 * The hundredth of score a prediction counts in, as the server counts it.
 * @param {number} score A score from 0 to 1.
 * @returns {number} From 0 to 100: a score is at least a threshold of k/100 exactly when this is at least k.
 */
export const scoreBucket = (score) => Math.min(BUCKETS - 1, Math.max(0, Math.floor(Math.round(score * 1e8) / 1e6)));

/**
 * The key of a model and a class in a score table.
 * @param {string|null} model The model (null for a label with none).
 * @param {string} label The class.
 * @returns {string} The key.
 */
const keyOf = (/** @type {string|null} */ model, /** @type {string} */ label) => `${model ?? ''}\u0000${label}`;

/**
 * The score table of the summary `GET /review` gives.
 * @param {Array<[string|null, string, number, number]>} rows The rows `[model, class, bucket, count]`.
 * @returns {ScoreTable} The table.
 */
export function scoreTable(rows) {
  /** @type {ScoreTable} */
  const table = new Map();
  for (const [model, label, bucket, count] of rows) {
    const key = keyOf(model, label);
    if (!table.has(key)) table.set(key, new Array(BUCKETS).fill(0));
    /** @type {number[]} */ (table.get(key))[bucket] += count;
  }
  return table;
}

/**
 * The highest score of the predictions in the queue, to the hundredth (#3202).
 * @param {ScoreTable} table The score table of the queue.
 * @param {string} model The model ('' for every model).
 * @returns {number|null} The bucket of the best prediction as a threshold, null when none has a score.
 */
export function topScore(table, model) {
  let top = -1;
  for (const [key, counts] of table) {
    if (model && !key.startsWith(keyOf(model, ''))) continue;
    for (let bucket = counts.length - 1; bucket > top; bucket -= 1) {
      if (counts[bucket] > 0) { top = bucket; break; }
    }
  }
  return top >= 0 ? top / 100 : null;
}

/**
 * Where the threshold of the screen starts when the person has not chosen one (#3202): for each model the confidence
 * its pre-annotation used (else its validation's, else the default), never above the best score of that model in the
 * queue, so "Reject under" never starts by taking a whole model's suggestions.
 * @param {Record<string, number>|undefined} suggested The start of each model (`GET /review`).
 * @param {string} model The model chosen ('' for all of them).
 * @param {string[]} models The models of the queue.
 * @param {ScoreTable} table The score table of the queue.
 * @returns {number} For one model its own start; for all of them the lowest of the models' starts.
 */
export function startThreshold(suggested, model, models, table) {
  const names = model ? [model] : models;
  const starts = names.map((name) => capped(suggestedThreshold(suggested, name), topScore(table, name)));
  return starts.length ? Math.min(...starts) : capped(DEFAULT_THRESHOLD, topScore(table, ''));
}

/**
 * A start kept at or under the best score.
 * @param {number} start The threshold wanted.
 * @param {number|null} top The best score, or null.
 * @returns {number} The lower of the two.
 */
const capped = (start, top) => (top === null ? start : Math.min(start, top));

/**
 * Moves the predictions of an image in the table when they change: the ones before leave, the ones after come.
 * @param {ScoreTable} table The table (changed in place).
 * @param {ReviewPrediction[]} before The predictions the image had.
 * @param {ReviewPrediction[]} after The predictions it has now.
 */
export function moveScores(table, before, after) {
  for (const [list, step] of /** @type {const} */ ([[before, -1], [after, 1]])) {
    for (const p of list) {
      if (p.score == null) continue;
      const key = keyOf(p.model, p.label);
      if (!table.has(key)) table.set(key, new Array(BUCKETS).fill(0));
      const counts = /** @type {number[]} */ (table.get(key));
      const at = scoreBucket(p.score);
      counts[at] = Math.max(0, counts[at] + step);
    }
  }
}

/**
 * The body of a batch of the queue (#1807): the threshold (the very one the bar writes, #4283), the scope, the model
 * and the class chosen.
 * @param {{threshold: number, model: string, label: string, scope: {task: number|null, job: number|null, round?: number|null, ids?: string[]}}} a
 *   The state of the review screen.
 * @param {boolean} accept Whether the batch accepts (else it rejects).
 * @returns {Record<string, any>} The body of `POST /preannotations/accept` or `/reject`.
 */
export const batchBody = (a, accept) => ({ [accept ? 'min_score' : 'max_score']: a.threshold, task: a.scope.task, job: a.scope.job, round: a.scope.round ?? null,
  images: a.scope.ids?.length ? a.scope.ids : null, model: a.model || null, classes: a.label ? [a.label] : null });

/**
 * How many predictions of the queue are above the threshold, among the ones the model and class choices keep.
 * @param {ScoreTable} table The score table of the queue.
 * @param {{model: string, label: string}} choice The model and class chosen ('' keeps all).
 * @param {number} threshold The lowest score that counts, a hundredth (the table counts per hundredth: a typed
 *   score between two is counted by the server, `serverCounts`).
 * @returns {number} The count.
 */
export function aboveCount(table, choice, threshold) {
  const from = Math.round(threshold * 100);
  let n = 0;
  for (const [key, counts] of table) {
    const [model, label] = key.split('\u0000');
    if ((choice.model && model !== choice.model) || (choice.label && label !== choice.label)) continue;
    for (let b = from; b < BUCKETS; b += 1) n += counts[b];
  }
  return n;
}

/**
 * How many predictions of the queue are under the threshold, among the ones the model and class choices keep.
 * @param {ScoreTable} table The score table of the queue.
 * @param {{model: string, label: string}} choice The model and class chosen ('' keeps all).
 * @param {number} threshold The score they are under, a hundredth (as in `aboveCount`).
 * @returns {number} The count.
 */
export function belowCount(table, choice, threshold) {
  const to = Math.round(threshold * 100);
  let n = 0;
  for (const [key, counts] of table) {
    const [model, label] = key.split('\u0000');
    if ((choice.model && model !== choice.model) || (choice.label && label !== choice.label)) continue;
    for (let b = 0; b < to; b += 1) n += counts[b];
  }
  return n;
}

/**
 * The places of the queue the filter keeps.
 * @param {ReviewItem[]} items The queue.
 * @param {string} filter `todo` (a prediction waits) or `all`.
 * @returns {number[]} The places, in queue order.
 */
export const rowsOf = (items, filter) => items.flatMap((item, at) => (filter === 'all' || item.pending > 0 ? [at] : []));

/**
 * Where the next image that still waits is, after a place (it does not wrap round).
 * @param {ReviewItem[]} items The queue.
 * @param {number} at The place now.
 * @returns {number} The place, or -1 when none after this one waits.
 */
export const nextPending = (items, at) => items.findIndex((item, i) => i > at && item.pending > 0);

/**
 * How many images of the queue are reviewed (nothing waits any more) and, among them, how many went back to "Not
 * annotated" because every suggestion was rejected: rejecting all of them is a review too (#3088).
 * @param {ReviewItem[]} items The queue read so far.
 * @returns {{reviewed: number, cleared: number}} The counts (`cleared` is part of `reviewed`).
 */
export function reviewCounts(items) {
  const decided = items.filter((item) => item.pending === 0);
  return { reviewed: decided.length, cleared: decided.filter((item) => item.cleared).length };
}

/**
 * The dot of an image in the review queue: reviewed, still waiting, or back in "Not annotated".
 * @param {ReviewItem} item The image.
 * @returns {[string, string]} The class of the dot and the key of its text.
 */
export function reviewDot(item) {
  if (item.pending > 0) return ['', 'review.row_todo'];
  return item.cleared ? ['is-cleared', 'annotator.row_todo'] : ['is-done', 'review.row_done'];
}

/**
 * The track an accepted prediction keeps (annotations/suggestion_tracks.py `kept_track`): the track of a video it
 * was linked to, unless a reviewed label of the frame already holds it (a track never holds two boxes of a frame).
 * @param {ReviewLabel} label The prediction accepted.
 * @param {ReviewLabel[]} labels The labels of the image.
 * @returns {number|null} The track, or null.
 */
export function keptTrack(label, labels) {
  if (label.track == null) return null;
  return labels.some((lb) => lb !== label && !isPrediction(lb) && lb.track === label.track) ? null : label.track;
}

/**
 * The labels after accepting some predictions: they lose `model` and `score` and may take another class. A
 * classification image has one label, so the accepted one replaces what it had. Accepted one by one, a label is
 * `confirmed`, or `corrected` with another class: both teach the model (#4072). A prediction linked to a track of
 * its video keeps it (`keptTrack`).
 * @param {ReviewLabel[]} labels The labels of the image.
 * @param {number[]} places The places of the predictions accepted.
 * @param {object} [how] How they are accepted.
 * @param {string|null} [how.label] The class they get (they keep theirs without it).
 * @param {boolean} [how.single] The image keeps only the first accepted label (classification).
 * @returns {ReviewLabel[]} The new labels.
 */
export function acceptLabels(labels, places, { label = null, single = false } = {}) {
  const chosen = new Set(places);
  const out = labels.map((lb, i) => (chosen.has(i) ? { ...lb, model: null, score: null, label: label ?? lb.label, source: label != null && label !== lb.label ? 'corrected' : 'confirmed', ...(lb.track == null ? {} : { track: keptTrack(lb, labels) }) } : lb));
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
 * @returns {ReviewPrediction[]} The predictions waiting.
 */
export const predictionsOf = (labels) => pendingIndexes(labels).map((index) => ({ index, label: labels[index].label, score: labels[index].score ?? null, model: labels[index].model ?? null }));

/**
 * The address of one page of the review queue.
 * @param {number|string} projectId The project.
 * @param {{task: number|null, job: number|null, round?: number|null, ids?: string[], batch?: boolean, order?: string}} scope
 *   The queue (`batch`: the images with labels accepted in a batch instead of those with suggestions, #4174; `order`:
 *   `uncertain` for Uncertain first, #4075).
 * @param {object} [page] Which images to ask for (default: the first page).
 * @param {number} [page.offset] The images to skip.
 * @param {number} [page.limit] The most to return.
 * @param {string} [page.after] Instead of `offset`, the `next` of the page read before: the page starts after it, so
 *   the images answered meanwhile skip none of the rest (#4371).
 * @returns {string} The API path.
 */
export function reviewPath(projectId, scope, { offset = 0, limit = REVIEW_PAGE, after = '' } = {}) {
  const q = new URLSearchParams(after ? { after, limit: String(limit) } : { offset: String(offset), limit: String(limit) });
  if (scope.task !== null) q.set('task', String(scope.task));
  if (scope.job !== null) q.set('job', String(scope.job));
  if (scope.round != null) q.set('round', String(scope.round));
  if (scope.ids && scope.ids.length) q.set('ids', scope.ids.join(','));
  if (scope.batch) q.set('batch', 'true');
  else if (scope.order === 'uncertain') q.set('order', 'uncertain');   // the server orders the whole queue (#4075)
  return `/projects/${projectId}/review?${q}`;
}

/**
 * What the question of an accept in a batch says after its count, the same on the review and on the Images screen
 * (#4072, #4174): whether a batch teaches the model and, in a project linked to CVAT, that nothing is sent there.
 * @param {boolean} teaches Whether the project lets a batch teach the model.
 * @param {boolean} [linked] Whether the project is linked to CVAT.
 * @returns {string} The sentences.
 */
export function batchNote(teaches, linked = false) {
  return [t(teaches ? 'review.batch_note_teaches' : 'review.batch_note'), linked ? t('review.confirm_cvat') : ''].filter(Boolean).join(' ');
}

/**
 * What to say of the images an accept in a batch skipped (#4174): those whose class a person gave are kept on purpose
 * (`label_protected`), the others changed meanwhile or could not be saved.
 * @param {Array<{problem?: string}>} skipped The images skipped, as the server lists them.
 * @returns {{kept: string, failed: string}} The two sentences, '' when none.
 */
export function skippedNotes(skipped) {
  const kept = skipped.filter((s) => s.problem === 'label_protected').length;
  const failed = skipped.length - kept;
  return { kept: kept ? tn('review.skipped_protected', kept) : '', failed: failed ? tn('review.skipped', failed) : '' };
}
