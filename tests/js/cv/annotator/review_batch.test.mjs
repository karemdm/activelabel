import test from 'node:test';
import assert from 'node:assert/strict';

const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const b = await import('../../../../src/activelabel/web/static/js/cv/annotator/review_batch.js');

setMessages({ 'review.filter_batch': 'Accepted in a batch' }, 'en');

const lb = (label, source = null) => ({ label, source });

test('#4174: Confirm keeps a label accepted in a batch as it is and makes it confirmed; the others are left alone', () => {
  const labels = [lb('cat', 'accepted_batch'), lb('dog', 'confirmed'), lb('cow', 'accepted_batch'), lb('owl')];
  assert.deepEqual(b.batchIndexes(labels), [0, 2]);
  assert.deepEqual(b.confirmLabels(labels, [0, 1, 3]).map((x) => x.source), ['confirmed', 'confirmed', 'accepted_batch', null]);
  assert.deepEqual(b.confirmPlaces(labels, 2), [2], 'the label selected, when it waits');
  assert.deepEqual(b.confirmPlaces(labels, 1), [0, 2], 'else every label that waits');
  assert.deepEqual(b.confirmPlaces(labels, null), [0, 2]);
  assert.deepEqual(b.reclassed([lb('cat', 'accepted_batch')], 'dog'), [lb('dog', 'accepted_batch')], 'the server makes it corrected');
});

test('#4174: the chip shows once the scope has such labels or while it is pressed, and keeps the count of each queue', () => {
  const a = { scope: {}, batchTotal: 0, todoLeft: 0 };
  assert.deepEqual(b.batchChip(a, 7), []);
  assert.equal(a.todoLeft, 7);
  a.batchTotal = 3;
  assert.deepEqual(b.batchChip(a, 6), [{ id: 'batch', text: 'Accepted in a batch', count: 3, pressed: false }]);
  a.scope = { batch: true };
  assert.deepEqual(b.batchChip(a, 0), [{ id: 'batch', text: 'Accepted in a batch', count: 0, pressed: true }]);
  assert.equal(a.todoLeft, 6, 'the count of the suggestions stays as it was');
});

test('#4174: in the batch queue the answers show while a label of the image waits, and the strip says how many', () => {
  const seen = [];
  const a = {
    labels: [lb('cat', 'accepted_batch'), lb('dog', 'confirmed')],
    decide: { element: { hidden: false }, setEnabled: (on) => seen.push(['enabled', on]) },
    bar: { setBatch: (n) => seen.push(['strip', n]) },
  };
  b.drawBatch(a);
  assert.equal(a.decide.element.hidden, false);
  a.labels = [lb('dog', 'confirmed')];
  b.drawBatch(a);
  assert.equal(a.decide.element.hidden, true);
  assert.deepEqual(seen, [['enabled', true], ['strip', 1], ['enabled', false], ['strip', 0]]);
});
