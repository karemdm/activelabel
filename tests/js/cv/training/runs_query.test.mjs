import test from 'node:test';
import assert from 'node:assert/strict';

const { DEFAULT_SORT, PAGE_SIZE, filterParams, listQuery } = await import('../../../../src/activelabel/web/static/js/cv/training/runs_query.js');

test('#1775: the query of a page carries the paging, the sort, the words, the status and every tag', () => {
  const q = new URLSearchParams(listQuery({ text: '  lr ', tags: new Set(['a', 'b']), status: 'failed' }, { key: 'best', dir: 'ascending' }, 2));
  assert.equal(q.get('limit'), String(PAGE_SIZE));
  assert.equal(q.get('offset'), String(2 * PAGE_SIZE));
  assert.deepEqual([q.get('sort'), q.get('desc'), q.get('q'), q.get('status')], ['best', 'false', 'lr', 'failed']);
  assert.deepEqual(q.getAll('tag'), ['a', 'b']);
  assert.equal(new URLSearchParams(listQuery({ text: '', tags: new Set(), status: '' }, DEFAULT_SORT, 0)).has('q'), false);
  assert.equal(filterParams({ status: 'done' }, { key: 'name', dir: 'descending' }).toString(), 'sort=name&desc=true&status=done', 'the CSV: no page');
});

test('#2463: the default order is the newest run first, and it cannot be changed by a table that sorts', () => {
  assert.deepEqual({ ...DEFAULT_SORT }, { key: 'number', dir: 'descending' });
  assert.ok(Object.isFrozen(DEFAULT_SORT));
  assert.equal(listQuery({}, DEFAULT_SORT, 0), 'sort=number&desc=true&limit=50&offset=0');
});
