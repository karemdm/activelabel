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

const { exclude, remove, restore, suggestionKinds } = await import('../../../../src/activelabel/web/static/js/cv/curation/curation_actions.js');

/** Runs `fn` with fetch answering `answer`, and returns the calls it made as `[url, body]`. */
async function withFetch(answer, fn) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push([String(url), init && init.body ? JSON.parse(init.body) : null]);
    return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
  };
  try { await fn(); } finally { globalThis.fetch = real; }
  return calls;
}

test('exclude asks first, then sends the selected images with the problem as the reason and reads the step again', async () => {
  let after = 0;
  const state = { projectId: 4, issue: 'blur', grid: { selected: new Set(['a', 'b']) }, after: async () => { after += 1; }, panel: { showExcluded() {} } };
  const calls = await withFetch({ changed: 2, ids: ['a', 'b'] }, async () => {
    const run = exclude(state);
    const dlg = document.querySelector('dialog');
    assert.match(dlg.textContent, /Exclude 2 images/);
    dlg.close('ok');
    await run;
  });
  assert.deepEqual(calls.map((c) => c[0].split('/api')[1]), ['/projects/4/images/exclude']);
  assert.deepEqual(calls[0][1], { ids: ['a', 'b'], reason: 'blur' });
  assert.equal(after, 1);
});

test('restore sends the selected images of the Excluded tab', async () => {
  let after = 0;
  const state = { projectId: 4, issue: '', grid: { selected: new Set(['c']) }, after: async () => { after += 1; } };
  const calls = await withFetch({ changed: 1 }, () => restore(state));
  assert.deepEqual(calls[0][1], { ids: ['c'] });
  assert.equal(after, 1);
});

test('#1735: the suggestions come by kind, each with its name and its images', () => {
  const kinds = suggestionKinds({ kinds: { exact_duplicate: ['a'], blurry: ['b'] } });
  assert.deepEqual(kinds.map((k) => [k.key, k.n, k.ids]), [['exact_duplicate', 1, ['a']], ['blurry', 1, ['b']]]);
  assert.equal(kinds[0].label, 'Visually identical copies');   // the same perceptual hash, not the same bytes (#1937)
  assert.deepEqual(suggestionKinds(null), []);
});

test('deleting many images goes in parts and the button counts them', async () => {
  const ids = Array.from({ length: 450 }, (_, i) => `i${i}`);
  let after = 0;
  const state = { projectId: 4, grid: { selected: new Set(ids) }, after: async () => { after += 1; } };
  const labels = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    labels.push(document.querySelector('dialog button[type="submit"]').textContent);
    return { ok: true, status: 200, text: async () => JSON.stringify({ deleted: JSON.parse(init.body).ids.length }) };
  };
  try {
    const run = remove(state);
    const dlg = document.querySelector('dialog');
    dlg.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    while (document.querySelector('dialog')) await settle();
    await run;
  } finally { globalThis.fetch = real; }
  assert.deepEqual(labels, ['Deleting… 0 of 450', 'Deleting… 200 of 450', 'Deleting… 400 of 450']);
  assert.equal(after, 1);
  assert.match(document.querySelector('#toasts').textContent, /450 images deleted/);
});
