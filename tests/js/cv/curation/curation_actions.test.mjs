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

const { actionIds, deleteText, exclude, keep, remove, restore, suggestionKinds, unkeep } = await import('../../../../src/activelabel/web/static/js/cv/curation/curation_actions.js');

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
  const state = { projectId: 4, issue: 'blur', grid: { selected: new Set(['a', 'b']), setSelected() {} }, explore: { dropPicks() {} }, after: async () => { after += 1; }, panel: { showExcluded() {} } };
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

test('#3637: excluding with the filter "only with issues" saves the reason "manual", never the internal "*"', async () => {
  const state = { projectId: 4, issue: '*', grid: { selected: new Set(['a']), setSelected() {} }, explore: { dropPicks() {} }, after: async () => {}, panel: { showExcluded() {} } };
  const calls = await withFetch({ changed: 1, ids: ['a'] }, async () => {
    const run = exclude(state);
    const dlg = document.querySelector('dialog');
    if (dlg) dlg.close('ok');
    await run;
  });
  assert.equal(calls[0][1].reason, 'manual');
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
    if (String(url).endsWith('/images/delete-impact')) return { ok: true, status: 200, text: async () => JSON.stringify({ versions: [] }) };
    labels.push(document.querySelector('dialog button[type="submit"]').textContent);
    return { ok: true, status: 200, text: async () => JSON.stringify({ deleted: JSON.parse(init.body).ids.length }) };
  };
  document.querySelector('#toasts').innerHTML = '<div class="toast"><button data-act="undo-exclude">Undo</button></div>';   // the Undo of the exclusion
  try {
    const run = remove(state);
    while (!document.querySelector('dialog')) await settle();   // the question comes after the impact is read
    const dlg = document.querySelector('dialog');
    dlg.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    while (document.querySelector('dialog')) await settle();
    await run;
  } finally { globalThis.fetch = real; }
  assert.deepEqual(labels, ['Deleting… 0 of 450', 'Deleting… 200 of 450', 'Deleting… 400 of 450']);
  assert.equal(after, 1);
  assert.match(document.querySelector('#toasts').textContent, /450 images deleted/);
  assert.equal(document.querySelector('[data-act="undo-exclude"]'), null, 'the Undo of images that are gone for good is closed');
});

test('#1826: the delete question names the split versions the images leave incomplete, with their runs and models', () => {
  const plain = deleteText(2, { versions: [] });
  assert.equal(plain, '2 images will be deleted with their files, their annotations and their thumbnails. This cannot be undone.');
  const one = deleteText(1, { versions: [1], images: 1, runs: [2], models: [1] });
  assert.match(one, /^1 image will be deleted with its file/);
  assert.match(one, /The split version v1 holds 1 of them and is left incomplete/);
  assert.match(one, /Run #2 used these versions and cannot be repeated; it stays in the list\. Model m1 is kept and keeps working\. This cannot be undone\.$/);
  const many = deleteText(5, { versions: [1, 2], images: 4, runs: [2, 3], models: [1, 2] });
  assert.match(many, /The split versions v1, v2 hold 4 of them and are left incomplete/);
  assert.match(many, /Runs #2, #3 used/);
  assert.match(many, /Models m1, m2 are kept/);
});

test('#1826: Delete permanently reads what the images hold up before it asks', async () => {
  const state = { projectId: 4, grid: { selected: new Set(['a', 'b']) }, after: async () => {} };
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(String(url).split('/api')[1]);
    const answer = String(url).endsWith('/delete-impact') ? { versions: [1], images: 2, runs: [], models: [] } : { deleted: 2 };
    return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
  };
  try {
    const run = remove(state);
    while (!document.querySelector('dialog')) await settle();
    assert.match(document.querySelector('dialog').textContent, /split version v1 holds 2 of them/);
    assert.deepEqual(calls, ['/projects/4/images/delete-impact']);   // nothing is deleted before the answer
    document.querySelector('dialog').close('');
    await run;
  } finally { globalThis.fetch = real; }
  assert.deepEqual(calls, ['/projects/4/images/delete-impact']);
});

test('keep sends the selected images to the review endpoint, says how many were kept and undoes it from the toast (#2939)', async () => {
  let after = 0;
  const state = { projectId: 4, task: null, grid: { selected: new Set(['a', 'b']), setSelected() {} }, explore: { dropPicks() {} }, after: async () => { after += 1; } };
  const calls = await withFetch({ changed: 2 }, () => keep(state));
  assert.equal(calls[0][0].split('/api')[1], '/projects/4/curation/review');
  assert.deepEqual(calls[0][1], { ids: ['a', 'b'], kept: true });
  assert.equal(after, 1);
  const toastNode = document.querySelector('#toasts');
  assert.match(toastNode.textContent, /2 images kept as they are/);
  const undo = await withFetch({ changed: 2 }, async () => { toastNode.querySelector('[data-act="undo-keep"]').click(); await settle(); });
  assert.deepEqual(undo[0][1], { ids: ['a', 'b'], kept: false });
  assert.equal(after, 2);
});

test('keep says so when no selected image had a problem', async () => {
  const state = { projectId: 4, task: null, grid: { selected: new Set(['a']), setSelected() {} }, explore: { dropPicks() {} }, after: async () => { throw new Error('not read'); } };
  await withFetch({ changed: 0 }, () => keep(state));
  assert.match(document.querySelector('#toasts').textContent, /None of the selected images has a problem/);
});

test('"Count as problems again" sends the kept images back to the review endpoint and says how many (#2939)', async () => {
  let after = 0;
  let cleared = null;
  const state = { projectId: 4, task: 2, grid: { selected: new Set(['a', 'b']), setSelected(ids) { cleared = ids; } }, explore: { dropPicks() {} }, after: async () => { after += 1; } };
  const calls = await withFetch({ changed: 2 }, () => unkeep(state));
  assert.equal(calls[0][0].split('/api')[1], '/projects/4/curation/review?task=2');
  assert.deepEqual(calls[0][1], { ids: ['a', 'b'], kept: false });
  assert.deepEqual(cleared, []);
  assert.equal(after, 1);
  assert.match(document.querySelector('#toasts').textContent, /2 images count as problems again/);
});

test('#3975: the actions touch the images ticked in the grid, else the selection of the map the grid shows', () => {
  const explore = (query, picked) => ({ query: () => query, picked: () => picked });
  assert.deepEqual(actionIds({ view: 'active', grid: { selected: new Set(['a']) }, explore: explore({ ids: ['m'] }, ['m']) }), ['a'], 'the ticks win');
  assert.deepEqual(actionIds({ view: 'active', grid: { selected: new Set() }, explore: explore({ ids: ['m'] }, ['m']) }), ['m']);
  assert.deepEqual(actionIds({ view: 'active', grid: { selected: new Set() }, explore: explore(null, ['m']) }), [], 'a tile shows the grid: the map holds no selection of it');
  assert.deepEqual(actionIds({ view: 'excluded', grid: { selected: new Set() }, explore: explore({ ids: ['m'] }, ['m']) }), [], 'the Excluded tab has no map');
});

test('#3975: keeping the selection of the map clears it on the map too', async () => {
  let dropped = 0;
  const state = { projectId: 4, task: null, view: 'active', grid: { selected: new Set(), setSelected() {} }, explore: { query: () => ({ ids: ['m'] }), picked: () => ['m'], dropPicks() { dropped += 1; } }, after: async () => {} };
  const calls = await withFetch({ changed: 1 }, () => keep(state));
  assert.deepEqual(calls[0][1], { ids: ['m'], kept: true });
  assert.equal(dropped, 1);
});
