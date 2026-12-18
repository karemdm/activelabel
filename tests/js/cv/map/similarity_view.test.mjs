import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { ALL } = await import('../../../../src/activelabel/web/static/js/cv/map/cluster_scope.js');
const { clearSelection, hasMap, liveSelection, mapPoints, pick, scopeOf, selectIds } = await import('../../../../src/activelabel/web/static/js/cv/map/similarity_view.js');

/** A block with only what the view functions read; the map is not drawn (no points), so nothing needs a canvas. */
function blockWith(over = {}) {
  return { map: null, sel: null, page: {}, state: {}, drawn: [], ...over };
}

test('mapPoints is empty before the first read, and hasMap follows it', () => {
  assert.deepEqual(mapPoints(blockWith()), { ids: [], xy: [], group: [] });
  assert.equal(hasMap(blockWith()), false);
  const map = { version: 1, points: { ids: ['a'], xy: [[0, 0]], group: [0] } };
  assert.equal(hasMap(blockWith({ map })), true);
});

test('scopeOf asks the step, and is every image without one', () => {
  assert.equal(scopeOf(blockWith()), ALL);
  assert.equal(scopeOf(blockWith({ page: { scope: () => 'c:2' } })), 'c:2');
});

test('liveSelection drops a selection made by a cluster when the scope is another', () => {
  const block = blockWith({ sel: { ids: new Set(['a']), polygon: null, scope: 'c:1' }, page: { scope: () => 'c:2' } });
  assert.equal(liveSelection(block), null);
  const kept = blockWith({ sel: { ids: new Set(['a']), polygon: null, scope: null } });
  assert.equal(liveSelection(kept).ids.size, 1);
});

test('selectIds keeps only the images the map has and says how many', () => {
  const map = { version: 1, points: { ids: ['a', 'b'], xy: [[0, 0], [1, 1]], group: [0, 0] } };
  const block = blockWith({ map: { ...map, points: { ...map.points } } });
  block.map.points.ids = [];   // nothing drawn: showMap returns at once
  assert.equal(selectIds(block, ['a', 'z']), 0);
  assert.equal(block.sel, null);
});

test('clearSelection and pick reach the step through the page callbacks', () => {
  const seen = [];
  const block = blockWith({ page: { onScope: (scope) => seen.push(scope) } });
  pick(block, ALL);
  assert.deepEqual(seen, [ALL]);
  block.sel = { ids: new Set(['a']), polygon: null, scope: 'c:1' };
  clearSelection(block);
  assert.deepEqual(seen, [ALL, ALL]);
});
