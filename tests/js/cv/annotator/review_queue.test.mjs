import test from 'node:test';
import assert from 'node:assert/strict';

const q = await import('../../../../src/activelabel/web/static/js/cv/annotator/review_queue.js');

const item = (id, predictions) => ({ id, name: `${id}.png`, pending: predictions.length });
const pred = (index, label, score, model = 'm1') => ({ index, label, score, model });

test('#4441: the thresholds of a deleted model or project are forgotten, and no other', () => {
  const store = new Map();
  const storage = { get length() { return store.size; }, key: (i) => [...store.keys()][i] ?? null, getItem: (k) => store.get(k) ?? null, removeItem: (k) => store.delete(k) };
  for (const key of [q.thresholdKey(1), q.thresholdKey(1, 'm2'), q.thresholdKey(1, 'm3'), q.writeKey(1), q.thresholdKey(12), q.thresholdKey(12, 'm2'), 'al-theme']) store.set(key, '0.5');
  q.forgetThresholds(1, 'm2', storage);
  assert.equal(store.has(q.thresholdKey(1, 'm2')), false);
  assert.equal(store.size, 6, 'only that model');
  q.forgetThresholds(1, '', storage);
  assert.deepEqual([...store.keys()], [q.thresholdKey(12), q.thresholdKey(12, 'm2'), 'al-theme'], 'project 12 is not project 1');
});

test('#1422: the mode, and the address of the other mode', () => {
  assert.equal(q.isReviewMode('?mode=review'), true);
  assert.equal(q.isReviewMode('?task=2'), false);
  assert.equal(q.withMode('http://x/projects/1/annotate?task=2&image=a&filter=todo', true), '/projects/1/annotate?task=2&mode=review', 'the image and the filter of the annotate screen stay behind');
  assert.equal(q.withMode('http://x/projects/1/annotate?mode=review&task=2', false), '/projects/1/annotate?task=2');
});

test('#1807: the threshold is kept per project, and a value that is not a score is not a saved one', () => {
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null };
  assert.equal(q.savedThreshold(1, '', storage), null);
  store.set(q.thresholdKey(1), '0.35');
  assert.equal(q.savedThreshold(1, '', storage), 0.35);
  assert.equal(q.savedThreshold(2, '', storage), null);
  store.set(q.THRESHOLD_KEY, '0.44');   // the old key, shared by every project, is not read any more
  assert.equal(q.savedThreshold(2, '', storage), null);
  store.set(q.thresholdKey(1), '7');
  assert.equal(q.savedThreshold(1, '', storage), null);
  store.set(q.thresholdKey(1), '');
  assert.equal(q.savedThreshold(1, '', storage), null);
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

test('#3088: an image with every suggestion rejected is reviewed, counted apart and drawn as Not annotated', () => {
  const items = [item('a', [pred(0, 'cat', 0.9)]), item('b', []), { ...item('c', []), cleared: true }];
  assert.deepEqual(q.reviewCounts(items), { reviewed: 2, cleared: 1 });
  assert.deepEqual(items.map(q.reviewDot), [['', 'review.row_todo'], ['is-done', 'review.row_done'], ['is-cleared', 'annotator.row_todo']]);
});

test('#1422: accepting clears model and score, keeps the rest and may give another class', () => {
  const labels = [{ label: 'cat', bbox: [0, 0, 1, 1], score: 0.9, model: 'm1', track: 2 }, { label: 'dog', score: 0.4, model: 'm1' }, { label: 'cow' }];
  const out = q.acceptLabels(labels, [0]);
  assert.deepEqual(out[0], { label: 'cat', bbox: [0, 0, 1, 1], score: null, model: null, track: 2, source: 'confirmed' });
  assert.equal(out[1], labels[1]);
  assert.equal(q.acceptLabels(labels, [1], { label: 'pig' })[1].label, 'pig');
  assert.equal(q.acceptLabels(labels, [1], { label: 'pig' })[1].source, 'corrected', '#4072: another class is a correction');
  assert.equal(q.acceptLabels(labels, [1], { label: 'dog' })[1].source, 'confirmed', '#4072: the same class picked is a confirmation');
  assert.deepEqual(q.pendingIndexes(q.acceptLabels(labels, [0, 1])), []);
});

test('#4467: an accepted prediction keeps the track of its video unless a reviewed box of the frame holds it', () => {
  const labels = [{ label: 'cat', bbox: [0, 0, 1, 1], score: 0.9, model: 'm1', track: 2 ** 31 }, { label: 'cat', bbox: [0, 0, 1, 1], score: 0.8, model: 'm1', track: 7 }, { label: 'cat', bbox: [0, 0, 1, 1], track: 7 }];
  const out = q.acceptLabels(labels, [0, 1]);
  assert.equal(out[0].track, 2 ** 31);
  assert.equal(out[1].track, null, 'track 7 is held by a reviewed box of the frame');
  assert.equal(q.keptTrack(labels[0], labels), 2 ** 31);
  assert.equal(q.keptTrack({ label: 'cat', score: 0.5 }, labels), null);
});

test('#1422: a classification image keeps only the accepted label', () => {
  const labels = [{ label: 'cow' }, { label: 'cat', score: 0.9, model: 'm1' }];
  assert.deepEqual(q.acceptLabels(labels, [1], { single: true }), [{ label: 'cat', score: null, model: null, source: 'confirmed' }]);
});

test('#1422: rejecting takes the predictions away and leaves the rest', () => {
  const labels = [{ label: 'cat', score: 0.9, model: 'm1' }, { label: 'cow' }, { label: 'dog', score: 0.2, model: 'm1' }];
  assert.deepEqual(q.rejectLabels(labels, [0, 2]), [{ label: 'cow' }]);
  assert.deepEqual(q.predictionsOf(labels), [pred(0, 'cat', 0.9), pred(2, 'dog', 0.2)]);
});

test('#1422: the address of the queue carries the task and job', () => {
  assert.equal(q.reviewPath(5, { task: null, job: null }), `/projects/5/review?offset=0&limit=${q.REVIEW_PAGE}`);
  assert.equal(q.reviewPath(5, { task: 2, job: 3 }, { offset: 500, limit: 2 }), '/projects/5/review?offset=500&limit=2&task=2&job=3');
  assert.equal(q.reviewPath(5, { task: 2, job: null }, { after: '0:499:x' }), `/projects/5/review?after=0%3A499%3Ax&limit=${q.REVIEW_PAGE}&task=2`, '#4371: the next page starts after the last image read');
  assert.equal(q.reviewPath(5, { task: null, job: null, round: 4 }, { limit: 1 }), '/projects/5/review?offset=0&limit=1&round=4');
  assert.equal(q.reviewPath(5, { task: null, job: null, ids: ['a1', 'b2'] }, { limit: 1 }), '/projects/5/review?offset=0&limit=1&ids=a1%2Cb2', 'the images chosen in the gallery are counted alone');
  assert.equal(q.reviewPath(5, { task: 2, job: null, batch: true }, { limit: 1 }), '/projects/5/review?offset=0&limit=1&task=2&batch=true', '#4174: the queue of the labels accepted in a batch');
  assert.equal(q.reviewPath(5, { task: null, job: null, order: 'uncertain' }, { limit: 1 }), '/projects/5/review?offset=0&limit=1&order=uncertain', '#4075: the server orders the queue Uncertain first');
  assert.equal(q.reviewPath(5, { task: null, job: null, order: 'default' }, { limit: 1 }), '/projects/5/review?offset=0&limit=1', 'the import order is the usual one');
  assert.equal(q.reviewPath(5, { task: null, job: null, batch: true, order: 'uncertain' }, { limit: 1 }), '/projects/5/review?offset=0&limit=1&batch=true', 'the batch queue has no scores to order by');
});

test('#1807: the threshold starts from the confidence the models suggested, else the default', () => {
  assert.equal(q.suggestedThreshold({ m1: 0.614 }, ''), 0.61);
  assert.equal(q.suggestedThreshold({ m1: 0.5, m2: 0.7 }, ''), 0.7, 'with several models the highest: it accepts the fewest');
  assert.equal(q.suggestedThreshold({ m1: 0.5, m2: 0.7 }, 'm1'), 0.5);
  assert.equal(q.suggestedThreshold({ m1: 0.5 }, 'm9'), q.DEFAULT_THRESHOLD);
  assert.equal(q.suggestedThreshold(undefined, ''), q.DEFAULT_THRESHOLD);
  assert.equal(q.suggestedThreshold({ m1: 7 }, ''), q.DEFAULT_THRESHOLD, 'a value that is not a score is left out');
  // #3202: the start never goes above the best score of the model, and with every model it is the lowest start
  const table = q.scoreTable([['m1', 'cat', 38, 2], ['m1', 'dog', 12, 5], ['m2', 'cat', 90, 1]]);
  assert.equal(q.topScore(table, 'm1'), 0.38);
  assert.equal(q.topScore(table, ''), 0.9);
  assert.equal(q.topScore(q.scoreTable([]), ''), null);
  assert.equal(q.startThreshold({}, 'm1', ['m1', 'm2'], table), 0.38, 'no start known: the default, kept under the best score');
  assert.equal(q.startThreshold({ m1: 0.1, m2: 0.5 }, '', ['m1', 'm2'], table), 0.1);
  assert.equal(q.startThreshold({ m2: 0.5 }, '', ['m1', 'm2'], table), 0.38, 'a model without a start still keeps its suggestions');
  assert.equal(q.startThreshold({}, '', [], q.scoreTable([])), q.DEFAULT_THRESHOLD);
});

test('#1807: the predictions under the threshold are counted like the ones above, with the same model and class choices', () => {
  const table = q.scoreTable([['m1', 'cat', 90, 2], ['m1', 'cat', 20, 3], ['m1', 'dog', 20, 1], ['m2', 'cat', 79, 4]]);
  assert.equal(q.belowCount(table, { model: '', label: '' }, 0.8), 8);
  assert.equal(q.belowCount(table, { model: 'm1', label: 'cat' }, 0.8), 3);
  assert.equal(q.aboveCount(table, { model: '', label: '' }, 0.8) + q.belowCount(table, { model: '', label: '' }, 0.8), 10);
  assert.equal(q.belowCount(table, { model: '', label: '' }, 0), 0);
});

test('#4174: the note of an accept in a batch, and the images skipped because a person gave their class, said apart', async () => {
  const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
  setMessages({ 'review.batch_note': 'Not trained on until checked.', 'review.batch_note_teaches': 'The project lets a batch teach.', 'review.confirm_cvat': 'Nothing is sent to CVAT.',
    'review.skipped_one': '{n} image changed.', 'review.skipped_other': '{n} images changed.', 'review.skipped_protected_one': '{n} image skipped: a person gave its class.', 'review.skipped_protected_other': '{n} images skipped: a person gave their class.' }, 'en');
  assert.equal(q.batchNote(false), 'Not trained on until checked.');
  assert.equal(q.batchNote(true, true), 'The project lets a batch teach. Nothing is sent to CVAT.');
  assert.deepEqual(q.skippedNotes([]), { kept: '', failed: '' });
  const skipped = [{ id: 'a', problem: 'label_protected' }, { id: 'b', problem: 'label_protected' }, { id: 'c', problem: 'labels_changed' }];
  assert.deepEqual(q.skippedNotes(skipped), { kept: '2 images skipped: a person gave their class.', failed: '1 image changed.' });
});

test('#4429: the typed score is kept per project and model, the project value is the fallback and all models have their own key', () => {
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null };
  store.set(q.writeKey(1, 'A'), '0.8');
  assert.equal(q.savedThreshold(1, 'A', storage), 0.8);
  assert.equal(q.savedThreshold(1, 'B', storage), null, 'another model starts from its own suggestion');
  assert.equal(q.savedThreshold(1, '', storage), null, 'all models have their own key');
  store.set(q.writeKey(1, ''), '0.6');
  assert.equal(q.savedThreshold(1, '', storage), 0.6);
  assert.equal(q.savedThreshold(1, 'A', storage), 0.8);
  const old = new Map([[q.thresholdKey(2), '0.35']]);
  const kept = { getItem: (k) => old.get(k) ?? null };
  assert.equal(q.savedThreshold(2, 'A', kept), 0.35, 'what was saved for the project before the model counted is not lost');
  assert.equal(q.savedThreshold(2, '', kept), 0.35);
  assert.notEqual(q.thresholdKey(1, 'a/b'), q.thresholdKey(1, 'a'));
});

test('#4283: a start is rounded down to a hundredth, a kept score keeps four decimals cut, and a batch sends the threshold as it is', () => {
  assert.equal(q.suggestedThreshold({ m1: 0.8859 }, ''), 0.88, 'never above the score it comes from');
  assert.equal(q.suggestedThreshold({ m1: 0.29 }, ''), 0.29, 'a hundredth stays itself');
  const store = new Map([[q.thresholdKey(3), '0.88595']]);
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
  assert.equal(q.savedThreshold(3, '', storage), 0.8859);
  const a = { threshold: 0.8859, model: '', label: 'cat', scope: { task: 2, job: null, ids: [] } };
  assert.deepEqual(q.batchBody(a, true), { min_score: 0.8859, task: 2, job: null, round: null, images: null, model: null, classes: ['cat'] });
  assert.deepEqual(q.batchBody(a, false).max_score, 0.8859);
});
