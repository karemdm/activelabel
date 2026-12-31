import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost/',
});
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage, CustomEvent: window.CustomEvent,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { initTheme, nextTheme, THEMES } = await import('../../../src/activelabel/web/static/js/shell/theme.js');

setMessages({
  'nav.theme_tip': 'Tema: {current}. Clique para {next}.',
  'settings.theme_system': 'Seguir o sistema', 'settings.theme_light': 'Claro', 'settings.theme_dark': 'Escuro',
}, 'pt');

test('the theme button cycles System, Light and Dark, shows the theme in use and names the next one', () => {
  const button = document.createElement('button');
  button.id = 'theme-toggle';
  document.body.appendChild(button);
  const root = document.documentElement;
  delete root.dataset.theme;
  initTheme();
  assert.ok(button.querySelector('.icon-monitor'));
  assert.equal(button.title, 'Tema: Seguir o sistema. Clique para Claro.');
  assert.equal(button.getAttribute('aria-label'), button.title);
  assert.equal(button.getAttribute('aria-pressed'), null, 'a cycle, not a toggle');
  button.click();
  assert.equal(root.dataset.theme, 'light');
  assert.ok(button.querySelector('.icon-sun'));
  assert.equal(button.title, 'Tema: Claro. Clique para Escuro.');
  assert.equal(localStorage.getItem('al-theme'), 'light');
  button.click();
  assert.equal(root.dataset.theme, 'dark');
  assert.ok(button.querySelector('.icon-moon'));
  assert.equal(localStorage.getItem('al-theme'), 'dark');
  button.click();
  assert.equal(root.dataset.theme, undefined, 'back to the system');
  assert.equal(localStorage.getItem('al-theme'), null);
  button.remove();
});

test('the cycle is System, Light, Dark and starts again', () => {
  assert.deepEqual(THEMES, ['system', 'light', 'dark']);
  assert.deepEqual(THEMES.map(nextTheme), ['light', 'dark', 'system']);
});

test('the tooltip of the theme follows the language', () => {
  const button = document.createElement('button');
  button.id = 'theme-toggle';
  document.body.appendChild(button);
  delete document.documentElement.dataset.theme;
  initTheme();
  setMessages({ 'nav.theme_tip': 'Theme: {current}. Click for {next}.', 'settings.theme_system': 'Match system', 'settings.theme_light': 'Light' }, 'en');
  document.dispatchEvent(new window.CustomEvent('al-language', { detail: { language: 'en' } }));
  assert.equal(button.title, 'Theme: Match system. Click for Light.');
  button.remove();
});
