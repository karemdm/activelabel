import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { wait } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Element: window.Element, HTMLElement: window.HTMLElement, localStorage: window.localStorage, location: window.location, history: window.history })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
window.HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
window.HTMLDialogElement.prototype.close = function close(value) { if (value !== undefined) this.returnValue = value; this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
window.HTMLFormElement.prototype.requestSubmit = function requestSubmit() { this.dispatchEvent(new window.Event('submit', { cancelable: true })); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { deleteSection } = await import('../../../../src/activelabel/web/static/js/cv/project/settings_delete.js');

setMessages({ 'ps.nav_delete': 'Delete project', 'project.danger_text': 'Deleting removes everything.', 'delete.title': 'Delete this project?', 'delete.text': 'Type {name}.',
  'delete.confirm': 'Delete it', 'common.cancel': 'Cancel', 'delete.type_name': 'Name', 'delete.mismatch': 'Different' }, 'en');

const dialogs = () => [...document.querySelectorAll('dialog')];

test('the section is a danger panel with the button; the Trash question has no name to type (#2367)', async () => {
  const real = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init = {}) => { if (init.method && init.method !== 'GET') sent.push(`${init.method} ${url} ${init.body || ''}`); /* the read of what goes with the project is not a change */ return { ok: true, status: 200, text: async () => '{}' }; };
  try {
    const section = deleteSection({ ctx: { project: { name: 'Birds' } }, projectId: 5 }, 'settings/delete');
    document.body.replaceChildren(section);
    assert.equal(section.id, 'settings/delete');
    assert.ok(section.querySelector('.danger-zone'));
    const button = section.querySelector('#ps-delete');
    button.click();
    await wait();
    const dialog = dialogs().find((d) => d.textContent.includes('Delete this project?'));
    assert.ok(dialog, 'the question opens');
    assert.equal(dialog.querySelector('input'), null);
    assert.deepEqual(sent, []);
    [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Cancel').click();
    await wait();
    assert.deepEqual(sent, [], 'cancelling deletes nothing');
    assert.equal(document.activeElement, button, 'the focus goes back to the button');
  } finally { globalThis.fetch = real; dialogs().forEach((d) => d.remove()); }
});

test('confirming sends one DELETE with the name of the project', async () => {
  const real = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init = {}) => { if (init.method && init.method !== 'GET') sent.push(`${init.method} ${url} ${init.body || ''}`); /* the read of what goes with the project is not a change */ return { ok: true, status: 200, text: async () => '{}' }; };
  try {
    const section = deleteSection({ ctx: { project: { name: 'Birds' } }, projectId: 5 }, 'settings/delete');
    document.body.replaceChildren(section);
    section.querySelector('#ps-delete').click();
    await wait();
    const dialog = dialogs().find((d) => d.textContent.includes('Delete this project?'));
    const confirm = [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Delete it');
    assert.equal(confirm.disabled, false);
    dialog.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));   // what the submit button of the form does: the request runs inside the dialog
    await wait();
    assert.deepEqual(sent, ['DELETE /api/projects/5 {"confirm_name":"Birds"}']);
  } finally { globalThis.fetch = real; dialogs().forEach((d) => d.remove()); }
});
