import assert from 'node:assert/strict';
import { test } from 'node:test';

const { exploreScopeFromSearch, withExploreScope, withoutExplore } = await import('../../../../src/activelabel/web/static/js/cv/explore/explore_address.js');

test('a cluster, the images without one and a drawn group are written and read back', () => {
  assert.equal(withExploreScope('', 'cluster:1'), '?cluster=2'); // the screen says "Cluster 2" (#3283)
  assert.equal(exploreScopeFromSearch('?cluster=2'), 'cluster:1');
  assert.equal(exploreScopeFromSearch('?cluster=1'), 'cluster:0');
  assert.equal(exploreScopeFromSearch('?cluster=0'), 'all'); // there is no Cluster 0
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
