import test from 'node:test';
import assert from 'node:assert/strict';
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
const { showRunLog } = await import('../../../../src/activelabel/web/static/js/cv/training/run_log.js');
setMessages({ 'tr.log_title': 'Log {n}', 'tr.log_help': 'Last {n} lines', 'tr.log_empty': 'No log', 'tr.log_download': 'Download', 'common.close': 'Close', 'common.loading': 'Loading' }, 'en');

/** Runs fn with the API answering `body`; returns the URLs asked. */
async function withApi(body, fn) {
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => { asked.push(url); return { ok: true, status: 200, text: async () => JSON.stringify(body) }; };
  try { await fn(); } finally { globalThis.fetch = real; }
  return asked;
}

test('the training log dialog shows the end of the log, links the whole file, says when there is none and gives the focus back', async () => {
  const trigger = document.createElement('button');
  document.body.appendChild(trigger);
  let done;
  const asked = await withApi({ lines: ['Downloading resnet18.pth', 'epoch 1'] }, async () => {
    done = showRunLog(3, 7, () => false, trigger);
    await settle();
  });
  assert.match(asked[0], /\/projects\/3\/runs\/7\/log\?lines=500$/);
  assert.equal(asked.length, 1);   // a finished run is read once
  assert.equal(document.querySelector('dialog .pre-log').textContent, 'Downloading resnet18.pth\nepoch 1');
  assert.equal(document.querySelector('dialog a[data-act="log-download"]').getAttribute('href'), '/api/projects/3/runs/7/log.txt');
  document.querySelector('dialog [data-act="close"]').click();
  await done;
  assert.equal(document.querySelector('dialog'), null);
  assert.equal(document.activeElement, trigger);
  await withApi({ lines: [] }, async () => {
    done = showRunLog(3, 8, () => false, trigger);
    await settle();
  });
  assert.equal(document.querySelector('dialog .pre-log').textContent, 'No log');
  document.querySelector('dialog [data-act="close"]').click();
  await done;
  trigger.remove();
});

test('the log closes with the run detail it opened from (the browser back button closes the detail)', async () => {
  const owner = document.createElement('dialog');
  document.body.appendChild(owner);
  owner.showModal();
  let done;
  await withApi({ lines: ['epoch 1'] }, async () => {
    done = showRunLog(3, 9, () => false, null, owner);
    await settle();
  });
  owner.close();
  await done;
  assert.equal(document.querySelector('dialog .pre-log'), null);
  owner.remove();
});
