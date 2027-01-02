import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const { ID_LIST_MAX, deleteImpact, inParts, readImages, sendInParts } = await import('../../../../src/activelabel/web/static/js/cv/images/id_lists.js');

/** Runs `fn` with fetch answering each call with the next of `answers`, and returns the calls. */
async function withFetch(answers, fn) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: (init && init.method) || 'GET', body: init && init.body ? JSON.parse(init.body) : null });
    return { ok: true, status: 200, text: async () => JSON.stringify(answers[calls.length - 1] || {}) };
  };
  try { await fn(); } finally { globalThis.fetch = real; }
  return calls;
}

test('#4533: the limit of a list is the same as the server one', () => {
  const py = readFileSync(new URL('../../../../src/activelabel/web/core/api_common.py', import.meta.url), 'utf8');
  assert.equal(Number(py.match(/^ID_LIST_MAX = ([\d_]+)/m)[1].replaceAll('_', '')), ID_LIST_MAX);
});

test('#4533: a list is cut in parts in order, and an empty list is one empty part', () => {
  assert.deepEqual(inParts(['a', 'b', 'c', 'd', 'e'], 2), [['a', 'b'], ['c', 'd'], ['e']]);
  assert.deepEqual(inParts([], 2), [[]]);
  assert.deepEqual(inParts(['a', 'b']), [['a', 'b']]);
});

test('#4533: without ids the list is a GET; with ids they go in the body of a POST and never in the address', async () => {
  const calls = await withFetch([{ total: 0 }, { total: 0 }, { total: 0 }], async () => {
    await readImages(4, new URLSearchParams({ page: '2', size: '50' }), null);
    await readImages(4, new URLSearchParams({ page: '1', ids: 'x,y' }), ['x', 'y']);
    await readImages(4, new URLSearchParams({ page: '1' }), []);
  });
  assert.equal(calls[0].method, 'GET');
  assert.ok(calls[0].url.endsWith('/api/projects/4/images?page=2&size=50'));
  assert.equal(calls[1].method, 'POST');
  assert.ok(calls[1].url.endsWith('/api/projects/4/images/list?page=1'));
  assert.deepEqual(calls[1].body, { ids: ['x', 'y'] });
  assert.deepEqual(calls[2].body, { ids: [] });   // #4530: an empty list keeps no image
});

test('#4533: a change sent in parts adds up what each part changed', async () => {
  const sent = [];
  const done = await sendInParts(Array.from({ length: ID_LIST_MAX + 3 }, (_, i) => `i${i}`), async (part) => {
    sent.push(part.length);
    return { changed: part.length, ids: part.slice(0, 1) };
  });
  assert.deepEqual(sent, [ID_LIST_MAX, 3]);
  assert.equal(done.changed, ID_LIST_MAX + 3);
  assert.deepEqual(done.ids, ['i0', `i${ID_LIST_MAX}`]);
});

test('#4533: the impact of a delete asked in parts names each version, run and model once and adds the images', async () => {
  const ids = Array.from({ length: ID_LIST_MAX + 1 }, (_, i) => `i${i}`);
  let got;
  const calls = await withFetch([
    { versions: [3, 1], images: 5, runs: [7], models: [2] },
    { versions: [1, 4], images: 2, runs: [7, 8], models: [] },
  ], async () => { got = await deleteImpact(9, ids); });
  assert.deepEqual(calls.map((c) => c.body.ids.length), [ID_LIST_MAX, 1]);
  assert.ok(calls.every((c) => c.method === 'POST' && c.url.endsWith('/api/projects/9/images/delete-impact')));
  assert.deepEqual(got, { versions: [1, 3, 4], images: 7, runs: [7, 8], models: [2] });
});
