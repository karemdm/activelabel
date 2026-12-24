import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { wait } from '../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Element: window.Element, HTMLElement: window.HTMLElement, localStorage: window.localStorage, sessionStorage: window.sessionStorage, location: window.location, history: window.history })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
window.HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
window.HTMLDialogElement.prototype.close = function close(value) { if (value !== undefined) this.returnValue = value; this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { confirmDeleteProject, deleteText, refuseTaskWhileBusy } = await import('../../../src/activelabel/web/static/js/shell/project_delete.js');

const en = JSON.parse(readFileSync(new URL('../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
setMessages(en, 'en');
const IMPACT = { images: 120, annotated: 80, labels: 340, tasks: 1, videos: 0, versions: 2, runs: 4, models: 2, exports: 1, fiftyone: true, bytes: 1.4 * 1024 ** 3, busy: null };

test('the text counts what goes to the trash with the project, with singular and plural, and the size', () => {
  const text = deleteText('Birds', IMPACT);
  assert.match(text, /"Birds" goes to the Trash with what it holds: 120 images, 340 annotations, 1 task, 2 split versions, 4 training runs, 2 saved models, the FiftyOne dataset\. You can restore it/);
  assert.match(text, /its 1\.4 GB on disk are freed only when you delete it for good\. 1 export ready to download is removed\.$/)
  assert.doesNotMatch(text, /Type the project name/, 'the name is typed only to delete for good (#2367)');
  assert.doesNotMatch(text, /video/, 'what is not there is not listed');
  assert.match(deleteText('Empty', { ...IMPACT, images: 0, labels: 0, tasks: 0, versions: 0, runs: 0, models: 0, exports: 0, fiftyone: false }), /no images yet/);
  assert.doesNotMatch(deleteText('Birds', null), /Type the project name/, 'without the numbers the plain question stays');
});

test('a project with an activity running is refused before its name is asked, naming the activity', async () => {
  const real = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init = {}) => { sent.push(`${init.method || 'GET'} ${url}`); return { ok: true, status: 200, text: async () => JSON.stringify({ ...IMPACT, busy: { kind: 'training' } }) }; };
  try {
    const done = confirmDeleteProject({ id: 4, name: 'Birds' });
    await wait();
    const dlg = document.querySelector('dialog[open]');
    assert.match(dlg.textContent, /"Training" is still running/);
    assert.equal(dlg.querySelector('input'), null, 'no name to type yet');
    dlg.querySelector('.form-actions button').click();   // Cancel
    assert.equal(await done, false);
    assert.deepEqual(sent, ['GET /api/projects/4/delete-impact'], 'nothing was deleted');
  } finally { globalThis.fetch = real; document.querySelectorAll('dialog').forEach((d) => d.remove()); }
});

test('an idle project asks with the numbers, without a name to type, and deletes inside the dialog', async () => {
  const real = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init = {}) => { sent.push(`${init.method || 'GET'} ${url} ${init.body || ''}`.trim()); return { ok: true, status: 200, text: async () => JSON.stringify(init.method === 'DELETE' ? { deleted: 4, trash: '4-20261223T101500000000' } : IMPACT) }; };
  try {
    const done = confirmDeleteProject({ id: 4, name: 'Birds', next: '/projects/5' });
    await wait();
    const dlg = document.querySelector('dialog[open]');
    assert.match(dlg.querySelector('p').textContent, /120 images/);
    assert.equal(dlg.querySelector('input'), null, 'moving to the Trash is undoable: no name to type (#2367)');
    dlg.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    assert.equal(await done, true);
    assert.deepEqual(sent, ['GET /api/projects/4/delete-impact', 'DELETE /api/projects/4 {"confirm_name":"Birds"}']);
    assert.deepEqual(JSON.parse(sessionStorage.getItem('al-deleted-project')), { trash: '4-20261223T101500000000', name: 'Birds', next: '/projects/5' }, 'kept for the Undo of the next page');
  } finally { globalThis.fetch = real; sessionStorage.clear(); document.querySelectorAll('dialog').forEach((d) => d.remove()); }
});

test('when the numbers cannot be read the plain question still opens', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 500, text: async () => '{}' });
  try {
    const done = confirmDeleteProject({ id: 4, name: 'Birds' });
    await wait();
    const dlg = document.querySelector('dialog[open]');
    assert.equal(dlg.querySelector('input'), null);
    dlg.close('cancel');
    assert.equal(await done, false);
  } finally { globalThis.fetch = real; document.querySelectorAll('dialog').forEach((d) => d.remove()); }
});

test('a task is refused while an activity runs, naming it, and goes on when the project is idle', async () => {
  const real = globalThis.fetch;
  let busy = { kind: 'training' };
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ busy }) });
  try {
    const done = refuseTaskWhileBusy(4);
    await wait();
    const dlg = document.querySelector('dialog[open]');
    assert.match(dlg.textContent, /"Training" is still running in this project, so the task cannot be deleted/);
    dlg.querySelector('.form-actions button').click();   // Cancel
    assert.equal(await done, true);
    busy = null;
    assert.equal(await refuseTaskWhileBusy(4), false, 'an idle project asks the usual question');
  } finally { globalThis.fetch = real; }
});
