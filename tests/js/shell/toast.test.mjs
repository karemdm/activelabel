import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
// jsdom has no top layer and may not parse `dialog:modal`: such a selector then matches nothing, as with no dialog open
const query = window.document.querySelectorAll.bind(window.document);
window.document.querySelectorAll = (selector) => {
  try { return query(selector); } catch (err) { return []; }
};
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { toast, toastError } = await import('../../../src/activelabel/web/static/js/shell/toast.js');
const { setConnected } = await import('../../../src/activelabel/web/static/js/shell/online.js');

setMessages({ 'common.close': 'Close' }, 'en');
const box = () => document.getElementById('toasts');
const clear = () => { for (const n of [...box().children]) { clearTimeout(n.timer); n.remove(); } };

test('a toast is a status message with a close button', () => {
  clear();
  toast('Saved', 'success', 0);
  const node = box().lastElementChild;
  assert.equal(node.getAttribute('role'), 'status');
  assert.equal(node.querySelector('.toast-text').textContent, 'Saved');
  const close = node.querySelector('button');
  assert.equal(close.getAttribute('aria-label'), 'Close');
  close.click();
  assert.equal(box().children.length, 0);
});

test('the same message of the same kind is shown once', () => {
  clear();
  toast('Twice', 'info', 0);
  toast('Twice', 'info', 0);
  toast('Twice', 'error', 0);
  assert.equal(box().children.length, 2);
  clear();
});

test('toastError shows the error text as an alert, without an "Error:" prefix', () => {
  clear();
  toastError(new Error('Disk full'));
  const node = box().lastElementChild;
  assert.equal(node.getAttribute('role'), 'alert');
  assert.equal(node.dataset.text, 'Disk full');
  toastError('plain text');
  assert.equal(box().lastElementChild.dataset.text, 'plain text');
  clear();
});

test('#868: an error of a call that reached no server raises no toast while the connection warning is up', () => {
  clear();
  const lost = Object.assign(new Error('Unreachable'), { offline: true });
  setConnected(false);
  toastError(lost);
  assert.equal(box().children.length, 0);
  toastError(new Error('Other'));
  assert.equal(box().children.length, 1);
  setConnected(true);
  clear();
});

test('#2064: the toast box is not a live region (each toast is one), and a hovered toast keeps its timer paused', async () => {
  const { toast } = await import('../../../src/activelabel/web/static/js/shell/toast.js');
  document.body.innerHTML = '<div id="toasts" class="toasts"></div>';
  assert.equal(document.getElementById('toasts').getAttribute('aria-live'), null);
  const node = toast('Read me', 'info', 30);
  node.dispatchEvent(new window.Event('mouseenter'));
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(node.isConnected, true, 'paused while hovered');
  node.dispatchEvent(new window.Event('mouseleave'));
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(node.isConnected, false, 'it goes after the pointer leaves');
});
