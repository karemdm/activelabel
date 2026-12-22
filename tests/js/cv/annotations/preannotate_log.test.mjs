import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;   // jsdom may lack the modal methods of <dialog>: the smallest stand-ins
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) {
  proto.close = function close(value) {
    if (value !== undefined) this.returnValue = value;
    this.removeAttribute('open');
    this.dispatchEvent(new window.Event('close'));
  };
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { modelOptionText, preannotateBlock, promptProblem, splitPrompts, textKey } = await import('../../../../src/activelabel/web/static/js/cv/annotations/preannotate.js');

setMessages({ 'pre.none_supported': 'No model can pre-annotate this project yet' }, 'en');

const { showRunLog } = await import('../../../../src/activelabel/web/static/js/cv/annotations/preannotate_log.js');

setMessages({ 'pre.log_title': 'Log {n}', 'pre.log_help': 'Last {n} lines', 'pre.log_empty': 'No log', 'common.close': 'Close', 'common.loading': 'Loading' }, 'en');

/** Runs fn with the API answering `body`; returns the URLs asked. */
async function withApi(body, fn) {
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => { asked.push(url); return { ok: true, status: 200, text: async () => JSON.stringify(body) }; };
  try { await fn(); } finally { globalThis.fetch = real; }
  return asked;
}

test('#1809: the log dialog shows the end of the run log, says when there is none, and gives the focus back on close', async () => {
  const trigger = document.createElement('button');
  document.body.appendChild(trigger);
  let done;
  const asked = await withApi({ lines: ['downloading', 'done'] }, async () => {
    done = showRunLog(3, { number: 7 }, trigger);
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  assert.match(asked[0], /\/projects\/3\/preannotations\/7\/log\?lines=500$/);
  assert.equal(document.querySelector('dialog .pre-log').textContent, 'downloading\ndone');
  document.querySelector('dialog .form-actions button').click();
  await done;
  assert.equal(document.querySelector('dialog'), null);
  assert.equal(document.activeElement, trigger);
  await withApi({ lines: [] }, async () => {
    done = showRunLog(3, { number: 8 }, trigger);
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  assert.equal(document.querySelector('dialog .pre-log').textContent, 'No log');
  document.querySelector('dialog .form-actions button').click();
  await done;
  trigger.remove();
});
