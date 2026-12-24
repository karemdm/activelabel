import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle } from '../helpers/wait.mjs';

const dom = new JSDOM('<!doctype html><html lang="en"><head><title>Images · App</title></head><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window: dom.window, document: dom.window.document, Node: dom.window.Node, localStorage: dom.window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { switchLanguage, onLanguage, languageSwitch, initLanguage, LANGUAGE_EVENT } = await import('../../../src/activelabel/web/static/js/shell/language.js');
const i18n = await import('../../../src/activelabel/web/static/js/shell/i18n.js');

const EN = { save: 'Save', images: 'Images', selected_one: '{n} selected', selected_other: '{n} selected', size: 'Size {a} of {b}', same: 'OK', search: 'Search' };
const PT = { save: 'Salvar', images: 'Imagens', selected_one: '{n} selecionada', selected_other: '{n} selecionadas', size: 'Tamanho {a} de {b}', same: 'OK', search: 'Buscar' };

test('the switch changes the screen in place: same nodes, filter and selection kept, no reload', async () => {
  i18n.setMessages(EN, 'en');
  document.body.innerHTML = `<div class="lang-switch"><a data-lang="en" aria-current="true" href="?lang=en">EN</a><a data-lang="pt" href="?lang=pt">PT</a></div>
    <input id="filter" value="cat"><button id="chip" aria-pressed="true">Images</button><a id="csv" href="/x.csv?lang=en&a=1">csv</a>`;
  const input = document.getElementById('filter');
  const chip = document.getElementById('chip');
  input.focus();
  let asked = '';
  window.fetch = async (url) => (asked = url, { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => PT, text: async () => JSON.stringify(PT) });
  globalThis.fetch = window.fetch;
  globalThis.location = window.location;
  globalThis.history = window.history;
  globalThis.CustomEvent = window.CustomEvent;
  let heard = '';
  document.addEventListener(LANGUAGE_EVENT, (e) => { heard = e.detail.language; });
  await switchLanguage('pt');
  assert.equal(document.getElementById('filter'), input);
  assert.equal(input.value, 'cat');
  assert.equal(document.activeElement, input);
  assert.equal(chip.textContent, 'Imagens');
  assert.equal(chip.getAttribute('aria-pressed'), 'true');
  assert.equal(document.documentElement.lang, 'pt');
  assert.equal(i18n.t('save'), 'Salvar');
  assert.equal(document.getElementById('csv').getAttribute('href'), '/x.csv?lang=pt&a=1');
  assert.equal(document.querySelector('[data-lang="pt"]').getAttribute('aria-current'), 'true');
  assert.equal(document.querySelector('[data-lang="en"]').hasAttribute('aria-current'), false);
  assert.equal(asked, '/api/i18n/pt');
  assert.equal(heard, 'pt');
  assert.equal(Object.keys(i18n.I18N).length, 7);
});

test('onLanguage draws a screen again on each switch and lets go of it once the screen has left the page', async () => {
  i18n.setMessages(EN, 'en');
  document.documentElement.lang = 'en';
  document.body.innerHTML = '<section id="screen"></section>';
  const screen = document.getElementById('screen');
  const heard = [];
  onLanguage(screen, (language) => heard.push(language));
  window.fetch = async () => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => PT, text: async () => JSON.stringify(PT) });
  globalThis.fetch = window.fetch;
  await switchLanguage('pt');
  await switchLanguage('en');
  assert.deepEqual(heard, ['pt', 'en']);
  screen.remove();
  await switchLanguage('pt');
  assert.deepEqual(heard, ['pt', 'en']);
});

test('#2016: the switch of the annotator changes the language in place', async () => {
  i18n.setMessages(EN, 'en');
  document.documentElement.lang = 'en';
  document.body.innerHTML = '';
  const box = languageSwitch();
  document.body.append(box);
  assert.deepEqual([...box.querySelectorAll('a')].map((a) => a.dataset.lang), ['en', 'pt']);
  assert.equal(box.querySelector('[data-lang="en"]').getAttribute('aria-current'), 'true');
  window.fetch = async () => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => PT, text: async () => JSON.stringify(PT) });
  globalThis.fetch = window.fetch;
  box.querySelector('[data-lang="pt"]').click();
  await settle();
  assert.equal(document.documentElement.lang, 'pt');
  assert.equal(box.querySelector('[data-lang="pt"]').getAttribute('aria-current'), 'true');
});

test('#2201: a title the screen writes is written again from its parts, so a name equal to an interface text stays', async () => {
  const { setPageTitle } = await import('../../../src/activelabel/web/static/js/shell/language.js');
  i18n.setMessages(EN, 'en');
  document.documentElement.lang = 'en';
  document.body.innerHTML = '';
  setPageTitle(() => `${i18n.t('images')} · Save`);
  assert.equal(document.title, 'Images · Save');
  window.fetch = async () => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => PT, text: async () => JSON.stringify(PT) });
  globalThis.fetch = window.fetch;
  await switchLanguage('pt');
  assert.equal(document.title, 'Imagens · Save', 'the project named "Save" is not "Salvar"');
});

test('a ?lang= in the address is dropped when the page starts, so it does not follow into every tab and step', () => {
  window.history.replaceState(null, '', '/projects/2?lang=en&problem=any#curation/problems');
  globalThis.location = window.location;
  globalThis.history = window.history;
  document.body.innerHTML = '<div class="lang-switch"><a data-lang="en" href="?lang=en">EN</a><a data-lang="pt" href="?lang=pt">PT</a></div>';
  initLanguage();
  assert.equal(window.location.pathname + window.location.search + window.location.hash, '/projects/2?problem=any#curation/problems');
  initLanguage();   // nothing to drop the second time
  assert.equal(window.location.search, '?problem=any');
  window.history.replaceState(null, '', '/');
});
