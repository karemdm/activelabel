import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle, until } from '../../helpers/wait.mjs';
import { CAPABILITIES } from '../../helpers/capabilities.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
Object.defineProperty(window.document, 'hidden', { value: false, configurable: true }); // the poller waits while the tab is hidden
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { newTaskDialog } = await import('../../../../src/activelabel/web/static/js/cv/images/new_task.js');
const { countLine } = await import('../../../../src/activelabel/web/static/js/cv/images/new_task_folder.js');

const ROOT = '/srv/data';
const TREE = {
  [ROOT]: { path: ROOT, parent: null, folders: [{ name: 'street', path: `${ROOT}/street` }] },
  [`${ROOT}/street`]: { path: `${ROOT}/street`, parent: ROOT, folders: [] },
};

/**
 * A server with (or without) an import root; the calls it received are kept in `calls`.
 * @param {boolean} enabled Whether the root is configured.
 * @param {(url: string, options: object) => object|undefined} [extra] Answers of the job routes.
 */
function server(enabled, extra = () => undefined) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    calls.push(`${options.method} ${url}`);
    let body = extra(String(url), options);
    if (body === undefined && String(url).startsWith('/api/import-folders')) {
      const path = decodeURIComponent(String(url).split('path=')[1] || '') || ROOT;
      body = enabled ? { enabled: true, root: ROOT, truncated: false, ...(TREE[path] || TREE[ROOT]) } : { enabled: false };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify(body ?? {}) };
  };
  return { calls, restore: () => { globalThis.fetch = real; } };
}

function makeDialog() {
  const ctx = { project: { id: 2, task: 'detection', capabilities: CAPABILITIES.detection, classes: [] }, panels: {}, busy: new Set() };
  const hooks = { tasks: 0 };
  const dialog = newTaskDialog({ ctx, projectId: 2, showTab: () => {} }, { onTasksChanged: async () => { hooks.tasks += 1; }, onClassesApplied: async () => {} });
  document.body.append(...dialog.nodes);
  return { dialog, hooks };
}
const clean = () => document.body.replaceChildren();

test('#4123: without an import root the dialog has no Import a folder tab', async () => {
  const s = server(false);
  try {
    makeDialog().dialog.open();
    await settle();
    assert.equal(document.getElementById('nt-mode-folder').hidden, true);
  } finally { s.restore(); clean(); }
});

test('#4123: with a root the tab shows, its hint names the root and Create waits for a path', async () => {
  const s = server(true);
  try {
    makeDialog().dialog.open();
    await until(() => !document.getElementById('nt-mode-folder').hidden);
    document.getElementById('nt-mode-folder').click();
    assert.equal(document.querySelector('.nt-folder').hidden, false);
    assert.equal(document.querySelector('.nt-images').hidden, true);
    assert.match(document.getElementById('folder-path-hint').textContent, /folder\.hint/);
    assert.equal(document.getElementById('new-task-create').disabled, true);
    const input = document.getElementById('folder-path');
    input.value = `${ROOT}/street`;
    input.dispatchEvent(new window.Event('input'));
    assert.equal(document.getElementById('new-task-create').disabled, false);
  } finally { s.restore(); clean(); }
});

test('#4123: Browse lists the folders of the root, enters one and puts it in the path', async () => {
  const s = server(true);
  try {
    makeDialog().dialog.open();
    await until(() => !document.getElementById('nt-mode-folder').hidden);
    document.getElementById('nt-mode-folder').click();
    document.getElementById('folder-browse').click();
    await until(() => document.querySelector('.folder-row'));
    assert.equal(document.querySelector('.folder-row').textContent.includes('street'), true);
    assert.equal(document.querySelector('.folder-here .btn:not(.primary)'), null, 'no way up from the root');
    document.querySelector('.folder-row').click();
    await until(() => document.querySelector('.folder-current').textContent === `${ROOT}/street`);
    assert.ok(document.querySelector('.folder-here .btn:not(.primary)'), 'a way up inside a folder');
    assert.match(document.querySelector('.folder-browser .muted').textContent, /folder\.empty/);
    document.querySelector('.folder-here .btn.primary').click();
    assert.equal(document.getElementById('folder-path').value, `${ROOT}/street`);
    assert.equal(document.querySelector('.folder-browser').hidden, true);
    assert.ok(s.calls.every((c) => !c.includes('..')), 'the browser only asks for paths the server listed');
  } finally { s.restore(); clean(); }
});

test('#4123: Create sends the path, the name and the images per job, follows the job and shows the same report', async () => {
  let reads = 0;
  const s = server(true, (url, options) => {
    if (options.method === 'POST' && url === '/api/projects/2/images/folder') return { id: 'j1', status: 'queued', done: 0, total: 0 };
    if (url === '/api/jobs/j1') {
      reads += 1;
      return reads < 2 ? { id: 'j1', status: 'running', done: 1, total: 2 } : { id: 'j1', status: 'done', result: { added: 2, task: 7 } };
    }
    return undefined;
  });
  const { dialog, hooks } = makeDialog();
  try {
    dialog.open();
    await until(() => !document.getElementById('nt-mode-folder').hidden);
    document.getElementById('nt-mode-folder').click();
    document.getElementById('task-name').value = 'Street';
    document.getElementById('task-job-size').value = '50';
    const input = document.getElementById('folder-path');
    input.value = `${ROOT}/street`;
    input.dispatchEvent(new window.Event('input'));
    document.getElementById('new-task-create').click();
    await until(() => document.querySelector('.report-card'));
    const post = s.calls.find((c) => c.startsWith('POST'));
    assert.equal(post, 'POST /api/projects/2/images/folder');
    assert.match(document.querySelector('.report-card').textContent, /images\.added/);
    assert.equal(document.getElementById('new-task-close').textContent, 'common.close');
    assert.equal(hooks.tasks, 1);
  } finally { s.restore(); clean(); }
});

test('#4123: a path the server refuses is said under the field and no job starts', async () => {
  const s = server(true);
  const real = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    if (options.method === 'POST') return { ok: false, status: 400, text: async () => JSON.stringify({ code: 'import_folder_outside_root', detail: 'outside', params: { root: ROOT } }) };
    return real(url, options);
  };
  try {
    makeDialog().dialog.open();
    await until(() => !document.getElementById('nt-mode-folder').hidden);
    document.getElementById('nt-mode-folder').click();
    const input = document.getElementById('folder-path');
    input.value = '/etc';
    input.dispatchEvent(new window.Event('input'));
    document.getElementById('new-task-create').click();
    await until(() => !document.querySelector('.nt-folder .field-error').hidden);
    assert.equal(document.getElementById('folder-path').getAttribute('aria-invalid'), 'true');
    assert.equal(document.querySelector('.report-card'), null);
  } finally { globalThis.fetch = real; s.restore(); clean(); }
});

test('#4157: while the folder is listed the line says the images found so far, then the files read of all', () => {
  assert.equal(countLine({ done: 0, total: 0 }), 'folder.starting');
  assert.equal(countLine({ done: 1, total: 0 }), 'folder.found_one');
  assert.equal(countLine({ done: 40, total: 0 }), 'folder.found_other');
  assert.equal(countLine({ done: 3, total: 40 }), 'folder.count');
});
