import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle, wait } from '../../helpers/wait.mjs';
import { CAPABILITIES } from '../../helpers/capabilities.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close() { this.removeAttribute('open'); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { explorePanel, exploreQuery, checkLabels } = await import('../../../../src/activelabel/web/static/js/cv/explore/explore.js');

setMessages({ 'step.explore': 'Explore' }, 'en');

/** The tabs of a step, as the stepper makes them: every pane in one node; the ids shown and the selected one are kept. */
const SECTIONS = { ids: [], selected: [], counts: {}, tabs: [] };
function tabsView(key, label, tabs) {
  SECTIONS.ids = tabs.map((x) => x.id);
  SECTIONS.tabs = tabs;
  const node = document.createElement('div');
  tabs.forEach((x) => node.append(...x.nodes));
  return { node, select: (id) => SECTIONS.selected.push(id), setCount: (id, n) => { SECTIONS.counts[id] = n; }, hide: () => {}, current: () => 'map' };
}

test('#1397: the step has the four tabs of the map, map first, and its grid query', () => {
  const ctx = { project: { id: 6, counts: { active: 3 } }, jobs: [], panels: {}, watchers: [] };
  const panel = explorePanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView });
  assert.equal(panel.node.id, 'panel-explore');
  assert.ok(panel.node.querySelector('#h-explore').classList.contains('sr-only'), 'the page header already has the title (#1630)');
  assert.deepEqual(SECTIONS.ids, ['map', 'search', 'similar', 'uniqueness']);
  const base = { similar: null, textFilter: null, uniqueness: { sort: 'uniqueness_desc', uniqueBelow: null }, scope: 'all', task: null };
  assert.equal(exploreQuery(base).sort, 'uniqueness_desc');
  assert.equal(exploreQuery(base).status, 'active');
  assert.equal(exploreQuery({ ...base, similar: { id: 'i0' } }).similar, 'i0');
  assert.deepEqual(exploreQuery({ ...base, similar: { pair: { border: ['a', 'b'] } } }).ids, ['a', 'b']);
  assert.deepEqual(exploreQuery({ ...base, similar: { group: ['c', 'd'] } }).ids, ['c', 'd'], 'a group of similar images (#1738)');
  assert.equal(exploreQuery({ ...base, textFilter: { textQuery: 'cat' } }).textQuery, 'cat');
  assert.equal(exploreQuery({ ...base, textFilter: { textQuery: 'cat' } }).sort, undefined, 'a search keeps its own order');
});

test('#1397: the map is read once for every step that asks, and a map that appears tells them and the sidebar', async () => {
  let stepper = 0;
  const ctx = { project: { id: 6, counts: { active: 3 } }, jobs: [], panels: {}, watchers: [] };
  const panel = explorePanel({ ctx, projectId: 6, renderStepper: () => { stepper += 1; }, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView });
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const path = url.split('?')[0];
    if (path === '/api/projects/6/curation/similarity/clustering') asked.push(path);   // the first read of each load
    const body = path.endsWith('/images') ? { total: 0, items: [] } : BODIES[path] || {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const told = [];
  panel.onMap(() => told.push(panel.mapReady()));
  try {
    assert.equal(panel.mapRead(), false);
    await Promise.all([panel.loadMap(), panel.loadMap()]);
    await settle();
    assert.equal(asked.length, 1, 'two steps asking at once read it once');
    assert.equal(panel.mapRead(), true);
    assert.equal(panel.mapReady(), true);
    assert.ok(told.includes(true));
    assert.deepEqual(ctx.map, { ready: true, clusters: 1 });
    assert.ok(stepper > 0, 'the sidebar shows the map');
    assert.equal(panel.points().ids.length, 3);
    await panel.loadMap(true);
    assert.equal(asked.length, 2, 'a refresh asks again');
  } finally {
    globalThis.fetch = real;
  }
});


test('before its first read the map does not tell the sidebar "No map" over the map the project page read', async () => {
  let stepper = 0;
  const ctx = { project: { id: 6, counts: { active: 3 } }, jobs: [], panels: {}, watchers: [], map: { ready: true, clusters: 6 } };
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Promise(() => {});   // no answer yet: the step is built and drawn while loading
  try {
    explorePanel({ ctx, projectId: 6, renderStepper: () => { stepper += 1; }, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView });
    await settle();
    assert.deepEqual(ctx.map, { ready: true, clusters: 6 });
    assert.equal(stepper, 0);
  } finally {
    globalThis.fetch = real;
  }
});

const BODIES = {
  '/api/projects/6/curation': { totals: { measured: 0 }, thresholds: {} },
  '/api/projects/6/curation/uniqueness': { status: 'done', scored: 2, missing: 0, outdated: false },
  '/api/projects/6/curation/similarity': { status: 'done', method: 'tsne', groups: [{ group: 0, size: 1, typical: 'a' }], points_count: 3, points_version: 'v1', points: { ids: ['a', 'b', 'c'], xy: [[0, 0], [0, 1], [1, 1]], group: [0, -1, -1] } },
  '/api/projects/6/curation/similarity/clustering': { status: 'done', method: 'hdbscan', min_size: 5, noise: 2 },
  '/api/projects/6/curation/similarity/requirements': { packages: [], missing: [], install_needed: false, devices: ['auto'], images: 9, min_images: 5 },
};

test('#667, #1288: the grid of Explore sorts and filters the grid by uniqueness and by the scope of the map', async () => {
  const ctx = { project: { id: 6, counts: { active: 3 } }, jobs: [], panels: {}, watchers: [] };
  const panel = explorePanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView });
  document.body.appendChild(panel.node);
  const gridAsks = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const [path, query] = url.split('?');
    if (path.endsWith('/images')) gridAsks.push(Object.fromEntries(new URLSearchParams(query)));
    const body = path.endsWith('/images') ? { total: 0, items: [] } : BODIES[path] || {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    await panel.mount();
    await wait();
    const last = () => gridAsks.at(-1);
    assert.equal(last().sort, undefined);
    assert.equal(last().group, undefined);
    assert.ok(panel.node.querySelector('.uniq'));
    assert.equal(panel.node.querySelector('.uniq-controls').hidden, false);

    const select = panel.node.querySelector('#uniq-sort');
    select.value = 'uniqueness_desc';
    select.dispatchEvent(new window.Event('change'));
    await wait();
    assert.equal(last().sort, 'uniqueness_desc');

    const below = panel.node.querySelector('#uniq-below');
    below.value = '0.4';
    panel.node.querySelector('.uniq-below').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await wait();
    assert.equal(last().unique_below, '0.4');
    assert.equal(last().sort, 'uniqueness_desc');

    const scope = panel.node.querySelector('#cur-scope');
    assert.ok(scope, 'the map has clusters: the scope is offered');
    assert.deepEqual([...scope.options].map((o) => o.value), ['all', 'cluster:0', 'none']);
    scope.value = 'none';
    scope.dispatchEvent(new window.Event('change'));
    await wait();
    assert.equal(last().group, '-1');
    assert.equal(last().sort, 'uniqueness_desc');   // the scope combines with the other filters
    assert.ok(panel.node.querySelector('.cur-scope .filter-chip'));
    const bar = panel.node.querySelector('.sim-tools #sim-scope');
    assert.equal(bar.value, 'none', 'the bar of the map shows the same scope');
    bar.value = 'cluster:0';
    bar.dispatchEvent(new window.Event('change'));
    await wait();
    assert.equal(last().group, '0');
    assert.equal(panel.node.querySelector('#cur-scope').value, 'cluster:0');
    panel.node.querySelector('.cur-scope .chip-x').click();
    await wait();
    assert.equal(panel.node.querySelector('.cur-scope .filter-chip'), null);
    assert.equal(last().group, undefined);
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('#613: "Show similar" filters the grid by the image and "Show all" clears it', async () => {
  setMessages({ 'cur.similar_to': 'Similar to {name}', 'cur.similar_clear': 'Show all', 'lightbox.similar': 'Show similar' }, 'en');
  const ctx = { project: { id: 6, counts: { active: 2 } }, jobs: [], panels: {}, watchers: [] };
  const page = { ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView };
  const panel = explorePanel(page);
  document.body.appendChild(panel.node);
  const asked = [];
  const real = globalThis.fetch;
  const map = { status: 'done', points_count: 2, points_version: 'v1', points: { ids: ['i0', 'i1'], xy: [[0, 0], [1, 1]], group: [0, 0] }, groups: [] };
  globalThis.fetch = async (url) => {
    asked.push(url);
    let body = { totals: { measured: 0 }, thresholds: {} };
    if (url.includes('/images')) body = { total: 2, items: [{ id: 'i0', name: 'a.png', status: 'active' }, { id: 'i1', name: 'b.png', status: 'active' }] };
    else if (url.includes('/similarity/requirements')) body = { images: 2, min_images: 2, devices: ['auto'] };
    else if (url.includes('/similarity')) body = map;
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    await panel.mount();
    await settle();
    panel.node.querySelector('.thumb-btn').click();
    const button = document.querySelector('dialog.lightbox [data-action="similar"]');
    assert.ok(button, 'with a map the lightbox offers Show similar');
    asked.length = 0;
    button.click();
    await settle();
    assert.ok(asked.some((u) => u.includes('similar_to=i0')));
    const line = panel.node.querySelector('.similar-line');
    assert.equal(line.hidden, false);
    assert.match(line.textContent, /Similar to a\.png/);
    asked.length = 0;
    [...line.querySelectorAll('button')].find((b) => b.textContent === 'Show all').click();
    await settle();
    assert.equal(line.hidden, true);
    assert.ok(asked.some((u) => u.includes('/images') && !u.includes('similar_to')));
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('#969: a classification project lists its confused class pairs; a pair shows its border in the grid, in order', async () => {
  setMessages({ 'cpair.border_of': 'Border {a}/{b}: {n}', 'cpair.show': 'Show border', 'cur.similar_clear': 'Show all' }, 'en');
  const ctx = { project: { id: 6, task: 'classification', capabilities: CAPABILITIES.classification, counts: { active: 2 } }, jobs: [], panels: {}, watchers: [] };
  const panel = explorePanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView });
  document.body.appendChild(panel.node);
  const asked = [];
  const real = globalThis.fetch;
  const pairs = { ready: true, images: 2, classes: 2, pairs: [{ a: 'cat', b: 'lynx', size_a: 1, size_b: 1, count_ab: 1, count_ba: 1, share_ab: 1, share_ba: 1, share: 1, centroid: 0.9, border: ['i1', 'i0'] }] };
  globalThis.fetch = async (url) => {
    asked.push(url);
    let body = { totals: { measured: 0 }, thresholds: {} };
    if (url.includes('/images')) body = { total: 2, items: [{ id: 'i1', name: 'b.png', status: 'active' }, { id: 'i0', name: 'a.png', status: 'active' }] };
    else if (url.includes('/class-pairs')) body = pairs;
    else if (url.includes('/similarity/requirements')) body = { images: 2, min_images: 2, devices: ['auto'] };
    else if (url.includes('/similarity')) body = {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    await panel.mount();
    await settle();
    const block = panel.node.querySelector('.cpair');
    assert.equal(block.hidden, false);
    asked.length = 0;
    [...block.querySelectorAll('button')].find((b) => b.textContent === 'Show border').click();
    await settle();
    assert.ok(asked.some((u) => u.includes('ids=i1%2Ci0') || u.includes('ids=i1,i0')));
    const line = panel.node.querySelector('.similar-line');
    assert.equal(line.hidden, false);
    assert.match(line.textContent, /Border cat\/lynx: 2/);
    line.querySelector('.chip-x').click();   // #1740: the border is a chip with its ✕
    assert.equal(line.hidden, true);
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
  const other = explorePanel({ ctx: { ...ctx, project: { id: 6, task: 'detection', capabilities: CAPABILITIES.detection, counts: {} } }, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView });
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => '{}' });
  try { await other.mount(); } finally { globalThis.fetch = real; }
  assert.equal(other.node.querySelector('.cpair').hidden, true);
});

test('#1535, #1539: after images are excluded the map is read again (its clusters, coverage and outdated state)', async () => {
  const ctx = { project: { id: 6, counts: { active: 3 } }, jobs: [], panels: {}, watchers: [] };
  const panel = explorePanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView });
  document.body.appendChild(panel.node);
  const maps = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const path = url.split('?')[0];
    if (path === '/api/projects/6/curation/similarity') maps.push(url);
    if (path.endsWith('/images/exclude')) return { ok: true, status: 200, text: async () => JSON.stringify({ changed: 1 }) };
    const body = path.endsWith('/images') ? { total: 1, ids: ['a'], items: [{ id: 'a', name: 'a.png', status: 'active' }] } : BODIES[path] || {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    await panel.mount();
    await wait();
    const top = panel.node.querySelector('.sel-top [data-act="all"]');
    assert.ok(top && (top.closest('.sel-top').compareDocumentPosition(panel.node.querySelector('.exp-browse')) & Node.DOCUMENT_POSITION_FOLLOWING), '#3687: the toggle is above the grid');
    assert.equal(panel.node.querySelector('.exp-browse [data-act="all"]'), null);
    top.click();
    await wait();
    const before = maps.length;
    panel.node.querySelector('[data-act="exclude"]').click();
    await wait();
    assert.ok(maps.length > before, 'the map is asked again');
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('#1541: when the map is computed again the groups of similar images are read again, without a reload', async () => {
  const ctx = { project: { id: 6, counts: { active: 3 } }, jobs: [], panels: {}, watchers: [] };
  const panel = explorePanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView });
  document.body.appendChild(panel.node);
  let summaries = 0;
  let made = '2026-01-01';
  let groups = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const path = url.split('?')[0];
    let body = BODIES[path] || {};
    if (path === '/api/projects/6/curation/similarity/similar-groups') { summaries += 1; body = { ready: true, groups, total: groups.length, images: 2, distance: 0.1, default: 0.1, min: 0.05, max: 0.2, near: 0.02, offset: 0 }; }
    if (path === '/api/projects/6/curation/similarity') body = { ...body, finished: made };
    if (path.endsWith('/images')) body = { total: 2, ids: ['a', 'b'], items: [{ id: 'a', name: 'a.png' }, { id: 'b', name: 'b.png' }] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    await panel.mount();
    await wait();
    assert.ok(panel.node.querySelector('#similar-none'), 'no groups yet');
    const before = summaries;
    await panel.loadMap(true);
    await wait();
    assert.equal(summaries, before, 'the same map does not read the summary again');
    made = '2026-01-02';
    groups = [{ ids: ['a', 'b'], distance: 0.1 }];
    await panel.loadMap(true);
    await wait();
    assert.ok(summaries > before, 'a new map reads the summary again');
    assert.equal(SECTIONS.counts.similar, 1, 'the closed tab has its count');
    assert.equal(panel.node.querySelectorAll('.cur-group').length, 0, 'the closed tab draws no group, nor its thumbnails');
    SECTIONS.tabs.find((x) => x.id === 'similar').onShow();
    assert.equal(panel.node.querySelectorAll('.cur-group').length, 1);
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('#2088: Search and Similar are forms: the grid under them waits for a search or a chosen image', () => {
  const ctx = { project: { id: 6, counts: { active: 3 } }, jobs: [], panels: {}, watchers: [] };
  let open = 'map';
  let tabs = [];
  const view = (key, label, list) => { tabs = list; const node = document.createElement('div'); list.forEach((x) => node.append(...x.nodes)); return { node, select: () => {}, setCount: () => {}, hide: () => {}, current: () => open }; };
  const panel = explorePanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView: view });
  const browse = panel.node.querySelector('.exp-browse');
  const show = (id) => { open = id; tabs.find((x) => x.id === id).onShow(); return !browse.hidden; };
  assert.equal(show('map'), true);
  assert.equal(show('uniqueness'), true, 'its controls sort the grid');
  assert.equal(show('search'), false);
  assert.equal(show('similar'), false);
});

test('#3651: the Map tab of a project with no map shows its empty state alone, not the whole gallery under it', () => {
  const ctx = { project: { id: 6, counts: { active: 3 } }, jobs: [], panels: {}, watchers: [], map: { ready: false, clusters: 0 } };
  let open = 'map';
  let tabs = [];
  const view = (key, label, list) => { tabs = list; const node = document.createElement('div'); list.forEach((x) => node.append(...x.nodes)); return { node, select: () => {}, setCount: () => {}, hide: () => {}, current: () => open }; };
  const panel = explorePanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView: view });
  const browse = panel.node.querySelector('.exp-browse');
  const show = (id) => { open = id; tabs.find((x) => x.id === id).onShow(); return !browse.hidden; };
  const top = panel.node.querySelector('.sel-top');
  assert.equal(show('map'), false);
  assert.equal(top.hidden, true, '#3760: no button to select images nobody sees');
  assert.equal(show('uniqueness'), true, 'the other tabs keep the grid');
  assert.equal(top.hidden, false);
  ctx.map = { ready: true, clusters: 2 };
  assert.equal(show('map'), true);
  assert.equal(top.hidden, false);
  assert.equal(show('search'), false);
  assert.equal(top.hidden, true, '#3760: the Search tab without a search has no grid, so no button');
});

test('#3210: a page opened on Search hides the grid although the tabs showed Search before the grid existed', () => {
  const ctx = { project: { id: 6, counts: { active: 3 } }, jobs: [], panels: {}, watchers: [] };
  const view = (key, label, list) => { list.find((x) => x.id === 'search').onShow(); const node = document.createElement('div'); list.forEach((x) => node.append(...x.nodes)); return { node, select: () => {}, setCount: () => {}, hide: () => {}, current: () => 'search' }; };
  const panel = explorePanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView: view });
  assert.equal(panel.node.querySelector('.exp-browse').hidden, true);
});

test('#3636: Check labels waits for a Curation that is still a stand-in, then opens its tab and checks the scope', async () => {
  const calls = [];
  const real = { checkScope: (...args) => calls.push(['checkScope', ...args]) };
  const ctx = { panels: {}, subtabs: { curation: { select: (id) => calls.push(['select', id]) } } };
  ctx.panels.curation = { ready: async () => { ctx.panels.curation = real; return real; } };   // the module arrives, the real panel takes its place
  const state = { ctx, task: 4, page: { showTab: (id) => calls.push(['showTab', id]) } };
  await checkLabels(state, 'cluster:2', 'Group');
  assert.deepEqual(calls, [['select', 'labelcheck'], ['showTab', 'curation'], ['checkScope', 'cluster:2', 'Group', 4]]);
});
