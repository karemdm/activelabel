import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, location: window.location, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { projectMenu, projectMenuItems, renameProject } = await import('../../../src/activelabel/web/static/js/pages/project_actions.js');

setMessages({
  'projects.open': 'Open', 'projects.rename': 'Rename', 'projects.edit_description': 'Edit description', 'projects.export': 'Export',
  'projects.settings': 'Settings', 'projects.delete': 'Delete', 'projects.actions': 'Actions of {name}', 'projects.rename_title': 'Rename the project',
  'field.name': 'Name', 'common.save': 'Save', 'common.cancel': 'Cancel', 'project.saved': 'Project saved.', 'new.name_required': 'Name it.',
}, 'en');

// jsdom has no <dialog> methods
window.HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
window.HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };

const P = { id: 7, name: 'Cats', description: 'old' };

test('#1571: the menu has open, rename, description, export, settings and, after a separator, delete in the danger style', () => {
  const items = projectMenuItems(P, { onChange: () => {}, onDelete: () => {} });
  assert.deepEqual(items.map((i) => i.label || '|'), ['Open', 'Rename', 'Edit description', 'Export', 'Settings', '|', 'Delete']);
  assert.equal(items[6].danger, true);
});

test('#1571: the button opens the menu, which the keyboard reaches (ArrowDown) and Escape closes', () => {
  const wrap = projectMenu(P, 'pt-menu', { onChange: () => {}, onDelete: () => {} });
  document.body.appendChild(wrap);
  const button = wrap.querySelector('button');
  assert.equal(button.getAttribute('aria-label'), 'Actions of Cats');
  button.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  assert.equal(button.getAttribute('aria-expanded'), 'true');
  assert.equal(wrap.querySelectorAll('[role="menuitem"]').length, 6);
  assert.equal(wrap.querySelector('.menu-item.is-danger').textContent, 'Delete');
  wrap.querySelector('.menu').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(wrap.querySelector('.menu'), null);
  wrap.remove();
});

test('#1571: Rename saves through PATCH and gives the new name to the page without a reload', async () => {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push([init.method, String(url), init.body]);
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ id: 7, name: 'Dogs', description: 'old' }), text: async () => JSON.stringify({ id: 7, name: 'Dogs', description: 'old' }) };
  };
  try {
    const changed = [];
    const done = renameProject(P, (p) => changed.push(p.name));
    const field = document.getElementById('pa-field');
    assert.equal(field.value, 'Cats');
    field.value = '  Dogs ';
    field.form.dispatchEvent(new window.Event('submit', { cancelable: true }));
    assert.equal(await done, true);
    assert.deepEqual(calls.map((c) => [c[0], c[1]]), [['PATCH', '/api/projects/7']]);
    assert.deepEqual(JSON.parse(calls[0][2]), { name: 'Dogs' });
    assert.deepEqual(changed, ['Dogs']);
    assert.equal(P.name, 'Dogs');
    assert.equal(document.querySelector('dialog'), null);
  } finally { globalThis.fetch = real; }
});
