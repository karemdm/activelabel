import test from 'node:test';
import assert from 'node:assert/strict';

const q = await import('../../../../src/activelabel/web/static/js/cv/annotator/annotator_queue.js');

const items = [
  { id: 'a', name: 'a.png', classes: ['cat'], labels: 1 },
  { id: 'b', name: 'b.png', classes: [], labels: 0 },
  { id: 'c', name: 'c.png', classes: ['dog'], labels: 1 },
  { id: 'd', name: 'd.png' },
];

test('#1419: the address gives the task, its job and the image; a job without its task is left out', () => {
  assert.deepEqual(q.queueScope('?task=2&job=3&image=ab'), { task: 2, job: 3, round: null, ids: [], image: 'ab' });
  assert.deepEqual(q.queueScope('?job=3'), { task: null, job: null, round: null, ids: [], image: null });
  assert.deepEqual(q.queueScope('?task=0&job=x'), { task: null, job: null, round: null, ids: [], image: null });
  assert.deepEqual(q.queueScope('?task=4&job=-1'), { task: 4, job: null, round: null, ids: [], image: null });
});

test('#1419: the queue reads active images, of the task and job when given, a page at a time', () => {
  assert.equal(q.listPath(7, { task: null, job: null }, 0), `/projects/7/images?status=active&limit=${q.PAGE}&offset=0`);
  assert.equal(q.listPath(7, { task: 2, job: 3 }, 500), `/projects/7/images?status=active&limit=${q.PAGE}&offset=500&task=2&job=3`);
});

test('#1419: the progress counts the images with a label, worked out from the labels', () => {
  assert.deepEqual(q.progressOf(items), { done: 2, total: 4 });
  assert.deepEqual(q.progressOf([]), { done: 0, total: 0 });
  assert.equal(q.isLabelled({ id: 'x', name: 'x', classes: ['cat'], labels: 1 }), true);
});

test('#2720: an image reviewed with no objects is annotated, as in the counts of the server', () => {
  const empty = { id: 'e', name: 'e.png', classes: [], labels: 0, reviewed: true };
  assert.equal(q.isLabelled(empty), true);
  assert.equal(q.isLabelled({ ...empty, suggestions: 1 }), false, 'a suggestion left to review is not annotated');
  assert.equal(q.isLabelled({ id: 'x', name: 'x', classes: ['cat'], labels: 1, in_progress: true }), false, 'shapes not finished: not annotated yet (#3563)');
  assert.equal(q.isLabelled({ id: 'n', name: 'n.png', classes: [], labels: 0, reviewed: false }), false);
  assert.deepEqual(q.progressOf([empty, { id: 'n', name: 'n.png', classes: [], labels: 0 }]), { done: 1, total: 2 });
});

test('#1463: an image with only a model guess (labels but no confirmed class) is not labelled', () => {
  const guessed = { id: 'p', name: 'p.png', classes: [], labels: 1 };
  assert.equal(q.isLabelled(guessed), false);
  assert.deepEqual(q.progressOf([guessed, { id: 'c', name: 'c.png', classes: ['cat'], labels: 1 }]), { done: 1, total: 2 });
  assert.deepEqual(q.visibleRows([guessed, items[0]], 'todo'), [0]);
  const labels = [{ label: 'dog', score: 0.8, model: 'm1' }, { label: 'cat' }, { label: 'cat' }];
  assert.equal(q.classOf(labels), 'cat');
  assert.equal(q.classOf([labels[0]]), null);
  assert.deepEqual(q.confirmedClasses(labels), ['cat']);
});

test('#1463: another queue in the address replaces the task, job and round and drops the image', () => {
  assert.equal(q.withScope('http://x/projects/5/annotate?task=1&job=2&image=ab#z', { task: 2, job: null }), '/projects/5/annotate?task=2#z');
  assert.equal(q.withScope('http://x/projects/5/annotate?task=1&image=ab', { task: null, job: null }), '/projects/5/annotate');
});

test('#1419: the filter keeps the places of the images with or without labels', () => {
  assert.deepEqual(q.visibleRows(items, 'all'), [0, 1, 2, 3]);
  assert.deepEqual(q.visibleRows(items, 'todo'), [1, 3]);
  assert.deepEqual(q.visibleRows(items, 'done'), [0, 2]);
});

test('#1419: next and previous stop at the ends', () => {
  assert.equal(q.stepTo(0, -1, 4), 0);
  assert.equal(q.stepTo(3, 1, 4), 3);
  assert.equal(q.stepTo(1, 1, 4), 2);
  assert.equal(q.stepTo(5, 0, 0), 0);
});

test('#1419: counts per class, the labels of a class and the class of labels', () => {
  assert.deepEqual(q.classCounts([...items, { id: 'e', name: 'e', classes: ['cat'] }]), { cat: 2, dog: 1 });
  assert.deepEqual(q.classLabels('cat'), [{ label: 'cat' }]);
  assert.equal(q.classOf([{ label: 'dog' }]), 'dog');
  assert.equal(q.classOf([]), null);
});

test('#1419: the address keeps the image shown and the rest of the query', () => {
  assert.equal(q.withImage('http://h/projects/1/annotate?task=2#x', 'ab'), '/projects/1/annotate?task=2&image=ab#x');
  assert.equal(q.withImage('http://h/projects/1/annotate?image=old', 'new'), '/projects/1/annotate?image=new');
});

test('#3173: an unknown filter or mode leaves the address, a known one stays', () => {
  assert.equal(q.validAddress('http://h/projects/1/annotate?filter=bogus&mode=bogus&task=2#x'), '/projects/1/annotate?task=2#x');
  assert.equal(q.validAddress('http://h/projects/1/annotate?filter=todo&mode=review'), '/projects/1/annotate?filter=todo&mode=review');
  assert.equal(q.validAddress('http://h/projects/1/annotate'), '/projects/1/annotate');
});

test('#1420: the address of the annotator on a queue, with its review mode; a job needs its task', () => {
  assert.equal(q.annotatorPath(3), '/projects/3/annotate');
  assert.equal(q.annotatorPath(3, { task: 2 }), '/projects/3/annotate?task=2');
  assert.equal(q.annotatorPath(3, { task: 2, job: 1 }), '/projects/3/annotate?task=2&job=1');
  assert.equal(q.annotatorPath(3, { task: null, job: 1 }), '/projects/3/annotate');
  assert.equal(q.annotatorPath(3, { task: 2 }, true), '/projects/3/annotate?task=2&mode=review');
  assert.deepEqual(q.queueScope(q.annotatorPath(3, { task: 2, job: 1 }).split('?')[1] ? `?${q.annotatorPath(3, { task: 2, job: 1 }).split('?')[1]}` : ''), { task: 2, job: 1, round: null, ids: [], image: null });
  assert.ok(q.ANNOTATOR_TYPES.includes('detection'));
});

test('the address of the annotator can open on a given image', () => {
  assert.equal(q.annotatorPath(3, { image: 'ab12' }), '/projects/3/annotate?image=ab12');
  assert.equal(q.annotatorPath(3, { task: 2, job: 1, image: 'ab12' }, true), '/projects/3/annotate?task=2&job=1&image=ab12&mode=review');
});

test('#1487: a round asks for its own queue; it wins over a task and is kept through the address and the list path', () => {
  assert.deepEqual(q.queueScope('?round=4&task=2&job=1&image=ab'), { task: null, job: null, round: 4, ids: [], image: 'ab' });
  assert.deepEqual(q.queueScope('?round=x'), { task: null, job: null, round: null, ids: [], image: null });
  assert.equal(q.annotatorPath(3, { round: 4 }), '/projects/3/annotate?round=4');
  assert.equal(q.annotatorPath(3, { round: 4, task: 2 }, true), '/projects/3/annotate?round=4&mode=review');
  assert.equal(q.withScope('http://x/projects/5/annotate?round=4&image=ab', { task: 2, job: null, round: null }), '/projects/5/annotate?task=2');
  assert.equal(q.withScope('http://x/projects/5/annotate?task=2', { task: null, job: null, round: 4 }), '/projects/5/annotate?round=4');
  assert.match(q.listPath(3, { task: null, job: null, round: 4 }, 0), /round=4/);
});

test('#1622: boxes, masks and keypoints items count as labelled and in the class counts like a class', () => {
  const objects = [
    { id: 'a', name: 'a.png', classes: ['cat', 'dog'], labels: 3 },
    { id: 'b', name: 'b.png', classes: [], labels: 0 },
    { id: 'c', name: 'c.png', classes: ['cat'], labels: 1 },
  ];
  assert.deepEqual(q.progressOf(objects), { done: 2, total: 3 });
  assert.deepEqual(q.visibleRows(objects, 'done'), [0, 2]);
  assert.deepEqual(q.classCounts(objects), { cat: 2, dog: 1 });
});

test('Back returns to the screen the annotator was opened from, else to the Gallery', () => {
  assert.equal(q.annotatorPath(3, { task: 2 }, false, 'images/tasks'), '/projects/3/annotate?task=2&from=images%2Ftasks');
  assert.equal(q.annotatorPath(3, {}, false, '<script>'), '/projects/3/annotate');
  assert.equal(q.backPath(3, '?task=2&from=images%2Ftasks'), '/projects/3#images/tasks');
  assert.equal(q.backPath(3, '?from=annotations/summary'), '/projects/3#annotations/summary');
  assert.equal(q.backPath(3, '?from=annotations/annotate'), '/projects/3#annotations/summary', 'an old link of the tab of the tasks goes back to the Summary that holds them');
  assert.equal(q.backPath(3, '?mode=review&from=annotations%2Frounds'), '/projects/3#annotations/rounds', '#3390');
  assert.equal(q.backPath(3, '?from=evil'), '/projects/3#images');
  assert.equal(q.backPath(3, ''), '/projects/3#images');
});

test('"Back" to the gallery keeps its filters, order and page, without what opens an image', () => {
  const path = q.annotatorPath(3, { ids: ['a1'] }, false, 'images/gallery', '?class=cat&page=2&image=x');
  assert.equal(path, '/projects/3/annotate?ids=a1&from=images%2Fgallery&back=class%3Dcat%26page%3D2');
  assert.equal(q.backPath(3, path.split('?')[1]), '/projects/3?class=cat&page=2#images/gallery');
  assert.equal(q.annotatorPath(3, {}, false, 'evil', '?class=cat'), '/projects/3/annotate', 'no place, no filters');
  assert.equal(q.backPath(3, '?back=class%3Dcat'), '/projects/3#images', 'filters without a place are dropped');
  assert.equal(q.placeOf('#images'), 'images/gallery');
  assert.equal(q.placeOf('#images/tasks'), 'images/tasks');
  assert.equal(q.placeOf('#curation'), 'curation', '#3425: a bare step opens its last tab');
  assert.equal(q.placeOf('#settings'), '');
});

test('#3400 #3425 #3973: Back returns to the Summary and to Curation, also from an old tab of Explore or Curation', () => {
  assert.equal(q.backPath(3, `?${q.annotatorPath(3, { task: 2 }, false, 'annotations/summary').split('?')[1]}`), '/projects/3#annotations/summary');
  const curation = q.annotatorPath(3, { round: 4 }, false, q.placeOf('#curation'), '?scope=c2');
  assert.equal(q.backPath(3, `?${curation.split('?')[1]}`), '/projects/3?scope=c2#curation');
  assert.equal(q.placeOf('#explore/map'), 'curation');
  assert.equal(q.backPath(3, '?image=a&from=explore%2Fmap'), '/projects/3#curation');
  assert.equal(q.backPath(3, '?image=a&from=curation%2Flabelcheck'), '/projects/3#curation');
  assert.equal(q.backPath(3, '?image=a&from=curationx'), '/projects/3#images');
});

test('#1806: an image with a suggestion still to review is not labelled, even with an accepted class', () => {
  const half = { id: 'h', name: 'h.png', classes: ['cat'], labels: 1, suggestions: 97 };
  assert.equal(q.isLabelled(half), false);
  assert.deepEqual(q.visibleRows([half, items[0]], 'todo'), [], 'it waits in Review, not in Not annotated (#2921)');
  assert.equal(q.isUnannotated(half), false);
  assert.equal(q.isUnannotated({ id: 'n', name: 'n.png', classes: [], labels: 0 }), true);
});

test('#1678: the images chosen in the gallery are a queue of their own, in the address, the list path and the scope change', () => {
  assert.deepEqual(q.queueScope('?ids=a1,b-2&task=2&round=4&image=a1'), { task: null, job: null, round: null, ids: ['a1', 'b-2'], image: 'a1' });
  assert.deepEqual(q.queueScope('?ids=a1,,x y,<b>').ids, ['a1'], 'only plain ids pass');
  assert.equal(q.queueScope(`?ids=${Array.from({ length: 300 }, (_, i) => `i${i}`).join(',')}`).ids.length, q.MAX_IDS);
  assert.equal(q.annotatorPath(3, { ids: ['a', 'b'] }), '/projects/3/annotate?ids=a%2Cb');
  assert.equal(q.annotatorPath(3, { ids: ['a'], task: 2, image: 'a' }), '/projects/3/annotate?ids=a&image=a');
  assert.equal(q.listPath(7, { task: null, job: null, ids: ['a', 'b'] }, 0), `/projects/7/images?status=active&limit=${q.PAGE}&offset=0&ids=a%2Cb`);
  assert.equal(q.withScope('http://x/projects/5/annotate?ids=a,b&image=a', { task: 2, job: null }), '/projects/5/annotate?task=2');
  assert.equal(q.withScope('http://x/projects/5/annotate?task=2', { task: null, job: null, ids: ['a'] }), '/projects/5/annotate?ids=a');
});

test('area8 r2: placeFor gives the place a move goes to, or -1 when it goes nowhere', () => {
  assert.equal(q.placeFor('next', 1, 4), 2);
  assert.equal(q.placeFor('prev', 0, 4), -1);
  assert.equal(q.placeFor('next', 3, 4), -1);
  assert.equal(q.placeFor('first', 2, 4), 0);
  assert.equal(q.placeFor('last', 2, 4), 3);
  assert.equal(q.placeFor('last', 3, 4), -1);
  assert.equal(q.placeFor(2, 0, 4), 2);
  assert.equal(q.placeFor(4, 0, 4), -1, 'a place past the images read');
  assert.equal(q.placeFor(1, 1, 4), -1, 'the place now');
});

test('#3089: rowFor moves inside the rows a chip keeps, also from an image outside them', () => {
  const rows = [1, 4, 6];
  assert.equal(q.rowFor(rows, 4, 'next'), 6);
  assert.equal(q.rowFor(rows, 4, 'prev'), 1);
  assert.equal(q.rowFor(rows, 2, 'next'), 4, 'the image now left the chip: the next row after it');
  assert.equal(q.rowFor(rows, 2, 'prev'), 1);
  assert.equal(q.rowFor(rows, 6, 'next'), -1);
  assert.equal(q.rowFor(rows, 1, 'prev'), -1);
  assert.equal(q.rowFor(rows, 4, 'first'), 1);
  assert.equal(q.rowFor(rows, 6, 'last'), -1, 'the place now');
  assert.equal(q.rowFor([], 0, 'next'), -1);
});

test('#3440: grownSlice freezes the rows of a chip and only adds the images read later', () => {
  const queue = items.map((item) => ({ ...item }));
  const first = q.grownSlice({ rows: [], seen: 0 }, queue, 'todo');
  assert.deepEqual(first, { rows: [1, 3], seen: 4 });
  queue[1].classes = ['cat'];   // annotated under "Not annotated"
  assert.equal(q.grownSlice(first, queue, 'todo'), first, 'nothing new read: the same slice, the annotated image stays');
  queue.push({ id: 'e', name: 'e.png' }, { id: 'f', name: 'f.png', classes: ['dog'] });
  assert.deepEqual(q.grownSlice(first, queue, 'todo'), { rows: [1, 3, 4], seen: 6 }, 'a later page adds its images by the rule of the chip');
  assert.deepEqual(q.grownSlice({ rows: [], seen: 0 }, queue, 'all').rows, [0, 1, 2, 3, 4, 5]);
});

test('the filters No objects and Problems, and the counts of the chips', () => {
  const empty = { id: 'e', name: 'e.png', classes: [], labels: 0, reviewed: true };
  const flagged = { id: 'f', name: 'f.png', classes: ['cat'], labels: 1, issues: ['dark'] };
  const waiting = { id: 'w', name: 'w.png', classes: [], labels: 0, reviewed: true, suggestions: 2 };
  const all = [empty, flagged, waiting];
  assert.deepEqual(q.visibleRows(all, 'empty'), [0], 'an image with a suggestion still waiting is not annotated empty');
  assert.deepEqual(q.visibleRows(all, 'issues'), [1]);
  assert.deepEqual(q.visibleRows(all, 'nonsense'), [0, 1, 2]);
  assert.deepEqual(q.queueCounts(all), { done: 2, empty: 1, issues: 1, suggested: 1, geometry: 0 });
  assert.deepEqual(q.FILTERS, ['all', 'todo', 'done', 'empty', 'complete', 'issues', 'check', 'geometry']);
});

test('#4079: the filter Geometry issues keeps the images the server counted with a geometry issue', () => {
  const items = [{ id: 'a', name: 'a.png', labels: 2, geometry: 3 }, { id: 'b', name: 'b.png', labels: 1, geometry: 0 }, { id: 'c', name: 'c.png', labels: 1 }];
  assert.deepEqual(q.visibleRows(items, 'geometry'), [0]);
  assert.equal(q.queueCounts(items).geometry, 1, 'images, not issues');
  assert.equal(q.hasGeometry(items[2]), false, 'not counted (a classification project): not flagged');
});

test('#4076: Complete keeps the annotated images with a class, not the empty ones, the ones in progress or waiting for review', () => {
  const items = [
    { id: 'a', name: 'a.png', classes: ['cat'], labels: 1 },
    { id: 'b', name: 'b.png', classes: [], labels: 0, reviewed: true },
    { id: 'c', name: 'c.png', classes: ['cat'], labels: 1, in_progress: true },
    { id: 'd', name: 'd.png', classes: ['cat'], labels: 1, suggestions: 1 },
  ];
  assert.deepEqual(q.visibleRows(items, 'complete'), [0]);
  assert.equal(q.isCompleteDone(items[0]), true);
  assert.equal(q.isCompleteDone(items[1]), false);
});

test('#4092: the class of the queue combines with the chip', () => {
  const items = [{ id: 'a', name: 'a', classes: ['cat'], labels: 1 }, { id: 'b', name: 'b', classes: ['dog'], labels: 1 }, { id: 'c', name: 'c', classes: [], labels: 0 }];
  assert.deepEqual(q.grownSlice({ rows: [], seen: 0 }, items, 'all', 'dog').rows, [1]);
  assert.deepEqual(q.grownSlice({ rows: [], seen: 0 }, items, 'todo', 'cat').rows, []);
  assert.deepEqual(q.grownSlice({ rows: [], seen: 0 }, items, 'done', null).rows, [0, 1]);
  assert.equal(q.keeps(items[0], 'done', 'cat'), true);
  assert.equal(q.keeps(items[2], 'todo'), true);
});

test('#4075: inside rows in another order than the queue a step goes to the row beside it', () => {
  const rows = [5, 2, 8];
  assert.equal(q.rowFor(rows, 2, 'next'), 8);
  assert.equal(q.rowFor(rows, 2, 'prev'), 5);
  assert.equal(q.rowFor(rows, 8, 'next'), -1, 'the last row: nowhere to go');
  assert.equal(q.rowFor(rows, 5, 'first'), -1);
  assert.equal(q.rowFor(rows, 2, 'last'), 8);
});

test('#4077: Check labels keeps the annotated images not checked, empty ones too, and the address keeps the filter', () => {
  const items = [
    { id: 'a', name: 'a.png', classes: ['cat'], labels: 1 },
    { id: 'b', name: 'b.png', classes: [], labels: 0, reviewed: true },
    { id: 'c', name: 'c.png', classes: ['cat'], labels: 1, checked_at: '2026-12-31T10:00:00+00:00' },
    { id: 'd', name: 'd.png', classes: [], labels: 0 },
    { id: 'e', name: 'e.png', classes: ['cat'], labels: 1, suggestions: 1 },
  ];
  assert.deepEqual(q.visibleRows(items, 'check'), [0, 1]);
  assert.equal(q.waitsCheck(items[2]), false);
  assert.equal(q.validAddress('http://x/projects/1/annotate?filter=check'), '/projects/1/annotate?filter=check');
});
