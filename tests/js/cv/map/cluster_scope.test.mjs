import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const {
  ALL, NONE, activeGrouping, clusterScope, drawnOf, drawnScope, scopeChip, scopeDrawn, scopeQuery, scopeChoices, scopeCluster, scopeExists, scopeGone, scopeGroup, scopeInfo, scopeName, scopeRow,
  scopeSelect, scopeSize, scopeSwatch,
} = await import('../../../../src/activelabel/web/static/js/cv/map/cluster_scope.js');

setMessages({
  'scope.chip_group': 'Group {name}', 'scope.group_unknown': 'Drawn group', 'groups.title': 'Drawn groups',
  'scope.label': 'Cluster', 'scope.all': 'All', 'scope.cluster': 'Cluster {n}', 'scope.none': 'No group', 'scope.no_cluster': 'No cluster', 'scope.clusters': 'Clusters',
  'scope.total': '{n} of {total} images', 'gal.remove': 'Remove the filter {name}',
}, 'en');

const INFO = { total: 10, clusters: [{ group: 0, size: 6 }, { group: 2, size: 0 }], noise: 4 };

test('#1288: a scope is every image, one cluster or the images without one, and gives the group of the query', () => {
  assert.equal(clusterScope(2), 'cluster:2');
  assert.equal(scopeCluster('cluster:2'), 2);
  assert.equal(scopeCluster(ALL), null);
  assert.equal(scopeGroup(ALL), null);
  assert.equal(scopeGroup(NONE), -1);
  assert.equal(scopeGroup('cluster:0'), 0);
  assert.equal(scopeName('cluster:0'), 'Cluster 1');
  assert.equal(scopeName(NONE), 'No group');
  assert.equal(scopeName(ALL), 'All');
});

test('#1288, #1737: the sizes come from the state of the map; the rest of the images have no cluster; an emptied cluster is gone', () => {
  const emptied = scopeInfo({ points_count: 10, groups: [{ group: 0, size: 6, typical: 'a' }, { group: 2, size: 0 }] });
  assert.deepEqual(emptied, { ...INFO, clusters: [{ group: 0, size: 6 }], grouping: { method: 'auto' } });
  assert.equal(scopeExists('cluster:2', emptied), false, 'the scope goes back to every image');
  assert.deepEqual(scopeInfo(null), { total: 0, clusters: [], noise: 0, grouping: { method: 'auto' } });
  assert.deepEqual(scopeInfo({ points_count: 7, provisional: true, groups: [] }), { total: 7, clusters: [], noise: 0, grouping: { method: 'auto' } }, '#1535: a provisional map has no clusters, so no image is without one');
  assert.equal(scopeSize(ALL, INFO), 10);
  assert.equal(scopeSize(NONE, INFO), 4);
  assert.equal(scopeSize('cluster:0', INFO), 6);
  assert.equal(scopeSize('cluster:9', INFO), 0);
});

test('#1288: a scope the new map does not have can no longer stay', () => {
  assert.ok(scopeExists(ALL, { total: 0, clusters: [], noise: 0 }));
  assert.ok(scopeExists('cluster:2', INFO));
  assert.ok(!scopeExists('cluster:1', INFO));
  assert.ok(scopeExists(NONE, INFO));
  assert.ok(!scopeExists(NONE, { ...INFO, noise: 0 }));
});

test('#1288: the choices list every image, the clusters (an empty one too) and the images without one when there are some', () => {
  assert.deepEqual(scopeChoices(INFO).map((c) => [c.value, c.count]), [['all', 10], ['cluster:0', 6], ['cluster:2', 0], ['none', 4]]);
  assert.deepEqual(scopeChoices({ ...INFO, noise: 0 }).map((c) => c.value), ['all', 'cluster:0', 'cluster:2']);
});

test('#1288: the select groups the clusters, says the sizes and reports the scope picked', () => {
  const picked = [];
  const select = scopeSelect({ id: 's1', info: INFO, scope: 'cluster:2', onChange: (s) => picked.push(s) });
  assert.deepEqual([...select.options].map((o) => o.textContent), ['All (10)', 'Cluster 1 (6)', 'Cluster 3 (0)', 'No group (4)']);
  assert.equal(select.querySelector('optgroup').label, 'Clusters');
  assert.equal(select.value, 'cluster:2');
  select.value = NONE;
  select.dispatchEvent(new window.Event('change'));
  assert.deepEqual(picked, ['none']);
});

test('#1288: the chip names the scope, keeps its colour or a hollow dot, and its × (or Delete) removes it', () => {
  let removed = 0;
  const chip = scopeChip('cluster:2', () => { removed += 1; });
  assert.match(chip.textContent, /Cluster 3/);
  assert.equal(chip.querySelector('.chip-x').getAttribute('aria-label'), 'Remove the filter Cluster 3');
  chip.querySelector('.chip-x').click();
  chip.querySelector('.chip-x').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Delete' }));
  chip.querySelector('.chip-x').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'a' }));
  assert.equal(removed, 2);
  assert.ok(scopeSwatch(NONE).classList.contains('is-hollow'));
  assert.equal(scopeSwatch(ALL), null);
});

test('#1288: the line is hidden without a map, shows the chip and the total of a scope, and the × gives the focus back to the select', () => {
  let scope = ALL;
  const row = scopeRow({ id: 'cur-scope', onChange: (s) => { scope = s; row.draw(INFO, scope); } });
  document.body.append(row.node);
  row.draw({ total: 0, clusters: [], noise: 0 }, ALL);
  assert.equal(row.node.hidden, true);
  row.draw(INFO, ALL);
  assert.equal(row.node.hidden, false);
  assert.equal(row.node.querySelector('.filter-chip'), null);
  row.shown(10);
  assert.equal(row.node.querySelector('[role="status"]').textContent, '');   // every image: the grid says the total
  const select = row.node.querySelector('#cur-scope');
  select.value = 'cluster:0';
  select.dispatchEvent(new window.Event('change'));
  assert.equal(scope, 'cluster:0');
  row.shown(5);
  assert.equal(row.node.querySelector('[role="status"]').textContent, '5 of 10 images');
  row.node.querySelector('.chip-x').click();
  assert.equal(scope, ALL);
  assert.equal(row.node.querySelector('.filter-chip'), null);
  assert.equal(document.activeElement, row.node.querySelector('#cur-scope'));
  row.node.remove();
});

test('#1288: as the bar of the map, the line has the select only', () => {
  const bar = scopeRow({ id: 'sim-scope', bar: true, onChange: () => {} });
  bar.draw(INFO, 'cluster:0');
  bar.shown(6);
  assert.ok(bar.node.classList.contains('sim-tools'));
  assert.equal(bar.node.querySelector('#sim-scope').value, 'cluster:0');
  assert.equal(bar.node.querySelector('.filter-chip'), null);
  assert.equal(bar.node.querySelector('[role="status"]'), null);
});

test('#1741: without its select (the Map tab has the one of its bar) the line shows only a scope in use', () => {
  const row = scopeRow({ id: 'cur-scope-p', onChange: () => {} });
  row.draw(INFO, ALL);
  row.picker(false);
  assert.equal(row.node.hidden, true);
  assert.equal(row.node.querySelector('select'), null);
  row.draw(INFO, 'cluster:0');
  assert.equal(row.node.hidden, false);
  assert.equal(row.node.querySelector('select'), null);
  assert.ok(row.node.querySelector('.filter-chip'));
  row.picker(true);
  assert.ok(row.node.querySelector('#cur-scope-p'));
});

const DRAWN = { total: 10, clusters: [{ group: 0, size: 6 }], noise: 4, drawn: [{ id: 'g1', name: 'Night', color_index: 2, size: 3, status: 'ok' }] };

test('#1290: a drawn group is a scope of its own, filtered with drawn=', () => {
  const scope = drawnScope('g1');
  assert.equal(scope, 'group:g1');
  assert.equal(scopeDrawn(scope), 'g1');
  assert.equal(scopeDrawn('cluster:1'), null);
  assert.deepEqual(scopeQuery(scope), { group: null, drawn: 'g1' });
  assert.deepEqual(scopeQuery(clusterScope(2)), { group: 2, drawn: null });
  assert.equal(drawnOf(scope, DRAWN).name, 'Night');
  assert.ok(scopeExists(scope, DRAWN));
  assert.ok(!scopeExists('group:gone', DRAWN));
  assert.equal(scopeName(scope, DRAWN), 'Night');
  assert.equal(scopeName(scope), 'Drawn group');
  assert.equal(scopeSize(scope, DRAWN), 3);
});

test('#1290: the drawn groups come last in the choices and in an option group of the select, with a square swatch', () => {
  assert.deepEqual(scopeChoices(DRAWN).map((c) => c.kind), ['all', 'cluster', 'none', 'drawn']);
  const select = scopeSelect({ id: 's', info: DRAWN, scope: 'group:g1', onChange: () => {} });
  assert.equal(select.querySelectorAll('optgroup')[1].getAttribute('label'), 'Drawn groups');
  assert.equal(select.value, 'group:g1');
  const swatch = scopeSwatch('group:g1', DRAWN);
  assert.ok(swatch.classList.contains('is-square'));
  assert.match(swatch.getAttribute('style'), /--group-3/);
  assert.match(scopeChip('group:g1', () => {}, DRAWN).textContent, /Group Night/);
});

test('#2998: the scope line has no menu of actions of its own (they are in the bar of the selection)', () => {
  const row = scopeRow({ id: 'cur-scope', onChange: () => {} });
  row.draw(DRAWN, 'group:g1');
  assert.equal(row.node.querySelector('.scope-actions, [aria-haspopup="menu"]'), null);
  assert.match(row.node.textContent, /Night/);
});

test('#1739: the grouping of the map is the one kept with it, else a finished regrouping, else the automatic one', () => {
  assert.deepEqual(activeGrouping({ grouping: { method: 'kmeans', groups: 5 }, clustering: { status: 'done', method: 'hdbscan' } }), { method: 'kmeans', groups: 5 });
  assert.deepEqual(activeGrouping({ clustering: { status: 'done', method: 'hdbscan', groups: 0, min_size: 5 } }), { method: 'hdbscan', groups: 0, min_size: 5 });
  assert.deepEqual(activeGrouping({ clustering: { status: 'running', method: 'hdbscan' } }), { method: 'auto' });
  assert.deepEqual(activeGrouping(null), { method: 'auto' });
});

test('#1739: the noise of HDBSCAN is "no cluster", the atypical images of the other groupings keep their name', () => {
  const hdbscan = scopeInfo({ points_count: 10, groups: [{ group: 0, size: 6 }], grouping: { method: 'hdbscan', min_size: 5 } });
  assert.equal(scopeName(NONE, hdbscan), 'No cluster');
  assert.equal(scopeName(NONE), 'No cluster', 'a caller without the sizes names it as the map read last');
  const kmeans = scopeInfo({ points_count: 10, groups: [{ group: 0, size: 6 }], grouping: { method: 'kmeans', groups: 2 } });
  assert.equal(scopeName(NONE, kmeans), 'No group');
  assert.equal(scopeName(NONE), 'No group');
});

test('#2013: the scope line names its options again in the new language', () => {
  const row = scopeRow({ id: 'cur-scope-l', onChange: () => {} });
  document.body.append(row.node);
  row.draw(INFO, ALL);
  assert.match(row.node.querySelector('option').textContent, /^All \(/);
  setMessages({ 'scope.all': 'Todas', 'scope.label': 'Cluster', 'scope.cluster': 'Cluster {n}' }, 'pt-BR');
  document.dispatchEvent(new window.CustomEvent('al-language', { detail: { language: 'pt' } }));
  assert.match(row.node.querySelector('option').textContent, /^Todas \(/);
  row.node.remove();
  setMessages({ 'scope.all': 'All' }, 'en');
});

test('#4577: the toast of a missing scope names a drawn group or a cluster, and a new map only after one', () => {
  setMessages({ 'scope.gone': 'Not on the new map', 'scope.cluster_gone': 'Cluster not on this map', 'scope.group_gone': 'Group not on this map' }, 'en');
  assert.equal(scopeGone(drawnScope('zzz'), false), 'Group not on this map');
  assert.equal(scopeGone(drawnScope('zzz'), true), 'Group not on this map');
  assert.equal(scopeGone(clusterScope(98), false), 'Cluster not on this map', 'an address naming a cluster the map never had');
  assert.equal(scopeGone(clusterScope(98), true), 'Not on the new map');
});
