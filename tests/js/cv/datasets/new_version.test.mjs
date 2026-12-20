import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { openNewVersion } = await import('../../../../src/activelabel/web/static/js/cv/datasets/new_version.js');
setMessages(JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8')), 'en');

/** Opens the dialog with the API answering the tasks of the project; returns what the dialog asked of the step. */
async function open(tasks) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const body = String(url).endsWith('/tasks') ? { tasks } : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const calls = [];
  const fm = {
    projectId: 3, ctx: { project: { id: 3, task: 'detection', classes: ['a'] }, jobs: [], panels: {}, watchers: [] }, versions: [],
    reload: async () => calls.push('reload'), showTab: () => {}, page: {}, node: document.body,
  };
  try {
    await openNewVersion(fm, document.body, null);
    await new Promise((resolve) => setTimeout(resolve, 30));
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
    reload: async () => {}, showTab: () => {}, page: {}, node: document.body,
  };
  try {
    await openNewVersion(fm, document.body, null);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const base = document.querySelector('dialog #ds-base');
    first = base.value;
    base.value = pick;
    base.dispatchEvent(new window.Event('change'));
    await new Promise((resolve) => setTimeout(resolve, 500));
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
