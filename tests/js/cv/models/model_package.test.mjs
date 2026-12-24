import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage, HTMLElement: window.HTMLElement, FormData: window.FormData })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
window.HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
window.HTMLDialogElement.prototype.close = function close() { this.open = false; this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { importPackageDialog, isImported, originText } = await import('../../../../src/activelabel/web/static/js/cv/models/model_package.js');

setMessages({ 'md.imported': 'Imported', 'md.imported_from': 'Imported from run {run}, version {dataset}', 'md.own_need_file': 'Choose a file.', 'md.import_add': 'Add' }, 'en');

test('#889: an imported model says where it came from', () => {
  assert.equal(isImported({ source: 'imported' }), true);
  assert.equal(isImported({ source: 'run' }), false);
  assert.equal(originText({}), 'Imported');
  assert.equal(originText({ origin: { run: 4, dataset: 2 } }), 'Imported from run 4, version 2');
  assert.equal(originText({ origin: { run: 4 } }), 'Imported from run 4, version -');
});

test('#889: the package dialog asks for a file before sending and closes on Cancel', () => {
  const dlg = importPackageDialog({ projectId: 1, trigger: null, onAdded: null });
  dlg.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  const err = dlg.querySelector('.tr-form-error');
  assert.equal(err.hidden, false);
  assert.equal(err.textContent, 'Choose a file.');
  dlg.querySelector('.form-actions .btn:not(.primary)').click();
  assert.equal(document.querySelector('dialog'), null, 'closing removes the dialog');
});

test('the package dialog opens with the focus on the visible button, not on the native file input', () => {
  const dlg = importPackageDialog({ projectId: 1, trigger: null, onAdded: null });
  assert.equal(document.activeElement.id, 'md-pkg-file');
  assert.equal(document.activeElement.type, 'button');
  dlg.close();
});
