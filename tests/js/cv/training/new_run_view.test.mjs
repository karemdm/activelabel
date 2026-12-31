import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { settle } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/projects/5#training' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { followNewAddress, leaveNewRun, showNewRun } = await import('../../../../src/activelabel/web/static/js/cv/training/new_run_view.js');
setMessages(JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8')), 'en');

const EPOCHS = { name: 'epochs', kind: 'int', default: 10, min: 1, max: 500, help: 'Epochs' };
const model = (id, arch, variant) => ({ id, family: 'timm', arch, variant, label: id, task_kind: 'detection', supports_pretrained: true, metrics: ['map'], default_metric: 'map', params: [EPOCHS], packages: [] });
const catalog = { models: [model('r18', 'ResNet', '18'), model('r50', 'ResNet', '50')], common: [], metrics: {} };
const ANSWERS = {
  '/api/training/augmentations': { kinds: {} },
  '/api/projects/5/datasets': { versions: [{ version: 1, created: '2026-01-01T00:00:00', options: {} }] },
  '/api/training/environment': { devices: ['auto', 'cpu'] },
  '/api/training/licences': { licences: [] },
};

/** The step's side of the new run: its panel with a list, and what it gives the new run. */
function host() {
  const node = document.createElement('div');
  node.append(Object.assign(document.createElement('p'), { className: 'list' }));
  document.body.append(node);
  return { node, newRunEnv: { ensureCatalog: async () => catalog, ctx: { project: { id: 5, task: 'detection', classes: ['a'] } }, catalog, projectId: 5, load: async () => {} } };
}

/** Runs `fn` with the API answering from ANSWERS by path. */
async function withApi(fn) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const body = ANSWERS[url.split('?')[0]];
    return { ok: body !== undefined, status: body !== undefined ? 200 : 404, text: async () => JSON.stringify(body ?? {}) };
  };
  try { await fn(); await settle(); } finally { globalThis.fetch = real; }
}

test('#4098: New run adds its address to the history and shows the view in place of the list; Cancel goes back', async () => {
  window.history.replaceState(null, '', '#training');
  const h = host();
  const before = window.history.length;
  await withApi(() => showNewRun(h, null));
  assert.equal(window.history.length, before + 1, 'one history entry: Back closes it');
  assert.ok(window.location.hash.startsWith('#training/new?family=timm&network=ResNet'), window.location.hash);
  assert.ok(h.node.classList.contains('tr-new-open'), 'the list hides');
  assert.ok(h.node.querySelector('.tr-new-view'));
  const real = window.history.back;
  let back = 0;
  window.history.back = () => { back += 1; };
  try { h.node.querySelector('[data-leave="cancel"]').click(); } finally { window.history.back = real; }
  assert.equal(back, 1, 'the address the page added is taken out with Back');
  assert.equal(h.node.querySelector('.tr-new-view'), null);
  assert.equal(h.node.classList.contains('tr-new-open'), false);
  h.node.remove();
});

test('#4098: the address opens the new run at the choice it keeps (F5), and an address without it closes the view (Back)', async () => {
  window.history.replaceState(null, '', '#training/new?family=timm&network=ResNet&size=50');
  const h = host();
  await withApi(async () => { followNewAddress(h); });
  assert.ok(h.node.querySelector('.tr-new-view'), 'opened by the address');
  assert.equal(h.newRun.st.model, 'r50', 'the network and the size of the address');
  window.history.replaceState(null, '', '#training');
  followNewAddress(h);
  assert.equal(h.node.querySelector('.tr-new-view'), null, 'Back to the list closes it');
  h.node.remove();
});

test('#4098: closing a new run the address opened puts the list\'s address in place, with nothing to go back to', async () => {
  window.history.replaceState(null, '', '#training/new');
  const h = host();
  await withApi(async () => { followNewAddress(h); });
  const before = window.history.length;
  leaveNewRun(h);
  assert.equal(window.location.hash, '#training');
  assert.equal(window.history.length, before);
  h.node.remove();
});
