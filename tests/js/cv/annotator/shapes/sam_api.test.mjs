import test from 'node:test';
import assert from 'node:assert/strict';

const { samApi, savedModel, MODEL_KEY, SAM_MODEL } = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/sam_api.js');

/** A stand-in for the browser's storage. */
function memory() {
  const kept = new Map();
  return /** @type {any} */ ({ getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, String(v)), removeItem: (k) => kept.delete(k) });
}

test('#1666: the requests of click-to-segment go to the project with the model', async () => {
  const calls = [];
  const api = samApi(7, async (method, path, o) => { calls.push([method, path, o?.json]); return {}; }, memory());
  await api.prepare(['a', 'b']);
  await api.prepare(['a'], true);
  await api.decode('a', { points: [[0.5, 0.5, 1]], box: null });
  await api.outline({ size: [1, 1], counts: [0, 1] }, 0.01);
  await api.warm();
  await api.warm(20);
  await api.close();
  assert.deepEqual(calls, [
    ['POST', '/projects/7/sam/prepare', { images: ['a', 'b'], model: SAM_MODEL, consent: false }],
    ['POST', '/projects/7/sam/prepare', { images: ['a'], model: SAM_MODEL, consent: true }],
    ['POST', '/projects/7/sam/decode', { image: 'a', model: SAM_MODEL, points: [[0.5, 0.5, 1]], box: null }],
    ['POST', '/projects/7/sam/outline', { mask: { size: [1, 1], counts: [0, 1] }, simplify: 0.01 }],
    ['POST', '/projects/7/sam/warm', { model: SAM_MODEL, wait: 0 }],
    ['POST', '/projects/7/sam/warm', { model: SAM_MODEL, wait: 20 }],
    ['POST', '/sam/close', undefined],
  ]);
});

test('#4089: the network chosen is used by every request and kept for the next screen', async () => {
  const store = memory();
  const calls = [];
  const call = async (method, path, o) => { calls.push([method, path, o?.json]); return {}; };
  const api = samApi(3, call, store);
  assert.equal(api.model(), SAM_MODEL);
  await api.models();
  api.setModel('mobilesam');
  await api.prepare(['a']);
  await api.decode('a', { points: [[0.1, 0.2, 1]], box: null });
  await api.warm();
  assert.deepEqual(calls, [
    ['GET', '/projects/3/sam', undefined],
    ['POST', '/projects/3/sam/prepare', { images: ['a'], model: 'mobilesam', consent: false }],
    ['POST', '/projects/3/sam/decode', { image: 'a', model: 'mobilesam', points: [[0.1, 0.2, 1]], box: null }],
    ['POST', '/projects/3/sam/warm', { model: 'mobilesam', wait: 0 }],
  ]);
  assert.equal(store.getItem(MODEL_KEY), 'mobilesam');
  assert.equal(samApi(4, call, store).model(), 'mobilesam');
});

test('#4089: a network kept that is not offered gives the default', () => {
  const store = memory();
  store.setItem(MODEL_KEY, 'sam-huge');
  assert.equal(savedModel(store), SAM_MODEL);
});
