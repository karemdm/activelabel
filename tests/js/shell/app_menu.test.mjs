import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html lang="pt"><body><div id="app-menu"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage, location: window.location, CustomEvent: window.CustomEvent,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { LANGUAGE_EVENT } = await import('../../../src/activelabel/web/static/js/shell/language.js');
const { setTheme } = await import('../../../src/activelabel/web/static/js/shell/theme.js');
const { initAppMenu, syncMenu } = await import('../../../src/activelabel/web/static/js/shell/app_menu.js');

const PT = {
  'nav.app_menu': 'Mais opções', 'nav.theme': 'Tema', 'nav.language': 'Idioma', 'nav.lang_pt': 'Português', 'nav.lang_en': 'English',
  'settings.theme_system': 'Seguir o sistema', 'settings.theme_light': 'Claro', 'settings.theme_dark': 'Escuro', 'nav.theme_tip': '{current} {next}',
};
setMessages(PT, 'pt');
const checked = (panel) => [...panel.querySelectorAll('[aria-checked="true"] .menu-label')].map((n) => n.textContent);

test('the menu button is named and opens the theme and the language as choices, the ones in use checked', () => {
  delete document.documentElement.dataset.theme;
  const menu = initAppMenu();
  const button = document.getElementById('app-menu-button');
  const panel = document.getElementById('app-menu-panel');
  assert.equal(button.getAttribute('aria-label'), 'Mais opções');
  assert.equal(button.getAttribute('aria-haspopup'), 'menu');
  assert.ok(panel.hidden);
  button.click();
  assert.ok(menu.isOpen());
  assert.deepEqual([...panel.querySelectorAll('.menu-head')].map((n) => n.textContent), ['Tema', 'Idioma']);
  assert.deepEqual([...panel.querySelectorAll('[role="menuitemradio"] .menu-label')].map((n) => n.textContent),
    ['Seguir o sistema', 'Claro', 'Escuro', 'Português', 'English']);
  assert.equal(panel.querySelector('[data-lang-choice="en"]').getAttribute('lang'), 'en', 'each language is named in itself');
  assert.deepEqual(checked(panel), ['Seguir o sistema', 'Português']);
  assert.equal(document.activeElement, panel.querySelector('[data-theme-choice="system"]'));
});

test('a theme chosen applies, closes the menu and gives the focus back to its button', () => {
  const button = document.getElementById('app-menu-button');
  const panel = document.getElementById('app-menu-panel');
  panel.querySelector('[data-theme-choice="dark"]').click();
  assert.equal(document.documentElement.dataset.theme, 'dark');
  assert.ok(panel.hidden);
  assert.equal(document.activeElement, button);
  setTheme('light');   // the theme changed elsewhere (the settings page): the checks follow
  assert.deepEqual(checked(panel), ['Claro', 'Português']);
  panel.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));   // a click beside the choices: nothing happens
  setTheme('system');
});

test('a language chosen switches the page to it; the button is named in the new language', async () => {
  const panel = document.getElementById('app-menu-panel');
  document.getElementById('app-menu-button').click();
  panel.querySelector('[data-lang-choice="pt"]').click();   // the language in use: nothing to load
  assert.ok(panel.hidden);
  setMessages({ ...PT, 'nav.app_menu': 'More options' }, 'en');
  document.dispatchEvent(new CustomEvent(LANGUAGE_EVENT, { detail: { language: 'en' } }));
  assert.equal(document.getElementById('app-menu-button').getAttribute('title'), 'More options');
  document.documentElement.lang = 'en';
  syncMenu(panel);
  assert.deepEqual(checked(panel), ['Seguir o sistema', 'English']);
});

test('a page without the menu: nothing to connect', () => {
  document.getElementById('app-menu').remove();
  assert.equal(initAppMenu(), null);
});
