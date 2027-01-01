import test from 'node:test';
import assert from 'node:assert/strict';

const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { answerText, drawEnd, hiddenCount, placeNow, shownPending, topSuggestion, track } = await import('../../../../src/activelabel/web/static/js/cv/annotator/review_screen.js');

setMessages({
  'review.done_accepted': 'Accepted: {name}.', 'review.done_accepted_n_one': '{n} suggestion accepted.', 'review.done_accepted_n_other': '{n} suggestions accepted.', 'review.done_corrected': 'Corrected to {name}.',
  'review.done_rejected_one': 'Rejected the suggestion.', 'review.done_rejected_other': 'Rejected {n} suggestions.', 'review.end': 'Nothing more to review in this queue.', 'review.empty': 'Nothing waits.',
  'review.end_cleared_one': '{n} back in Not annotated', 'review.end_cleared_other': '{n} back in Not annotated', 'review.end_annotate_one': 'Annotate the image', 'review.end_annotate_other': 'Annotate the {n} images',
  'review.todo_left_one': 'Images still to annotate: {n}.', 'review.todo_left_other': 'Images still to annotate: {n}.', 'review.show_todo': 'Show Not annotated',
}, 'en');

const guess = (label, score) => ({ label, bbox: [0.1, 0.1, 0.3, 0.3], score, model: 'm1' });

test('#3717: a decision without a place is for the suggestions in view', () => {
  const labels = [guess('a', 0.2), guess('b', 0.9), { label: 'c' }];
  assert.deepEqual(shownPending(labels, null, null), [0, 1]);
  assert.deepEqual(shownPending(labels, null, 0.5), [1]);
  assert.deepEqual(shownPending(labels, 0, 0.5), [0, 1], 'a hidden one that is selected stays in view');
});

test('#3421: the strip of a classification names the waiting suggestion with the highest confidence', () => {
  assert.deepEqual(topSuggestion([{ label: 'a', score: 0.2, model: 'm' }, { label: 'b', score: 0.7, model: 'm' }, { label: 'c' }]), { label: 'b', score: 0.7, model: 'm' });
  assert.equal(topSuggestion([{ label: 'c' }]), null, 'a label of a person waits for nothing');
});

test('#3696: while the weak suggestions are hidden, the strip names none of them and counts them', () => {
  const labels = [{ label: 'a', score: 0.2, model: 'm' }, { label: 'b', score: 0.3, model: 'm' }, { label: 'c' }];
  assert.equal(topSuggestion(labels, 0.38), null, 'both under the threshold: none is named');
  assert.deepEqual(topSuggestion(labels, 0.25), { label: 'b', score: 0.3, model: 'm' });
  assert.equal(hiddenCount(labels, 0.38), 2);
  assert.equal(hiddenCount(labels, null), 0, 'shown: none is hidden');
});

test('#4073: the toast of an answer names the class, or counts the suggestions taken', () => {
  assert.equal(answerText('accept', null, ['cat']), 'Accepted: cat.');
  assert.equal(answerText('accept', null, ['cat', 'dog']), '2 suggestions accepted.');
  assert.equal(answerText('accept', 'dog', ['cat']), 'Corrected to dog.');
  assert.equal(answerText('reject', null, ['cat']), 'Rejected the suggestion.');
  assert.equal(answerText('reject', null, ['cat', 'dog']), 'Rejected 2 suggestions.');
});



test('#3426: the place in the floating bar is inside the chip pressed while the image waits, else in the whole queue', () => {
  const items = [{ id: 'a', pending: 1 }, { id: 'b', pending: 0 }, { id: 'c', pending: 2 }];
  assert.deepEqual(placeNow({ items, at: 2, filter: 'todo', total: 3 }, 2), { at: 1, total: 2 });
  assert.deepEqual(placeNow({ items, at: 1, filter: 'todo', total: 3 }, 2), { at: 1, total: 3 }, 'reviewed: in the whole queue');
  assert.deepEqual(placeNow({ items, at: 2, filter: 'all', total: 3 }, 2), { at: 2, total: 3 });
});

test('#1810, #1808: after an answer the image keeps what still waits in it, and one left with no label counts as sent back', () => {
  const item = { id: 'a' };
  track({ scope: {}, scores: new Map() }, item, [guess('cat', 0.9), { label: 'dog' }]);
  assert.equal(item.pending, 1);
  assert.equal(item.cleared, false);
  track({ scope: {}, scores: new Map() }, item, []);
  assert.deepEqual([item.pending, item.cleared], [0, true]);
  track({ scope: { batch: true } }, item, [{ label: 'cat', source: 'accepted_batch' }]);
  assert.equal(item.pending, 1, 'in the batch queue the labels accepted in a batch wait');
});

test('#3212, #4074: the end of the queue names the images sent back, else the images still to annotate, with one main button', () => {
  const node = () => ({ textContent: '', hidden: true, classList: { on: null, toggle(name, on) { this.on = on; } } });
  const a = { scope: {}, items: [], facets: { annotated: { no: 4 } }, endTitle: node(), endCleared: node(), endGo: node(), endBack: node() };
  drawEnd(a, 0);
  assert.equal(a.endTitle.textContent, 'Nothing waits.');
  assert.equal(a.endCleared.textContent, 'Images still to annotate: 4.');
  assert.deepEqual([a.endGo.textContent, a.endGo.hidden, a.endBack.classList.on], ['Show Not annotated', false, false]);
  drawEnd(a, 2);
  assert.equal(a.endGo.textContent, 'Annotate the 2 images');
});
