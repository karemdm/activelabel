import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { until } from '../../helpers/wait.mjs';
import { CAPABILITIES } from '../../helpers/capabilities.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
Object.defineProperty(window.document, 'hidden', { value: false, configurable: true }); // the poller waits while the tab is hidden
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { followExport, openSelectionExport, selectionExportUrl } = await import('../../../../src/activelabel/web/static/js/cv/images/selection_export.js');

setMessages({ 'gal.export_n_other': 'Export {n} selected', 'gal.export_go': 'Export', 'ds.export_labels': 'Annotations only' }, 'en');

/** A server that answers the export and its job; the calls it received are kept in `calls`. */
function server(answers) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ method: options.method, url: String(url), body: options.body ? JSON.parse(options.body) : null });
    const [status, body] = answers(String(url), options) || [200, {}];
    return { ok: status < 400, status, text: async () => JSON.stringify(body) };
  };
  return { calls, restore: () => { globalThis.fetch = real; } };
}

/** The Images step with three images selected in a project of `task`. */
const makeStep = (task = 'detection') => ({ projectId: 4, grid: { selected: new Set(['a', 'b', 'c']) }, ctx: { project: { id: 4, task, capabilities: CAPABILITIES[task] } } });

test('#4178: the dialog offers the formats of the task and sends the selected ids, then downloads the zip when done', async () => {
  let reads = 0;
  const s = server((url, options) => {
    if (options.method === 'POST') return [200, { id: 'j9', status: 'queued' }];
    reads += 1;
    return [200, reads < 2 ? { id: 'j9', status: 'running' } : { id: 'j9', status: 'done' }];
  });
  const clicked = [];
  window.HTMLAnchorElement.prototype.click = function click() { clicked.push(this.getAttribute('href')); };
  try {
    openSelectionExport(/** @type {any} */ (makeStep()));
    const dlg = document.querySelector('.sel-export-dialog');
    assert.equal(dlg.querySelector('h2').textContent, 'Export 3 selected');
    assert.deepEqual([...dlg.querySelectorAll('input[type=radio]')].map((r) => r.value), ['yolo', 'coco']);
    dlg.querySelectorAll('input[type=radio]')[1].click();
    dlg.querySelector('#sel-export-labels').checked = true;
    dlg.querySelector('#sel-export-go').click();
    await until(() => clicked.length);
    assert.deepEqual(s.calls[0].body, { ids: ['a', 'b', 'c'], format: 'coco', images: false });
    assert.equal(clicked[0], selectionExportUrl(4, 'j9'));
    assert.equal(document.querySelector('.sel-export-dialog'), null, 'the dialog closed once the job started');
  } finally { s.restore(); document.body.replaceChildren(); }
});

test('#4178: a refusal is said in the dialog, which stays open', async () => {
  const s = server(() => [400, { code: 'export_selection_empty', detail: 'None of the selected images can be exported.' }]);
  try {
    openSelectionExport(/** @type {any} */ (makeStep('classification')));
    const dlg = document.querySelector('.sel-export-dialog');
    dlg.querySelector('#sel-export-go').click();
    await until(() => !dlg.querySelector('.field-error').hidden);
    assert.match(dlg.querySelector('.field-error').textContent, /None of the selected images/);
    assert.equal(dlg.querySelector('#sel-export-go').disabled, false);
  } finally { s.restore(); document.body.replaceChildren(); }
});

test('#4178: a failed job is told, a cancelled one is not, and neither downloads', async () => {
  const clicked = [];
  window.HTMLAnchorElement.prototype.click = function click() { clicked.push(this.getAttribute('href')); };
  for (const [status, toasts] of [['failed', 1], ['cancelled', 0]]) {
    const s = server(() => [200, { id: 'j1', status, error: 'disk full' }]);
    const box = document.createElement('div');
    box.id = 'toasts';
    document.body.append(box);
    try {
      assert.equal(await followExport(4, 'j1'), false);
      assert.equal(box.querySelectorAll('.toast-error').length, toasts, status);
    } finally { s.restore(); document.body.replaceChildren(); }
  }
  assert.deepEqual(clicked, []);
});
