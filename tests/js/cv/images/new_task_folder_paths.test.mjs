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

const fail = (status, code) => ({ ok: false, status, text: async () => JSON.stringify({ code, detail: code }) });

/** Opens the dialog on the folder tab with a path typed. */
async function openFolderTab(path = `${ROOT}/street`) {
  const made = makeDialog();
  made.dialog.open();
  await until(() => !document.getElementById('nt-mode-folder').hidden);
  document.getElementById('nt-mode-folder').click();
  const input = document.getElementById('folder-path');
  input.value = path;
  input.dispatchEvent(new window.Event('input'));
  return { ...made, input };
}
/** Wraps the fetch of `server` so that some requests answer with an error. */
function failing(match, answer) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => (match(String(url), options) ? answer : real(url, options));
  return () => { globalThis.fetch = real; };
}
const enter = (node) => node.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));


test('#4123: Enter in the path sends the form only when a path is there', async () => {
  const s = server(true, (url, options) => (options.method === 'POST' ? { id: 'j9', status: 'queued', total: 0 } : url === '/api/jobs/j9' ? { id: 'j9', status: 'running', done: 0, total: 0, message: 'job.x' } : undefined));
  try {
    const { input } = await openFolderTab('');
    enter(input);
    await settle();
    assert.equal(s.calls.some((c) => c.startsWith('POST')), false, 'no path, nothing sent');
    input.value = `${ROOT}/street`;
    input.dispatchEvent(new window.Event('input'));
    enter(input);
    await until(() => document.getElementById('upload-cancel'));
    assert.match(document.body.textContent, /folder\.starting/);
    assert.equal(document.querySelector('.job-msg') !== null, true);
  } finally { s.restore(); clean(); }
});

test('#4123: Browse of a typed path that is not a folder inside the root starts again at the root', async () => {
  const s = server(true);
  const undo = failing((url) => url.includes('path=%2Fetc'), fail(400, 'import_folder_outside_root'));
  try {
    const { input } = await openFolderTab('/etc');
    document.getElementById('folder-browse').click();
    await until(() => document.querySelector('.folder-row'));
    assert.equal(document.querySelector('.folder-current').textContent, ROOT);
    assert.equal(input.value, '/etc', 'the typed path is left as it was');
  } finally { undo(); s.restore(); clean(); }
});

test('#4123: Browse that fails at the root tells the person and draws no list', async () => {
  const s = server(true);
  let undo = () => {};
  try {
    await openFolderTab('');
    undo = failing((url) => url.includes('path='), fail(500, 'boom'));
    document.getElementById('folder-browse').click();
    await settle();
    assert.equal(document.querySelector('.folder-browser').hidden, true);
    assert.equal(document.getElementById('folder-path').placeholder, ROOT);
  } finally { undo(); s.restore(); clean(); }
});

test('#4123: a server that does not answer leaves the tab out, and Up and a truncated list work', async () => {
  const s = server(true, (url) => (url.includes('path=%2Fsrv%2Fdata%2Fstreet') ? { enabled: true, root: ROOT, path: `${ROOT}/street`, parent: ROOT, folders: [], truncated: true } : undefined));
  try {
    await openFolderTab('');
    document.getElementById('folder-browse').click();
    await until(() => document.querySelector('.folder-row'));
    document.querySelector('.folder-row').click();
    await until(() => document.querySelector('.folder-current').textContent === `${ROOT}/street`);
    assert.match(document.querySelector('.folder-browser').textContent, /folder\.truncated/);
    document.querySelector('.folder-here .btn:not(.primary)').click();
    await until(() => document.querySelector('.folder-current').textContent === ROOT);
  } finally { s.restore(); clean(); }
  const real = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('offline'); };
  try {
    makeDialog().dialog.open();
    await settle();
    assert.equal(document.getElementById('nt-mode-folder').hidden, true);
  } finally { globalThis.fetch = real; clean(); }
});

test('#4123: a name the server refuses is said at the name, and an invalid images per job sends nothing', async () => {
  const s = server(true);
  const undo = failing((url, options) => options.method === 'POST', fail(409, 'task_name_taken'));
  try {
    await openFolderTab();
    document.getElementById('task-job-size').value = '0';
    document.getElementById('new-task-create').click();
    await settle();
    assert.equal(s.calls.some((c) => c.startsWith('POST')), false, 'invalid size: nothing sent');
    document.getElementById('task-job-size').value = '';
    document.getElementById('new-task-create').click();
    await until(() => document.querySelector('.field-error:not([hidden])'));
    assert.equal(document.getElementById('folder-path').hasAttribute('aria-invalid'), false);
  } finally { undo(); s.restore(); clean(); }
});

test('#4123: Cancel asks the server to cancel the job, and a cancelled or failed job says why without a task', async () => {
  let state = 'running';
  const s = server(true, (url, options) => {
    if (options.method === 'POST' && url.endsWith('/folder')) return { id: 'j2', status: 'queued', done: 0, total: 4 };
    if (url === '/api/jobs/j2') return { id: 'j2', status: state, done: 1, total: 4, error: 'it broke' };
    return undefined;
  });
  try {
    await openFolderTab();
    document.getElementById('new-task-create').click();
    await until(() => document.getElementById('upload-cancel'));
    assert.match(document.querySelector('.upload-line').parentNode.textContent, /folder\.count/);
    state = 'failed';
    document.getElementById('upload-cancel').click();
    await until(() => s.calls.includes('POST /api/jobs/j2/cancel'));
    await until(() => document.querySelector('.report-card'));
    assert.match(document.body.textContent, /it broke/);
    assert.equal(document.getElementById('folder-path').value, `${ROOT}/street`, 'no task was made: the path stays');
  } finally { s.restore(); clean(); }
});

test('#4123: a cancelled job says it was cancelled', async () => {
  const s = server(true, (url, options) => {
    if (options.method === 'POST') return { id: 'j3', status: 'queued' };
    if (url === '/api/jobs/j3') return { id: 'j3', status: 'cancelled' };
    return undefined;
  });
  try {
    await openFolderTab();
    document.getElementById('new-task-create').click();
    await until(() => document.querySelector('.report-card'));
    assert.match(document.body.textContent, /video\.cancelled/);
  } finally { s.restore(); clean(); }
});

test('#4123: a failed Cancel is toasted and a server that stops answering frees the dialog after three tries', async () => {
  const s = server(true, (url, options) => (options.method === 'POST' && url.endsWith('/folder') ? { id: 'j4', status: 'queued', total: 2 } : undefined));
  const undo = failing((url) => url.startsWith('/api/jobs/j4'), fail(500, 'down'));
  try {
    await openFolderTab();
    document.getElementById('new-task-create').click();
    await until(() => document.getElementById('upload-cancel'));
    document.getElementById('upload-cancel').click();
    await until(() => document.querySelector('.report-card'), { timeout: 15000 });
    assert.match(document.body.textContent, /video\.poll_lost/);
    assert.equal(document.getElementById('new-task-create').disabled, false, 'the form can be sent again');
  } finally { undo(); s.restore(); clean(); }
});
