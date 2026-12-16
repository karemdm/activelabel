import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { bandOf, emptyKind, similarBandBlock } = await import('../../../../src/activelabel/web/static/js/cv/map/similar_band.js');

setMessages({
  'similar.title': 'Similar images', 'similar.intro': 'Intro', 'similar.needs_map': 'Uses the map', 'similar.none': 'No groups',
  'similar.skipped_one': '{n} group left out', 'similar.skipped_other': '{n} groups left out', 'sim.not_computed': 'Not computed yet.',
  'sim.compute': 'Compute map', 'common.loading': 'Loading', 'cur.groups_count_one': '{n} group', 'cur.groups_count_other': '{n} groups', 'cur.group_image': 'Image {n}',
}, 'en');

test('the band is read from the summary and the empty states are told apart', () => {
  assert.deepEqual(bandOf(undefined), { groups: [], skipped: 0 });
  assert.deepEqual(bandOf({ groups: [['a', 'b']], skipped: 2 }), { groups: [['a', 'b']], skipped: 2 });
  assert.equal(emptyKind(false, [['a', 'b']]), 'not_computed');
  assert.equal(emptyKind(true, []), 'none');
  assert.equal(emptyKind(true, [['a', 'b']]), null);
});

test('without the map the block offers to compute it, with no groups it says so, with groups it lists them side by side', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ items: [{ id: 'a', name: 'one.jpg' }] }) });
  let computed = 0;
  const block = similarBandBlock({ projectId: 4, compute: () => { computed += 1; } });
  document.body.append(block.node);
  try {
    block.set({ groups: [], skipped: 0 }, false);
    assert.match(block.node.querySelector('#similar-not-computed').textContent, /Not computed yet/);
    block.node.querySelector('button').click();
    assert.equal(computed, 1);
    block.set({ groups: [], skipped: 0 }, true);
    assert.ok(block.node.querySelector('#similar-none'));
    assert.equal(block.node.querySelector('#similar-skipped'), null);
    block.set({ groups: [['a', 'b', 'c'], ['d', 'e']], skipped: 2 }, true);
    assert.equal(block.node.querySelectorAll('.cur-group').length, 2);
    assert.equal(block.node.querySelectorAll('.cur-group')[0].querySelectorAll('img').length, 3);
    assert.match(block.node.textContent, /2 groups\b/);
    assert.match(block.node.querySelector('#similar-skipped').textContent, /2 groups left out/);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(block.node.querySelector('[data-image="a"] img').alt, 'one.jpg');
  } finally { globalThis.fetch = real; block.node.remove(); }
});

test('until the summary and the map are read the band says it is loading, not that the map is missing (#1358)', () => {
  assert.equal(emptyKind(null, []), 'loading');
  const block = similarBandBlock({ projectId: 4, compute: () => {} });
  document.body.append(block.node);
  assert.ok(block.node.querySelector('#similar-loading'));
  assert.equal(block.node.querySelector('#similar-not-computed'), null);
  block.set({ groups: [], skipped: 0 }, true);
  assert.equal(block.node.querySelector('#similar-loading'), null);
  block.node.remove();
});

test('#1541: an image of a group opens, with the images of the group as the list', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ items: [{ id: 'a', name: 'one.jpg' }, { id: 'b', name: 'two.jpg' }] }) });
  const opened = [];
  const block = similarBandBlock({ projectId: 4, compute: () => {}, onOpen: (items, i) => opened.push([items.map((x) => x.id), items[i].name, i]) });
  document.body.append(block.node);
  try {
    block.set({ groups: [['a', 'b']], skipped: 0 }, true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    block.node.querySelectorAll('[data-image] button')[1].click();
    assert.deepEqual(opened, [[['a', 'b'], 'two.jpg', 1]]);
  } finally { globalThis.fetch = real; block.node.remove(); }
});
