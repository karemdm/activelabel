import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { settle } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
proto.showModal = function showModal() { this.setAttribute('open', ''); };
proto.close = function close(value) { this.returnValue = value ?? ''; this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
setMessages(JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8')), 'en');
const { PREVIEW, askExclusion, chosenPreview, excludeIds, excludeWithUndo } = await import('../../../../src/activelabel/web/static/js/cv/images/bulk_exclude.js');

const KINDS = [
  { key: 'exact_duplicate', label: 'Exact copies', n: 3, ids: ['a', 'b', 'c'] },
  { key: 'blurry', label: 'Blurry', n: 20, ids: Array.from({ length: PREVIEW }, (_, i) => `z${i}`) },
  { key: 'near_duplicate', label: 'Near', n: 0, ids: [] },
];

/** Runs `fn` with fetch answering each call with the next of `answers`, and returns the calls as `[url, body]`. */
async function withFetch(answers, fn) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push([String(url).split('/api')[1], init && init.body ? JSON.parse(init.body) : null]);
    return { ok: true, status: 200, text: async () => JSON.stringify(answers[calls.length - 1] || {}) };
  };
  try { await fn(); } finally { globalThis.fetch = real; }
  return calls;
}

test('the preview counts the kinds chosen and shows their first images', () => {
  assert.deepEqual(chosenPreview(KINDS, new Set(['exact_duplicate', 'blurry'])), { n: 23, preview: ['a', 'b', 'c', 'z0', 'z1', 'z2', 'z3', 'z4'] });
  assert.deepEqual(chosenPreview(KINDS, new Set()), { n: 0, preview: [] });
});

test('#1735: the confirmation shows the count, a box per kind with images and the first ones; a kind can be left out', async () => {
  const answer = askExclusion({ projectId: 3, title: 'Exclude?', kinds: KINDS });
  const dlg = document.querySelector('dialog');
  assert.deepEqual([...dlg.querySelectorAll('[data-kind]')].map((x) => x.dataset.kind), ['exact_duplicate', 'blurry']);   // no box for an empty kind
  assert.equal(dlg.querySelectorAll('.bulk-preview img').length, PREVIEW);
  assert.match(dlg.querySelector('.bulk-preview').textContent, /and 15 more/);
  const ok = dlg.querySelector('[data-act="confirm-exclude"]');
  assert.equal(ok.textContent, 'Exclude 23 images');
  const box = dlg.querySelector('[data-kind="blurry"]');
  box.checked = false;
  box.dispatchEvent(new window.Event('change'));
  assert.equal(ok.textContent, 'Exclude 3 images');
  assert.equal(document.activeElement.textContent, 'Cancel');   // Enter never excludes
  dlg.close('ok');
  assert.deepEqual(await answer, ['exact_duplicate']);
  assert.equal(document.querySelector('dialog'), null);
});

test('cancelling the confirmation excludes nothing', async () => {
  const answer = askExclusion({ projectId: 3, title: 'Exclude?', kinds: KINDS.slice(0, 1) });
  const dlg = document.querySelector('dialog');
  assert.equal(dlg.querySelector('[data-kind]'), null);   // one kind: no boxes
  dlg.close('cancel');
  assert.equal(await answer, null);
});

test('the toast after an exclusion undoes it: the images it excluded come back and the step reads itself again', async () => {
  let done = 0;
  const calls = await withFetch([{ changed: 2 }], async () => {
    await excludeWithUndo({ projectId: 3, send: async () => ({ changed: 2, ids: ['a', 'b'] }), done: () => { done += 1; } });
    const undo = document.querySelector('[data-act="undo-exclude"]');
    assert.ok(undo);
    undo.click();
    await settle();
  });
  assert.deepEqual(calls, [['/projects/3/images/restore', { ids: ['a', 'b'] }]]);
  assert.equal(done, 2);
  assert.equal(document.querySelector('[data-act="undo-exclude"]'), null);   // the toast goes with the undo
});

test('a double click on Undo restores once and shows one toast (#2351)', async () => {
  const calls = await withFetch([{ changed: 1 }], async () => {
    await excludeWithUndo({ projectId: 3, send: async () => ({ changed: 1, ids: ['a'] }), done: () => {} });
    const undo = document.querySelector('[data-act="undo-exclude"]');
    undo.click();
    undo.click();
    await settle();
  });
  assert.deepEqual(calls, [['/projects/3/images/restore', { ids: ['a'] }]]);
});

test('one image is excluded without asking; several ask first', async () => {
  const one = await withFetch([{ changed: 1, ids: ['a'] }], () => excludeIds({ projectId: 3, ids: ['a'], reason: 'manual', done: () => {} }));
  assert.deepEqual(one[0], ['/projects/3/images/exclude', { ids: ['a'], reason: 'manual' }]);
  const calls = await withFetch([], async () => {
    const run = excludeIds({ projectId: 3, ids: ['a', 'b'], reason: 'manual', done: () => {} });
    document.querySelector('dialog').close('cancel');
    assert.equal(await run, false);
  });
  assert.deepEqual(calls, []);
});
