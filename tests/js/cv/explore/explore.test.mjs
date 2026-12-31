import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle, wait } from '../../helpers/wait.mjs';
import { CAPABILITIES } from '../../helpers/capabilities.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage, HTMLElement: window.HTMLElement,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close() { this.removeAttribute('open'); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { PICKED_MAX, explorePanel, exploreQuery } = await import('../../../../src/activelabel/web/static/js/cv/explore/explore.js');

const BODIES = {
  '/api/projects/6/curation': { totals: { measured: 0 }, thresholds: {} },
  '/api/projects/6/curation/uniqueness': { status: 'done', scored: 2, missing: 0, outdated: false },
  '/api/projects/6/curation/similarity': { status: 'done', method: 'tsne', groups: [{ group: 0, size: 1, typical: 'a' }], points_count: 3, points_version: 'v1', points: { ids: ['a', 'b', 'c'], xy: [[0, 0], [0, 1], [1, 1]], group: [0, -1, -1] } },
  '/api/projects/6/curation/similarity/clustering': { status: 'done', method: 'hdbscan', min_size: 5, noise: 2 },
  '/api/projects/6/curation/similarity/requirements': { packages: [], missing: [], install_needed: false, devices: ['auto'], images: 9, min_images: 5 },
};

/**
 * What Curation gives the map part, recorded: the grid's reloads and selection, the sources, the counts and the changes.
 * @returns {object} The host and what it saw.
 */
function fakeHost() {
  const seen = { sources: 0, counts: {}, after: 0, picked: [], checks: [], reloads: 0, selected: [] };
  const grid = { node: document.createElement('div'), selected: new Set(), reload: async () => { seen.reloads += 1; }, setSelected: (ids) => { seen.selected = ids; } };
  const host = {
    grid: () => grid, task: () => null, taskName: () => '', source: () => { seen.sources += 1; },
    mapPicked: (n) => seen.picked.push(n), count: (id, n) => { seen.counts[id] = n; }, after: async () => { seen.after += 1; },
    checkLabels: (...args) => seen.checks.push(args),
  };
  return { host, seen };
}

/**
 * The project page of a test.
 * @param {object} ctx The context of the steps.
 * @param {object} [more] More fields of the page.
 * @returns {object} The page.
 */
const pageOf = (ctx, more = {}) => ({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, showTab: () => {}, ...more });

/**
 * Answers the requests of the map part from `BODIES` (and `more`), recording the addresses.
 * @param {string[]} asked Where the addresses go.
 * @param {(path: string) => object|undefined} [more] Other answers by path.
 * @returns {() => void} Puts the real fetch back.
 */
function serve(asked, more = () => undefined) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(url);
    const path = url.split('?')[0];
    const body = more(path) ?? (path.endsWith('/images') ? { total: 0, items: [] } : BODIES[path] || {});
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  return () => { globalThis.fetch = real; };
}

test('#3973: the map part has no grid of its own; it gives the grid a query only when it shows something', () => {
  const base = { similar: null, textFilter: null, scope: 'all', task: null };
  assert.equal(exploreQuery(base), null, 'every image: the check of Curation fills the grid');
  assert.equal(exploreQuery({ ...base, scope: 'cluster:0' }).group, 0);
  assert.equal(exploreQuery({ ...base, scope: 'cluster:0' }).status, 'active');
  assert.equal(exploreQuery({ ...base, scope: 'none', task: 3 }).task, 3);
  assert.equal(exploreQuery({ ...base, similar: { id: 'i0' } }).similar, 'i0');
  assert.deepEqual(exploreQuery({ ...base, similar: { pair: { border: ['a', 'b'] } } }).ids, ['a', 'b']);
  assert.deepEqual(exploreQuery({ ...base, similar: { group: ['c', 'd'] } }).ids, ['c', 'd'], 'a group of similar images (#1738)');
  assert.equal(exploreQuery({ ...base, textFilter: { textQuery: 'cat' } }).textQuery, 'cat');
  assert.equal(exploreQuery({ ...base, textFilter: { textQuery: 'cat' } }).sort, undefined, 'a search keeps its own order');
  assert.deepEqual(exploreQuery({ ...base, picked: ['e', 'f'] }).ids, ['e', 'f'], 'the selection of the map is the grid\'s (#3975)');
  assert.equal(exploreQuery({ ...base, picked: Array.from({ length: PICKED_MAX + 5 }, (_, i) => `p${i}`) }).ids.length, PICKED_MAX);
  assert.equal(exploreQuery({ ...base, scope: 'cluster:0', picked: ['e'] }).ids, undefined, 'a cluster is its own query');
  const { host } = fakeHost();
  const part = explorePanel(pageOf({ project: { id: 6, counts: {} }, jobs: [], panels: {}, watchers: [] }), host);
  assert.equal(part.node.id, 'cur-map');
  assert.equal(part.node.querySelector('.grid'), null);
  assert.ok(part.searchNode.classList.contains('ts'), 'the text search is a node of its own, for its tile');
  assert.ok(part.similarNode, 'the groups of similar images are a node of their own, for their tile');
  assert.equal(part.uniqNodes.length, 3, 'the uniqueness, its sort and the video clips, for the uniqueness tile');
});

test('#1397: the map is read once for every step that asks, and a map that appears tells them and the sidebar', async () => {
  let stepper = 0;
  const ctx = { project: { id: 6, counts: { active: 3 } }, jobs: [], panels: {}, watchers: [] };
  const { host } = fakeHost();
  const part = explorePanel(pageOf(ctx, { renderStepper: () => { stepper += 1; } }), host);
  const asked = [];
  const restore = serve(asked);
  const told = [];
  part.onMap(() => told.push(part.mapReady()));
  try {
    assert.equal(part.mapRead(), false);
    await Promise.all([part.loadMap(), part.loadMap()]);
    await settle();
    const reads = () => asked.filter((u) => u.split('?')[0] === '/api/projects/6/curation/similarity/clustering').length;
    assert.equal(reads(), 1, 'two asking at once read it once');
    assert.equal(part.mapRead(), true);
    assert.equal(part.mapReady(), true);
    assert.ok(told.includes(true));
    assert.deepEqual(ctx.map, { ready: true, clusters: 1 });
    assert.ok(stepper > 0, 'the sidebar knows the map');
    assert.equal(part.points().ids.length, 3);
    await part.loadMap(true);
    assert.equal(reads(), 2, 'a refresh asks again');
  } finally {
    restore();
  }
});

test('before its first read the map does not tell the sidebar "No map" over the map the project page read', async () => {
  let stepper = 0;
  const ctx = { project: { id: 6, counts: { active: 3 } }, jobs: [], panels: {}, watchers: [], map: { ready: true, clusters: 6 } };
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Promise(() => {});   // no answer yet: the part is built and drawn while loading
  try {
    explorePanel(pageOf(ctx, { renderStepper: () => { stepper += 1; } }), fakeHost().host);
    await settle();
    assert.deepEqual(ctx.map, { ready: true, clusters: 6 });
    assert.equal(stepper, 0);
  } finally {
    globalThis.fetch = real;
  }
});

test('#1288, #3973: a cluster picked in the bar of the map becomes what the grid shows; a check lets it go', async () => {
  const ctx = { project: { id: 6, counts: { active: 3 } }, jobs: [], panels: {}, watchers: [] };
  const { host, seen } = fakeHost();
  const part = explorePanel(pageOf(ctx), host);
  document.body.appendChild(part.node);
  const restore = serve([]);
  try {
    part.mounted = true;
    await part.mount();
    await wait();
    const bar = part.node.querySelector('.sim-tools #sim-scope');
    assert.ok(bar, 'the map has clusters: the scope is offered in its bar');
    assert.deepEqual([...bar.options].map((o) => o.value), ['all', 'cluster:0', 'none']);
    bar.value = 'cluster:0';
    bar.dispatchEvent(new window.Event('change'));
    assert.equal(seen.sources, 1, 'the grid is told');
    assert.equal(part.query().group, 0);
    assert.notEqual(part.sourceText(), '');
    assert.equal(part.clearSource(), true, 'it showed a cluster');
    assert.equal(part.query(), null);
    assert.equal(part.clearSource(), false, 'nothing left to let go');
  } finally {
    restore();
    part.node.remove();
  }
});

test('#667: the sort and the limit of the uniqueness are given to the grid of the uniqueness tile', async () => {
  const ctx = { project: { id: 6, counts: { active: 3 } }, jobs: [], panels: {}, watchers: [] };
  const { host, seen } = fakeHost();
  const part = explorePanel(pageOf(ctx), host);
  const box = document.createElement('div');
  box.append(...part.uniqNodes);
  document.body.appendChild(box);
  const restore = serve([]);
  try {
    await part.mount();
    await wait();
    assert.equal(box.querySelector('.uniq-controls').hidden, false);
    const select = box.querySelector('#uniq-sort');
    select.value = 'uniqueness_desc';
    select.dispatchEvent(new window.Event('change'));
    await wait();
    assert.equal(part.uniqQuery().sort, 'uniqueness_desc');
    assert.ok(seen.reloads > 0, 'the grid reads again');
  } finally {
    restore();
    box.remove();
  }
});

test('#613: "Show similar" sends the image to the grid and "Show all" lets it go', async () => {
  setMessages({ 'cur.similar_to': 'Similar to {name}', 'cur.similar_clear': 'Show all' }, 'en');
  const ctx = { project: { id: 6, counts: { active: 2 } }, jobs: [], panels: {}, watchers: [], tab: 'curation' };
  const { host, seen } = fakeHost();
  const part = explorePanel(pageOf(ctx), host);
  document.body.appendChild(part.filterLine);
  try {
    part.showSimilar({ id: 'i0', name: 'a.png' });
    assert.equal(part.query().similar, 'i0');
    assert.equal(seen.sources, 1);
    const line = part.filterLine.querySelector('.similar-line');
    assert.equal(line.hidden, false);
    assert.match(line.textContent, /Similar to a\.png/);
    [...line.querySelectorAll('button')].find((b) => b.textContent === 'Show all').click();
    assert.equal(line.hidden, true);
    assert.equal(part.query(), null);
    assert.equal(seen.sources, 2);
  } finally {
    part.filterLine.remove();
  }
});

test('#969: a classification project lists its confused class pairs; a pair sends its border to the grid, in order', async () => {
  setMessages({ 'cpair.border_of': 'Border {a}/{b}: {n}', 'cpair.show': 'Show border', 'cur.similar_clear': 'Show all' }, 'en');
  const ctx = { project: { id: 6, task: 'classification', capabilities: CAPABILITIES.classification, counts: { active: 2 } }, jobs: [], panels: {}, watchers: [], tab: 'curation' };
  const { host } = fakeHost();
  const part = explorePanel(pageOf(ctx), host);
  document.body.append(part.node, part.filterLine, part.pairsNode);
  const pairs = { ready: true, images: 2, classes: 2, pairs: [{ a: 'cat', b: 'lynx', size_a: 1, size_b: 1, count_ab: 1, count_ba: 1, share_ab: 1, share_ba: 1, share: 1, centroid: 0.9, border: ['i1', 'i0'] }] };
  const restore = serve([], (path) => (path.endsWith('/class-pairs') ? pairs : path.includes('/similarity') ? {} : undefined));
  try {
    await part.mount();
    await settle();
    assert.equal(part.node.querySelector('.cpair'), null, '#4114: the pairs are not between the map and the grid');
    const block = part.pairsNode;
    assert.ok(block.classList.contains('cpair'));
    assert.equal(block.hidden, false);
    [...block.querySelectorAll('button')].find((b) => b.textContent === 'Show border').click();
    assert.deepEqual(part.query().ids, ['i1', 'i0']);
    const line = part.filterLine.querySelector('.similar-line');
    assert.equal(line.hidden, false);
    assert.match(line.textContent, /Border cat\/lynx: 2/);
    line.querySelector('.chip-x').click();   // #1740: the border is a chip with its ✕
    assert.equal(line.hidden, true);
    assert.equal(part.query(), null);
  } finally {
    restore();
    part.node.remove();
    part.filterLine.remove();
    part.pairsNode.remove();
  }
  const other = explorePanel(pageOf({ ...ctx, project: { id: 6, task: 'detection', capabilities: CAPABILITIES.detection, counts: {} } }), fakeHost().host);
  const back = serve([], () => ({}));
  try { await other.mount(); } finally { back(); }
  assert.equal(other.pairsNode.hidden, true);
});

test('#1541: when the map is computed again the groups of similar images are read again and their tile counts them', async () => {
  const ctx = { project: { id: 6, counts: { active: 3 } }, jobs: [], panels: {}, watchers: [] };
  const { host, seen } = fakeHost();
  const part = explorePanel(pageOf(ctx), host);
  document.body.appendChild(part.similarNode);
  let summaries = 0;
  let made = '2026-01-01';
  let groups = [];
  const restore = serve([], (path) => {
    if (path === '/api/projects/6/curation/similarity/similar-groups') { summaries += 1; return { ready: true, groups, total: groups.length, images: 2, distance: 0.1, default: 0.1, min: 0.05, max: 0.2, near: 0.02, offset: 0 }; }
    if (path === '/api/projects/6/curation/similarity') return { ...BODIES[path], finished: made };
    return undefined;
  });
  try {
    await part.mount();
    await wait();
    assert.ok(part.similarNode.querySelector('#similar-none'), 'no groups yet');
    const before = summaries;
    await part.loadMap(true);
    await wait();
    assert.equal(summaries, before, 'the same map does not read the summary again');
    made = '2026-01-02';
    groups = [{ ids: ['a', 'b'], distance: 0.1 }];
    await part.loadMap(true);
    await wait();
    assert.ok(summaries > before, 'a new map reads the summary again');
    assert.equal(seen.counts.similar, 1, 'the tile has its count');
    assert.equal(part.similarNode.querySelectorAll('.cur-group').length, 0, 'a closed panel draws no group, nor its thumbnails');
    part.showBand();
    assert.equal(part.similarNode.querySelectorAll('.cur-group').length, 1);
  } finally {
    restore();
    part.similarNode.remove();
  }
});

test('#1535: a refresh after images were excluded reads the map again (its clusters, coverage and outdated state)', async () => {
  const ctx = { project: { id: 6, counts: { active: 3 } }, jobs: [], panels: {}, watchers: [] };
  const part = explorePanel(pageOf(ctx), fakeHost().host);
  const asked = [];
  const restore = serve(asked);
  try {
    await part.mount();
    await wait();
    const maps = () => asked.filter((u) => u.split('?')[0] === '/api/projects/6/curation/similarity').length;
    const before = maps();
    part.refresh();
    await wait();
    assert.ok(maps() > before, 'the map is asked again');
  } finally {
    restore();
  }
});

test('#4266: the line over the grid names a leak group as a leak and a group of similar images as similar', async () => {
  setMessages({
    'similar.group_shown_other': '{n} images of a group of similar images.',
    'similar.leak_group_shown_other': '{n} images of a group that leaks between splits.',
    'cur.similar_clear': 'Show all',
  }, 'en');
  const ctx = { project: { id: 6, counts: { active: 2 } }, jobs: [], panels: {}, watchers: [], tab: 'curation' };
  const { host } = fakeHost();
  host.grid().node.scrollIntoView = () => {};
  const part = explorePanel(pageOf(ctx), host);
  document.body.appendChild(part.filterLine);
  try {
    await part.showGroup(['a', 'b'], true);
    assert.match(part.filterLine.querySelector('.similar-line').textContent, /2 images of a group that leaks between splits/);
    await part.showGroup(['a', 'b']);
    assert.match(part.filterLine.querySelector('.similar-line').textContent, /2 images of a group of similar images/);
  } finally {
    part.filterLine.remove();
  }
});
