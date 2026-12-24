import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { until, wait } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, localStorage: window.localStorage,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { PAGE, emptyKind, groupsQuery, othersOf, similarBandBlock } = await import('../../../../src/activelabel/web/static/js/cv/map/similar_band.js');

setMessages({
  'similar.title': 'Similar images', 'similar.intro': 'Intro', 'similar.needs_map': 'Uses the map', 'similar.none': 'No groups',
  'sim.not_computed': 'Not computed yet.', 'sim.compute': 'Compute map', 'common.loading': 'Loading',
  'cur.groups_count_one': '{n} group', 'cur.groups_count_other': '{n} groups', 'cur.group_image': 'Image {n}',
  'similar.images_one': '{n} image', 'similar.images_other': '{n} images', 'similar.group': 'Group {n}',
  'similar.group_size_one': '{n} image · up to {d}', 'similar.group_size_other': '{n} images · up to {d}', 'similar.cutoff': 'Cut-off', 'similar.cutoff_help': 'Copies up to {near}',
  'similar.default': 'Default', 'similar.show': 'Select in the grid', 'similar.exclude_others_one': 'Exclude the other one',
  'similar.exclude_others_other': 'Exclude the other {n}', 'cur.kept': 'Stays', 'cur.keep_this': 'Keep this one',
  'grid.range': '{from}–{to} of {total}',
}, 'en');

const answer = (o = {}) => ({ ready: true, groups: [], total: 0, images: 0, distance: 0.1, default: 0.1, min: 0.05, max: 0.3, near: 0.02, offset: 0, ...o });

/** Answers the groups with `groups` and the names of the images; records the urls asked. */
function serve(groupsAnswer, asked = []) {
  globalThis.fetch = async (url) => {
    asked.push(url);
    const body = url.includes('similar-groups') ? groupsAnswer() : { items: [{ id: 'a', name: 'one.jpg' }, { id: 'b', name: 'two.jpg' }] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  return asked;
}

test('the empty states are told apart, the query and the images to exclude', () => {
  assert.equal(emptyKind(null, null), 'loading');
  assert.equal(emptyKind(true, null), 'loading');
  assert.equal(emptyKind(false, null), 'not_computed');
  assert.equal(emptyKind(true, { ready: false, groups: [] }), 'not_computed');
  assert.equal(emptyKind(true, answer()), 'none');
  assert.equal(emptyKind(true, answer({ groups: [{ ids: ['a', 'b'], distance: 0.1 }] })), null);
  assert.equal(groupsQuery(null, 0), `offset=0&limit=${PAGE}`);
  assert.equal(groupsQuery(0.2, 12), `offset=12&limit=${PAGE}&distance=0.2`);
  const group = { ids: ['a', 'b', 'c'], distance: 0.1 };
  assert.deepEqual(othersOf(group, undefined), ['b', 'c'], 'the centre stays by default');
  assert.deepEqual(othersOf(group, 'c'), ['a', 'b']);
  assert.deepEqual(othersOf(group, 'z'), ['b', 'c']);
});

test('without the map the block offers to compute it; with groups each card has its size, distance and actions (#1738)', async () => {
  const real = globalThis.fetch;
  let data = answer();
  serve(() => data);
  let computed = 0;
  const shown = [];
  const counts = [];
  const block = similarBandBlock({ projectId: 4, compute: () => { computed += 1; }, show: (ids) => shown.push(ids), onCount: (n) => counts.push(n) });
  document.body.append(block.node);
  try {
    assert.ok(block.node.querySelector('#similar-loading'), 'until the map is read it is loading (#1358)');
    block.set(false);
    assert.match(block.node.querySelector('#similar-not-computed').textContent, /Not computed yet/);
    block.node.querySelector('button').click();
    assert.equal(computed, 1);
    block.set(true);
    await wait();
    assert.ok(block.node.querySelector('#similar-none'));
    assert.ok(block.node.querySelector('#similar-cutoff'), 'the cut-off can be moved even with no group');
    data = answer({ groups: [{ ids: ['a', 'b', 'c'], distance: 0.08 }, { ids: ['d', 'e'], distance: 0.05 }], total: 2, images: 5 });
    block.reload();
    await wait();
    const cards = block.node.querySelectorAll('.cur-group');
    assert.equal(cards.length, 2);
    assert.match(cards[0].textContent, /3 images · up to 0\.08/);
    assert.match(block.node.querySelector('#similar-count').textContent, /2 groups · 5 images/);
    assert.equal(cards[0].querySelector('[data-act="similar-exclude"]').textContent, 'Exclude the other 2');
    assert.equal(cards[1].querySelector('[data-act="similar-exclude"]').textContent, 'Exclude the other one');
    cards[0].querySelector('[data-act="similar-show"]').click();
    assert.deepEqual(shown, [['a', 'b', 'c']]);
    assert.deepEqual(counts.at(-1), 2);
    assert.equal(block.node.querySelector('[data-image="a"] img').alt, 'one.jpg');
    block.node.querySelectorAll('.cur-group')[0].querySelector('[data-image="b"] [data-act="similar-keep"]').click();
    assert.ok(block.node.querySelector('[data-image="b"]').classList.contains('is-kept'), 'another image can be the one kept');
    assert.ok(!block.node.querySelector('[data-image="a"]').classList.contains('is-kept'));
  } finally { globalThis.fetch = real; block.node.remove(); }
});

test('moving the cut-off asks again after a pause, from the first page; the pager asks the next page', async () => {
  const real = globalThis.fetch;
  const asked = serve(() => answer({ groups: [{ ids: ['a', 'b'], distance: 0.1 }], total: 30, images: 60 }));
  const block = similarBandBlock({ projectId: 4, compute: () => {} });
  document.body.append(block.node);
  try {
    block.set(true);
    await wait();
    const pager = block.node.querySelector('#similar-pager');
    assert.match(pager.textContent, /1–12 of 30/);
    /** @type {HTMLButtonElement} */ ([...pager.querySelectorAll('button')].find((b) => b.textContent === '2')).click();
    await wait();
    assert.ok(asked.at(-1).includes(`offset=${PAGE}`));
    const slider = block.node.querySelector('#similar-cutoff');
    slider.value = '0.2';
    slider.dispatchEvent(new window.Event('input'));
    await until(() => asked.at(-1).includes('distance=0.2'), { message: 'the cut-off is asked after the pause' });
    assert.ok(asked.at(-1).includes('distance=0.2') && asked.at(-1).includes('offset=0'));
  } finally { globalThis.fetch = real; block.node.remove(); }
});

test('#1541: an image of a group opens, with the images of the group as the list', async () => {
  const real = globalThis.fetch;
  serve(() => answer({ groups: [{ ids: ['a', 'b'], distance: 0.1 }], total: 1, images: 2 }));
  const opened = [];
  const block = similarBandBlock({ projectId: 4, compute: () => {}, onOpen: (items, i) => opened.push([items.map((x) => x.id), items[i].name, i]) });
  document.body.append(block.node);
  try {
    block.set(true);
    await wait();
    block.node.querySelectorAll('[data-image] .cur-group-open')[1].click();
    assert.deepEqual(opened, [[['a', 'b'], 'two.jpg', 1]]);
  } finally { globalThis.fetch = real; block.node.remove(); }
});

test('a deferred block counts the groups but asks no thumbnails nor names until it is shown', async () => {
  const real = globalThis.fetch;
  const asked = serve(() => answer({ groups: [{ ids: ['a', 'b'], distance: 0.1 }], total: 1, images: 2 }));
  const counts = [];
  const block = similarBandBlock({ projectId: 4, compute: () => {}, deferred: true, onCount: (n) => counts.push(n) });
  document.body.append(block.node);
  try {
    block.set(true);
    await wait();
    assert.deepEqual(counts, [1], 'the tab still has its count');
    assert.ok(block.node.querySelector('#similar-count'));
    assert.equal(block.node.querySelectorAll('img').length, 0, 'no thumbnail while the tab is closed');
    assert.ok(!asked.some((url) => url.includes('/images?')), 'no names asked while the tab is closed');
    block.show();
    await wait();
    assert.equal(block.node.querySelectorAll('.cur-group img').length, 2);
    assert.equal(block.node.querySelector('[data-image="a"] img').alt, 'one.jpg');
  } finally { globalThis.fetch = real; block.node.remove(); }
});
