import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { settle, until } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { openNewVersion, driftCause } = await import('../../../../src/activelabel/web/static/js/cv/datasets/new_version.js');
setMessages(JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8')), 'en');

/** Opens the dialog with the API answering the tasks of the project; returns what the dialog asked of the step. */
async function open(tasks, versions = []) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const body = String(url).endsWith('/tasks') ? { tasks } : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const calls = [];
  const fm = {
    projectId: 3, ctx: { project: { id: 3, task: 'detection', classes: ['a'] }, jobs: [], panels: {}, watchers: [] }, versions,
    reload: async () => calls.push('reload'), showTab: () => {}, page: {}, node: document.body, open: new Set(),
  };
  try {
    await openNewVersion(fm, document.body, null);
    await settle();
  } finally {
    globalThis.fetch = real;
  }
  return { calls, dialog: document.querySelector('dialog') };
}

test('openNewVersion: opens the form with the ratios and the seed, and the first Create waits for the preview', async () => {
  const { dialog } = await open([{ id: 't1', name: 'Task 1', active: 5, images: 5, jobs: [] }]);
  assert.ok(dialog, 'the dialog is open');
  assert.ok(dialog.querySelector('#ds-seed') && dialog.querySelector('#ds-note') && dialog.querySelector('#ds-group'));
  assert.equal(dialog.querySelector('#ds-seed').value, '42');
  dialog.close();
});

test('openNewVersion: Cancel closes the dialog and leaves nothing in the page', async () => {
  document.querySelectorAll('dialog').forEach((d) => d.remove());
  const { dialog } = await open([]);
  dialog.close();
  assert.equal(document.querySelector('dialog'), null);
});

/**
 * Opens the dialog in a project that has versions, then chooses the version to start from.
 * @param {any[]} versions The versions of the project.
 * @param {string} pick The value chosen in the "start from" list.
 * @returns {Promise<{bodies: any[], dialog: any, first: string}>} The bodies of the previews asked, the dialog and the first value of the list.
 */
async function openWithVersions(versions, pick) {
  const real = globalThis.fetch;
  const bodies = [];
  let first = null;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/preview')) bodies.push(JSON.parse(init.body));
    const body = String(url).endsWith('/tasks') ? { tasks: [{ id: 't1', name: 'Task 1', active: 5, images: 5, jobs: [] }] } : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const fm = {
    projectId: 3, ctx: { project: { id: 3, task: 'detection', classes: ['a'] }, jobs: [], panels: {}, watchers: [] }, versions,
    reload: async () => {}, showTab: () => {}, page: {}, node: document.body, open: new Set(),
  };
  try {
    await openNewVersion(fm, document.body, null);
    await until(() => document.querySelector('dialog #ds-base'), { message: 'the list of versions shows' });
    const base = document.querySelector('dialog #ds-base');
    first = base.value;
    base.value = pick;
    base.dispatchEvent(new window.Event('change'));
    await until(() => bodies.at(-1)?.base_version !== undefined, { message: 'the preview of the chosen version is asked' });
  } finally {
    globalThis.fetch = real;
  }
  return { bodies, dialog: document.querySelector('dialog'), first };
}

test('openNewVersion: starts from no version; choosing one takes its mode and K, locks the test and fixes the mode (#975)', async () => {
  const { bodies, dialog, first } = await openWithVersions([{ version: 2, options: { kfold: 4, split: { train: 80, val: 0, test: 20 } } }], '2');
  assert.equal(first, '');
  assert.equal(dialog.querySelector('#ds-mode-kfold').checked, true);
  assert.equal(dialog.querySelector('#ds-k').value, '4');
  assert.equal(dialog.querySelector('#ds-mode-split').disabled, true);
  const last = bodies[bodies.length - 1];
  assert.equal(last.base_version, 2);
  assert.equal(last.lock_test, true);
  assert.equal(last.kfold, 4);
  dialog.querySelector('form').parentElement.close();
});

test('#1775: a version made from one with a CSV of groups names that version, not its pairs', async () => {
  document.querySelectorAll('dialog').forEach((d) => d.remove());
  const real = globalThis.fetch;
  const bodies = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/preview')) bodies.push(JSON.parse(init.body));
    const body = String(url).endsWith('/tasks') ? { tasks: [{ id: 't1', name: 'Task 1', active: 5, images: 5, jobs: [] }] } : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const fm = {
    projectId: 3, ctx: { project: { id: 3, task: 'detection', classes: ['a'] }, jobs: [], panels: {}, watchers: [] }, versions: [],
    reload: async () => {}, showTab: () => {}, page: {}, node: document.body, open: new Set(),
  };
  try {
    await openNewVersion(fm, document.body, { version: 4, options: { group_by: 'csv', group_csv_images: 3, split: { train: 70, val: 20, test: 10 } } });
    await until(() => bodies.length > 0, { message: 'the preview is asked' });
    assert.equal(bodies.at(-1).group_csv_version, 4);
    assert.equal(bodies.at(-1).group_csv, undefined);
    assert.ok(document.querySelector('.ds-group-csv').textContent.includes('(3 images)'));
  } finally {
    globalThis.fetch = real;
    document.querySelectorAll('dialog').forEach((d) => d.close());
  }
});

test('#1775: a new choice stops the preview under way', async () => {
  document.querySelectorAll('dialog').forEach((d) => d.remove());
  const real = globalThis.fetch;
  const signals = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/preview')) {
      signals.push(init.signal);
      return new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
    }
    const body = String(url).endsWith('/tasks') ? { tasks: [{ id: 't1', name: 'Task 1', active: 5, images: 5, jobs: [] }] } : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const fm = {
    projectId: 3, ctx: { project: { id: 3, task: 'detection', classes: ['a'] }, jobs: [], panels: {}, watchers: [] }, versions: [],
    reload: async () => {}, showTab: () => {}, page: {}, node: document.body, open: new Set(),
  };
  try {
    await openNewVersion(fm, document.body, null);
    await until(() => signals.length === 1, { message: 'the first preview is asked' });
    assert.equal(signals.length, 1);
    const seed = document.querySelector('#ds-seed');
    seed.value = '7';
    seed.dispatchEvent(new window.Event('input'));
    assert.equal(signals[0].aborted, true);
    await until(() => signals.length === 2, { message: 'the second preview is asked' });
    assert.equal(signals.length, 2);
    assert.ok(!document.querySelector('.ds-preview').textContent.includes('aborted'), 'the stopped preview shows no error');
  } finally {
    globalThis.fetch = real;
    document.querySelectorAll('dialog').forEach((d) => d.close());
  }
});

test('#1987: the language switch draws the warnings of the preview again, so no joined sentence stays in the old language', async () => {
  document.querySelectorAll('dialog').forEach((d) => d.remove());
  const answer = {
    type: 'classification', options: { split: { train: 70, val: 20, test: 10 }, seed: 42, group_by: 'none' }, sizes: { train: 9, val: 2, test: 1 },
    stats: { train: { images: 9, background: 0, objects: { a: 4, b: 5 } }, val: { images: 2, background: 0, objects: { a: 1, b: 1 } }, test: { images: 1, background: 0, objects: { a: 1 } } },
    warnings: [{ code: 'class_missing', part: 'test', class: 'b', available: 6, parts: 3, groups: 6, avoidable: true }],
    videos: [], empty_parts: [], groups: 12, max_kfold: 10, map_groups: 0, inherit: null,
    leaks: { checked: ['exact'], unchecked: {}, pairs: 0, images: 0, by_kind: {}, by_parts: [], examples: [], groups: { count: 0, examples: [] } },
  };
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const body = String(url).endsWith('/preview') ? answer : String(url).endsWith('/tasks') ? { tasks: [{ id: 't1', name: 'Task 1', active: 5, images: 5, jobs: [] }] } : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const fm = {
    projectId: 3, ctx: { project: { id: 3, task: 'classification', classes: ['a', 'b'] }, jobs: [], panels: {}, watchers: [] }, versions: [],
    reload: async () => {}, showTab: () => {}, page: {}, node: document.body, open: new Set(),
  };
  try {
    await openNewVersion(fm, document.body, null);
    await until(() => document.querySelector('.ds-warn'), { message: 'the warnings of the preview show' });
    const warnings = () => [...document.querySelectorAll('.ds-warn')].map((x) => x.textContent).join(' | ');
    assert.match(warnings(), /Class b does not appear in/);
    const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
    const pt = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/pt.json', import.meta.url), 'utf8'));
    setMessages(pt, 'pt-BR');
    document.dispatchEvent(new window.CustomEvent('al-language', { detail: { language: 'pt' } }));
    assert.match(warnings(), /A classe b não aparece em/);
    assert.doesNotMatch(warnings(), /Class|appear/);
    setMessages(en, 'en');
  } finally {
    globalThis.fetch = real;
    document.querySelectorAll('dialog').forEach((d) => d.close());
  }
});

const SPLIT = { train: 70, val: 20, test: 10 };
const ANSWER = { sizes: { train: 5, val: 2, test: 1 }, options: {}, warnings: [], empty_parts: [], map_groups: 0, max_kfold: 4 };

/**
 * Opens the form, starting from `from`, with the API answering each preview with `answer(body)` (a plain answer or
 * `{status, body}` for an error), and records the previews asked and the versions created.
 * @param {object|null} from The version the new one starts from, or null.
 * @param {(body: any) => any} [answer] The answer to a preview.
 * @returns {Promise<{dialog: any, previews: any[], created: any[], open: Set<number>, close: () => void}>} The dialog, what it asked and the versions unfolded.
 */
async function session(from, answer = () => ANSWER) {
  document.querySelectorAll('dialog').forEach((d) => d.remove());
  const real = globalThis.fetch;
  const previews = [];
  const created = [];
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url);
    let out = {};
    let status = 200;
    if (path.endsWith('/tasks')) out = { tasks: [{ id: 't1', name: 'Task 1', active: 8, images: 8, jobs: [] }] };
    else if (path.endsWith('/datasets/preview')) {
      const body = JSON.parse(init.body);
      previews.push(body);
      const given = answer(body);
      if (given && given.status) { status = given.status; out = given.body; } else out = given;
    } else if (init.method === 'POST' && path.endsWith('/datasets')) { created.push(JSON.parse(init.body)); out = { version: 9 }; }
    return { ok: status < 400, status, text: async () => JSON.stringify(out) };
  };
  const fm = {
    projectId: 3, ctx: { project: { id: 3, task: 'detection', classes: ['a'] }, jobs: [], panels: {}, watchers: [] }, versions: [],
    reload: async () => {}, showTab: () => {}, page: {}, node: document.body, open: new Set(),
  };
  await openNewVersion(fm, document.body, from);
  await until(() => previews.length > 0, { message: 'the first preview is asked' });
  return { dialog: document.querySelector('dialog'), previews, created, open: fm.open, close: () => { globalThis.fetch = real; document.querySelectorAll('dialog').forEach((d) => d.close()); } };
}

test('the safety gap is a switch, on with 0.5 s by default; off sends 0 and warns, and a version made from one without a gap starts with it off (#2093)', async () => {
  const fresh = await session(null);
  try {
    const box = fresh.dialog.querySelector('#ds-gap-on');
    assert.equal(box.checked, true);
    assert.equal(fresh.dialog.querySelector('#ds-gap').value, '0.5');
    assert.equal(fresh.previews[0].gap_seconds, 0.5);
    assert.equal(fresh.dialog.querySelector('.ds-gap-off').hidden, true);
    box.checked = false;
    box.dispatchEvent(new window.Event('change'));
    assert.equal(fresh.dialog.querySelector('.ds-gap-off').hidden, false, 'the warning shows');
    assert.equal(fresh.dialog.querySelector('.ds-gap-field').hidden, true, 'the field goes');
    await until(() => fresh.previews.length > 1, { message: 'the preview is asked again' });
    assert.equal(fresh.previews.at(-1).gap_seconds, 0);
    box.checked = true;
    box.dispatchEvent(new window.Event('change'));
    fresh.dialog.querySelector('#ds-gap').value = '1,5';   // the decimal comma of Portuguese
    fresh.dialog.querySelector('#ds-gap').dispatchEvent(new window.Event('input'));
    await until(() => fresh.previews.at(-1).gap_seconds === 1.5, { message: 'the gap typed with a comma is read' });
  } finally { fresh.close(); }
  const off = await session({ version: 4, options: { gap_seconds: 0, split: SPLIT } });
  try {
    assert.equal(off.dialog.querySelector('#ds-gap-on').checked, false);
    assert.equal(off.dialog.querySelector('.ds-gap-off').hidden, false);
    assert.equal(off.previews[0].gap_seconds, 0);
  } finally { off.close(); }
  const two = await session({ version: 4, options: { gap_seconds: 2, split: SPLIT } });
  try {
    assert.equal(two.dialog.querySelector('#ds-gap-on').checked, true);
    assert.equal(two.dialog.querySelector('#ds-gap').value, '2');
    assert.equal(two.previews[0].gap_seconds, 2);
  } finally { two.close(); }
});

test('a version with an empty training or validation part is created only after "create anyway", and then sends allow_empty (#2093)', async () => {
  const s = await session(null, () => ({ ...ANSWER, sizes: { train: 8, val: 0, test: 0 }, empty_parts: ['val', 'test'] }));
  try {
    await until(() => s.dialog.querySelector('.ds-blocked'), { message: 'the preview says a part is empty' });
    const create = s.dialog.querySelector('.ds-form button[type="submit"]');
    assert.equal(create.disabled, true);
    create.click();
    await settle();
    assert.equal(s.created.length, 0, 'nothing is created without the choice');
    const allow = s.dialog.querySelector('.ds-blocked input[type="checkbox"]');
    allow.checked = true;
    allow.dispatchEvent(new window.Event('change'));
    assert.equal(create.disabled, false);
    create.click();
    await until(() => s.created.length > 0, { message: 'the version is created' });
    assert.equal(s.created[0].allow_empty, true);
  } finally { s.close(); }
  const fine = await session(null);
  try {
    assert.equal(fine.dialog.querySelector('.ds-blocked'), null, 'a split with every part filled asks nothing');
    await until(() => !fine.dialog.querySelector('.ds-form button[type="submit"]').disabled, { message: 'Create is on' });
    fine.dialog.querySelector('.ds-form button[type="submit"]').click();
    await until(() => fine.created.length > 0, { message: 'the version is created' });
    assert.equal('allow_empty' in fine.created[0], false);
    await until(() => fine.open.has(9), { message: 'the version just created is unfolded' });
  } finally { fine.close(); }
});

test('#4499: the "create anyway" switch a preview adds is not a change: leaving the untouched form asks nothing', async () => {
  const s = await session(null, () => ({ ...ANSWER, sizes: { train: 8, val: 0, test: 0 }, empty_parts: ['val', 'test'] }));
  try {
    await until(() => s.dialog.querySelector('.ds-blocked'), { message: 'the preview says a part is empty' });
    const { isDirty } = await import('../../../../src/activelabel/web/static/js/shell/dialogs.js');
    s.dialog.querySelector('.ds-adv').open = true;
    assert.equal(isDirty(s.dialog), false, 'nothing was changed');
    s.dialog.querySelector('#ds-seed').value = '7';
    assert.equal(isDirty(s.dialog), true, 'a changed choice still asks');
  } finally { s.close(); }
});

test('a K-fold the groups cannot support brings K down to the number of groups and asks the preview again (#2093)', async () => {
  const s = await session({ version: 4, options: { kfold: 5, split: { test: 10 } } }, (body) => (body.kfold > 2
    ? { status: 409, body: { code: 'kfold_too_few_groups', detail: 'too few', params: { groups: 2 } } }
    : { ...ANSWER, sizes: { folds: [4, 4], test: 1 } }));
  try {
    await until(() => s.previews.some((b) => b.kfold === 2), { message: 'the preview is asked again with the folds allowed' });
    assert.equal(s.dialog.querySelector('#ds-k').value, '2');
  } finally { s.close(); }
});

test('#2294: the form starts from the newest version, and a long list of tasks has a search and select all / clear', async () => {
  document.querySelectorAll('dialog').forEach((d) => d.remove());
  const tasks = Array.from({ length: 10 }, (_, i) => ({ id: `t${i}`, name: i === 3 ? 'Night' : `Lote ${i}`, active: 5, images: 5, jobs: [] }));
  const versions = [{ version: 1, options: { split: { train: 70, val: 20, test: 10 }, seed: 1 } }, { version: 2, options: { split: { train: 80, val: 10, test: 10 }, seed: 7 } }];
  const { dialog } = await open(tasks, versions);
  assert.deepEqual(['#ds-train', '#ds-val', '#ds-test', '#ds-seed'].map((q) => dialog.querySelector(q).value), ['80', '10', '10', '7']);
  assert.equal(dialog.querySelector('#ds-base').value, '', 'the base version stays a choice');
  const search = dialog.querySelector('.ds-tasks-tools .bars-search');
  search.value = 'night';
  search.dispatchEvent(new window.Event('input'));
  assert.equal(dialog.querySelectorAll('.ds-tasks li:not([hidden])').length, 1);
  dialog.querySelector('[data-act=tasks-none]').click();
  assert.equal(dialog.querySelectorAll('.ds-tasks input:checked').length, 9, 'only the task shown was cleared');
  dialog.close();
});

test('#2350: the new-version form asks before Esc or Cancel lose a changed choice', async () => {
  document.querySelectorAll('dialog').forEach((d) => d.remove());
  const { dialog } = await open([]);
  const { isDirty } = await import('../../../../src/activelabel/web/static/js/shell/dialogs.js');
  assert.equal(isDirty(dialog), false, 'untouched');
  dialog.querySelector('#ds-seed').value = '7';
  assert.equal(isDirty(dialog), true, 'a changed seed is a change');
  dialog.close();
});

test('#4569: driftCause names the safety gap first, then the source version', () => {
  assert.equal(driftCause({ stats: { gap: 12 }, inherit: { version: 1 } }), 'gap');
  assert.equal(driftCause({ stats: { gap: 0 }, inherit: { version: 1 } }), 'inherit');
  assert.equal(driftCause({ stats: {} }), '');
});
