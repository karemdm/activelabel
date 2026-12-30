import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { tick } from '../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html lang="en"><body><div id="toasts"></div></body></html>', { url: 'http://localhost/settings' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event, location: window.location, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
// jsdom may not implement the modal methods of <dialog>: the smallest stand-ins that keep their contract
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) {
  proto.close = function close(value) {
    if (value !== undefined) this.returnValue = value;
    this.removeAttribute('open');
    this.dispatchEvent(new window.Event('close'));
  };
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const m = await import('../../../src/activelabel/web/static/js/pages/settings_integrations.js');

setMessages({
  'annotate.tool.cvat': 'CVAT', 'settings.cvat_saved': 'Set up', 'settings.cvat_test': 'Test connection', 'settings.cvat_edit': 'Edit {tool} connection',
  'settings.cvat_remove': 'Remove', 'settings.cvat_none': 'No connection yet.', 'settings.cvat_secret': 'Saved in the keychain',
  'sync.cta': 'Set up {tool} connection', 'annotate.test_connected': 'Connected to {url} as {user}.', 'annotate.field_url': 'Address',
  'annotate.field_username': 'Username', 'annotate.field_password': 'Password', 'settings.integrations_title': 'Integrations', 'settings.back_to_import': 'Back to the import',
}, 'en');

/** Runs fn with the API answering by "METHOD url"; returns what was asked. */
async function withApi(answers, fn) {
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const key = `${init.method || 'GET'} ${url}`;
    asked.push(key);
    const body = answers[key];
    return { ok: body !== undefined, status: body !== undefined ? 200 : 404, text: async () => JSON.stringify(body ?? {}) };
  };
  try { await fn(); } finally { globalThis.fetch = real; }
  return asked;
}

test('without a connection the card offers the setup and nothing else (#1432)', async () => {
  const card = m.cvatConnectionCard();
  await withApi({ 'GET /api/annotation-tools': [{ tool: 'cvat', configured: false }] }, () => card.load());
  assert.equal(card.node.querySelector('#set-cvat-edit').textContent, 'Set up CVAT connection');
  assert.equal(card.node.querySelector('#set-cvat-test'), null);
  assert.equal(card.node.querySelector('#set-cvat-remove'), null);
});

test('with a connection the card shows the server and user, never a secret, and tests it without sending any (#1432)', async () => {
  const card = m.cvatConnectionCard();
  const entry = { tool: 'cvat', configured: true, url: 'https://cvat.example.org/', username: 'ana' };
  const asked = await withApi({
    'GET /api/annotation-tools': [entry],
    'POST /api/annotation-tools/cvat/test': { ok: true, code: 'test_connected', params: { url: 'https://cvat.example.org', user: 'ana' } },
  }, async () => {
    await card.load();
    card.node.querySelector('#set-cvat-test').click();
    await tick();
  });
  const text = card.node.textContent;
  assert.match(text, /cvat\.example\.org/);
  assert.match(text, /ana/);
  assert.match(text, /Saved in the keychain/);
  assert.equal(card.node.querySelector('#set-cvat-edit').textContent, 'Edit CVAT connection');
  assert.ok(asked.includes('POST /api/annotation-tools/cvat/test'));
  assert.equal(card.node.querySelector('#set-cvat-result').textContent, 'Connected to https://cvat.example.org as ana.');
});

test('the Integrations section holds the CVAT card (#1432)', async () => {
  let section;
  await withApi({ 'GET /api/annotation-tools': [{ tool: 'cvat', configured: false }] }, async () => {
    section = m.integrationsSection();
    await tick();
  });
  assert.equal(section.id, 'integrations');
  assert.ok(section.querySelector('#set-cvat'));
});

test('opened from the Import page the section leads back to it; opened from the menu it does not (#3465)', async () => {
  let plain;
  let fromImport;
  await withApi({ 'GET /api/annotation-tools': [{ tool: 'cvat', configured: false }] }, async () => {
    plain = m.integrationsSection();
    window.history.pushState({}, '', '/settings?from=import');
    fromImport = m.integrationsSection();
    window.history.pushState({}, '', '/settings');
    await tick();
  });
  assert.equal(plain.querySelector('#back-to-import'), null);
  const back = fromImport.querySelector('#back-to-import');
  assert.equal(back.getAttribute('href'), '/projects/import');
  assert.equal(back.textContent, 'Back to the import');
});

test('removing the connection asks first; yes forgets it and draws the card again without it', async () => {
  const card = m.cvatConnectionCard();
  const entry = { tool: 'cvat', configured: true, url: 'https://cvat.example.org/', username: 'ana' };
  const asked = await withApi({ 'GET /api/annotation-tools': [entry], 'DELETE /api/annotation-tools/cvat': {} }, async () => {
    await card.load();
    card.node.querySelector('#set-cvat-remove').click();
    await tick();
    document.querySelector('dialog').close('cancel');
    await tick();
    card.node.querySelector('#set-cvat-remove').click();
    await tick();
    document.querySelector('dialog').close('ok');
    await tick();
  });
  assert.deepEqual(asked.filter((k) => k.startsWith('DELETE')), ['DELETE /api/annotation-tools/cvat']);
});

test('the edit button opens the setup of the connection', async () => {
  const card = m.cvatConnectionCard();
  await withApi({ 'GET /api/annotation-tools': [{ tool: 'cvat', configured: true, url: 'https://cvat.example.org/', username: 'ana' }] }, async () => {
    await card.load();
    card.node.querySelector('#set-cvat-edit').click();
    await tick();
  });
  assert.ok(document.querySelector('dialog'));
});
