import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { pause, settle, until } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { datasetsPanel } = await import('../../../../src/activelabel/web/static/js/cv/datasets/datasets.js');
const { GROUP_MODES } = await import('../../../../src/activelabel/web/static/js/cv/datasets/split_math.js');

setMessages({ 'step.datasets': 'Data split' }, 'en');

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
  assert.deepEqual(asked, ['/api/projects/3/datasets?limit=50'], '#3688: only the newest page is read');
  assert.equal(ctx.datasetCount, 1);
  assert.equal(stepper, 1);
});

test('#3688: the versions come a page at a time, with the shared pager, and a deleted last page goes back one', async () => {
  const ctx = { project: { id: 3, task: 'detection' }, jobs: [], panels: { training: { count: async () => {} } }, watchers: [] };
  const panel = datasetsPanel({ ctx, projectId: 3, renderStepper: () => {}, showTab: () => {} });
  setMessages({ 'step.datasets': 'Data split', 'grid.range': '{from}–{to} of {total}' }, 'en');
  const asked = [];
  const real = globalThis.fetch;
  const many = (from, n) => Array.from({ length: n }, (_, i) => ({ version: from - i, created: '2026-01-01T00:00:00+00:00', options: {}, sizes: {} }));
  globalThis.fetch = async (url) => {
    asked.push(url);
    const offset = Number(new URL(url, 'http://x').searchParams.get('offset') || 0);
    return { ok: true, status: 200, text: async () => JSON.stringify({ versions: offset >= 120 ? [] : many(120 - offset, Math.min(50, 120 - offset)), total: 120 }) };
  };
  try {
    await panel.mount();
    assert.equal(panel.node.querySelector('#ds-pager .pager-range').textContent, '1–50 of 120');
    [...panel.node.querySelectorAll('#ds-pager .pager-pages button')].find((b) => b.textContent === '3').click();
    await until(() => asked.at(-1).includes('limit=50&offset=100'), { message: 'the third page is asked' });
    await settle();
    assert.equal(panel.node.querySelector('#ds-pager .pager-range').textContent, '101–120 of 120');
    assert.equal(ctx.versions[0].version, 120, 'a page after the first does not replace the versions the overview lists');
    assert.equal(panel.node.querySelector('[data-act="next-step"]'), null, 'no way on to training from a page that is not the newest');
  } finally {
    globalThis.fetch = real;
  }
});

test('#3749: when the last page was deleted the list goes back to the last page that is left', async () => {
  const ctx = { project: { id: 3, task: 'detection' }, jobs: [], panels: { training: { count: async () => {} } }, watchers: [] };
  const panel = datasetsPanel({ ctx, projectId: 3, renderStepper: () => {}, showTab: () => {} });
  setMessages({ 'step.datasets': 'Data split', 'grid.range': '{from}–{to} of {total}' }, 'en');
  let total = 120;
  const asked = [];
  const real = globalThis.fetch;
  const many = (from, n) => Array.from({ length: n }, (_, i) => ({ version: from - i, created: '2026-01-01T00:00:00+00:00', options: {}, sizes: {} }));
  globalThis.fetch = async (url) => {
    asked.push(url);
    const offset = Number(new URL(url, 'http://x').searchParams.get('offset') || 0);
    const left = Math.max(0, Math.min(50, total - offset));
    return { ok: true, status: 200, text: async () => JSON.stringify({ versions: many(total - offset, left), total }) };
  };
  try {
    await panel.mount();
    [...panel.node.querySelectorAll('#ds-pager .pager-pages button')].find((b) => b.textContent === '3').click();
    await until(() => asked.at(-1).includes('offset=100'), { message: 'the third page is asked' });
    await settle();
    total = 60;   // the versions of the third page are deleted elsewhere
    asked.length = 0;
    await panel.refresh();
    assert.deepEqual(asked.map((u) => new URL(u, 'http://x').searchParams.get('offset')), ['100', '50'], 'the empty page, then the last one left');
    assert.equal(panel.node.querySelector('#ds-pager .pager-range').textContent, '51–60 of 60');
  } finally {
    globalThis.fetch = real;
  }
});

test('#3763: a click on a column head asks the server for the order of the whole list, from the first page', async () => {
  const ctx = { project: { id: 3, task: 'detection' }, jobs: [], panels: { training: { count: async () => {} } }, watchers: [] };
  const panel = datasetsPanel({ ctx, projectId: 3, renderStepper: () => {}, showTab: () => {} });
  setMessages({ 'step.datasets': 'Data split', 'grid.range': '{from}–{to} of {total}' }, 'en');
  const asked = [];
  const real = globalThis.fetch;
  const many = (n) => Array.from({ length: n }, (_, i) => ({ version: n - i, created: '2026-01-01T00:00:00+00:00', options: {}, sizes: {} }));
  globalThis.fetch = async (url) => {
    asked.push(url);
    return { ok: true, status: 200, text: async () => JSON.stringify({ versions: many(50), total: 120 }) };
  };
  try {
    await panel.mount();
    assert.ok(asked.at(-1).endsWith('limit=50&offset=0&sort=version&desc=true'));
    [...panel.node.querySelectorAll('#ds-pager .pager-pages button')].find((b) => b.textContent === '2').click();
    await new Promise((r) => setTimeout(r, 20));
    panel.node.querySelector('[data-sort="version"]').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(asked.at(-1).endsWith('limit=50&offset=0&sort=version&desc=false'), asked.at(-1));
  } finally {
    globalThis.fetch = real;
  }
});

test('the new version form sends the grouping and turns the map options off without a map (#609)', async () => {
  const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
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
    } else if (url === '/api/projects/5/datasets/group-csv') {
      uploads.push(JSON.parse(init.body).text);
      data = { token: 'tok1', images: 1 };
    } else if (url === '/api/projects/5/datasets') data = { versions: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(data) };
  };
  const uploads = [];
  const afterPreview = async (change) => {
    const seen = bodies.length;
    change();
    await until(() => bodies.length > seen, { message: 'the preview is asked' });
    await settle();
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

    await afterPreview(() => { group.value = 'folder'; group.dispatchEvent(new window.Event('change')); });
    assert.equal(bodies.at(-1).group_by, 'folder');
    assert.equal(bodies.at(-1).folder_level, 1);
    assert.equal(document.querySelector('.ds-group-folder').hidden, false);
    assert.equal(document.querySelector('.ds-group-csv').hidden, true);
    const level = document.querySelector('#ds-folder-level');
    await afterPreview(() => { level.value = '2'; level.dispatchEvent(new window.Event('input')); });
    assert.equal(bodies.at(-1).folder_level, 2);

    const seen = bodies.length;
    group.value = 'csv';
    group.dispatchEvent(new window.Event('change'));
    await pause(600);   // the subject is the pause of the form: nothing may be asked meanwhile
    assert.equal(bodies.length, seen, 'no CSV chosen yet: no preview');
    assert.ok(document.querySelector('.ds-preview').textContent.includes(en['error.group_csv_required']));
    assert.equal(document.querySelector('.ds-preview .ds-error'), null, 'a plain hint, not red, before the person acts (#3177)');
    document.querySelector('.ds-group-csv').dispatchEvent(new window.Event('focusout', { bubbles: true }));   // leaves the field of the file
    assert.ok(document.querySelector('.ds-preview .ds-error'), 'red once the field was left');
    const file = document.querySelector('#ds-group-csv-input');
    Object.defineProperty(file, 'files', { value: [{ name: 'groups.csv', size: 9, text: async () => 'a.jpg,g1\n' }] });
    await afterPreview(() => file.dispatchEvent(new window.Event('change')));
    assert.deepEqual(uploads, ['a.jpg,g1\n'], 'the file is sent once');
    assert.equal(bodies.at(-1).group_csv_upload, 'tok1');
    assert.equal(bodies.at(-1).group_csv, undefined);
    assert.equal(bodies.at(-1).folder_level, undefined);
    assert.ok(document.querySelector('.ds-group-csv').textContent.includes('File read: groups.csv'));
    const seed = document.querySelector('#ds-seed');
    await afterPreview(() => { seed.value = '7'; seed.dispatchEvent(new window.Event('input')); });
    assert.equal(uploads.length, 1, '#1775: a new preview sends the token, not the file again');
    assert.equal(bodies.at(-1).group_csv_upload, 'tok1');
  } finally {
    globalThis.fetch = real;
    document.querySelectorAll('dialog').forEach((d) => d.close());
  }
});

test('#1050: K starts at the most folds the images allow, and the green sum line waits for a valid K', async () => {
  const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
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
  try {
    panel.node.querySelector('#ds-new').click();
    await settle();
    document.querySelector('#ds-mode-kfold').click();
    await until(() => bodies.some((b) => b.kfold === 4), { message: 'the k-fold preview is asked' });
    await settle();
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
  const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
  setMessages(en, 'en');
  const ctx = { project: { id: 6, task: 'detection' }, jobs: [], panels: {}, watchers: [] };
  const panel = datasetsPanel({ ctx, projectId: 6, renderStepper: () => {}, showTab: () => {} });
  document.body.appendChild(panel.node);
  let release = () => {};
  let previews = 0;
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    let data = {};
    if (url === '/api/projects/6/tasks') data = { tasks: [{ id: 1, name: 'Task 1', active: 6 }] };
    else if (url === '/api/projects/6/datasets/preview') {
      await new Promise((resolve) => { release = resolve; previews += 1; });
      data = { sizes: { train: 5, val: 1, test: 0 }, options: {}, warnings: [], empty_parts: [], map_groups: 0, max_kfold: 4 };
    } else if (url === '/api/projects/6/datasets') data = { versions: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(data) };
  };
  try {
    panel.node.querySelector('#ds-new').click();
    await settle();
    const train = document.querySelector('#ds-train');
    train.value = '90';
    train.dispatchEvent(new window.Event('input'));
    assert.equal(document.querySelector('#ds-test').value, '0');
    const note = document.querySelector('.ds-adjust');
    assert.equal(note.hidden, false);
    assert.match(note.textContent, /adjusted to add up to 100%: 10% and 0%/);
    assert.match(note.textContent, /no test part/);
    const create = document.querySelector('.ds-form button[type="submit"]');
    await until(() => document.querySelector('.ds-preview'), { message: 'the preview box shows' });
    await until(() => previews > 0, { message: 'the preview request is sent after the pause of the form' });
    assert.equal(create.disabled, true, 'off while the preview is worked out');
    release();
    await until(() => !create.disabled, { message: 'Create comes back with the preview' });
    assert.equal(create.disabled, false, 'on once the preview answered');
  } finally {
    release();
    globalThis.fetch = real;
    document.querySelectorAll('dialog').forEach((d) => d.close());
  }
});

test('a version card names why its proportions moved and shows its leak report (#609)', async () => {
  const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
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
  const card = panel.node.querySelector('.ds-detail');   // the only version is unfolded
  const titles = [...card.querySelectorAll('.ds-badge.warn')].map((b) => b.title);
  assert.ok(titles.some((x) => x.startsWith('The images of a task stay together')), titles.join(' / '));
  assert.ok(!card.textContent.includes('2 leaks'), 'the leak is told by its report, not by a badge');
  assert.match(card.querySelector('.leak-alert').textContent, /2 pairs of near-identical images/);
  assert.ok(card.textContent.includes('grouped by task'));
});

test('#336: the newest version leads on to training until the project has a run; then "New version" is the primary', async () => {
  const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
  setMessages(en, 'en');
  const ctx = { project: { id: 6, task: 'detection' }, jobs: [], panels: {}, watchers: [], runCount: 0 };
  const panel = datasetsPanel({ ctx, projectId: 6, renderStepper: () => {}, showTab: () => {} });
  const version = (n) => ({ version: n, created: '2026-11-28T10:00:00Z', type: 'detection', sizes: { train: 30, val: 15, test: 15 }, options: { split: { train: 50, val: 25, test: 25 } }, stats: {}, warnings: [] });
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ versions: [version(2), version(1)] }) });
  try {
    await panel.mount();
  } finally {
    globalThis.fetch = real;
  }
  const filled = () => [...panel.node.querySelectorAll('.btn.primary')].map((b) => b.id || `ds-v${b.closest('tr').dataset.key}`);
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
  const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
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
  /* the newest version is unfolded; the others unfold with their button */
  panel.node.querySelectorAll('.ds-toggle').forEach((b) => { if (b.getAttribute('aria-expanded') === 'false') b.click(); });
  const card = panel.node.querySelector('#ds-v3');
  assert.deepEqual([...card.querySelectorAll('.ds-bar .ds-seg')].map((s) => s.classList[1]), ['ds-train', 'ds-val', 'ds-test']);
  const balance = card.querySelector('details.ds-card-balance');
  assert.ok(balance && !balance.open);
  assert.equal(balance.querySelector('summary').textContent, en['dist.balance_title']);
  assert.deepEqual([...balance.querySelectorAll('.dist-balance-row .bar-label')].map((s) => s.textContent), ['bird', 'dog', 'cat']);
  /* without class counts there is nothing to balance */
  assert.equal(panel.node.querySelector('#ds-v1 .ds-card-balance'), null);
  /* folds take the series colors in turn: the seventh fold is back on the first color */
  const segs = [...panel.node.querySelectorAll('#ds-v2 .ds-bar .ds-seg')].map((s) => s.classList[1]);
  assert.deepEqual(segs, ['ds-fold-0', 'ds-fold-1', 'ds-fold-2', 'ds-fold-3', 'ds-fold-4', 'ds-fold-5', 'ds-fold-0', 'ds-test']);
});

test('#1094: the list says it is loading, then shows the empty state with "New version"; a failed read says so with a retry', async () => {
  setMessages({ 'common.loading': 'Loading', 'ds.empty': 'No version yet', 'ds.new': 'New version', 'ovc.retry': 'Try again' }, 'en');
  const ctx = { project: { id: 3, task: 'detection' }, jobs: [], panels: {}, watchers: [] };
  const panel = datasetsPanel({ ctx, projectId: 3, renderStepper: () => {}, showTab: () => {} });
  const box = () => panel.node.querySelector('.ds-list');
  assert.match(box().textContent, /Loading/);
  assert.ok(box().querySelector('[role="status"]').classList.contains('sr-only'), '#4571: read aloud only, the skeleton of the panel is the one thing seen');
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

test('#1775: the first and only delete dialog names the finished runs that used the version; a version in use is not offered', async () => {
  const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
  setMessages(en, 'en');
  const ctx = { project: { id: 6, task: 'detection' }, jobs: [], panels: { images: { forgetDataset: () => {} } }, watchers: [], runCount: 1 };
  const panel = datasetsPanel({ ctx, projectId: 6, renderStepper: () => {}, showTab: () => {} });
  document.body.replaceChildren(panel.node);
  const version = { version: 1, created: '2026-11-28T10:00:00Z', type: 'detection', sizes: { train: 30, val: 15, test: 15 }, options: { split: { train: 50, val: 25, test: 25 } }, stats: {}, warnings: [] };
  let usage = { active: { runs: [], count: 0 }, finished: { runs: [2, 10, 11, 12, 13], count: 7 } };
  const sent = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    sent.push([init.method || 'GET', url, init.body ? JSON.parse(init.body) : null]);
    const body = url.endsWith('/runs') ? usage : url.endsWith('/datasets/1') ? { deleted: true } : { versions: [version] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const pickDelete = async () => {
    panel.node.querySelector('.ds-menu').click();
    [...document.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent === en['ds.delete']).click();
    await settle();
  };
  try {
    await panel.mount();
    await pickDelete();
    const dlg = document.querySelector('dialog[open]');
    assert.match(dlg.querySelector('p').textContent, /deleted for good.*7 training runs used this version \(#2, #10, #11, #12, #13, …\)/);
    assert.equal(dlg.querySelector('button[type="submit"]').textContent, en['ds.delete_used_confirm']);
    dlg.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));   // confirming sends the request inside the dialog
    await settle();
    assert.deepEqual(sent.find(([method]) => method === 'DELETE'), ['DELETE', '/api/projects/6/datasets/1', { confirm: true, confirm_runs: true }]);
    usage = { active: { runs: [3], count: 1 }, finished: { runs: [], count: 0 } };
    sent.length = 0;
    await pickDelete();
    assert.equal(document.querySelector('dialog[open]'), null, 'no dialog while a run uses it');
    assert.equal(sent.some(([method]) => method === 'DELETE'), false);
    usage = { active: { runs: [], count: 0 }, finished: { runs: [], count: 0 }, exports: { count: 1 } };   // #4570: an export in the queue
    sent.length = 0;
    const toasts = Object.assign(document.createElement('div'), { id: 'toasts' });
    document.body.append(toasts);
    await pickDelete();
    assert.equal(document.querySelector('dialog[open]'), null, 'no dialog while an export of the version waits');
    assert.ok(toasts.textContent.includes(en['error.dataset_exporting']), 'the toast says why');
    toasts.remove();
    assert.equal(sent.some(([method]) => method === 'DELETE'), false);
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('#2015: the version list is drawn again when the language changes (the labels of the bars name the parts)', async () => {
  const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
  const pt = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/pt.json', import.meta.url), 'utf8'));
  setMessages(en, 'en');
  const ctx = { project: { id: 6, task: 'classification' }, jobs: [], panels: {}, watchers: [], runCount: 0 };
  const panel = datasetsPanel({ ctx, projectId: 6, renderStepper: () => {}, showTab: () => {} });
  document.body.appendChild(panel.node);
  const version = { version: 1, created: '2026-11-28T10:00:00Z', type: 'classification', sizes: { train: 7, val: 2, test: 1 }, options: { split: { train: 70, val: 20, test: 10 } }, stats: {}, warnings: [] };
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ versions: [version] }) });
  try {
    await panel.mount();
  } finally {
    globalThis.fetch = real;
  }
  const legend = () => [...panel.node.querySelectorAll('.ds-legend, .ds-parts-legend, #ds-v1')].map((n) => n.textContent).join(' ');
  assert.match(legend(), /Validation/);
  setMessages(pt, 'pt-BR');
  document.dispatchEvent(new window.CustomEvent('al-language', { detail: { language: 'pt' } }));
  assert.match(legend(), /Validação/);
  assert.doesNotMatch(legend(), /Validation/);
  panel.node.remove();
  setMessages(en, 'en');
});

test('#2490: until the project has a run, the newest version leads on to training with one button, not two (#2966)', async () => {
  const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
  setMessages(en, 'en');
  const opened = [];
  const ctx = { project: { id: 6, task: 'detection' }, jobs: [], panels: {}, watchers: [], runCount: 0 };
  const panel = datasetsPanel({ ctx, projectId: 6, renderStepper: () => {}, showTab: (tab, scroll) => opened.push([tab, scroll]) });
  const version = { version: 1, created: '2026-11-28T10:00:00Z', type: 'detection', sizes: { train: 30, val: 15, test: 15 }, options: { split: { train: 50, val: 25, test: 25 } }, stats: {}, warnings: [] };
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ versions: [version] }) });
  try {
    await panel.mount();
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(panel.node.querySelector('.next-step'), null, 'the primary "Train with this version" is the way on');
  assert.ok(panel.node.querySelector('.ds-train-with.primary'));
  assert.deepEqual(opened, []);
  ctx.runCount = 1;
  panel.show();
  assert.equal(panel.node.querySelector('.next-step'), null);
  assert.equal(panel.node.querySelector('.ds-train-with.primary'), null);
});
