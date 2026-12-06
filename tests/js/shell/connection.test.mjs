import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const query = window.document.querySelectorAll.bind(window.document);
window.document.querySelectorAll = (selector) => {   // jsdom may not parse `dialog:modal`
  try { return query(selector); } catch (err) { return []; }
};
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { api } = await import('../../../src/activelabel/web/static/js/shell/api.js');
const { initConnection } = await import('../../../src/activelabel/web/static/js/shell/connection.js');
const { isConnected } = await import('../../../src/activelabel/web/static/js/shell/online.js');

setMessages({ 'conn.lost': 'No connection', 'conn.retry': 'Try now', 'conn.back': 'Back', 'common.network_error': 'Unreachable', 'common.close': 'Close' }, 'en');
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

test('#868: one warning while the server is away, its button asks again, and a short message when it is back', async () => {
  const banner = initConnection();
  assert.equal(banner.hidden, true);
  assert.equal(banner.getAttribute('role'), 'status');
  const real = globalThis.fetch;
  let up = false;
  let asked = 0;
  globalThis.fetch = async () => {
    asked += 1;
    if (!up) throw new TypeError('Failed to fetch');
    return { ok: true, status: 200, text: async () => '{"items": []}' };
  };
  try {
    await assert.rejects(api('GET', '/x'), (err) => err.offline === true);
    assert.equal(isConnected(), false);
    assert.equal(banner.hidden, false);
    assert.equal(banner.querySelector('.conn-text').textContent, 'No connection');
    up = true;
    const before = asked;
    banner.querySelector('button').click();
    await settle();
    assert.ok(asked > before);
    assert.equal(isConnected(), true);
    assert.equal(banner.hidden, true);
    assert.equal(document.querySelector('#toasts .toast-text').textContent, 'Back');
  } finally {
    globalThis.fetch = real;
  }
});
