import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { weightsCacheCard } = await import('../../../src/activelabel/web/static/js/pages/weights_cache.js');

setMessages({
  'weights.title': 'Weights', 'weights.size': 'Takes {size}.', 'weights.clear': 'Clear', 'weights.offline': 'Offline', 'weights.keep': 'Keep',
}, 'en');

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

/** Runs `body` with a fetch that answers by "METHOD path"; returns the requests made. */
async function withApi(answers, body) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const key = `${options.method || 'GET'} ${url}`;
    calls.push(key);
    const answer = answers[key];
    if (answer instanceof Error) return { ok: false, status: 500, text: async () => JSON.stringify({ detail: answer.message, code: 'x' }) };
    return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
  };
  try { await body(calls); } finally { globalThis.fetch = real; }
}

test('the card shows the setting, the size and the offline note; clear is off for an empty cache', async () => {
  await withApi({ 'GET /api/training/weights-cache': { enabled: true, bytes: 2048, offline: true } }, async () => {
    const card = weightsCacheCard();
    await settle();
    assert.equal(card.querySelector('#weights-cache-on').checked, true);
    assert.equal(card.querySelector('[role="status"]').textContent, 'Takes 2.0 KB.');
    assert.equal(card.querySelector('#weights-cache-clear').disabled, false);
    assert.equal(card.querySelector('.hint').hidden, false);
  });
  await withApi({ 'GET /api/training/weights-cache': { enabled: false, bytes: 0, offline: false } }, async () => {
    const card = weightsCacheCard();
    await settle();
    assert.equal(card.querySelector('#weights-cache-on').checked, false);
    assert.equal(card.querySelector('#weights-cache-clear').disabled, true);
    assert.equal(card.querySelector('.hint').hidden, true);
  });
});

test('the switch asks the server and goes back when the server refuses', async () => {
  await withApi({
    'GET /api/training/weights-cache': { enabled: false, bytes: 0, offline: false },
    'PUT /api/training/weights-cache': { enabled: true, bytes: 0, offline: false },
  }, async (calls) => {
    const card = weightsCacheCard();
    await settle();
    const toggle = card.querySelector('#weights-cache-on');
    toggle.checked = true;
    toggle.dispatchEvent(new window.Event('change'));
    await settle();
    assert.equal(calls.at(-1), 'PUT /api/training/weights-cache');
    assert.equal(toggle.checked, true);
  });
  await withApi({
    'GET /api/training/weights-cache': { enabled: false, bytes: 0, offline: false },
    'PUT /api/training/weights-cache': new Error('no'),
  }, async () => {
    const card = weightsCacheCard();
    await settle();
    const toggle = card.querySelector('#weights-cache-on');
    toggle.checked = true;
    toggle.dispatchEvent(new window.Event('change'));
    await settle();
    assert.equal(toggle.checked, false);
  });
});
