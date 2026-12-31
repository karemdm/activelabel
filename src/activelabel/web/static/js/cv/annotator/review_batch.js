// @ts-check
/* The labels accepted in a batch, in the review of the annotator (#4174): a label accepted with others at once
 * (`accepted_batch`) does not teach the model until a person checks it. The chip "Accepted in a batch" opens the queue
 * of those images; Confirm (Enter or A) keeps such a label as it is and makes it `confirmed`, and a label moved or
 * given another class becomes `corrected` (the server settles the origin, labels/provenance.py). Nothing here calls the
 * server. */
import { t } from '../../shell/i18n.js';

/** The origin of a label accepted in a batch and not checked yet. */
export const ACCEPTED_BATCH = 'accepted_batch';
/** The origin of a label a person kept as it is. */
export const CONFIRMED = 'confirmed';
/** The filter of the review that shows the labels accepted in a batch. */
export const BATCH_FILTER = 'batch';

/**
 * The places of the labels of an image that were accepted in a batch and wait to be checked.
 * @param {Array<{source?: string|null}>} labels The labels of the image.
 * @returns {number[]} The places, in order.
 */
export const batchIndexes = (labels) => labels.flatMap((lb, i) => (lb.source === ACCEPTED_BATCH ? [i] : []));

/**
 * The labels after a person confirmed some labels accepted in a batch: they stay as they are, `confirmed`.
 * @template {{source?: string|null}} L
 * @param {L[]} labels The labels of the image.
 * @param {number[]} places The places confirmed (others are kept as they are).
 * @returns {L[]} The new list, in the same order.
 */
export function confirmLabels(labels, places) {
  const chosen = new Set(places);
  return labels.map((lb, i) => (chosen.has(i) && lb.source === ACCEPTED_BATCH ? { ...lb, source: CONFIRMED } : lb));
}

/**
 * The labels after a class was picked for an image of a classification project whose class was accepted in a batch:
 * the class changes and the server makes it `corrected`.
 * @template {{label: string, source?: string|null}} L
 * @param {L[]} labels The labels of the image.
 * @param {string} name The class picked.
 * @returns {L[]} The new list, in the same order.
 */
export function reclassed(labels, name) {
  return labels.map((lb) => (lb.source === ACCEPTED_BATCH ? { ...lb, label: name } : lb));
}

/**
 * The places a Confirm is for: the label selected when it waits, else every one that waits.
 * @param {Array<{source?: string|null}>} labels The labels of the image.
 * @param {number|null} selected The place selected, or null.
 * @returns {number[]} The places.
 */
export function confirmPlaces(labels, selected) {
  const waiting = batchIndexes(labels);
  return selected !== null && waiting.includes(selected) ? [selected] : waiting;
}

/**
 * The chip Accepted in a batch of the review, once the scope has such labels or while it is pressed; its count is of the
 * images that still have one. It keeps the counts of both queues in the state of the screen: `todoLeft` (the images with
 * suggestions still waiting, while that queue is on view) and `batchTotal`.
 * @param {{scope: {batch?: boolean}, todoLeft?: number, batchTotal: number}} a The state of the review screen.
 * @param {number} waiting The images still waiting in the queue on view.
 * @returns {Array<{id: string, text: string, count: number, pressed: boolean}>} The chip, or none.
 */
export function batchChip(a, waiting) {
  const on = Boolean(a.scope.batch);
  if (on) a.batchTotal = waiting;
  else a.todoLeft = waiting;
  return a.batchTotal || on ? [{ id: BATCH_FILTER, text: t('review.filter_batch'), count: a.batchTotal, pressed: on }] : [];
}

/**
 * The answers and the strip of the review in the queue of the labels accepted in a batch: only Confirm, while a label of
 * the image waits.
 * @param {{labels: Array<{source?: string|null}>, decide: {element: HTMLElement, setEnabled: (on: boolean) => void},
 *   bar: {setBatch: (count: number|null) => void}, sam?: {state: {on: boolean}}}} a The state of the review screen.
 */
export function drawBatch(a) {
  const waiting = batchIndexes(a.labels).length;
  a.decide.setEnabled(waiting > 0);
  a.decide.element.hidden = waiting === 0 || Boolean(a.sam?.state.on);
  a.bar.setBatch(waiting);
}
