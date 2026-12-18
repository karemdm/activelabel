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


const { download, exportBlocks, exportFormats } = await import(JS + 'cv/models/model_export.js');

test('download: the address of one export of a model', () => {
  assert.equal(download({ projectId: 5 }, { number: 2 }, 'onnx'), '/api/projects/5/models/2/download/onnx');
});

test('exportFormats: the formats the model offers plus the ones already exported', () => {
  assert.deepEqual(exportFormats({}, { export_formats: ['onnx'] }), ['onnx']);
  assert.deepEqual(exportFormats({}, { export_formats: ['onnx'], exports: { onnx: { status: 'done' }, torchscript: { status: 'done' }, other: { status: 'done' } } }).sort(), ['onnx', 'torchscript']);
});

test('exportBlocks: a model with no format says it can be exported later; a done export is a download link', () => {
  const none = exportBlocks({ projectId: 5 }, { number: 1 });
  assert.equal(none.length, 1);
  const [link] = exportBlocks({ projectId: 5 }, { number: 1, export_formats: ['onnx'], exports: { onnx: { status: 'done' } } });
  assert.equal(link.getAttribute('href'), '/api/projects/5/models/1/download/onnx');
});
