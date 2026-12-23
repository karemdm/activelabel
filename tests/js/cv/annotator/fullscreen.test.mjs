import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const f = await import('../../../../src/activelabel/web/static/js/cv/annotator/fullscreen.js');

setMessages({ 'annotator.full_enter': 'Full screen (F)', 'annotator.full_leave': 'Leave full screen (F or Esc)' }, 'en');

const wait = () => new Promise((resolve) => setTimeout(resolve, 5));

test('#1661: the button and F enter and leave full screen; the top bar hides through the attribute of the root', () => {
  const root = document.createElement('div');
  const button = document.createElement('button');
  const toggle = f.mountFullscreen({ root, button });
  assert.equal(button.getAttribute('aria-label'), 'Full screen (F)');
  button.click();
  assert.equal(f.isFull(root), true);
  assert.equal(root.hasAttribute(f.FULL_ATTRIBUTE), true);
  assert.equal(button.getAttribute('aria-pressed'), 'true');
  assert.equal(button.title, 'Leave full screen (F or Esc)');
  toggle();
  assert.equal(f.isFull(root), false);
  assert.equal(button.getAttribute('aria-pressed'), 'false');
});

test('#1661: a free Esc leaves full screen; an Esc another part used (a drawing, a dialog) does not', async () => {
  const root = document.createElement('div');
  const button = document.createElement('button');
  const toggle = f.mountFullscreen({ root, button });
  toggle();
  const used = new window.KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
  used.preventDefault();
  document.dispatchEvent(used);
  await wait();
  assert.equal(f.isFull(root), true, 'the Esc of a drawing does only that');
  const dialog = document.body.appendChild(document.createElement('dialog'));
  dialog.setAttribute('open', '');
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
  await wait();
  assert.equal(f.isFull(root), true, 'the Esc that closes a dialog does only that');
  dialog.remove();
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
  await wait();
  assert.equal(f.isFull(root), false);
});
