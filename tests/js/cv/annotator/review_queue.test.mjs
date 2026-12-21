import test from 'node:test';
import assert from 'node:assert/strict';

const q = await import('../../../../src/activelabel/web/static/js/cv/annotator/review_queue.js');

const item = (id, predictions) => ({ id, name: `${id}.png`, pending: predictions.length });
const pred = (index, label, score, model = 'm1') => ({ index, label, score, model });

test('#1422: the mode, and the address of the other mode', () => {
  assert.equal(q.isReviewMode('?mode=review'), true);
  assert.equal(q.isReviewMode('?task=2'), false);
  assert.equal(q.withMode('http://x/projects/1/annotate?task=2&image=a', true), '/projects/1/annotate?task=2&image=a&mode=review');
  assert.equal(q.withMode('http://x/projects/1/annotate?mode=review&task=2', false), '/projects/1/annotate?task=2');
});

test('#1807: the threshold is kept per project, and a value that is not a score gives the default', () => {
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null };
  assert.equal(q.readThreshold(1, storage), q.DEFAULT_THRESHOLD);
  store.set(q.thresholdKey(1), '0.35');
  assert.equal(q.readThreshold(1, storage), 0.35);
  assert.equal(q.readThreshold(2, storage), q.DEFAULT_THRESHOLD);
  store.set(q.THRESHOLD_KEY, '0.44');   // the old key, shared by every project, is not read any more
  assert.equal(q.readThreshold(2, storage), q.DEFAULT_THRESHOLD);
  store.set(q.thresholdKey(1), '7');
  assert.equal(q.readThreshold(1, storage), q.DEFAULT_THRESHOLD);
  store.set(q.thresholdKey(1), '');
  assert.equal(q.readThreshold(1, storage), q.DEFAULT_THRESHOLD);
});

test('#1807: Accept without a selection takes only the predictions at or above the threshold', () => {
  const labels = [{ label: 'cat' }, { label: 'cat', score: 0.9, model: 'm1' }, { label: 'dog', score: 0.5, model: 'm1' }, { label: 'dog', score: 0.8, model: 'm1' }, { label: 'x', score: null, model: 'm1' }];
  assert.deepEqual(q.acceptPlaces(labels, null, 0.8), [1, 3]);
  assert.deepEqual(q.acceptPlaces(labels, 2, 0.8), [2]);   // the selected one, even below
  assert.deepEqual(q.acceptPlaces(labels, 0, 0.8), [1, 3]);   // a confirmed label selected: not a prediction
  assert.deepEqual(q.acceptPlaces(labels, null, 0.95), []);
});

test('#1810: the count above the threshold comes from the score summary, by model and class; it follows the decisions', () => {
  const table = q.scoreTable([['m1', 'cat', 90, 1], ['m1', 'dog', 50, 1], ['m2', 'cat', 85, 1]]);
  assert.equal(q.aboveCount(table, { model: '', label: '' }, 0.8), 2);
  assert.equal(q.aboveCount(table, { model: 'm1', label: '' }, 0.8), 1);
  assert.equal(q.aboveCount(table, { model: '', label: 'dog' }, 0.4), 1);
  assert.equal(q.aboveCount(table, { model: '', label: '' }, 0), 3);
  assert.equal(q.aboveCount(table, { model: '', label: '' }, 0.85), 2);   // at the threshold counts
  q.moveScores(table, [pred(0, 'cat', 0.9), pred(1, 'dog', 0.5), pred(2, 'x', null)], [pred(0, 'dog', 0.5)]);   // cat rejected
  assert.equal(q.aboveCount(table, { model: '', label: '' }, 0.8), 1);
  q.moveScores(table, [], [pred(0, 'bird', 0.95, 'm3')]);
  assert.equal(q.aboveCount(table, { model: 'm3', label: '' }, 0.8), 1);
});

test('#1810: a score counts in the hundredth the server counts it in', () => {
  assert.deepEqual([0, 0.29, 0.8, 0.7999, 1, 1.5, -1].map(q.scoreBucket), [0, 29, 80, 79, 100, 100, 0]);
});

test('#1422: the queue shows what waits by default, and the next place does not wrap round', () => {
  const items = [item('a', []), item('b', [pred(0, 'cat', 0.9)]), item('c', []), item('d', [pred(0, 'dog', 0.9)])];
  assert.deepEqual(q.rowsOf(items, 'todo'), [1, 3]);
  assert.deepEqual(q.rowsOf(items, 'all'), [0, 1, 2, 3]);
  assert.equal(q.nextPending(items, 1), 3);
  assert.equal(q.nextPending(items, 3), -1);
});

test('#1422: accepting clears model and score, keeps the rest and may give another class', () => {
  const labels = [{ label: 'cat', bbox: [0, 0, 1, 1], score: 0.9, model: 'm1', track: 2 }, { label: 'dog', score: 0.4, model: 'm1' }, { label: 'cow' }];
  const out = q.acceptLabels(labels, [0]);
  assert.deepEqual(out[0], { label: 'cat', bbox: [0, 0, 1, 1], score: null, model: null, track: 2 });
  assert.equal(out[1], labels[1]);
  assert.equal(q.acceptLabels(labels, [1], { label: 'pig' })[1].label, 'pig');
  assert.deepEqual(q.pendingIndexes(q.acceptLabels(labels, [0, 1])), []);
});

test('#1422: a classification image keeps only the accepted label', () => {
  const labels = [{ label: 'cow' }, { label: 'cat', score: 0.9, model: 'm1' }];
  assert.deepEqual(q.acceptLabels(labels, [1], { single: true }), [{ label: 'cat', score: null, model: null }]);
});

test('#1422: rejecting takes the predictions away and leaves the rest', () => {
  const labels = [{ label: 'cat', score: 0.9, model: 'm1' }, { label: 'cow' }, { label: 'dog', score: 0.2, model: 'm1' }];
  assert.deepEqual(q.rejectLabels(labels, [0, 2]), [{ label: 'cow' }]);
  assert.deepEqual(q.predictionsOf(labels), [pred(0, 'cat', 0.9), pred(2, 'dog', 0.2)]);
});

test('#1422: the address of the queue carries the task and job', () => {
  assert.equal(q.reviewPath(5, { task: null, job: null }), `/projects/5/review?offset=0&limit=${q.REVIEW_PAGE}`);
  assert.equal(q.reviewPath(5, { task: 2, job: 3 }, { offset: 500, limit: 2 }), '/projects/5/review?offset=500&limit=2&task=2&job=3');
  assert.equal(q.reviewPath(5, { task: null, job: null, round: 4 }, { limit: 1 }), '/projects/5/review?offset=0&limit=1&round=4');
});
