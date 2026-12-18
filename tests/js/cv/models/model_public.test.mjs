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
setMessages(JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8')), 'en');
const JS = '../../../../src/activelabel/web/static/js/';


const { openAddPublic, publicLicenceKey, publicStats } = await import(JS + 'cv/models/model_public.js');

test('publicStats: the accuracy known of a public model and its download', () => {
  assert.match(publicStats({ box_map: 32.8, size_mb: 74 }), /32\.8.*74/);
  assert.match(publicStats({ box_map: null, top1: 80.858, size_mb: 98 }), /80\.9.*98/);
  assert.match(publicStats({ box_map: null, top1: null, size_mb: 21 }), /21/);
});

test('publicLicenceKey: a semantic model says VOC, a family its own, an open vocabulary one its own', () => {
  assert.equal(publicLicenceKey({ task_kind: 'semantic', family: 'torchvision' }), 'md.public_license_voc');
  assert.equal(publicLicenceKey({ family: 'timm' }), 'md.public_license_timm');
  assert.equal(publicLicenceKey({ family: null, open_vocabulary: true }), 'md.public_license_open');
});

test('openAddPublic: lists the public models of the catalogue and opens the dialog', async () => {
  const real = globalThis.fetch;
  const data = { models: [{ id: 'a', label: 'A', note: 'n', classes: ['x', 'y'], suggested: {}, box_map: 30, size_mb: 5 }, { id: 'b', label: 'B', note: 'n', classes: ['z'], suggested: {}, size_mb: 7 }], project_classes: ['c1'] };
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(data) });
  try {
    await openAddPublic({ projectId: 5, trigger: null, onAdded: async () => {} });
  } finally { globalThis.fetch = real; }
  const dlg = document.querySelector('dialog[open]');
  assert.ok(dlg);
  assert.equal(dlg.querySelectorAll('input[name="md-pub"]').length, 2);
  assert.equal(dlg.querySelector('input[name="md-pub"]').checked, true);
  dlg.close();
});
