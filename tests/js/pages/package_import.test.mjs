import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, FormData: window.FormData, File: window.File })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
window.HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
window.HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { openPackageImport, projectUrl } = await import('../../../src/activelabel/web/static/js/pages/package_import.js');

setMessages({ 'package.import_title': 'Import', 'package.import_choose': 'Choose the zip', 'package.importing': 'Importing', 'package.import_button': 'Import', 'error.package_newer': 'Newer: {version}' }, 'en');

const submit = (dlg) => dlg.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));

test('without a file the dialog says so and nothing is sent', async () => {
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => { asked.push(url); return { ok: true, status: 200, text: async () => '{}' }; };
  try {
    const dlg = openPackageImport(() => {});
    submit(dlg);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(dlg.querySelector('[role="status"]').textContent, 'Choose the zip');
    assert.deepEqual(asked, []);
  } finally { globalThis.fetch = real; }
});

test('the zip is sent as a form and the new project opens', async () => {
  const asked = [];
  const went = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    asked.push([url, options.method, options.body instanceof window.FormData || options.body instanceof FormData]);
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: 7 }) };
  };
  try {
    const dlg = openPackageImport((url) => went.push(url));
    const input = dlg.querySelector('#pk-file');
    Object.defineProperty(input, 'files', { value: [new window.File(['x'], 'p.zip')], configurable: true });
    submit(dlg);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(asked, [['/api/projects/import-package', 'POST', true]]);
    assert.deepEqual(went, ['/projects/7']);
    assert.equal(projectUrl({ id: 7 }), '/projects/7');
  } finally { globalThis.fetch = real; }
});

test('a refusal is shown, the button is free again and nothing opens', async () => {
  const went = [];
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 400, text: async () => JSON.stringify({ detail: 'x', code: 'package_newer', params: { version: 9 } }) });
  try {
    const dlg = openPackageImport((url) => went.push(url));
    const input = dlg.querySelector('#pk-file');
    Object.defineProperty(input, 'files', { value: [new window.File(['x'], 'p.zip')], configurable: true });
    submit(dlg);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(went, []);
    assert.equal(dlg.querySelector('[data-act="import-package"]').disabled, false);
    assert.match(document.getElementById('toasts').textContent, /Newer: 9/);
  } finally { globalThis.fetch = real; }
});
