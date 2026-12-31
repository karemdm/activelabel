import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle } from '../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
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
const { weightsCacheCard } = await import('../../../src/activelabel/web/static/js/pages/weights_cache.js');

setMessages({
  'weights.title': 'Weights', 'weights.size': 'Takes {size}.', 'weights.size_unknown': 'Size unknown.', 'weights.clear': 'Clear', 'weights.offline': 'Offline', 'weights.keep': 'Keep',
}, 'en');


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
    assert.equal(card.querySelector('[role="status"]').textContent, 'Takes 2.0 kB.');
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

test('a cache whose size cannot be read says so instead of a disabled button with no reason (#3956)', async () => {
  await withApi({ 'GET /api/training/weights-cache': { enabled: true, offline: false } }, async () => {
    const card = weightsCacheCard();
    await settle();
    assert.equal(card.querySelector('[role="status"]').textContent, 'Size unknown.');
    assert.equal(card.querySelector('#weights-cache-clear').disabled, true);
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

test('clearing the cache asks first and does nothing when the answer is no', async () => {
  await withApi({ 'GET /api/training/weights-cache': { enabled: true, bytes: 2048, offline: false } }, async (calls) => {
    const card = weightsCacheCard();
    await settle();
    card.querySelector('#weights-cache-clear').click();
    await settle();
    document.querySelector('dialog').close('cancel');
    await settle();
    assert.deepEqual(calls, ['GET /api/training/weights-cache']);
  });
});

test('clearing the cache deletes it after the confirmation and says how much was freed, or the error', async () => {
  await withApi({
    'GET /api/training/weights-cache': { enabled: true, bytes: 2048, offline: false },
    'DELETE /api/training/weights-cache': { enabled: true, bytes: 0, offline: false, freed: 2048 },
  }, async (calls) => {
    const card = weightsCacheCard();
    await settle();
    card.querySelector('#weights-cache-clear').click();
    await settle();
    document.querySelector('dialog').close('ok');
    await settle();
    assert.equal(calls.at(-1), 'DELETE /api/training/weights-cache');
    assert.equal(card.querySelector('#weights-cache-clear').disabled, true);
  });
  await withApi({
    'GET /api/training/weights-cache': { enabled: true, bytes: 2048, offline: false },
    'DELETE /api/training/weights-cache': new Error('busy'),
  }, async (calls) => {
    const card = weightsCacheCard();
    await settle();
    card.querySelector('#weights-cache-clear').click();
    await settle();
    document.querySelector('dialog').close('ok');
    await settle();
    assert.equal(calls.at(-1), 'DELETE /api/training/weights-cache');
    assert.equal(card.querySelector('#weights-cache-clear').disabled, false);
  });
});

test('the card names the models whose weights it holds, with the id beside, and turns Clear off while a job uses them (#4059)', async () => {
  setMessages({ 'weights.busy': '{job} in {project} uses the weights.', 'job.kind.similarity': 'Map' }, 'en');
  const state = { enabled: true, bytes: 2048, offline: false, path: 'C:/ws/training/weights-cache', busy: { job: 'similarity', project: 'Det' },
    models: [{ id: 'mobilenet_v3_small', name: 'MobileNetV3 Small' }, { id: 'odd', name: 'odd' }] };
  await withApi({ 'GET /api/training/weights-cache': state }, async () => {
    const card = weightsCacheCard();
    await settle();
    const rows = [...card.querySelectorAll('[data-model]')];
    assert.deepEqual(rows.map((r) => r.textContent), ['MobileNetV3 Smallmobilenet_v3_small', 'odd'], 'the id beside the name, once when they are the same');
    assert.equal(card.querySelector('#weights-cache-clear').disabled, true);
    assert.equal(card.querySelector('[data-weights="busy"]').textContent, 'Map in Det uses the weights.');
    assert.equal(card.querySelector('[data-storage-path]').title, 'C:/ws/training/weights-cache');
  });
});
