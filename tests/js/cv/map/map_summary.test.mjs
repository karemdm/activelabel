import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { classMix, clusterSummary, drawnSummary, pickedSummary, summaryPanel, wholeMap } = await import('../../../../src/activelabel/web/static/js/cv/map/map_summary.js');

setMessages({
  'scope.all': 'All', 'scope.cluster': 'Cluster {n}', 'scope.none': 'No group', 'scope.clusters': 'Clusters',
  'sim.sum.images': 'Images', 'sim.sum.share': 'Of the dataset', 'sim.sum.annotated': 'Annotated',
  'sim.sum.mix': 'Class mix', 'sim.mixed': 'Mixed classes.', 'sim.top_of': 'Dominant class: {name} ({share} of the classes annotated).', 'scopeact.check': 'Check labels', 'sim.sum.other': 'others ({n})', 'sim.sum.no_labels': 'no annotation', 'sim.sum.no_objects': 'no objects',
  'sim.sum.typical': 'Typical image', 'sim.sum.typical_help': 'The closest to the centre of the cluster.',
  'sim.sum.open_typical': 'Open the typical image {name}', 'sim.sum.sample': 'Some images',
  'sim.sum.values': 'Values', 'sim.sum.range': '{min} to {max} · mean {mean}',
  'sim.sum.empty': 'Pick a cluster or a group to see its summary.', 'sim.sum.empty_drawn': 'Pick a drawn group to see its summary.', 'sim.sum.from': 'Comes from', 'sim.sum.typical_help_group': 'The closest to the centre of the group.', 'sim.sum.picked': 'Selection on the map', 'sim.sum.typical_help_picked': 'The closest to the centre of the selection.', 'scope.group_unknown': 'Drawn group', 'scopeact.button': 'Actions',
}, 'en');

const INFO = { total: 60, clusters: [{ group: 0, size: 15 }, { group: 1, size: 30 }], noise: 15 };
const SUMMARY = {
  ready: true, group: 1, size: 30, share: 0.5, annotated: 0.9, typical: 'a', sample: ['b', 'c'],
  typical_image: { id: 'a', name: 'cam/a.jpg', status: 'active', width: 10, height: 10 },
  mix: { unit: 'images', classes: [{ name: 'cat', share: 0.75 }, { name: 'dog', share: 0.25 }], others: { count: 0, share: 0 }, unlabelled: 0.1 },
};

/** Answers the summary requests with `answer` and records them. */
async function withApi(answer, fn) {
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(url);
    const body = typeof answer === 'function' ? answer(url) : answer;
    return body.status ? { ok: false, status: body.status, text: async () => '{}' } : { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try { await fn(); } finally { globalThis.fetch = real; }
  return asked;
}

test('#1289: without a pick the panel sums the whole map up and asks for a cluster', () => {
  const text = wholeMap(INFO).textContent;
  assert.match(text, /All/);
  assert.match(text, /Images60Clusters2No group15/);
  assert.match(text, /Pick a cluster/);
});

test('#3988: with the clusters hidden the whole map counts its images only and asks for a drawn group', () => {
  const text = wholeMap(INFO, false).textContent;
  assert.match(text, /Images60/);
  assert.doesNotMatch(text, /Clusters|No group|Pick a cluster/);
  assert.match(text, /Pick a drawn group/);
});

test('#1289: a cluster shows its numbers, its class mix, its typical image and its images', () => {
  const seen = { open: [] };
  const node = clusterSummary({ projectId: 3, onOpen: (i) => seen.open.push(i) }, 'cluster:1', SUMMARY);
  assert.equal(node.querySelector('h2').textContent, 'Cluster 2');
  assert.deepEqual([...node.querySelectorAll('.sim-stat dd')].map((d) => d.textContent), ['30', '50%', '90%']);
  assert.equal(node.querySelector('.mix-name').textContent, 'cat');
  assert.match(node.querySelector('.mix-bar i').getAttribute('style'), /--w: 75%;/);
  assert.equal(node.querySelector('.thumb-name').textContent, 'cam/a.jpg');
  assert.equal(node.querySelectorAll('.sim-strip img').length, 2);
  node.querySelector('.thumb-img').click();
  assert.deepEqual(seen, { open: [SUMMARY.typical_image] });
});

test('#1289: the mix adds up the classes past five and ends with the images without a label', () => {
  const mix = classMix({ classes: [{ name: 'a', share: 0.5 }], others: { count: 2, share: 0.2 }, unlabelled: 0.3 }, 'red');
  const rows = [...mix.querySelectorAll('li')];
  assert.deepEqual(rows.map((r) => r.querySelector('.mix-name').textContent), ['a', 'others (2)', 'no annotation']);
  assert.ok(rows[2].classList.contains('mix-none'));
  const none = classMix({ classes: [], others: { count: 0, share: 0 }, unlabelled: 1 }, 'red');
  assert.equal(none.querySelector('.mix-pct').textContent, '100%');   // a project without annotations
});

test('#2720: the images found with no objects have their own row, apart from the ones not annotated', () => {
  const mix = classMix({ classes: [{ name: 'a', share: 1 }], others: { count: 0, share: 0 }, unlabelled: 0.25, empty: 0.5 }, 'red');
  const rows = [...mix.querySelectorAll('li')];
  assert.deepEqual(rows.map((r) => r.querySelector('.mix-name').textContent), ['a', 'no objects', 'no annotation']);
  assert.deepEqual(rows.map((r) => r.querySelector('.mix-pct').textContent), ['100%', '50%', '25%']);
});

test('#3698: with objects the classes (share of the objects) and the image status (share of the images) are two lists', () => {
  const mix = classMix({ unit: 'objects', classes: [{ name: 'person', share: 0.955 }, { name: 'bicycle', share: 0.045 }], others: { count: 0, share: 0 }, unlabelled: 0.2, empty: 0.467 }, 'red');
  const lists = [...mix.querySelectorAll('ul.mix')];
  assert.equal(lists.length, 2);
  assert.deepEqual([...lists[0].querySelectorAll('.mix-name')].map((n) => n.textContent), ['person', 'bicycle']);
  assert.deepEqual([...lists[1].querySelectorAll('.mix-name')].map((n) => n.textContent), ['no objects', 'no annotation']);
  assert.equal(mix.querySelectorAll('h3').length, 2);
  const only = classMix({ unit: 'objects', classes: [{ name: 'a', share: 1 }], others: { count: 0, share: 0 }, unlabelled: 0, empty: 0 }, 'red');
  assert.equal(only.querySelectorAll('ul.mix').length, 1, 'no state to tell: no second list');
});

test('#1289: a regression cluster shows the range of each target instead of a mix', () => {
  const data = { ...SUMMARY, mix: undefined, values: [{ name: 'age', count: 2, min: 10, mean: 20, max: 30 }], typical_image: null, sample: [] };
  const node = clusterSummary({ projectId: 3, onOpen: () => {} }, 'none', data);
  assert.equal(node.querySelector('.mix'), null);
  assert.match(node.querySelector('.sim-values').textContent, /age 10 to 30 · mean 20/);
  assert.equal(node.querySelector('.sim-typical'), null);
});

test('#1289: the panel reads a cluster once per version of the map and drops an older answer', async () => {
  const panel = summaryPanel({ projectId: 3, onOpen: () => {} });
  const asked = await withApi(SUMMARY, async () => {
    await panel.show('cluster:1', INFO, 'v1');
    await panel.show('cluster:1', INFO, 'v1');
  });
  assert.deepEqual(asked, ['/api/projects/3/curation/similarity/clusters/1']);
  assert.match(panel.node.textContent, /Cluster 2/);
  await withApi(SUMMARY, () => panel.show('all', INFO, 'v1'));
  assert.match(panel.node.textContent, /Pick a cluster/);
  const again = await withApi((url) => (url.endsWith('/-1') ? { ...SUMMARY, size: 15 } : SUMMARY), async () => {
    const late = panel.show('none', INFO, 'v2');
    await panel.show('cluster:1', INFO, 'v2');
    await late;
  });
  assert.equal(again.length, 2);
  assert.equal(panel.node.querySelector('h2').textContent, 'Cluster 2');   // the last pick wins
});

test('#1289: a cluster that left the map leaves the panel as it was and is read again next time', async () => {
  const panel = summaryPanel({ projectId: 3, onOpen: () => {} });
  const asked = await withApi({ status: 404 }, async () => {
    await panel.show('cluster:5', INFO, 'v1');
    await panel.show('cluster:5', INFO, 'v1');
  });
  assert.equal(asked.length, 2);
});

test('#1290: a drawn group shows its numbers at once, then its summary and the clusters its images come from', async () => {
  const info = { ...INFO, drawn: [{ id: 'g1', name: 'Night', color_index: 0, size: 6, ids: ['a'] }] };
  const node = drawnSummary({ projectId: 3, onOpen: () => {} }, 'group:g1', info);
  assert.equal(node.querySelector('h2').textContent, 'Night');
  assert.deepEqual([...node.querySelectorAll('.sim-stat dd')].map((d) => d.textContent), ['6', '10%']);
  const panel = summaryPanel({ projectId: 3, onOpen: () => {} });
  const answer = { ...SUMMARY, origin: [{ group: 1, count: 4 }, { group: -1, count: 2 }] };
  const asked = await withApi(answer, () => panel.show('group:g1', info, 'v1'));
  assert.deepEqual(asked, ['/api/projects/3/curation/groups/g1/summary']);
  assert.deepEqual([...panel.node.querySelectorAll('.sim-from li')].map((li) => li.textContent), ['Cluster 24', 'No group2']);
  assert.match(panel.node.textContent, /Comes from/);
  assert.match(panel.node.textContent, /centre of the group/);
  assert.ok(panel.node.querySelector('.mix'));
  assert.deepEqual(await withApi(answer, () => panel.show('group:g1', info, 'v1')), [], 'read once per version of the group');
  const renamed = { ...info, drawn: [{ ...info.drawn[0], name: 'Dusk' }] };
  assert.equal((await withApi(answer, () => panel.show('group:g1', renamed, 'v1'))).length, 1);
});

test('#2998: the summary only sums up; the images and the actions are in the bar of the selection', () => {
  const o = { projectId: 1, onOpen: () => {} };
  const info = { ...INFO, drawn: [{ id: 'g1', name: 'Night', color_index: 0, size: 4 }] };
  for (const node of [clusterSummary(o, 'cluster:1', SUMMARY), drawnSummary(o, 'group:g1', info), pickedSummary(o, ['a', 'b'], INFO), wholeMap(INFO)]) {
    assert.equal(node.querySelector('button.btn.primary'), null);
    assert.equal(node.querySelector('.scope-actions'), null);
  }
});

test('#1356: the summary of a drawn group is read in the task of the map', async () => {
  const info = { ...INFO, drawn: [{ id: 'g1', name: 'Night', color_index: 0, size: 6, ids: ['a'] }] };
  const panel = summaryPanel({ projectId: 3, task: () => 7, onOpen: () => {} });
  const asked = await withApi(SUMMARY, () => panel.show('group:g1', info, 'v1:task7'));
  assert.deepEqual(asked, ['/api/projects/3/curation/groups/g1/summary?task=7']);
});

test('#1412: a mixed cluster says so under the class mix and checks its labels; a pure one has no note', () => {
  const checked = [];
  const mixed = { ...SUMMARY, mix: { ...SUMMARY.mix, bits: 1 } };
  const node = clusterSummary({ projectId: 3, onOpen: () => {}, onCheck: (scope, name) => checked.push([scope, name]) }, 'cluster:1', mixed);
  assert.match(node.querySelector('.sim-mix-note').textContent, /Mixed classes\./);
  node.querySelector('.sim-mix-note button').click();
  assert.deepEqual(checked, [['cluster:1', 'Cluster 2']]);
  const pure = clusterSummary({ projectId: 3, onOpen: () => {}, onCheck: () => {} }, 'cluster:1', { ...SUMMARY, mix: { ...SUMMARY.mix, bits: 0 } });
  assert.equal(pure.querySelector('.sim-mix-note'), null);
});

test('#1739: the images picked with the Box or the Lasso are summed up, read once per selection', async () => {
  const node = pickedSummary({ projectId: 3, onOpen: () => {} }, ['a', 'b', 'c'], INFO);
  assert.equal(node.querySelector('h2').textContent, 'Selection on the map');
  assert.deepEqual([...node.querySelectorAll('.sim-stat dd')].map((d) => d.textContent), ['3', '5%']);
  const panel = summaryPanel({ projectId: 3, onOpen: () => {}, task: () => 7 });
  const picked = new Set(['a', 'b']);
  const answer = { ...SUMMARY, size: 2, origin: [{ group: 0, count: 2 }] };
  const asked = await withApi(answer, () => panel.show('all', INFO, 'v1', picked));
  assert.deepEqual(asked, ['/api/projects/3/curation/selection/summary']);
  assert.match(panel.node.textContent, /centre of the selection/);
  assert.deepEqual([...panel.node.querySelectorAll('.sim-from li')].map((li) => li.textContent), ['Cluster 12']);
  assert.deepEqual(await withApi(answer, () => panel.show('all', INFO, 'v1', picked)), [], 'read once per selection');
  assert.equal((await withApi(answer, () => panel.show('all', INFO, 'v1', new Set(['c'])))).length, 1);
  await withApi(answer, () => panel.show('all', INFO, 'v1'));
  assert.match(panel.node.textContent, /Pick a cluster/, 'without a selection the whole map again');
});
