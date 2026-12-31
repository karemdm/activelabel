import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle } from '../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html lang="en"><body><div id="toasts"></div></body></html>', { url: 'http://127.0.0.1:8456/settings' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event, CustomEvent: window.CustomEvent, location: window.location, navigator: window.navigator })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const g = await import('../../../src/activelabel/web/static/js/pages/app_general.js');

setMessages({
  'settings.processes': 'Processes', 'settings.job_limit': 'Stop a process after (minutes)', 'settings.job_limit_help': '0 means no limit.',
  'settings.developers': 'For developers', 'settings.api_address': 'API address, for scripts and other programs',
}, 'en');

/** Calls fn with the API answering by method and path; returns the "METHOD url body" asked. */
async function withApi(answers, fn) {
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const key = `${init.method || 'GET'} ${url}`;
    asked.push(init.body ? `${key} ${init.body}` : key);
    const body = answers[key];
    if (body && body.status) return { ok: false, status: body.status, text: async () => JSON.stringify(body.body) };
    return { ok: body !== undefined, status: body !== undefined ? 200 : 404, text: async () => JSON.stringify(body ?? {}) };
  };
  try { await fn(); } finally { globalThis.fetch = real; }
  return asked;
}

test('the card of the time limit shows the kept minutes and saves a new value (#4057)', async () => {
  let card;
  const asked = await withApi({ 'GET /api/settings/job-limit': { minutes: 30, max: 10080 }, 'PUT /api/settings/job-limit': { minutes: 45, max: 10080 } }, async () => {
    card = g.jobLimitCard();
    await settle();
    const input = card.querySelector('#job-limit');
    assert.equal(input.value, '30');
    assert.equal(card.querySelector('label').getAttribute('for'), 'job-limit');
    input.value = '45';
    input.dispatchEvent(new window.Event('change'));
    await settle();
    assert.equal(input.value, '45');
  });
  assert.deepEqual(asked, ['GET /api/settings/job-limit', 'PUT /api/settings/job-limit {"minutes":45}']);
});

test('a limit out of range is not sent, and a refused one goes back to the kept value', async () => {
  const input = /** @type {HTMLInputElement} */ (document.createElement('input'));
  input.dataset.saved = '10';
  let asked = await withApi({}, async () => { input.value = String(g.MAX_MINUTES + 1); await g.saveLimit(input); });
  assert.deepEqual(asked, [], 'past one week nothing is sent');
  asked = await withApi({}, async () => { input.value = '2.5'; await g.saveLimit(input); });
  assert.deepEqual(asked, []);
  await withApi({ 'PUT /api/settings/job-limit': { status: 500, body: { detail: 'no' } } }, async () => { input.value = '20'; await g.saveLimit(input); });
  assert.equal(input.value, '10');
});

test('the card for developers gives the address of the API and links its openapi.json', () => {
  const card = g.developersCard('http://127.0.0.1:8456');
  assert.equal(card.querySelector('[data-api-address]').textContent, 'http://127.0.0.1:8456/api');
  const link = card.querySelector('a');
  assert.equal(link.getAttribute('href'), 'http://127.0.0.1:8456/openapi.json');
  assert.equal(link.getAttribute('rel'), 'noopener');
  assert.equal(g.developersCard().querySelector('[data-api-address]').textContent, 'http://127.0.0.1:8456/api', 'the page address by default');
});
