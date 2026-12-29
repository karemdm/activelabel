import test from 'node:test';
import assert from 'node:assert/strict';

const { samApi, SAM_MODEL } = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/sam_api.js');

test('#1666: the requests of click-to-segment go to the project with the model', async () => {
  const calls = [];
  const api = samApi(7, async (method, path, o) => { calls.push([method, path, o?.json]); return {}; });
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
