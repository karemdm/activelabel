// @ts-check
/* What the review of pre-annotations shows from its state `a` without calling the server: the status chips, the end of
 * the queue, the place in the floating bar, what waits in an image, the suggestions in view and the sentence of an
 * answer. pages/annotator_review.js makes the state and calls these. */
import { t, tn } from '../../shell/i18n.js';
import { withFilter } from './annotator_chips.js';
import { batchChip, batchIndexes } from './review_batch.js';
import { isAbove, moveScores, pendingIndexes, predictionsOf, REVIEW_FILTERS, rowsOf } from './review_queue.js';

/**
 * Draws the status chips, as Continuous Learning: Not annotated and Annotated open the annotate screen with that filter,
 * Review is the screen on view (named only: its count is the one of Not reviewed); then No objects and Problems (once the curation checks flagged some image), which open
 * the annotate screen too, next to them; last, set apart by a title, the filters of this queue: Not reviewed and All suggestions (#3547). The counts of the annotate
 * screen's chips are read from the facets of the queue (`a.facets`), the same numbers that screen shows.
 * @param {any} a The state of the screen.
 * @param {number} waiting The images still waiting for review.
 */
export function drawChips(a, waiting) {
  const batch = batchChip(a, waiting);   // first: it keeps the count of the queue on view (#4174)
  const f = a.facets;
  const link = (/** @type {string} */ filter, /** @type {number|undefined} */ count) => ({ id: `label-${filter}`, text: t(`annotator.filter_${filter}`), count, href: withFilter(location.href, filter) });
  const issues = f?.issue?.any ?? 0;
  a.chips.update([
    [link('todo', f ? f.annotated?.no ?? 0 : undefined), { id: 'review', text: t('annotator.chip_review'), current: true }, link('done', f?.annotated?.yes)],   // an image that waits for review is counted in Review, not here (#1806, #2921)
    ...(a.project.task === 'classification' ? [] : [[link('empty', f?.objects?.['0'])]]),   // a classification image always takes a class
    ...(issues ? [[link('issues', issues)]] : []),
    { title: t('review.filter_title'), chips: [...REVIEW_FILTERS.map((id) => ({ id, text: t(id === 'todo' ? 'review.filter_todo' : 'review.filter_all'), count: id === 'todo' ? a.todoLeft : a.reviewTotal, pressed: a.filter === id })), ...batch] },   // last: they filter this queue, the others open the annotate screen
  ]);
}

/**
 * Writes the end of the queue: how many images went back to "Not annotated" and the button that opens them (#3212);
 * on a queue with nothing to review, how many images are still to annotate and the button that shows them, the one
 * main action, inside the image area (#4074, as "Show To label" of Continuous Learning).
 * @param {any} a The state of the screen.
 * @param {number} back The images whose suggestions were all rejected.
 */
export function drawEnd(a, back) {
  const batch = Boolean(a.scope.batch);
  const todo = !back && !batch && !a.items.length ? a.facets?.annotated?.no ?? 0 : 0;
  a.endTitle.textContent = t(batch ? (a.items.length ? 'review.batch_end' : 'review.batch_empty') : a.items.length ? 'review.end' : 'review.empty');
  a.endCleared.textContent = back ? tn('review.end_cleared', back) : todo ? tn('review.todo_left', todo) : '';
  a.endCleared.hidden = !back && !todo;
  a.endGo.textContent = back ? tn('review.end_annotate', back) : todo ? t('review.show_todo') : '';
  a.endGo.hidden = !back && !todo;
  a.endBack.classList.toggle('primary', !back && !todo);   // one main button: the next step when there is one
}

/**
 * The place of the image in the floating bar, as on the annotate screen (#3426): inside the chip pressed ("Not
 * reviewed": among the images that wait), or in the whole queue with "All" or once the image no longer waits.
 * @param {any} a The state of the screen.
 * @param {number} waiting The images still waiting for review (the count of the chip).
 * @returns {{at: number, total: number}} The place and the count it is out of.
 */
export function placeNow(a, waiting) {
  const at = a.filter === 'all' ? -1 : rowsOf(a.items, a.filter).indexOf(a.at);
  return at >= 0 ? { at, total: waiting } : { at: a.at, total: a.total };
}

/**
 * Keeps what waits in an image after its labels changed: its count in the queue, and the score table (#1810: the
 * "accept all above" count falls when a prediction is rejected or accepted).
 * @param {object} a The state.
 * @param {import('./review_queue.js').ReviewItem} item The image.
 * @param {import('./review_queue.js').ReviewLabel[]} labels Its labels now.
 */
export function track(a, item, labels) {
  if (a.scope.batch) { item.pending = batchIndexes(labels).length; item.cleared = false; return; }   // the labels accepted in a batch wait (#4174)
  const after = predictionsOf(labels);
  moveScores(a.scores, item.preds ?? after, after);
  item.preds = after;
  item.pending = after.length;
  item.cleared = labels.length === 0;
}

/**
 * The suggestion with the highest confidence still waiting on the image (#3421): a classification image takes one class,
 * so the strip names it.
 * @param {any[]} labels The labels of the image.
 * @param {number|null} [least] The threshold while the suggestions under it are hidden (they are left out); null: all.
 * @returns {{label: string, score?: number|null}|null} The suggestion, or null when none waits (or none is shown).
 */
export function topSuggestion(labels, least = null) {
  const waiting = pendingIndexes(labels).map((i) => labels[i]).filter((lb) => least === null || isAbove({ score: lb.score ?? null }, least));
  return waiting.reduce((best, lb) => (best && (best.score ?? 0) >= (lb.score ?? 0) ? best : lb), null);
}

/**
 * How many suggestions of the image are hidden because they are under the threshold (#3696).
 * @param {any[]} labels The labels of the image.
 * @param {number|null} least The threshold while the suggestions under it are hidden; null: none is hidden.
 * @returns {number} The count.
 */
export function hiddenCount(labels, least) {
  if (least === null) return 0;
  return pendingIndexes(labels).filter((i) => !isAbove({ score: labels[i].score ?? null }, least)).length;
}

/**
 * The suggestions of the image a decision without a place is for: the ones in view, that is, all of them, or only those
 * at or above the threshold while the ones under it are hidden (a hidden one that is selected stays in view) (#3717).
 * @param {any[]} labels The labels of the image.
 * @param {number|null} selected The place selected, or null.
 * @param {number|null} least The threshold while the suggestions under it are hidden; null: none is hidden.
 * @returns {number[]} The places, in order.
 */
export function shownPending(labels, selected, least) {
  return pendingIndexes(labels).filter((i) => least === null || i === selected || isAbove({ score: labels[i].score ?? null }, least));
}

/**
 * What an answer did, as Continuous Learning says it (#4073): "Accepted: tulip.", "Corrected to rose.", "Suggestion
 * rejected.", or the count when the answer took several suggestions of the image.
 * @param {'accept'|'reject'} kind The answer.
 * @param {string|null} label The class given (a correction), or null.
 * @param {string[]} names The classes of the suggestions answered.
 * @returns {string} The sentence.
 */
export function answerText(kind, label, names) {
  if (label) return t('review.done_corrected', { name: label });
  if (kind === 'reject') return tn('review.done_rejected', names.length);
  return names.length === 1 ? t('review.done_accepted', { name: names[0] }) : tn('review.done_accepted_n', names.length);
}
