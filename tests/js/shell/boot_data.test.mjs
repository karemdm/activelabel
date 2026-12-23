import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { readBootData } = await import('../../../src/activelabel/web/static/js/shell/boot_data.js');

/** A page whose JSON block holds `text`. */
const page = (text) => new JSDOM(`<!doctype html><body><script type="application/json" id="al-boot">${text}</script></body>`).window.document;

test('the texts and the page settings come from the JSON block of the page', () => {
  readBootData(page('{"messages": {"app.name": "ActiveLabel"}, "vl": {"lang": "en", "locale": "en", "projectId": 3}}'));
  assert.deepEqual(window.I18N, { 'app.name': 'ActiveLabel' });
  assert.deepEqual(window.AL, { lang: 'en', locale: 'en', projectId: 3 });
});

test('a damaged block still starts the page, with no texts', () => {
  readBootData(page('{not json'));
  assert.deepEqual(window.I18N, {});
  assert.deepEqual(window.AL, {});
});

test('a page without the block keeps the values it has', () => {
  window.I18N = { a: 'b' };
  window.AL = { locale: 'pt-BR' };
  readBootData(new JSDOM('<!doctype html><body></body>').window.document);
  assert.deepEqual(window.I18N, { a: 'b' });
  assert.deepEqual(window.AL, { locale: 'pt-BR' });
});
