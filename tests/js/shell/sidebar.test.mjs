import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM(`<!doctype html><html><body>
  <aside id="sidebar"><a href="/">Projects</a><button type="button" class="step">Images</button><button type="button" id="queue-toggle">Queue</button></aside>
  <div id="nav-scrim" hidden></div>
  <button type="button" id="menu-toggle" aria-expanded="false">Menu</button>
</body></html>`);
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { initSidebar } = await import('../../../src/activelabel/web/static/js/shell/sidebar.js');

const drawer = initSidebar();
const button = document.getElementById('menu-toggle');
const scrim = document.getElementById('nav-scrim');
const isOpen = () => document.body.classList.contains('nav-open');

test('the menu button opens the drawer with its overlay and says so', () => {
  button.click();
  assert.ok(isOpen());
  assert.equal(button.getAttribute('aria-expanded'), 'true');
  assert.equal(scrim.hidden, false);
  assert.equal(document.activeElement, document.querySelector('#sidebar a'));
});

test('Esc and the overlay close it and give the keyboard back to the menu button', () => {
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
  assert.ok(!isOpen());
  assert.equal(document.activeElement, button);
  drawer.open();
  scrim.click();
  assert.ok(!isOpen() && scrim.hidden);
});

test('a step chosen in the drawer closes it; the queue keeps it open', () => {
  drawer.open();
  document.getElementById('queue-toggle').click();
  assert.ok(isOpen());
  document.querySelector('#sidebar .step').click();
  assert.ok(!isOpen());
});

test('a page without the drawer parts is left alone', () => {
  const other = new JSDOM('<!doctype html><html><body></body></html>');
  const real = globalThis.document;
  globalThis.document = other.window.document;
  try { assert.equal(initSidebar(), null); } finally { globalThis.document = real; }
});
