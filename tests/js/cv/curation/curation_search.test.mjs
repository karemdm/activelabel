import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
setMessages(JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8')), 'en');

const { TOP_MATCHES, curationSearch, searchSource } = await import('../../../../src/activelabel/web/static/js/cv/curation/curation_search.js');

const BACKBONES = { default: 'clip_vit_b32', map: '', options: [
  { model: 'clip_vit_b32', label: 'OpenCLIP ViT-B/32', licence: 'MIT', images: 4, embedded: 4, download_mb: 0 },
  { model: 'siglip_base', label: 'SigLIP base', licence: 'Apache-2.0', images: 4, embedded: 0, download_mb: 815 },
] };

/** Waits until `check` holds (the search reads the server a few times). */
async function until(check) {
  for (let i = 0; i < 400 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(check(), 'the search did not get there');
}

/** A server whose search runs once, then is done; the image listing answers `items`. */
function serverWith(items) {
  const asked = [];
  let reads = 0;
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url);
    asked.push(`${init.method || 'GET'} ${path}${init.body ? ` ${init.body}` : ''}`);
    let body = {};
    if (path.includes('/text-search/backbones')) body = BACKBONES;
    else if (path.includes('/text-search') && init.method === 'POST') body = { id: 'j1', status: 'queued', asked: 'dog' };
    else if (path.includes('/text-search')) { reads += 1; body = { search: reads === 1 ? { status: 'running', phase: 'embedding', done: 1, total: 4, asked_backbone: 'siglip_base' } : { status: 'done', query: 'dog', images: 4 } }; }
    else if (path.includes('/images?')) body = { total: items.length, items: items.map((id) => ({ id })) };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  return asked;
}

test('#3984: the source of the selection names the search', () => {
  assert.equal(searchSource('dog'), 'Search "dog"');
  assert.equal(TOP_MATCHES, 20);
});

test('#3984: the model before the box, then the best matches of the scope become the selection, best first', async () => {
  const asked = serverWith(['c', 'a', 'b']);
  const got = [];
  const search = curationSearch({ projectId: 1, task: () => 5, onResults: async (ids, query) => { got.push([ids, query]); } });
  document.body.replaceChildren(search.node);
  await search.load();
  const select = /** @type {HTMLSelectElement} */ (search.node.querySelector('#cur-search-model'));
  assert.deepEqual([...select.options].map((o) => o.textContent), ['OpenCLIP ViT-B/32', 'SigLIP base']);
  select.value = 'siglip_base';
  select.dispatchEvent(new window.Event('change'));
  assert.match(search.node.querySelector('.cur-search-line').textContent, /SigLIP base/, 'what the first search with a model reads');
  search.node.querySelector('#cur-search-text').value = '  dog ';
  search.node.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await until(() => got.length === 1);
  assert.ok(asked.some((a) => a.startsWith('POST /api/projects/1/curation/text-search') && a.includes('"query":"dog"') && a.includes('"backbone":"siglip_base"')));
  const listing = asked.find((a) => a.includes('/images?'));
  assert.match(listing, /limit=20/);
  assert.match(listing, /text_query=dog/);
  assert.match(listing, /task=5/, 'only the images of the scope');
  assert.deepEqual(got[0], [['c', 'a', 'b'], 'dog']);
  await until(() => /3 best images became the selection/.test(search.node.querySelector('.cur-search-line').textContent));
  search.leave();
  assert.equal(search.node.querySelector('#cur-search-text').value, '', 'another source took the selection: the box is cleared');
  assert.ok(search.node.querySelector('.cur-search-line').hidden || !/dog/.test(search.node.querySelector('.cur-search-line').textContent));
});

test('#3984: a search that finds nothing in the scope says so and leaves the selection as it is', async () => {
  serverWith([]);
  const got = [];
  const search = curationSearch({ projectId: 1, task: () => null, onResults: async (ids) => { got.push(ids); } });
  document.body.replaceChildren(search.node);
  await search.load();
  search.node.querySelector('#cur-search-text').value = 'dog';
  search.node.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await until(() => /no image in this scope/.test(search.node.querySelector('.cur-search-line').textContent));
  assert.deepEqual(got, []);
});

test('#3984: an empty box does not search', async () => {
  const asked = serverWith([]);
  const search = curationSearch({ projectId: 1, task: () => null, onResults: async () => {} });
  document.body.replaceChildren(search.node);
  search.node.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(!asked.some((a) => a.startsWith('POST')));
});
