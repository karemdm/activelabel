import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { loadMessages, readBootData } = await import('../../../src/activelabel/web/static/js/shell/boot_data.js');

/** A page whose JSON block holds `text`. */
const page = (text) => new JSDOM(`<!doctype html><body><script type="application/json" id="al-boot">${text}</script></body>`).window.document;

/** What each request said it accepts. */
const accepts = [];

/** Replaces `fetch` with an answer; returns the addresses asked for. */
function answerWith(response) {
  const asked = [];
  accepts.length = 0;
  globalThis.fetch = async (address, init) => { asked.push(address); accepts.push(init?.headers?.Accept); return response; };
  return asked;
}

test('the page settings come from the JSON block and the texts from the address it names', async () => {
  window.I18N = {};
  readBootData(page('{"messages_url": "/api/i18n/en/abc", "vl": {"lang": "en", "locale": "en", "projectId": 3}}'));
  assert.deepEqual(window.AL, { lang: 'en', locale: 'en', projectId: 3 });
  const asked = answerWith({ ok: true, json: async () => ({ 'app.name': 'ActiveLabel' }) });
  await loadMessages();
  assert.deepEqual(asked, ['/api/i18n/en/abc']);
  assert.deepEqual(accepts, ['application/json'], 'asking for JSON is what makes the server compress the texts');
  assert.deepEqual(window.I18N, { 'app.name': 'ActiveLabel' });
});

test('a damaged block still starts the page, with no texts and no request', async () => {
  window.I18N = {};
  readBootData(page('{not json'));
  const asked = answerWith({ ok: true, json: async () => ({ a: 'b' }) });
  await loadMessages();
  assert.deepEqual(asked, []);
  assert.deepEqual(window.I18N, {});
  assert.deepEqual(window.AL, {});
});

test('texts that cannot be fetched leave the page with the keys', async () => {
  readBootData(page('{"messages_url": "/api/i18n/en/abc", "vl": {}}'));
  answerWith({ ok: false, status: 500 });
  window.I18N = { old: 'x' };
  await loadMessages();
  assert.deepEqual(window.I18N, {});
});

test('a page without the block keeps the values it has', async () => {
  readBootData(page('{}'));  // no address left over from an earlier page
  window.I18N = { a: 'b' };
  window.AL = { locale: 'pt-BR' };
  readBootData(new JSDOM('<!doctype html><body></body>').window.document);
  await loadMessages();
  assert.deepEqual(window.I18N, { a: 'b' });
  assert.deepEqual(window.AL, { locale: 'pt-BR' });
});
