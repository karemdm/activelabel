import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { annotateImages } = await import('../../../../src/activelabel/web/static/js/cv/annotations/annotate_selection.js');
setMessages({ 'al.round_started': 'Round {n} started.' }, 'en');

/** Answers the round request and records it. */
function fakeRounds(number) {
  const calls = [];
  globalThis.fetch = async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { ok: true, status: 200, text: async () => JSON.stringify({ new: true, round: { number, images: [] } }) }; };
  return calls;
}

test('#1410: a type with the annotator opens it on the queue of the new round', async () => {
  const calls = fakeRounds(5);
  const went = [];
  const ids = ['a', 'b', 'c'];
  assert.equal(await annotateImages({ projectId: 3, ids, task: 'detection', openRounds: () => went.push('rounds'), go: (path) => went.push(path) }), 5);
  assert.equal(calls[0].url, '/api/projects/3/active-learning/rounds');
  assert.deepEqual(calls[0].body, { images: ids });
  assert.deepEqual(went, ['/projects/3/annotate?round=5']);
});

test('#3425, #3973: the round opened from Curation keeps the screen for Back', async () => {
  fakeRounds(6);
  const went = [];
  await annotateImages({ projectId: 3, ids: ['a'], task: 'detection', openRounds() {}, go: (path) => went.push(path), from: 'curation', back: '?scope=c1' });
  assert.deepEqual(went, ['/projects/3/annotate?round=6&from=curation&back=scope%3Dc1']);
});

test('#1410: a type without the annotator shows Annotate > Rounds', async () => {
  fakeRounds(2);
  const went = [];
  await annotateImages({ projectId: 3, ids: ['a'], task: 'regression', openRounds: () => went.push('rounds'), go: (path) => went.push(path) });
  assert.deepEqual(went, ['rounds']);
});

test('#1410: nothing is created without images', async () => {
  const calls = fakeRounds(1);
  assert.equal(await annotateImages({ projectId: 3, ids: [], task: 'detection', openRounds() {} }), null);
  assert.equal(calls.length, 0);
});
