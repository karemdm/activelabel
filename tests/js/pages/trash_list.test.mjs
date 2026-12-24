import test from 'node:test';
import assert from 'node:assert/strict';

const l = await import('../../../src/activelabel/web/static/js/pages/trash_list.js');

const items = Array.from({ length: 45 }, (_, i) => ({ id: `id${i}`, name: i % 2 ? `Cats ${i}` : `Dogs ${i}` }));

test('filterItems keeps the names that hold the text, in any case, and everything for a blank search', () => {
  assert.equal(l.filterItems(items, '').length, 45);
  assert.equal(l.filterItems(items, '   ').length, 45);
  assert.deepEqual(l.filterItems(items, ' CATS 1').map((i) => i.name), ['Cats 1', 'Cats 11', 'Cats 13', 'Cats 15', 'Cats 17', 'Cats 19']);
  assert.deepEqual(l.filterItems(items, 'zebra'), []);
});

test('pageOf cuts a page and keeps the page asked for inside the pages there are', () => {
  assert.equal(l.TRASH_PAGE, 20);
  assert.equal(l.pageOf(items, 0).rows.length, 20);
  assert.equal(l.pageOf(items, 2).rows.length, 5);
  assert.equal(l.pageOf(items, 9).page, 2, 'past the end: the last page');
  assert.equal(l.pageOf(items, -3).page, 0);
  assert.deepEqual(l.pageOf([], 4), { rows: [], page: 0 });
});

test('the selection drops what left the trash, and the page is selected or unselected as a whole', () => {
  const picked = new Set(['id1', 'id2', 'gone']);
  l.keepPicked(picked, items);
  assert.deepEqual([...picked], ['id1', 'id2']);
  const page = items.slice(0, 3);
  assert.equal(l.allPicked(picked, page), false);
  l.pickPage(picked, page, true);
  assert.equal(l.allPicked(picked, page), true);
  l.pickPage(picked, page, false);
  assert.deepEqual([...picked], []);
  assert.equal(l.allPicked(picked, []), false, 'nothing to select is not "all selected"');
});
