import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { flush } from '../../helpers/wait.mjs';
import { CAPABILITIES } from '../../helpers/capabilities.mjs';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div><main id="host"></main></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) {
  proto.close = function close(value) {
    if (value !== undefined) this.returnValue = value;
    this.removeAttribute('open');
    this.dispatchEvent(new window.Event('close'));
  };
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { DENSITIES, addStates, headText, openMapGallery, scopeImageIds } = await import('../../../../src/activelabel/web/static/js/cv/map/map_gallery.js');

setMessages({
  'mgal.marked_one': '{marked} of {total} marked', 'mgal.marked_other': '{marked} of {total} marked',
  'mgal.empty': 'No images here.', 'grid.size': 'Size', 'grid.size_s': 'S', 'grid.size_m': 'M', 'grid.size_l': 'L', 'gal.labels': 'Annotations',
  'gal.status': 'Status', 'gal.annotated': 'Annotated', 'gal.in_progress': 'In progress', 'gal.status_no': 'Not annotated', 'gal.preannotated': 'To review',
  'mgal.prev': 'Previous cluster', 'mgal.next': 'Next cluster', 'mgal.close': 'Back', 'mgal.tag': 'Tag', 'mgal.exclude': 'Exclude',
  'bulk.pick': 'Class...', 'bulk.apply': 'Apply', 'bulk.undo': 'Undo', 'bulk.class': 'Class',
  'bulk.preview_one': 'Will change {n} image', 'bulk.preview_other': 'Will change {n} images', 'bulk.preview_upto_other': 'Up to {n}', 'bulk.preview_upto_one': 'Up to {n}',
  'bulk.had_other_one': '{n} has another', 'bulk.had_other_other': '{n} have another', 'bulk.preview_none': 'Nothing to change',
  'bulk.done_one': 'Done {n}', 'bulk.done_other': 'Done {n}', 'bulk.undone_one': 'Restored {n}', 'bulk.undone_other': 'Restored {n}',
  'bulk.title_one': 'Exclude {n} image?', 'bulk.title_other': 'Exclude {n} images?', 'bulk.confirm_one': 'Exclude {n}', 'bulk.confirm_other': 'Exclude {n}',
  'bulk.text_one': '{n} image leaves.', 'bulk.text_other': '{n} images leave.',
  'mgal.mark_all': 'Mark all', 'mgal.unmark_all': 'Unmark all', 'mgal.hint': 'Space marks', 'mgal.tile': 'Image {n}', 'sel.annotate_one': 'Annotate {n}', 'sel.annotate_other': 'Annotate {n}',
}, 'en');

const key = (node, k) => node.dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
const ids = (n, p = 'a') => Array.from({ length: n }, (_, i) => `${p}${i}`);
const open = (extra = {}) => openMapGallery({ projectId: 3, ids: ids(4), title: 'Cluster 3', ...extra });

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

test('#3854: all the page but the gallery is inert while it is open (not the toasts, not what was inert before), and comes back on close', () => {
  const top = document.createElement('header');
  const was = document.createElement('nav');
  was.setAttribute('inert', '');
  const live = document.createElement('div');
  live.setAttribute('aria-live', 'polite');
  document.body.append(top, was, live);
  const g = open();
  assert.equal(top.hasAttribute('inert'), true, 'the top bar cannot be reached');
  assert.equal(document.getElementById('host').hasAttribute('inert'), true);
  assert.equal(document.getElementById('toasts').hasAttribute('inert'), false, 'a toast is still announced');
  assert.equal(live.hasAttribute('inert'), false);
  assert.equal(g.node.hasAttribute('inert'), false);
  g.close();
  assert.equal(top.hasAttribute('inert'), false);
  assert.equal(was.hasAttribute('inert'), true, 'what was inert stays inert');
  top.remove(); was.remove(); live.remove();
});

test('#3985: the sizes S M L start on L, set the size of the tiles and are remembered', () => {
  localStorage.removeItem('al-map-gallery-density');
  const g = open();
  const checked = () => g.node.querySelector('.mgal-sizes input:checked');
  assert.equal(checked().value, '2', 'L by default, as in the Continuous Learning');
  assert.deepEqual([...g.node.querySelectorAll('.mgal-sizes .seg-opt span')].map((n) => n.textContent), ['S', 'M', 'L']);
  const small = g.node.querySelector('.mgal-sizes input[value="0"]');
  small.checked = true;
  small.dispatchEvent(new window.Event('change'));
  assert.equal(g.node.querySelector('.mgal-grid').style.getPropertyValue('--mg-tile'), `${DENSITIES[0]}px`);
  g.close();
  const again = open();
  assert.equal(again.node.querySelector('.mgal-sizes input:checked').value, '0');
  again.close();
  localStorage.removeItem('al-map-gallery-density');
});

test('#3985: Back closes it, the arrows are named and the Annotations switch is the one of Images', () => {
  const g = open({ step: async () => null });
  assert.match(g.node.querySelector('#mgal-close').textContent, /Back/);
  assert.match(g.node.querySelector('.mgal-step').textContent, /Previous cluster/);
  const labels = g.node.querySelector('#mgal-labels');
  const was = labels.getAttribute('aria-pressed') === 'true';
  labels.click();
  assert.equal(labels.getAttribute('aria-pressed'), String(!was));
  assert.equal(g.node.querySelector('.mgal-grid').classList.contains('no-labels'), was);
  labels.click();
  g.close();
});

test('#3985: the tiles are named by their files, the chips count the states and show only their images', async () => {
  const names = ids(4);
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(url);
    const q = new URL(url, 'http://localhost').searchParams;
    const body = q.get('annotated') === 'no' ? { total: 2, ids: ['a1', 'a3'] }
      : { total: 4, items: names.map((id) => ({ id, name: `${id}.jpg`, classes: [] })), facets: { annotated: { yes: 2, progress: 0, no: 2, pre: 0 } } };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const g = open({ ids: names });
  await flush();
  assert.equal(g.node.querySelector('[data-id="a1"]').getAttribute('aria-label'), 'a1.jpg');
  assert.equal(g.node.querySelector('[data-id="a1"] .mgal-name').textContent, 'a1.jpg');
  assert.deepEqual([...g.node.querySelectorAll('.mgal-chips .chip-btn')].map((b) => b.textContent), ['Annotated (2)', 'Not annotated (2)'], 'a state with no image has no chip');
  g.node.querySelector('.mgal-chips [data-state="no"]').click();
  await flush();
  assert.deepEqual(g.items().map((i) => i.id), ['a1', 'a3']);
  assert.deepEqual(g.marked(), ['a1', 'a3'], 'the images of the state, all marked');
  assert.ok(asked.some((u) => u.includes('annotated=no') && u.includes('ids_only=true')));
  g.node.querySelector('.mgal-chips [data-state="no"]').click();
  await flush();
  assert.equal(g.items().length, 4, 'pressed again: the whole group');
  g.close();
});

test('#3985: the counts of the states add up over the pages', () => {
  const one = addStates(null, { facets: { annotated: { yes: 2, no: 1 } } });
  assert.deepEqual(addStates(one, { facets: { annotated: { yes: 1, pre: 3 } } }), { yes: 3, progress: 0, no: 1, pre: 3 });
  assert.deepEqual(addStates(null, {}), { yes: 0, progress: 0, no: 0, pre: 0 });
});

test('the ids of a cluster are read with ids_only, in its task', async () => {
  const urls = [];
  globalThis.fetch = async (url) => { urls.push(url); return { ok: true, status: 200, text: async () => JSON.stringify({ total: 2, ids: ['x', 'y'] }) }; };
  assert.deepEqual(await scopeImageIds(3, 'cluster:0', 7), ['x', 'y']);
  assert.match(urls[0], /^\/api\/projects\/3\/images\?/);
  for (const part of ['group=0', 'task=7', 'ids_only=true', 'status=active']) assert.ok(urls[0].includes(part), part);
});

test('the class goes to the marked images only, with the cluster as origin, and they stay marked; undo restores them', async () => {
  const names = ids(10);
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, body: init && init.body ? JSON.parse(init.body) : null });
    const body = url.includes('labels/bulk/undo') ? { restored: 8 }
      : url.includes('labels/bulk') ? { changed: 8, undo: 'tok' }
        : { total: 10, items: names.map((id) => ({ id, name: `${id}.jpg`, classes: [], labels: 0 })) };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  let changed = 0;
  const g = openMapGallery({
    projectId: 3, ids: names, title: 'Cluster 1',
    bulk: { project: () => ({ task: 'classification', capabilities: CAPABILITIES.classification, classes: ['cat', 'dog'] }), changed: () => { changed += 1; } },
  });
  await flush();
  g.node.querySelector('[data-id="a2"]').click();
  g.node.querySelector('[data-id="a5"]').click();
  g.node.querySelector('#bulk-class-btn').click();
  await flush();
  assert.deepEqual([...g.node.querySelectorAll('#bulk-class-list .ipk-name')].map((o) => o.textContent), ['cat', 'dog']);
  g.node.querySelector('#bulk-class-list [role=option]').click();
  assert.equal(g.node.querySelector('#bulk-preview').textContent, 'Will change 8 images');
  g.node.querySelector('#bulk-apply').click();
  await flush();
  const post = calls.find((c) => c.url === '/api/projects/3/labels/bulk');
  assert.deepEqual(post.body, { ids: names.filter((id) => id !== 'a2' && id !== 'a5'), label: 'cat', mode: 'replace', origin: 'cluster' });
  assert.equal(g.marked().length, 8, 'the marks stay');
  assert.equal(changed, 1);
  document.querySelector('#toasts #bulk-undo').click();
  await flush();
  assert.equal(calls.some((c) => c.url === '/api/projects/3/labels/bulk/undo' && c.body.token === 'tok'), true);
  assert.equal(changed, 2);
  g.close();
});

test('without the class option the footer has no class bar', () => {
  const g = open();
  assert.equal(g.node.querySelector('#bulk-class'), null);
  g.close();
});

test('#1410, #3985: "Annotate N" in the footer gives the marked images and follows the marks', () => {
  const given = [];
  const g = open({ onAnnotate: (marked) => given.push(marked) });
  const button = g.node.querySelector('#mgal-annotate');
  assert.ok(button.closest('.mgal-foot'), 'in the action bar, with Tag and Exclude');
  assert.equal(button.textContent, 'Annotate 4');
  g.unmark(['a0']);
  assert.equal(button.textContent, 'Annotate 3');
  button.click();
  assert.deepEqual(given, [['a1', 'a2', 'a3']]);
  g.unmark(['a1', 'a2', 'a3']);
  assert.ok(button.disabled);
  g.close();
  const plain = open();
  assert.equal(plain.node.querySelector('#mgal-annotate'), null);
  plain.close();
});

test('#1534, #1735: Exclude talks only about the marked images, never the whole scope or the page, and shows them', async () => {
  const g = open({ title: 'Selection' });
  g.node.querySelector('#mgal-all').click();   // unmark all
  g.node.querySelector('[data-id="a1"]').click();
  g.node.querySelector('[data-id="a2"]').click();
  g.node.querySelector('#mgal-exclude').click();
  const dlg = document.querySelector('dialog');
  assert.equal(dlg.querySelector('h2').textContent, 'Exclude 2 images?');
  assert.equal(dlg.querySelector('p').textContent, '2 images leave.');
  assert.deepEqual([...dlg.querySelectorAll('.bulk-preview img')].map((x) => x.getAttribute('src').split('/').at(-2)), ['a1', 'a2']);
  dlg.close('cancel');
  await flush();
  g.close();
});

test('#1743: a big gallery draws its tiles a page at a time, as the end of the grid nears', () => {
  const watched = [];
  globalThis.IntersectionObserver = class {
    constructor(callback) { this.callback = callback; watched.push(this); }
    observe() {} unobserve() {} disconnect() { this.off = true; }
  };
  try {
    const g = openMapGallery({ projectId: 3, ids: ids(700), title: 'Cluster 1' });
    const drawn = () => g.node.querySelectorAll('.mgal-tile').length;
    assert.equal(drawn(), 300);
    assert.equal(g.node.querySelector('#mgal-title').textContent, 'Cluster 1 · 700 of 700 marked');
    const end = watched.at(-1);   // the first one is the one of the shapes of the tiles (#3985)
    end.callback([{ isIntersecting: true }]);
    assert.equal(drawn(), 600);
    g.close();
    assert.equal(end.off, true, 'closing stops watching');
  } finally { delete globalThis.IntersectionObserver; }
});

test('#1743: the focus on a tile not drawn yet draws it, with the marks of now', () => {
  globalThis.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  try {
    const g = openMapGallery({ projectId: 3, ids: ids(700), title: 'Cluster 1' });
    g.show(ids(700, 'b'), 'Cluster 2');
    assert.equal(g.node.querySelectorAll('.mgal-tile').length, 300);
    g.node.querySelector('#mgal-all').click();   // unmark all
    key(g.node.querySelector('.mgal-tile[tabindex="0"]'), 'End');
    const tile = g.node.querySelector('[data-id="b699"]');
    assert.equal(tile === null, false, 'reached by the keys');
    assert.equal(tile.getAttribute('aria-checked'), 'false');
    assert.equal(tile.getAttribute('tabindex'), '0');
    g.close();
  } finally { delete globalThis.IntersectionObserver; }
});

test('#1743: the info of the class bar is read a few pages at once', async () => {
  let open = 0;
  let most = 0;
  globalThis.fetch = async (url) => {
    open += 1; most = Math.max(most, open);
    await flush();
    open -= 1;
    const asked = new URL(url, 'http://localhost').searchParams.get('ids').split(',');
    return { ok: true, status: 200, text: async () => JSON.stringify({ total: asked.length, items: asked.map((id) => ({ id, classes: [] })) }) };
  };
  const g = openMapGallery({
    projectId: 3, ids: ids(1000), title: 'Cluster 1',
    bulk: { project: () => ({ task: 'classification', capabilities: CAPABILITIES.classification, classes: ['cat'] }), changed: () => {} },
  });
  for (let n = 0; n < 6; n++) await flush();
  assert.equal(most, 4);
  g.close();
});

test('#3985: PgDn and PgUp move a screen of tiles, stopping at the ends', () => {
  const g = open();
  key(g.node.querySelector('.mgal-tile[tabindex="0"]'), 'PageDown');
  assert.equal(document.activeElement.dataset.id, 'a3', 'one row of four (no layout here): the last tile');
  key(document.activeElement, 'PageUp');
  assert.equal(document.activeElement.dataset.id, 'a0');
  g.close();
});
