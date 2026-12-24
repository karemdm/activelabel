import assert from 'node:assert/strict';
import { test } from 'node:test';

const { exploreScopeFromSearch, withExploreScope, withoutExplore } = await import('../../../../src/activelabel/web/static/js/cv/explore/explore_address.js');

test('a cluster, the images without one and a drawn group are written and read back', () => {
  assert.equal(withExploreScope('', 'cluster:3'), '?cluster=3');
  assert.equal(exploreScopeFromSearch('?cluster=3'), 'cluster:3');
  assert.equal(withExploreScope('?lang=pt', 'none'), '?lang=pt&cluster=none');
  assert.equal(exploreScopeFromSearch('?cluster=none'), 'none');
  assert.equal(withExploreScope('', 'group:g1'), '?group=g1');
  assert.equal(exploreScopeFromSearch('?group=g1'), 'group:g1');
});

test('every image leaves the address clean and an unknown value is ignored', () => {
  assert.equal(withExploreScope('?cluster=3&lang=pt', 'all'), '?lang=pt');
  assert.equal(withoutExplore('?cluster=3'), '');
  assert.equal(exploreScopeFromSearch('?cluster=abc'), 'all');
  assert.equal(exploreScopeFromSearch(''), 'all');
});
