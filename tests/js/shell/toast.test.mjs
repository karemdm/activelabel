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
const { anchorToasts, closeToast, closeToastsWith, toast, toastError } = await import('../../../src/activelabel/web/static/js/shell/toast.js');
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

test('inside an open modal dialog a toast is shown in that dialog, and the topmost one when two are open', () => {
  clear();
  const open = [];
  const real = window.document.querySelectorAll;
  // jsdom has no `:modal`: an open dialog stands for a modal one
  window.document.querySelectorAll = (selector) => (selector === 'dialog:modal' ? open : real(selector));
  try {
    const first = document.createElement('dialog');
    const second = document.createElement('dialog');
    document.body.append(first, second);
    open.push(first);
    toast('In the first', 'info', 0);
    assert.equal(first.querySelectorAll('.toast').length, 1);
    assert.equal(box().children.length, 0);
    open.push(second);
    toast('In the second', 'info', 0);
    assert.equal(second.querySelector('.toast .toast-text').textContent, 'In the second');
    assert.equal(first.querySelectorAll('.toast').length, 1);
    open.length = 0;
    toast('On the page', 'info', 0);
    assert.equal(box().children.length, 1);
  } finally {
    window.document.querySelectorAll = real;
    cleanUpDialogs();
  }
});

test('#4069: the toasts of a dialog move to the page when it closes, so the message of its save stays', () => {
  clear();
  const open = [];
  const real = window.document.querySelectorAll;
  window.document.querySelectorAll = (selector) => (selector === 'dialog:modal' ? open : real(selector));
  try {
    const dlg = document.createElement('dialog');
    document.body.append(dlg);
    open.push(dlg);
    toast('Saved', 'success', 0);
    assert.equal(dlg.querySelectorAll('.toast').length, 1);
    open.length = 0;
    dlg.dispatchEvent(new window.Event('close'));
    assert.equal(dlg.querySelectorAll('.toast').length, 0);
    assert.equal(box().querySelector('.toast .toast-text').textContent, 'Saved');
  } finally {
    window.document.querySelectorAll = real;
    cleanUpDialogs();
  }
});

test('#4069: a toast stays 5 s by default', async () => {
  clear();
  const { mock } = test;
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    toast('Short', 'info');
    mock.timers.tick(4900);
    assert.equal(box().children.length, 1);
    mock.timers.tick(200);
    assert.equal(box().children.length, 0);
  } finally {
    mock.timers.reset();
    clear();
  }
});

function cleanUpDialogs() {
  for (const dlg of document.querySelectorAll('dialog')) dlg.remove();
  clear();
}

test('closeToast closes the toast an element is in; closeToastsWith closes the ones that hold a marked element', () => {
  clear();
  const el = (text) => { const b = document.createElement('button'); b.dataset.act = 'undo'; b.textContent = text; return b; };
  const first = el('Undo');
  toast(first, 'success', 0);
  toast('Other', 'info', 0);
  closeToast(first);
  assert.deepEqual([...box().children].map((n) => n.textContent.replace('Close', '')), ['Other']);
  toast(el('Undo again'), 'success', 0);
  closeToastsWith('[data-act="undo"]');
  assert.equal(box().querySelector('[data-act="undo"]'), null);
  assert.equal(box().children.length, 1);
  closeToast(null);   // nothing to close: no error
  clear();
});

test('#3164: anchored toasts stay above the bar, over the panel beside it, and go back to the corner when the bar is hidden', () => {
  const rect = (left, top, width, height) => () => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top });
  window.ResizeObserver ??= class { observe() {} disconnect() {} };
  globalThis.ResizeObserver = window.ResizeObserver;
  globalThis.MutationObserver = window.MutationObserver;
  Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });
  const bar = document.createElement('div');
  const panel = document.createElement('aside');
  bar.getBoundingClientRect = rect(260, 750, 730, 36);
  panel.getBoundingClientRect = rect(1000, 190, 272, 600);
  anchorToasts(bar, panel);
  const region = box();
  assert.ok(region.classList.contains('toasts-anchored'));
  assert.ok(region.classList.contains('toasts-beside'));
  assert.equal(region.style.getPropertyValue('--toast-bottom'), '58px');   // 800 - 750 + 8: above the bar's line
  assert.equal(region.style.getPropertyValue('--toast-right'), '8px');
  assert.equal(region.style.getPropertyValue('--toast-width'), '272px');
  panel.getBoundingClientRect = rect(0, 0, 0, 0);   // no panel beside: left aligned with the bar
  window.dispatchEvent(new window.Event('resize'));
  assert.ok(!region.classList.contains('toasts-beside'));
  assert.equal(region.style.getPropertyValue('--toast-left'), '260px');
  bar.getBoundingClientRect = rect(0, 0, 0, 0);   // a phone hides the bar: the corner again
  window.dispatchEvent(new window.Event('resize'));
  assert.ok(!region.classList.contains('toasts-anchored'));
});

test('a web address in a message is a link that opens in another tab', () => {
  clear();
  toast('Could not install. Help: https://example.org/guide.md.', 'error', 0);
  const text = box().lastElementChild.querySelector('.toast-text');
  const link = text.querySelector('a');
  assert.equal(link.getAttribute('href'), 'https://example.org/guide.md');
  assert.equal(link.getAttribute('target'), '_blank');
  assert.equal(link.getAttribute('rel'), 'noopener noreferrer');
  assert.equal(text.textContent, 'Could not install. Help: https://example.org/guide.md.');
  assert.equal(text.lastChild.textContent, '.');
  clear();
});
