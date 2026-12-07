import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { datasetsPanel, GROUP_MODES, driftReason, staleCount, sharesOf, sharesRounded, wholeNumber, kfoldSumText, realSplitText, realSumText, MAX_SEED, MAX_NOTE } = await import('../../../src/activelabel/web/static/js/cv/datasets.js');

setMessages({ 'step.datasets': 'Data split' }, 'en');

test('staleCount adds the images changed, added and removed since the version was made', () => {
  assert.equal(staleCount({}), 0);
  assert.equal(staleCount({ stale: { changed_images: 2, added: 1, removed: 3 } }), 6);
  assert.equal(staleCount({ stale: { changed_images: 0, added: 0, removed: 0, excluded: 2, restored: 1 } }), 3);   // #636
});

test('the Data split step counts the versions for the step bar', async () => {
  let stepper = 0;
  const ctx = { project: { id: 3, task: 'detection' }, jobs: [], panels: {}, watchers: [] };
  const panel = datasetsPanel({ ctx, projectId: 3, renderStepper: () => { stepper += 1; }, showTab: () => {} });
  assert.equal(panel.node.id, 'panel-datasets');
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(url);
    return { ok: true, status: 200, text: async () => JSON.stringify({ versions: [{ version: 1 }] }) };
  };
  try {
    await panel.count();
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual(asked, ['/api/projects/3/datasets']);
  assert.equal(ctx.datasetCount, 1);
  assert.equal(stepper, 1);
});

test('the shares of the parts are whole percentages that add up to 100 (#636)', () => {
  assert.deepEqual(sharesOf([1, 0, 99]), [1, 0, 99]);
  assert.deepEqual(sharesOf([2, 1, 0]), [67, 33, 0]);
  const five = sharesOf([18, 18, 18, 18, 18, 10]);
  assert.equal(five.reduce((a, n) => a + n, 0), 100);
  assert.deepEqual(sharesOf([0, 0]), [0, 0]);
  const folds = sharesOf([2, 2, 2, 2, 2, 110]);
  assert.equal(new Set(folds.slice(0, 5)).size, 1, 'equal parts show the same percentage');
  /* #1050: 4, 1 and 1 images of 6 showed 67/17/17 (101 %) */
  assert.deepEqual(sharesOf([4, 1, 1]), [66, 17, 17]);
  assert.equal(sharesRounded([4, 1, 1]), false, 'a sum of 100 is not said to be rounded');
  assert.equal(sharesRounded([2, 2, 2, 2, 2, 110]), true, 'a sum short of 100 is said to be rounded');
  assert.equal(sharesRounded([0, 0]), false);
  assert.equal(realSplitText({ sizes: { train: 4, val: 1, test: 1 } }), '66/17/17 %');
  assert.ok(realSplitText({ sizes: { train: 1, val: 1, test: 1 } }).startsWith('33/33/33 % · '), 'the rounded note follows the shares');
  for (const counts of [[4, 1, 1], [5, 3, 2], [7, 1, 1, 1], [2, 2, 2, 2, 2, 110]]) {
    assert.ok(sharesOf(counts).reduce((a, n) => a + n, 0) <= 100, `never above 100 for ${counts}`);
  }
});

test('wholeNumber refuses decimals instead of cutting them (#544)', () => {
  assert.equal(wholeNumber('70'), 70);
  assert.equal(wholeNumber(' -3 '), -3);
  for (const bad of ['70.5', '1.7', '1e2', '', 'abc', '0x10']) assert.ok(Number.isNaN(wholeNumber(bad)), bad);
});

test('the seed and note limits match the server', () => {
  assert.equal(MAX_SEED, 2 ** 32 - 1);
  assert.equal(MAX_NOTE, 1000);
});

test('the K-fold sum line uses the singular for one fold and has a text without K (#544)', () => {
  setMessages({
    'ds.kfold_sum_one': '{n} fold shares {train}% · test {test}%',
    'ds.kfold_sum_other': '{n} folds share {train}% · test {test}%',
    'ds.kfold_sum_nok': 'Folds share {train}% · test {test}%',
  }, 'en');
  assert.equal(kfoldSumText(1, 90, 10), '1 fold shares 90% · test 10%');
  assert.equal(kfoldSumText(5, 90, 10), '5 folds share 90% · test 10%');
  assert.equal(kfoldSumText(NaN, 90, 10), 'Folds share 90% · test 10%');
});

test('realSplitText shows the shares a version really got, not for K-fold (#544)', () => {
  assert.equal(realSplitText({ sizes: { train: 36, val: 17, test: 7 } }), '60/28/12 %');
  assert.equal(realSplitText({ sizes: { test: 7, folds: [10, 10] } }), '');
  assert.equal(realSplitText({}), '');
});

test('driftReason names the cause of a drift in the real split, nothing for a video (#609)', () => {
  assert.equal(driftReason('video'), '');
  for (const cause of ['duplicates', 'task', 'cluster']) assert.equal(driftReason(cause), `_${cause}`);
  for (const cause of ['other', undefined, null, '']) assert.equal(driftReason(cause), '_generic');
});

test('GROUP_MODES are none, task and cluster (#609)', () => {
  assert.deepEqual(GROUP_MODES, ['none', 'task', 'cluster']);
});

test('the new version form sends the grouping and turns the map options off without a map (#609)', async () => {
  const en = JSON.parse(readFileSync(new URL('../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
  setMessages(en, 'en');
  const ctx = { project: { id: 5, task: 'detection' }, jobs: [], panels: {}, watchers: [] };
  const panel = datasetsPanel({ ctx, projectId: 5, renderStepper: () => {}, showTab: () => {} });
  document.body.appendChild(panel.node);
  const bodies = [];
  let mapGroups = 0;
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    let data = {};
    if (url === '/api/projects/5/tasks') data = { tasks: [{ id: 1, name: 'Task 1', active: 10 }] };
    else if (url === '/api/projects/5/datasets/preview') {
      bodies.push(JSON.parse(init.body));
      data = { sizes: { train: 7, val: 2, test: 1 }, options: {}, warnings: [], empty_parts: [], map_groups: mapGroups };
    } else if (url === '/api/projects/5/datasets') data = { versions: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(data) };
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const afterPreview = async (change) => {
    const seen = bodies.length;
    change();
    for (let i = 0; i < 100 && bodies.length === seen; i += 1) await wait(50);
    await wait(50);
  };
  try {
    await afterPreview(() => panel.node.querySelector('#ds-new').click());
    const group = document.querySelector('#ds-group');
    const balance = document.querySelector('#ds-balance-map');
    const cluster = group.querySelector('option[value="cluster"]');
    assert.deepEqual([...group.options].map((o) => o.value), GROUP_MODES);
    assert.equal(bodies.at(-1).group_by, 'none');
    assert.equal(bodies.at(-1).balance_map, false);
    assert.equal(cluster.disabled, true, 'no map groups: cluster is off');
    assert.equal(balance.disabled, true, 'no map groups: balancing is off');

    mapGroups = 3;
    await afterPreview(() => { group.value = 'task'; group.dispatchEvent(new window.Event('change')); });
    assert.equal(bodies.at(-1).group_by, 'task');
    assert.equal(cluster.disabled, false);
    assert.equal(balance.disabled, false);
    await afterPreview(() => { balance.checked = true; balance.dispatchEvent(new window.Event('change')); });
    assert.equal(bodies.at(-1).balance_map, true);

    await afterPreview(() => { group.value = 'cluster'; group.dispatchEvent(new window.Event('change')); });
    assert.equal(bodies.at(-1).group_by, 'cluster');
    assert.equal(bodies.at(-1).balance_map, false, 'one map group cannot also be spread');
    assert.equal(balance.disabled, true);
  } finally {
    globalThis.fetch = real;
    document.querySelectorAll('dialog').forEach((d) => d.close());
  }
});

test('#1050: K starts at the most folds the images allow, and the green sum line waits for a valid K', async () => {
  const en = JSON.parse(readFileSync(new URL('../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
  setMessages(en, 'en');
  const ctx = { project: { id: 6, task: 'detection' }, jobs: [], panels: {}, watchers: [] };
  const panel = datasetsPanel({ ctx, projectId: 6, renderStepper: () => {}, showTab: () => {} });
  document.body.appendChild(panel.node);
  const bodies = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    let data = {};
    if (url === '/api/projects/6/tasks') data = { tasks: [{ id: 1, name: 'Task 1', active: 6 }] };
    else if (url === '/api/projects/6/datasets/preview') {
      bodies.push(JSON.parse(init.body));
      data = { sizes: { train: 5, val: 0, test: 1 }, options: {}, warnings: [], empty_parts: [], map_groups: 0, max_kfold: 4 };
    } else if (url === '/api/projects/6/datasets') data = { versions: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(data) };
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    panel.node.querySelector('#ds-new').click();
    await wait(100);
    document.querySelector('#ds-mode-kfold').click();
    for (let i = 0; i < 100 && !bodies.some((b) => b.kfold === 4); i += 1) await wait(50);
    await wait(50);
    assert.equal(document.querySelector('#ds-k').value, '4', 'K of 5 is brought down to the 4 folds the images allow');
    const sum = document.querySelector('.ds-sum');
    assert.ok(sum.classList.contains('ok'));
    assert.match(sum.textContent, /4 folds/);
    assert.equal(document.querySelector('.ds-form button[type="submit"]').disabled, false);
  } finally {
    globalThis.fetch = real;
    document.querySelectorAll('dialog').forEach((d) => d.close());
  }
});

test('#1093: raising Train says what moved and that there is no test part, and Create waits for the preview', async () => {
  const en = JSON.parse(readFileSync(new URL('../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
  setMessages(en, 'en');
  const ctx = { project: { id: 6, task: 'detection' }, jobs: [], panels: {}, watchers: [] };
  const panel = datasetsPanel({ ctx, projectId: 6, renderStepper: () => {}, showTab: () => {} });
  document.body.appendChild(panel.node);
  let release = () => {};
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    let data = {};
    if (url === '/api/projects/6/tasks') data = { tasks: [{ id: 1, name: 'Task 1', active: 6 }] };
    else if (url === '/api/projects/6/datasets/preview') {
      await new Promise((resolve) => { release = resolve; });
      data = { sizes: { train: 5, val: 1, test: 0 }, options: {}, warnings: [], empty_parts: [], map_groups: 0, max_kfold: 4 };
    } else if (url === '/api/projects/6/datasets') data = { versions: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(data) };
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    panel.node.querySelector('#ds-new').click();
    await wait(100);
    const train = document.querySelector('#ds-train');
    train.value = '90';
    train.dispatchEvent(new window.Event('input'));
    assert.equal(document.querySelector('#ds-test').value, '0');
    const note = document.querySelector('.ds-adjust');
    assert.equal(note.hidden, false);
    assert.match(note.textContent, /adjusted to add up to 100%: 10% and 0%/);
    assert.match(note.textContent, /no test part/);
    const create = document.querySelector('.ds-form button[type="submit"]');
    for (let i = 0; i < 100 && !document.querySelector('.ds-preview') ; i += 1) await wait(20);
    await wait(500);   // the preview request is sent after the pause of the form
    assert.equal(create.disabled, true, 'off while the preview is worked out');
    release();
    for (let i = 0; i < 100 && create.disabled; i += 1) await wait(20);
    assert.equal(create.disabled, false, 'on once the preview answered');
  } finally {
    release();
    globalThis.fetch = real;
    document.querySelectorAll('dialog').forEach((d) => d.close());
  }
});

test('a version card names why its proportions moved and shows its leak report (#609)', async () => {
  const en = JSON.parse(readFileSync(new URL('../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
  setMessages(en, 'en');
  const ctx = { project: { id: 6, task: 'detection' }, jobs: [], panels: {}, watchers: [] };
  const panel = datasetsPanel({ ctx, projectId: 6, renderStepper: () => {}, showTab: () => {} });
  const version = {
    version: 1, created: '2026-11-28T10:00:00Z', type: 'detection', sizes: { train: 30, val: 15, test: 15 },
    options: { split: { train: 70, val: 20, test: 10 }, group_by: 'task' }, stats: {},
    warnings: [{ code: 'ratio_drift', part: 'train', expected: 70, actual: 50 }, { code: 'group_too_big', part: 'test', images: 15, target: 6, cause: 'task' },
      { code: 'split_leaks', pairs: 2, images: 3 }],
    leaks: { checked: ['exact'], unchecked: {}, pairs: 2, images: 3, by_parts: [{ parts: ['train', 'test'], pairs: 2 }], examples: [] },
  };
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ versions: [version] }) });
  try {
    await panel.mount();
  } finally {
    globalThis.fetch = real;
  }
  const card = panel.node.querySelector('.ds-card');
  const titles = [...card.querySelectorAll('.ds-badge.warn')].map((b) => b.title);
  assert.ok(titles.some((x) => x.startsWith('The images of a Task stay together')), titles.join(' / '));
  assert.ok(!card.textContent.includes('2 leaks'), 'the leak is told by its report, not by a badge');
  assert.match(card.querySelector('.leak-alert').textContent, /2 pairs of near-identical images/);
  assert.ok(card.textContent.includes('grouped by Task'));
});

test('#336: the newest version leads on to training until the project has a run; then "New version" is the primary', async () => {
  const en = JSON.parse(readFileSync(new URL('../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
  setMessages(en, 'en');
  const ctx = { project: { id: 6, task: 'detection' }, jobs: [], panels: {}, watchers: [], runCount: 0 };
  const panel = datasetsPanel({ ctx, projectId: 6, renderStepper: () => {}, showTab: () => {} });
  const version = (n) => ({ version: n, created: '2026-11-28T10:00:00Z', type: 'detection', sizes: { train: 30, val: 15, test: 15 }, options: { split: { train: 50, val: 25, test: 25 } }, stats: {}, warnings: [] });
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ versions: [version(1), version(2)] }) });
  try {
    await panel.mount();
  } finally {
    globalThis.fetch = real;
  }
  const filled = () => [...panel.node.querySelectorAll('.btn.primary')].map((b) => b.id || b.closest('li').id);
  assert.deepEqual(filled(), ['ds-v2'], 'the newest version, not every card');
  ctx.runCount = 1;   // a run was started meanwhile
  panel.show();
  assert.deepEqual(filled(), ['ds-new']);

  /* opened first (the runs not counted yet), the step asks the Training step for the count before drawing */
  const ctx2 = { project: { id: 6, task: 'detection' }, jobs: [], watchers: [], panels: { training: { count: async () => { ctx2.runCount = 2; } } } };
  const first = datasetsPanel({ ctx: ctx2, projectId: 6, renderStepper: () => {}, showTab: () => {} });
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ versions: [version(1)] }) });
  try {
    await first.mount();
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(first.node.querySelector('#ds-new').classList.contains('primary'), true);
  assert.equal(first.node.querySelector('.ds-train-with').classList.contains('primary'), false);
});

test('#867: a version card has its parts in series colours and a closed class balance, rarest classes first', async () => {
  const en = JSON.parse(readFileSync(new URL('../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
  setMessages(en, 'en');
  const ctx = { project: { id: 7, task: 'detection' }, jobs: [], panels: {}, watchers: [], runCount: 1 };
  const panel = datasetsPanel({ ctx, projectId: 7, renderStepper: () => {}, showTab: () => {} });
  const stats = {
    train: { images: 30, objects: { cat: 40, dog: 20, bird: 2 } },
    val: { images: 15, objects: { cat: 10, dog: 5, bird: 0 } },
    test: { images: 15, objects: { cat: 10, dog: 5, bird: 1 } },
  };
  const plain = { version: 1, created: '2026-11-28T10:00:00Z', type: 'detection', sizes: { train: 30, val: 15, test: 15 }, options: { split: { train: 50, val: 25, test: 25 } }, stats: {}, warnings: [] };
  const folds = { version: 2, created: '2026-11-29T10:00:00Z', type: 'detection', sizes: { folds: [10, 10, 10, 10, 10, 10, 10], test: 5 }, options: {}, stats: {}, warnings: [] };
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ versions: [{ ...plain, version: 3, stats }, folds, plain] }) });
  try {
    await panel.mount();
  } finally {
    globalThis.fetch = real;
  }
  const card = panel.node.querySelector('#ds-v3');
  assert.deepEqual([...card.querySelectorAll('.ds-bar .ds-seg')].map((s) => s.classList[1]), ['ds-train', 'ds-val', 'ds-test']);
  const balance = card.querySelector('details.ds-card-balance');
  assert.ok(balance && !balance.open);
  assert.equal(balance.querySelector('summary').textContent, en['dist.balance_title']);
  assert.deepEqual([...balance.querySelectorAll('.dist-balance-row .bar-label')].map((s) => s.textContent), ['bird', 'dog', 'cat']);
  /* without class counts there is nothing to balance */
  assert.equal(panel.node.querySelector('#ds-v1 .ds-card-balance'), null);
  /* folds take the series colours in turn: the seventh fold is back on the first colour */
  const segs = [...panel.node.querySelectorAll('#ds-v2 .ds-bar .ds-seg')].map((s) => s.classList[1]);
  assert.deepEqual(segs, ['ds-fold-0', 'ds-fold-1', 'ds-fold-2', 'ds-fold-3', 'ds-fold-4', 'ds-fold-5', 'ds-fold-0', 'ds-test']);
});

test('#1092: the line under the fields gives the real shares when the split moved from what was asked', () => {
  setMessages({ 'ds.sum_real_split': 'Asked {asked}%: got {real}%.', 'ds.sum_real_kfold': 'Test asked {asked}%: got {real}%.' }, 'en');
  assert.equal(realSumText({ train: 62, val: 29, test: 9 }, [70, 20, 10]), 'Asked 70/20/10%: got 62/29/9%.');
  assert.equal(realSumText({ train: 70, val: 20, test: 10 }, [70, 20, 10]), '', 'what was asked: nothing to add');
  assert.equal(realSumText({ train: 69, val: 20, test: 11 }, [70, 20, 10]), '', 'within two points');
  assert.equal(realSumText({ folds: [13, 12, 15], test: 16 }, [10]), 'Test asked 10%: got 29%.');
  assert.equal(realSumText({ folds: [18, 18, 19], test: 1 }, [2]), '');
  assert.equal(realSumText({ train: 0, val: 0, test: 0 }, [70, 20, 10]), '', 'no images: nothing to say');
});

test('#1094: the list says it is loading, then shows the empty state with "New version"; a failed read says so with a retry', async () => {
  setMessages({ 'common.loading': 'Loading', 'ds.empty': 'No version yet', 'ds.new': 'New version', 'ovc.retry': 'Try again' }, 'en');
  const ctx = { project: { id: 3, task: 'detection' }, jobs: [], panels: {}, watchers: [] };
  const panel = datasetsPanel({ ctx, projectId: 3, renderStepper: () => {}, showTab: () => {} });
  const box = () => panel.node.querySelector('.ds-list');
  assert.match(box().textContent, /Loading/);
  panel.show();   // drawn before the read: still loading, not "no version"
  assert.doesNotMatch(box().textContent, /No version yet/);
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ versions: [] }) });
  try {
    await panel.mount();
  } finally { globalThis.fetch = real; }
  assert.match(box().textContent, /No version yet/);
  assert.match(box().textContent, /New version/);
  const failing = datasetsPanel({ ctx, projectId: 3, renderStepper: () => {}, showTab: () => {} });
  globalThis.fetch = async () => ({ ok: false, status: 500, text: async () => JSON.stringify({ code: 'x', detail: 'down', params: {} }) });
  try {
    await failing.mount();
  } finally { globalThis.fetch = real; }
  assert.match(failing.node.querySelector('.ds-list').textContent, /Try again/);
});
