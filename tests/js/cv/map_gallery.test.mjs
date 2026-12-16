import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div><main id="host"></main></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { DENSITIES, headText, openMapGallery, placeOf, scopeImageIds } = await import('../../../src/activelabel/web/static/js/cv/map_gallery.js');

setMessages({
  'mgal.marked_one': '{marked} of {total} marked', 'mgal.marked_other': '{marked} of {total} marked',
  'mgal.empty': 'No images here.', 'mgal.density': 'Density', 'mgal.density_0': 'Compact', 'mgal.density_1': 'Medium', 'mgal.density_2': 'Large',
  'mgal.prev': 'Previous cluster', 'mgal.next': 'Next cluster', 'mgal.close': 'Close', 'mgal.tag': 'Tag', 'mgal.exclude': 'Exclude',
  'mgal.mark_all': 'Mark all', 'mgal.unmark_all': 'Unmark all', 'mgal.hint': 'Space marks', 'mgal.tile': 'Image {n}',
}, 'en');

const flush = () => new Promise((resolve) => setTimeout(resolve, 5));
const key = (node, k) => node.dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
const ids = (n, p = 'a') => Array.from({ length: n }, (_, i) => `${p}${i}`);
const open = (extra = {}) => openMapGallery({ projectId: 3, ids: ids(4), title: 'Cluster 3', host: document.getElementById('host'), ...extra });

test('the header says how many images are marked', () => {
  assert.equal(headText('Cluster 3', 24, 24), 'Cluster 3 · 24 of 24 marked');
  assert.equal(headText('Cluster 3', 22, 24), 'Cluster 3 · 22 of 24 marked');
});

test('every image starts marked; Space unmarks the tile in focus and marks it again', () => {
  const g = open();
  assert.equal(g.node.querySelector('#mgal-title').textContent, 'Cluster 3 · 4 of 4 marked');
  assert.equal(g.node.querySelectorAll('.mgal-tile[aria-checked="true"]').length, 4);
  key(g.node.querySelector('.mgal-tile'), 'ArrowRight');
  key(g.node.querySelector('.mgal-tile[tabindex="0"]'), ' ');
  assert.deepEqual(g.marked(), ['a0', 'a2', 'a3']);
  assert.equal(g.node.querySelector('#mgal-title').textContent, 'Cluster 3 · 3 of 4 marked');
  assert.equal(g.node.querySelector('[data-id="a1"]').getAttribute('aria-checked'), 'false');
  key(g.node.querySelector('.mgal-tile[tabindex="0"]'), ' ');
  assert.equal(g.marked().length, 4);
  g.close();
});

test('a click marks, Mark all and Unmark all switch every tile, and Tag and Exclude wait for a marked image', () => {
  const g = open();
  g.node.querySelector('[data-id="a2"]').click();
  assert.deepEqual(g.marked(), ['a0', 'a1', 'a3']);
  const all = g.node.querySelector('#mgal-all');
  assert.equal(all.textContent, 'Mark all');
  all.click();
  assert.equal(g.marked().length, 4);
  assert.equal(all.textContent, 'Unmark all');
  all.click();
  assert.deepEqual(g.marked(), []);
  assert.equal(g.node.querySelector('#mgal-tag').disabled, true);
  assert.equal(g.node.querySelector('#mgal-exclude').disabled, true);
  g.close();
});

test('[ and ] ask the page for the previous and next cluster and mark all of its images', async () => {
  const asked = [];
  const g = open({ step: async (d) => { asked.push(d); return { ids: ids(2, 'b'), title: 'Cluster 4' }; } });
  g.node.querySelector('[data-id="a0"]').click();
  key(g.node.querySelector('.mgal-tile'), ']');
  await flush();
  key(g.node.querySelector('.mgal-tile'), '[');
  await flush();
  assert.deepEqual(asked, [1, -1]);
  assert.equal(g.node.querySelector('#mgal-title').textContent, 'Cluster 4 · 2 of 2 marked');
  assert.deepEqual(g.marked(), ['b0', 'b1']);
  g.close();
});

test('without a way to step, the arrows are off', () => {
  const g = open();
  assert.deepEqual([...g.node.querySelectorAll('.mgal-step')].map((b) => b.disabled), [true, true]);
  g.close();
});

test('Esc closes it, the page under it is inert meanwhile and the focus goes back to what opened it', () => {
  const opener = document.createElement('button');
  document.body.append(opener);
  opener.focus();
  const host = document.getElementById('host');
  const g = open();
  assert.equal(host.hasAttribute('inert'), true);
  assert.equal(document.querySelectorAll('#map-gallery').length, 1);
  assert.equal(open().node === g.node, false);
  assert.equal(document.querySelectorAll('#map-gallery').length, 1, 'a second gallery replaces the first');
  key(document.querySelector('.mgal-tile'), 'Escape');
  assert.equal(document.querySelectorAll('#map-gallery').length, 0);
  assert.equal(host.hasAttribute('inert'), false);
  assert.equal(document.activeElement, opener);
});

test('the density sets the size of the tiles and is remembered', () => {
  const g = open();
  const select = g.node.querySelector('.mgal-density');
  select.value = '2';
  select.dispatchEvent(new window.Event('change'));
  assert.equal(g.node.querySelector('.mgal-grid').style.getPropertyValue('--mg-tile'), `${DENSITIES[2]}px`);
  g.close();
  const again = open();
  assert.equal(again.node.querySelector('.mgal-density').value, '2');
  again.close();
});

test('the overlay starts under the tabs and covers the step from its left to its right edge', () => {
  const rect = (o) => ({ getBoundingClientRect: () => ({ top: 0, bottom: 0, left: 0, right: 0, ...o }) });
  Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true });
  assert.deepEqual(placeOf(rect({ left: 248, right: 1400 }), rect({ bottom: 160 })), { top: 160, left: 248, right: 40 });
  assert.equal(placeOf(rect({ left: 0, right: 1440 }), rect({ bottom: -300 })).top, 52, 'never above the top bar');
});

test('the ids of a cluster are read with ids_only, in its task', async () => {
  const urls = [];
  globalThis.fetch = async (url) => { urls.push(url); return { ok: true, status: 200, text: async () => JSON.stringify({ total: 2, ids: ['x', 'y'] }) }; };
  assert.deepEqual(await scopeImageIds(3, 'cluster:0', 7), ['x', 'y']);
  assert.match(urls[0], /^\/api\/projects\/3\/images\?/);
  for (const part of ['group=0', 'task=7', 'ids_only=true', 'status=active']) assert.ok(urls[0].includes(part), part);
});
