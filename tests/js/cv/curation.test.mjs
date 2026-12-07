import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close() { this.removeAttribute('open'); };
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { curationPanel, chipIsOff, contradictoryLimits, issueTiles, keepReason, limitMarkers, markedIds, nextChip, HIST_LIMITS } = await import('../../../src/activelabel/web/static/js/cv/curation.js');

setMessages({ 'step.curation': 'Curation', 'cur.not_analyzed': 'The images have not been analyzed yet.' }, 'en');

/** The tabs of a step, as the stepper makes them: every pane in one node; the ids shown and the selected one are kept. */
const SECTIONS = { ids: [], selected: [], counts: {} };
function tabsView(key, label, tabs) {
  SECTIONS.ids = tabs.map((x) => x.id);
  const node = document.createElement('div');
  tabs.forEach((x) => node.append(...x.nodes));
  return { node, select: (id) => SECTIONS.selected.push(id), setCount: (id, n) => { SECTIONS.counts[id] = n; }, hide: () => {}, current: () => 'problems' };
}

test('the Curation step loads the analysis, updates the step bar and draws the not-analyzed notice', async () => {
  let stepper = 0;
  const ctx = { project: { id: 6, counts: { active: 2 } }, jobs: [], panels: {}, watchers: [] };
  const page = {
    ctx, projectId: 6, renderStepper: () => { stepper += 1; }, refreshProject: async () => true,
    jobStarted: async () => {}, kindActive: () => false, tabsView,
  };
  const panel = curationPanel(page);
  assert.equal(panel.node.id, 'panel-curation');
  document.body.appendChild(panel.node);
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(url.split('?')[0]);
    const body = url.includes('/images') ? { total: 0, items: [] } : { totals: { measured: 0 }, issue_ids: {}, thresholds: {} };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    await panel.mount();
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    globalThis.fetch = real;
  }
  assert.ok(asked.includes('/api/projects/6/curation'));
  assert.ok(asked.includes('/api/projects/6/curation/distributions'));
  assert.ok(asked.includes('/api/projects/6/images'));
  assert.equal(stepper, 1);
  assert.equal(ctx.project.counts.analyzed, 0);
  assert.match(panel.node.textContent, /not been analyzed/);
  panel.node.remove();
});

const BODIES = {
  '/api/projects/6/curation': { totals: { measured: 0 }, issue_ids: {}, thresholds: {} },
  '/api/projects/6/curation/uniqueness': { status: 'done', scored: 2, missing: 0, outdated: false },
  '/api/projects/6/curation/similarity': { status: 'done', method: 'tsne', groups: [], points_count: 3, points_version: 'v1', points: { ids: ['a', 'b', 'c'], xy: [[0, 0], [0, 1], [1, 1]], group: [0, -1, -1] } },
  '/api/projects/6/curation/similarity/clustering': { status: 'done', method: 'hdbscan', min_size: 5, noise: 2 },
  '/api/projects/6/curation/similarity/requirements': { packages: [], missing: [], install_needed: false, devices: ['auto'], images: 9, min_images: 5 },
};

test('#667: the step sorts and filters the grid by uniqueness and by the images without a group', async () => {
  const ctx = { project: { id: 6, counts: { active: 3 } }, jobs: [], panels: {}, watchers: [] };
  const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView });
  document.body.appendChild(panel.node);
  const gridAsks = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const [path, query] = url.split('?');
    if (path.endsWith('/images')) gridAsks.push(Object.fromEntries(new URLSearchParams(query)));
    const body = path.endsWith('/images') ? { total: 0, items: [] } : BODIES[path] || {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const wait = () => new Promise((resolve) => setTimeout(resolve, 20));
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

    const chip = panel.node.querySelector('[data-act="no-group"]');
    assert.ok(chip, 'two images are in no group: the filter is offered');
    assert.equal(chip.querySelector('.count').textContent, '2');
    chip.click();
    await wait();
    assert.equal(last().group, '-1');
    assert.equal(panel.node.querySelector('[data-act="no-group"]').getAttribute('aria-pressed'), 'true');
    panel.node.querySelector('[data-act="no-group"]').click();
    await wait();
    assert.equal(last().group, undefined);
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('the Curation step shows the distribution of the annotations, also before the analysis, and hides it without them', async () => {
  setMessages({ 'step.curation': 'Curation', 'dist.title': 'Distribution', 'dist.objects_per_class': 'Objects per class' }, 'en');
  const real = globalThis.fetch;
  const answer = (distributions) => async (url) => {
    const path = url.split('?')[0];
    const body = path.endsWith('/distributions') ? distributions : path.endsWith('/images') ? { total: 0, items: [] } : { totals: { measured: 0 }, issue_ids: {}, thresholds: {} };
    return { ok: path !== '/api/projects/7/curation/distributions' || !!distributions, status: distributions ? 200 : 500, text: async () => JSON.stringify(body) };
  };
  const ctx = { project: { id: 7, counts: {} }, jobs: [], panels: {}, watchers: [] };
  const panel = curationPanel({ ctx, projectId: 7, renderStepper() {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView });
  document.body.appendChild(panel.node);
  try {
    globalThis.fetch = answer({ task: 'detection', images: 3, annotated: 2, without_annotations: 1, boxes: 0, classes: [{ name: 'car', objects: 2, images: 2 }], objects_per_image: [], box_area: [] });
    await panel.mount();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const box = panel.node.querySelector('.dist-box');
    assert.equal(box.hidden, false);
    assert.match(box.textContent, /Distribution/);
    globalThis.fetch = answer(null);
    await panel.refresh();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(box.hidden, true);
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('#613: "Show similar" filters the grid by the image and "Show all" clears it', async () => {
  setMessages({ 'cur.similar_to': 'Similar to {name}', 'cur.similar_clear': 'Show all', 'lightbox.similar': 'Show similar' }, 'en');
  const ctx = { project: { id: 6, counts: { active: 2 } }, jobs: [], panels: {}, watchers: [] };
  const page = { ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView };
  const panel = curationPanel(page);
  document.body.appendChild(panel.node);
  const asked = [];
  const real = globalThis.fetch;
  const map = { status: 'done', points_count: 2, points_version: 'v1', points: { ids: ['i0', 'i1'], xy: [[0, 0], [1, 1]], group: [0, 0] }, groups: [] };
  globalThis.fetch = async (url) => {
    asked.push(url);
    let body = { totals: { measured: 0 }, issue_ids: {}, thresholds: {} };
    if (url.includes('/images')) body = { total: 2, items: [{ id: 'i0', name: 'a.png', status: 'active' }, { id: 'i1', name: 'b.png', status: 'active' }] };
    else if (url.includes('/similarity/requirements')) body = { images: 2, min_images: 2, devices: ['auto'] };
    else if (url.includes('/similarity')) body = map;
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    await panel.mount();
    await new Promise((resolve) => setTimeout(resolve, 30));
    panel.node.querySelector('.thumb-btn').click();
    const button = document.querySelector('dialog.lightbox [data-action="similar"]');
    assert.ok(button, 'with a map the lightbox offers Show similar');
    asked.length = 0;
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(asked.some((u) => u.includes('similar_to=i0')));
    const line = panel.node.querySelector('.similar-line');
    assert.equal(line.hidden, false);
    assert.match(line.textContent, /Similar to a\.png/);
    asked.length = 0;
    [...line.querySelectorAll('button')].find((b) => b.textContent === 'Show all').click();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(line.hidden, true);
    assert.ok(asked.some((u) => u.includes('/images') && !u.includes('similar_to')));
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('#340: a filter with no images is off, except "all" and the one already chosen', () => {
  assert.equal(chipIsOff('dark', 0, ''), true);
  assert.equal(chipIsOff('dark', undefined, ''), true);
  assert.equal(chipIsOff('dark', 3, ''), false);
  assert.equal(chipIsOff('', 0, ''), false);
  assert.equal(chipIsOff('dark', 0, 'dark'), false);   // the person can still see and leave it
});

test('#340: limits that contradict each other are found', () => {
  assert.deepEqual(contradictoryLimits({ dark: 200, bright: 10, blur_floor: 1, blur_ceiling: 5 }), ['dark', 'bright']);
  assert.deepEqual(contradictoryLimits({ dark: 20, bright: 100, blur_floor: 500, blur_ceiling: 5 }), ['blur_floor', 'blur_ceiling']);
  assert.equal(contradictoryLimits({ dark: 40, bright: 40, blur_floor: 5, blur_ceiling: 5 }), null);
  assert.equal(contradictoryLimits({}), null);
});

test('#340: after the analysis the chips of issues with no image are disabled, and Limits refuses a contradiction', async () => {
  const ctx = { project: { id: 6, counts: { active: 4 } }, jobs: [], panels: {}, watchers: [] };
  const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView });
  document.body.appendChild(panel.node);
  const sent = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const path = url.split('?')[0];
    if (init && init.method === 'PUT') sent.push(path);
    const summary = { totals: { measured: 4, active: 4 }, issues: { dark: 0, blurry: 3 }, issue_ids: {}, thresholds: { dark: 40, bright: 215, blur_floor: 10, blur_ceiling: 150 } };
    const body = path.endsWith('/images') ? { total: 0, items: [] } : path.endsWith('/curation') ? summary : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const wait = () => new Promise((resolve) => setTimeout(resolve, 20));
  try {
    await panel.mount();
    await wait();
    assert.equal(panel.node.querySelector('[data-issue="dark"]').disabled, true);
    assert.equal(panel.node.querySelector('[data-issue="blurry"]').disabled, false);
    assert.equal(panel.node.querySelector('[data-issue=""]').disabled, false);
    const limits = panel.node.querySelector('details#cur-limits');
    assert.equal(limits.open, false);   // folded beside the problems (#865)
    const form = limits.querySelector('.th-form');
    form.querySelector('[name="dark"]').value = '200';
    form.querySelector('[name="bright"]').value = '10';
    form.dispatchEvent(new window.Event('submit', { cancelable: true }));
    await wait();
    assert.deepEqual(sent, []);   // nothing is sent
    assert.equal(form.querySelector('[role="alert"]').hidden, false);
    assert.equal(form.querySelector('[name="dark"]').getAttribute('aria-invalid'), 'true');
    assert.equal(limits.open, true);   // the panel opens on the refused limit
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('#865: the compact map marks the images of the chosen problem', () => {
  const summary = { issue_ids: { dark: ['a', 'b'], bright: ['c'], blurry: ['b', 'd'] } };
  assert.deepEqual([...markedIds(summary, 'dark')], ['a', 'b']);
  assert.deepEqual([...markedIds(summary, 'dark,bright')].sort(), ['a', 'b', 'c']);
  assert.deepEqual([...markedIds(summary, '*')].sort(), ['a', 'b', 'c', 'd']);
  assert.equal(markedIds(summary, '').size, 0);
  assert.equal(markedIds(summary, 'near_duplicate').size, 0);
  assert.equal(markedIds(null, 'dark').size, 0);
});

test('#340: a limit is a line on the histogram of its metric, only when it falls inside the chart', () => {
  const th = { dark: 40, bright: 215, low_contrast: 20, blur_floor: 10, blur_ceiling: 150, blur_relative: 0.3 };
  const edges = [0, 100, 200, 250];
  assert.deepEqual(limitMarkers('brightness', edges, th), [{ key: 'dark', at: 0.16 }, { key: 'bright', at: 0.86 }]);
  assert.deepEqual(limitMarkers('contrast', [0, 10], th), []);        // 20 is beyond the chart
  assert.deepEqual(limitMarkers('sharpness', [0, 200], th).map((m) => m.key), ['blur_floor', 'blur_ceiling']);  // blur_relative is no value of the chart
  assert.deepEqual(limitMarkers('brightness', [], th), []);
  assert.deepEqual(limitMarkers('size', edges, th), []);
  assert.deepEqual(Object.keys(HIST_LIMITS), ['brightness', 'contrast', 'sharpness']);
});

test('#340: the arrow keys move between the filters like a radio group', () => {
  const keys = ['', 'dark', 'blurry'];
  assert.equal(nextChip(keys, '', 'ArrowRight'), 'dark');
  assert.equal(nextChip(keys, 'blurry', 'ArrowDown'), '');          // wraps around
  assert.equal(nextChip(keys, '', 'ArrowLeft'), 'blurry');
  assert.equal(nextChip(keys, 'dark', 'ArrowUp'), '');
  assert.equal(nextChip(keys, 'dark', 'Home'), '');
  assert.equal(nextChip(keys, '', 'End'), 'blurry');
  assert.equal(nextChip(keys, 'dark', 'Enter'), null);
  assert.equal(nextChip([], '', 'ArrowRight'), null);
});

test('#340: limits sit under their histogram, the buttons say what they select, and before the analysis only Analyze and FiftyOne are offered', async () => {
  setMessages({
    'cur.select_all_n': 'Select all ({n})', 'cur.select_suggested_n': 'Select suggested ({n})', 'cur.select_suggested': 'Select suggested',
    'cur.pull_fo': 'Pull', 'cur.open_fo': 'Open', 'cur.limits': 'Thresholds', 'threshold.dark': 'Dark', 'threshold.min_side': 'Small',
  }, 'en');
  const ctx = { project: { id: 6, counts: { active: 4 } }, jobs: [], panels: {}, watchers: [] };
  const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView });
  document.body.appendChild(panel.node);
  let measured = 0;
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const path = url.split('?')[0];
    const summary = {
      totals: { measured, active: 4 }, issues: { dark: 2 }, issue_ids: { dark: ['a', 'b'] }, thresholds: { dark: 40, bright: 215, min_side: 224 },
      histograms: { brightness: { counts: [1, 2, 1], edges: [0, 100, 200, 300] } },
    };
    const body = path.endsWith('/images') ? { total: 4, items: [] } : path.endsWith('/suggested') ? { ids: ['a', 'b'] } : path.endsWith('/curation') ? summary : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const wait = () => new Promise((resolve) => setTimeout(resolve, 30));
  try {
    await panel.mount();
    await wait();
    const buttons = () => [...panel.node.querySelector('.cur-actions').querySelectorAll('button')].map((b) => b.textContent);
    assert.deepEqual(buttons(), ['Open']);   // not analyzed yet: no Pull
    assert.equal(panel.node.querySelector('#cur-limits').hidden, true);   // nor thresholds
    measured = 4;
    await panel.refresh();
    await wait();
    assert.ok(buttons().includes('Pull') && !buttons().includes('Thresholds'));
    const limits = panel.node.querySelector('.cur-side details#cur-limits');   // the thresholds are folded beside the problems (#865)
    assert.equal(limits.hidden, false);
    assert.equal(limits.querySelector('summary').textContent, 'Thresholds');
    const figure = panel.node.querySelector('.hist');
    assert.ok(figure.querySelector('[name="dark"]') && figure.querySelector('[name="bright"]'), 'dark and bright sit under the brightness histogram');
    assert.equal(figure.querySelectorAll('line.hist-limit').length, 2);
    assert.ok(limits.contains(figure), 'the histograms sit in the panel');
    assert.equal(limits.querySelector('.th-grid [name="min_side"]') !== null, true);   // the limits with no chart come after them
    assert.equal(limits.querySelector('.th-grid [name="dark"]'), null);
    assert.equal(panel.node.querySelector('.th-form button[type="submit"]').disabled, true);  // until a limit changes
    assert.equal(panel.node.querySelector('[data-act="all"]').textContent, 'Select all (4)');
    assert.equal(panel.node.querySelector('[data-act="suggested"]').textContent, 'Select suggested (2)');
    const group = panel.node.querySelector('.issue-chips');
    assert.equal(group.getAttribute('role'), 'radiogroup');
    assert.deepEqual([...group.querySelectorAll('button')].filter((b) => b.tabIndex === 0).map((b) => b.dataset.issue), ['*']);   // one Tab stop: the chosen chip
    group.querySelector('[data-issue="*"]').focus();
    group.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    assert.equal(group.querySelector('.active').dataset.issue, 'dark');
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});


test('#336: once analysed, "Exclude suggested (N)" is the one primary, "reset" waits in the menu and the way on is outlined', async () => {
  setMessages({ 'cur.exclude_suggested': 'Exclude suggested ({n})', 'cur.reset': 'Reset analysis', 'cur.more': 'More', 'next.go': 'Go to {step}', 'step.datasets': 'Data split' }, 'en');
  const shown = [];
  const ctx = { project: { id: 6, counts: { active: 3 } }, jobs: [], panels: {}, watchers: [] };
  const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView, showTab: (step) => shown.push(step) });
  document.body.appendChild(panel.node);
  const posted = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const path = url.split('?')[0];
    if (init && init.method === 'POST') posted.push([path, JSON.parse(init.body)]);
    const bodies = {
      '/api/projects/6/curation': { totals: { measured: 3, active: 3 }, issue_ids: { blurry: ['a', 'b'] }, issues: { blurry: 2 }, thresholds: {} },
      '/api/projects/6/curation/suggested': { ids: ['a', 'b'] },
      '/api/projects/6/images/exclude': { changed: 2 },
    };
    const body = path.endsWith('/images') ? { total: 0, items: [] } : bodies[path] || {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const wait = () => new Promise((resolve) => setTimeout(resolve, 30));
  try {
    await panel.mount();
    await wait();
    const filled = [...panel.node.querySelectorAll('.btn.primary')];
    assert.deepEqual(filled.map((b) => b.textContent), ['Exclude suggested (2)']);
    assert.equal(panel.node.querySelector('.quiet-danger'), null, 'no red "reset" next to the safe actions');
    const menu = panel.node.querySelector('.cur-actions .cur-reset');
    assert.ok(menu && menu.getAttribute('aria-label') === 'More');
    const next = panel.node.querySelector('[data-act="next-step"]');
    assert.ok(next && !next.classList.contains('primary'));
    next.click();
    assert.deepEqual(shown, ['datasets']);
    filled[0].click();
    await wait();
    assert.deepEqual(posted.at(-1), ['/api/projects/6/images/exclude', { ids: ['a', 'b'], reason: 'suggested' }]);
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('#865: six tiles count the problems of the analysis and their share of the images', () => {
  const summary = {
    totals: { active: 10 }, issues: { near_duplicate: 4, blurry: 1, dark: 2, bright: 1 },
    counts: { exact_duplicates: 1, suspicious_annotations: 3, low_uniqueness: 5 },
  };
  const tiles = issueTiles(summary);
  assert.deepEqual(tiles.map((x) => x.key), ['exact_duplicates', 'near_duplicate', 'blurry', 'dark_bright', 'suspicious_annotations', 'low_uniqueness']);
  assert.deepEqual(tiles.map((x) => [x.count, x.share]), [[1, 0.1], [4, 0.4], [1, 0.1], [3, 0.3], [3, 0.3], [5, 0.5]]);
  assert.deepEqual(tiles.map((x) => x.issue), ['near_duplicate', 'near_duplicate', 'blurry', 'dark,bright', null, null]);
  assert.equal(tiles[0].unit, 'cur.tile_copies');
  assert.equal(tiles[5].uniqueness, true);
  /* no label check run and no uniqueness computed: those two tiles are left out */
  const fewer = issueTiles({ ...summary, counts: { exact_duplicates: 0, suspicious_annotations: null, low_uniqueness: null } });
  assert.deepEqual(fewer.map((x) => x.key), ['exact_duplicates', 'near_duplicate', 'blurry', 'dark_bright']);
  assert.equal(issueTiles(null)[0].share, 0);
});

test('#865: the reason a duplicate is kept reads in the language of the page', () => {
  const summary = { keep_reasons: { area: { pt: 'maior área', en: 'larger area' } } };
  assert.equal(keepReason(summary, 'area', 'pt-BR'), 'maior área');
  assert.equal(keepReason(summary, 'area', 'fr'), 'larger area');
  assert.equal(keepReason(summary, 'manual', 'en'), 'manual');
});

test('#865: the result comes first: the tiles filter the grid and the step has five tabs, problems first', async () => {
  setMessages({ 'cur.tile_images_one': 'image', 'cur.tile_images_other': 'images', 'cur.tile.blurry': 'Blurry' }, 'en');
  const ctx = { project: { id: 6, counts: { active: 4 } }, jobs: [], panels: {}, watchers: [] };
  const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView });
  document.body.appendChild(panel.node);
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const path = url.split('?')[0];
    if (path.endsWith('/images')) asked.push(url);
    const summary = { totals: { measured: 4, active: 4 }, issues: { blurry: 2 }, issue_ids: { blurry: ['a', 'b'] }, thresholds: {}, counts: { exact_duplicates: 0, suspicious_annotations: null, low_uniqueness: null } };
    const body = path.endsWith('/images') ? { total: 0, items: [] } : path.endsWith('/curation') ? summary : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const wait = () => new Promise((resolve) => setTimeout(resolve, 30));
  try {
    assert.deepEqual(SECTIONS.ids, ['problems', 'map', 'uniqueness', 'distribution', 'search']);
    await panel.mount();
    await wait();
    const tiles = panel.node.querySelector('.cur-tiles');
    assert.equal(tiles.hidden, false);
    assert.equal(tiles.querySelectorAll('.cur-tile').length, 4);   // no label check, no uniqueness: four tiles
    const blurry = tiles.querySelector('[data-tile="blurry"]');
    assert.match(blurry.textContent, /Blurry2images/);
    assert.equal(blurry.querySelector('.cur-tile-meter span').style.width, '50%');
    assert.equal(SECTIONS.counts.problems, 2);
    SECTIONS.selected.length = 0;
    blurry.click();
    await wait();
    assert.equal(panel.node.querySelector('[data-tile="blurry"]').getAttribute('aria-pressed'), 'true');
    assert.equal(panel.node.querySelector('.issue-chips .active').dataset.issue, 'blurry');   // the chip follows
    assert.ok(asked.some((u) => u.includes('issue=blurry')));
    assert.deepEqual(SECTIONS.selected, ['problems']);
    panel.node.querySelector('[data-tile="blurry"]').click();   // again: every image
    await wait();
    assert.equal(panel.node.querySelector('[data-tile="blurry"]').getAttribute('aria-pressed'), 'false');
    assert.equal(panel.node.querySelector('.issue-chips .active').dataset.issue, '');
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('#1095: the exact-duplicates tile and the near-duplicates tile are pressed one at a time, and the note says where the copies are', async () => {
  setMessages({ 'cur.tile_images_one': 'image', 'cur.tile_images_other': 'images', 'cur.tile_copies_one': 'copy', 'cur.tile_copies_other': 'copies', 'cur.exact_where': 'Exact copies are among the near duplicates' }, 'en');
  const ctx = { project: { id: 6, counts: { active: 4 } }, jobs: [], panels: {}, watchers: [] };
  const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView });
  document.body.appendChild(panel.node);
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const path = url.split('?')[0];
    const summary = { totals: { measured: 4, active: 4 }, issues: { near_duplicate: 2 }, issue_ids: { near_duplicate: ['a', 'b'] }, thresholds: {}, counts: { exact_duplicates: 1, suspicious_annotations: null, low_uniqueness: null } };
    const body = path.endsWith('/images') ? { total: 0, items: [] } : path.endsWith('/curation') ? summary : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const wait = () => new Promise((resolve) => setTimeout(resolve, 30));
  const pressed = (key) => panel.node.querySelector(`[data-tile="${key}"]`).getAttribute('aria-pressed');
  const note = () => panel.node.querySelector('.cur-notice ~ p[role="status"], .cur-tiles ~ p[role="status"]');
  try {
    await panel.mount();
    await wait();
    assert.equal(note().hidden, true);
    panel.node.querySelector('[data-tile="exact_duplicates"]').click();
    await wait();
    assert.deepEqual([pressed('exact_duplicates'), pressed('near_duplicate')], ['true', 'false']);
    assert.equal(note().hidden, false);
    panel.node.querySelector('[data-tile="near_duplicate"]').click();
    await wait();
    assert.deepEqual([pressed('exact_duplicates'), pressed('near_duplicate')], ['false', 'true']);
    assert.equal(note().hidden, true);
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('#1049: the toast after excluding offers "View excluded", which opens the Excluded tab', async () => {
  setMessages({ 'cur.excluded_n_one': '{n} excluded.', 'cur.excluded_n_other': '{n} excluded.', 'cur.view_excluded': 'View excluded', 'cur.tab_excluded': 'Excluded', 'cur.tab_active': 'Active', 'cur.exclude_suggested': 'Exclude suggested ({n})' }, 'en');
  window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() { this.dataset.scrolled = 'yes'; };
  const toasts = document.createElement('div');
  toasts.id = 'toasts';
  document.body.appendChild(toasts);
  const ctx = { project: { id: 7, counts: { active: 2, excluded: 0 } }, jobs: [], panels: {}, watchers: [] };
  const panel = curationPanel({ ctx, projectId: 7, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView });
  document.body.appendChild(panel.node);
  const statuses = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const path = url.split('?')[0];
    if (path.endsWith('/images')) statuses.push(new URLSearchParams(url.split('?')[1]).get('status'));
    const bodies = {
      '/api/projects/7/curation': { totals: { measured: 2, active: 2 }, issue_ids: { blurry: ['a', 'b'] }, issues: { blurry: 2 }, thresholds: {} },
      '/api/projects/7/curation/suggested': { ids: ['a', 'b'] },
      '/api/projects/7/images/exclude': { changed: 2 },
    };
    const body = path.endsWith('/images') ? { total: 0, items: [] } : bodies[path] || {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const wait = () => new Promise((resolve) => setTimeout(resolve, 30));
  try {
    await panel.mount();
    await wait();
    panel.node.querySelector('.cur-actions .btn.primary').click();
    await wait();
    const action = toasts.querySelector('[data-act="view-excluded"]');
    assert.ok(action, 'the toast has the action');
    assert.equal(action.textContent, 'View excluded');
    SECTIONS.selected.length = 0;
    action.click();
    await wait();
    assert.equal(panel.node.querySelector('[data-view="excluded"]').getAttribute('aria-pressed'), 'true');
    assert.equal(SECTIONS.selected.at(-1), 'problems');
    assert.equal(panel.node.querySelector('.tabs').dataset.scrolled, 'yes');
    assert.equal(statuses.at(-1), 'excluded');
    panel.showExcluded();   // what the Images step calls: the same, from outside
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
    toasts.remove();
  }
});

test('#865: the near duplicates show their groups, the image kept and why, and "keep this one" swaps it', async () => {
  setMessages({ 'cur.kept_reason': 'Kept: {reason}', 'cur.keep_this': 'Keep this one', 'cur.groups_count_one': '{n} group', 'cur.groups_count_other': '{n} groups' }, 'en');
  const ctx = { project: { id: 6, counts: { active: 4 } }, jobs: [], panels: {}, watchers: [] };
  const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView });
  document.body.appendChild(panel.node);
  const summary = (kept, reason) => ({
    totals: { measured: 4, active: 4 }, issues: { near_duplicate: 1 }, issue_ids: { near_duplicate: ['b'] }, thresholds: {},
    counts: { exact_duplicates: 1, suspicious_annotations: 2, low_uniqueness: 1 },
    duplicate_groups: [{ kept, images: kept === 'a' ? ['a', 'b'] : ['b', 'a'], reason }],
    keep_reasons: { area: { en: 'larger area' }, manual: { en: 'chosen by hand' } },
  });
  const posts = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const path = url.split('?')[0];
    if (init.method === 'POST') posts.push([path, JSON.parse(init.body)]);
    const names = url.includes('ids=') ? [{ id: 'a', name: 'street_01.jpg' }, { id: 'b', name: 'street_01_copy.jpg' }] : [];
    const body = path.endsWith('/images') ? { total: names.length, items: names }
      : path.endsWith('/curation/keep') ? summary('b', 'manual')
      : path.endsWith('/curation') ? summary('a', 'area') : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const wait = () => new Promise((resolve) => setTimeout(resolve, 30));
  try {
    await panel.mount();
    await wait();
    const groups = panel.node.querySelector('.cur-groups');
    assert.equal(groups.hidden, true);   // only with the near duplicates in the grid
    assert.equal(panel.node.querySelector('[data-tile="suspicious_annotations"]').tagName, 'DIV');   // no filter for it
    panel.node.querySelector('[data-tile="near_duplicate"]').click();
    await wait();
    assert.equal(panel.node.querySelector('[data-tile="near_duplicate"]').getAttribute('aria-pressed'), 'true');
    assert.equal(panel.node.querySelector('[data-tile="exact_duplicates"]').getAttribute('aria-pressed'), 'false');   // same filter, not the same tile (#1095)
    assert.equal(groups.hidden, false);
    assert.match(groups.textContent, /1 group/);
    assert.match(groups.querySelector('.cur-group-reason').textContent, /Kept: larger area/);
    assert.ok(groups.querySelector('[data-image="a"]').classList.contains('is-kept'));
    /* #1165: each image shows its file name, which is also its alt text and names its button */
    assert.equal(groups.querySelector('[data-image="b"] .cur-group-name').textContent, 'street_01_copy.jpg');
    assert.equal(groups.querySelector('[data-image="b"] img').alt, 'street_01_copy.jpg');
    assert.equal(groups.querySelector('[data-image="b"] button').getAttribute('aria-label'), 'Keep this one: street_01_copy.jpg');
    groups.querySelector('[data-image="b"] button').click();
    await wait();
    assert.deepEqual(posts, [['/api/projects/6/curation/keep', { image: 'b' }]]);
    assert.ok(groups.querySelector('[data-image="b"]').classList.contains('is-kept'));
    assert.match(groups.querySelector('.cur-group-reason').textContent, /chosen by hand/);
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('#865: the low-uniqueness tile keeps the images below 0.3 and the dark-or-bright tile asks for both flags', async () => {
  const ctx = { project: { id: 6, counts: { active: 4 } }, jobs: [], panels: {}, watchers: [] };
  const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView });
  document.body.appendChild(panel.node);
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const path = url.split('?')[0];
    if (path.endsWith('/images')) asked.push(url);
    const summary = { totals: { measured: 4, active: 4 }, issues: { dark: 1 }, issue_ids: { dark: ['a'] }, thresholds: {}, counts: { exact_duplicates: 0, suspicious_annotations: null, low_uniqueness: 2 } };
    const body = path.endsWith('/images') ? { total: 0, items: [] } : path.endsWith('/curation') ? summary
      : path.endsWith('/uniqueness') ? { scored: 4, status: 'done' } : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const wait = () => new Promise((resolve) => setTimeout(resolve, 30));
  try {
    await panel.mount();
    await wait();
    panel.node.querySelector('[data-tile="dark_bright"]').click();
    await wait();
    assert.ok(asked.some((u) => u.includes('issue=dark%2Cbright')));
    asked.length = 0;
    panel.node.querySelector('[data-tile="low_uniqueness"]').click();
    await wait();
    assert.ok(asked.some((u) => u.includes('unique_below=0.3') && !u.includes('issue=dark')));
    assert.equal(panel.node.querySelector('[data-tile="low_uniqueness"]').getAttribute('aria-pressed'), 'true');
    assert.equal(panel.node.querySelector('[data-tile="dark_bright"]').getAttribute('aria-pressed'), 'false');
    panel.node.querySelector('[data-tile="low_uniqueness"]').click();   // again: no uniqueness filter
    await wait();
    assert.equal(panel.node.querySelector('[data-tile="low_uniqueness"]').getAttribute('aria-pressed'), 'false');
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});
