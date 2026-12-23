import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { oneKeySwitch } = await import('../../../src/activelabel/web/static/js/shell/hotkeys_switch.js');
const { oneKeyEnabled, storeOneKey, STORAGE_KEY } = await import('../../../src/activelabel/web/static/js/shell/hotkeys.js');

setMessages({ 'hotkeys.one_key': 'One-key shortcuts', 'hotkeys.on': 'on', 'hotkeys.off': 'off', 'hotkeys.one_key_help': 'Hint' }, 'en');

test('the switch shows the stored state in text and keeps a change in the browser (#2058)', () => {
  localStorage.clear();
  const row = oneKeySwitch({ id: 'k', isOn: () => oneKeyEnabled(), setOn: (on) => storeOneKey(on) });
  const box = row.querySelector('input');
  assert.equal(box.checked, true);
  assert.match(row.textContent, /One-key shortcuts:\s?on/);
  box.checked = false;
  box.dispatchEvent(new window.Event('change'));
  assert.equal(localStorage.getItem(STORAGE_KEY), 'off');
  assert.match(row.textContent, /:\s?off/);
  assert.equal(oneKeySwitch({ id: 'k2', isOn: () => oneKeyEnabled(), setOn: () => {} }).querySelector('input').checked, false, 'after F5 it stays off');
  storeOneKey(true);
  assert.equal(localStorage.getItem(STORAGE_KEY), null);
});
