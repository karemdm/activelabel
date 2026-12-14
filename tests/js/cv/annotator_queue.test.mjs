import test from 'node:test';
import assert from 'node:assert/strict';

const q = await import('../../../src/activelabel/web/static/js/cv/annotator_queue.js');

const items = [
  { id: 'a', name: 'a.png', classes: ['cat'], labels: 1 },
  { id: 'b', name: 'b.png', classes: [], labels: 0 },
  { id: 'c', name: 'c.png', classes: ['dog'], labels: 1 },
  { id: 'd', name: 'd.png' },
];

test('#1419: the address gives the task, its job and the image; a job without its task is left out', () => {
  assert.deepEqual(q.queueScope('?task=2&job=3&image=ab'), { task: 2, job: 3, image: 'ab' });
  assert.deepEqual(q.queueScope('?job=3'), { task: null, job: null, image: null });
  assert.deepEqual(q.queueScope('?task=0&job=x'), { task: null, job: null, image: null });
  assert.deepEqual(q.queueScope('?task=4&job=-1'), { task: 4, job: null, image: null });
});

test('#1419: the queue reads active images, of the task and job when given, a page at a time', () => {
  assert.equal(q.listPath(7, { task: null, job: null }, 0), `/projects/7/images?status=active&limit=${q.PAGE}&offset=0`);
  assert.equal(q.listPath(7, { task: 2, job: 3 }, 500), `/projects/7/images?status=active&limit=${q.PAGE}&offset=500&task=2&job=3`);
});

test('#1419: the progress counts the images with a label, worked out from the labels', () => {
  assert.deepEqual(q.progressOf(items), { done: 2, total: 4 });
  assert.deepEqual(q.progressOf([]), { done: 0, total: 0 });
  assert.equal(q.isLabelled({ id: 'x', name: 'x', labels: 2 }), true);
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
