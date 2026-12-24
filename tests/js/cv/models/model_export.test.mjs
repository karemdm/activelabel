import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { settle } from '../../helpers/wait.mjs';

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


const { download, exportBlocks, exportFormats, exportItems, exporting, shortHash } = await import(JS + 'cv/models/model_export.js');

test('download: the address of one export of a model', () => {
  assert.equal(download({ projectId: 5 }, { number: 2 }, 'onnx'), '/api/projects/5/models/2/download/onnx');
});

test('exportFormats: the formats the model offers plus the ones already exported', () => {
  assert.deepEqual(exportFormats({}, { export_formats: ['onnx'] }), ['onnx']);
  assert.deepEqual(exportFormats({}, { export_formats: ['onnx'], exports: { onnx: { status: 'done' }, torchscript: { status: 'done' }, other: { status: 'done' } } }).sort(), ['onnx', 'torchscript']);
});

test('exportBlocks: a model with no format says it can be exported later; a finished export has no line of its own', () => {
  const none = exportBlocks({ projectId: 5 }, { number: 1 });
  assert.equal(none.length, 1);
  assert.deepEqual(exportBlocks({ projectId: 5 }, { number: 1, export_formats: ['onnx'], exports: { onnx: { status: 'done' } } }), []);
});

test('exportItems (#2085): the one menu lists the weights, each format (download, export, retry or busy) and the package', () => {
  const state = { projectId: 5 };
  const m = { number: 1, export_formats: ['onnx', 'torchscript'], exports: { onnx: { status: 'done', size: 2048 }, torchscript: { status: 'failed' } } };
  assert.deepEqual(exportItems(state, m).map((i) => i.act), ['pt', 'onnx', 'export-torchscript', 'package']);
  const busy = exportItems(state, { number: 2, export_formats: ['onnx'], exports: { onnx: { status: 'running' } } });
  assert.equal(busy[1].disabled, true);
  assert.equal(exportItems(state, { number: 3, export_formats: ['onnx'] })[1].act, 'export-onnx');
});

test('exportBlocks: a queued export says its place in the queue and has Cancel, which asks the server (#1759)', async () => {
  const calls = [];
  globalThis.fetch = async (url, init) => { calls.push([init.method, String(url)]); return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }); };
  const state = { projectId: 5, announcer: document.createElement('p'), quiet: false, poller: { start: async () => calls.push(['poll']) } };
  const m = { number: 2, export_formats: ['onnx'], exports: { onnx: { status: 'queued', position: 3 } } };
  assert.equal(exporting(m), true);
  assert.equal(exporting({ exports: { onnx: { status: 'failed' } } }), false);
  const [block] = exportBlocks(state, m);
  assert.match(block.textContent, /ONNX export queued \(no\. 3 in the queue\)/);
  const cancel = block.querySelector('[data-act="export-cancel-onnx"]');
  assert.equal(cancel.getAttribute('aria-label'), 'Cancel the ONNX export of model m2');
  cancel.click();
  await settle();
  assert.deepEqual(calls[0], ['POST', '/api/projects/5/models/2/export/onnx/cancel']);
  assert.equal(state.announcer.textContent, 'ONNX export canceled');
  const [running] = exportBlocks(state, { number: 2, export_formats: ['onnx'], exports: { onnx: { status: 'queued' } } });
  assert.match(running.textContent, /^ONNX export queued/);
});

test('exportBlocks: a running export says at once that it is being cancelled, with no second Cancel (#1759)', async () => {
  const card = { number: 2, exports: { onnx: { status: 'running', cancelling: true } } };
  globalThis.fetch = async () => new Response(JSON.stringify(card), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const state = { projectId: 5, announcer: document.createElement('p'), quiet: false, poller: { start: async () => {} } };
  const m = { number: 2, export_formats: ['onnx'], exports: { onnx: { status: 'running' } } };
  const holder = document.createElement('div');
  holder.append(...exportBlocks(state, m));
  holder.querySelector('[data-act="export-cancel-onnx"]').click();
  const shown = holder.querySelector('[data-cancelling="true"]');
  assert.equal(shown.textContent, 'Canceling the ONNX export…');
  assert.equal(shown.getAttribute('role'), 'status');
  assert.equal(holder.querySelector('button'), null);
  await settle();
  assert.equal(state.announcer.textContent, 'Canceling the ONNX export…');
  const [later] = exportBlocks(state, { ...m, ...card, export_formats: ['onnx'] });
  assert.equal(later.dataset.cancelling, 'true');
  assert.equal(later.querySelector('button'), null);
});

test('exportBlocks: a failed export says so in the interface language, by its code when it has one (#1759)', () => {
  const failed = (e) => exportBlocks({ projectId: 5 }, { number: 1, export_formats: ['onnx'], exports: { onnx: { status: 'failed', ...e } } })[0].querySelector('.tr-fail').textContent;
  assert.equal(failed({ error: 'RuntimeError deep inside' }), 'The ONNX export failed. Try again; if it keeps failing, see the activity log. Detail: RuntimeError deep inside');
  assert.match(failed({ error: 'missing', error_code: 'export_weights_missing' }), /^A file of this model is missing/);
  assert.equal(failed({ error: 'interrupted' }), 'Interrupted when ActiveLabel stopped.');
});

test('exportItems (#2364): every entry is "format · size" or "format · export", the hash is short with the whole one in the tooltip', () => {
  const hash = 'a'.repeat(64);
  const m = { number: 1, size: 2048, export_formats: ['onnx', 'torchscript'], exports: { onnx: { status: 'done', size: 4096, sha256: hash } } };
  const [pt, onnx, ts] = exportItems({ projectId: 5 }, m);
  assert.equal(pt.label, 'PyTorch (.pt) · 2.0 KB');
  assert.equal(onnx.label, 'ONNX · 4.0 KB');
  assert.equal(onnx.reason, `SHA-256 ${'a'.repeat(12)}…`);
  assert.equal(onnx.title, `SHA-256 ${hash}`);
  assert.equal(ts.label, 'TorchScript · export');
  assert.match(ts.reason, /PyTorch only/);
  assert.equal(shortHash('abc'), 'abc');
});
