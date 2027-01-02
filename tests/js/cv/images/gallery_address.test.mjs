import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/projects/3?task=2&lang=en#images/gallery' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
globalThis.history = window.history; globalThis.location = window.location;
const { galleryFromSearch, galleryToUrl, splitKey, splitOf, withGallery, withoutGallery } = await import('../../../../src/activelabel/web/static/js/cv/images/gallery_address.js');
const { noFilters } = await import('../../../../src/activelabel/web/static/js/cv/images/gallery_filters.js');

const state = (over = {}, sort = '', page = 0, split = null) => ({ filters: { ...noFilters(), ...over }, sort, page, split });

test('no filter, no order, the first page: nothing in the address, and what is not the gallery stays', () => {
  assert.equal(withGallery('', state()), '');
  assert.equal(withGallery('?task=2&lang=en', state()), '?task=2&lang=en');
});

test('every filter, the order and the page go into the address and come back the same', () => {
  const shown = state({ annotated: ['yes', 'pre'], issue: true, flagged: true, classes: ['a b', 'c,d'], tags: ['night', 'a b'], size: ['tiny'], objects: '2-3', scope: 'cluster:1', name: 'dog' }, 'name', 2);
  const search = withGallery('?task=2&job=1', shown);
  assert.match(search, /^\?task=2&job=1&/);
  assert.match(search, /page=3/);
  assert.deepEqual(galleryFromSearch(search), shown);
});

test('the gallery parameters are replaced, not added, and the first page is not written', () => {
  const once = withGallery('?lang=pt', state({ classes: ['a'] }, '', 4));
  const twice = withGallery(once, state({ classes: ['b'] }, '', 0));
  assert.equal(twice, '?lang=pt&class=b');
});

test('a value the gallery does not know is ignored', () => {
  const read = galleryFromSearch('?annotated=maybe&annotated=no&size=huge&objects=9&scope=oops&sort=random&page=-3&class=&name=%20%20');
  assert.deepEqual(read, { filters: { ...noFilters(), annotated: ['no'] }, sort: '', page: 0, split: null });
  assert.equal(galleryFromSearch('?page=abc').page, 0);
  assert.equal(galleryFromSearch('?page=1').page, 0);
  assert.equal(galleryFromSearch('?scope=none&objects=0').filters.objects, '0');
  assert.equal(galleryFromSearch('?scope=group:ab12').filters.scope, 'group:ab12');
});

test('galleryToUrl replaces the entry of the history and keeps the path, the hash and the other parameters', () => {
  const before = window.history.length;
  galleryToUrl(state({ classes: ['a'] }, '', 1));
  assert.equal(window.location.pathname + window.location.search + window.location.hash, '/projects/3?task=2&lang=en&class=a&page=2#images/gallery');
  galleryToUrl(state());
  assert.equal(window.location.search, '?task=2&lang=en');
  assert.equal(window.history.length, before);
});

test('every order of the sort menu, "most recent first" too, survives a reload', () => {
  for (const sort of ['added', 'added_desc', 'name', 'objects']) {
    assert.equal(galleryFromSearch(withGallery('', state({}, sort))).sort, sort);
  }
});

test('#4394: the part of a dataset version goes into the address and comes back, a fold from 1', () => {
  const train = { n: 3, part: 'train', fold: null };
  const fold = { n: 3, part: null, fold: 1 };
  assert.equal(withGallery('?lang=en', state({}, '', 0, train)), '?lang=en&split=3%3Atrain');
  assert.deepEqual(galleryFromSearch(withGallery('', state({}, '', 0, train))).split, train);
  assert.equal(splitKey(fold), '3:fold2');
  assert.deepEqual(galleryFromSearch(withGallery('', state({}, '', 2, fold))), state({}, '', 2, fold));
  assert.equal(withGallery('?split=3%3Atrain', state()), '', 'no part: the parameter is taken out');
  assert.deepEqual(['3:val', '3:test'].map((k) => splitOf(k).part), ['val', 'test']);
  assert.deepEqual(splitOf(splitKey({ n: 3, part: 'none', fold: null })), { n: 3, part: 'none', fold: null }, '#4600: outside the version');
  for (const bad of ['', 'train', '3:', '3:other', 'x:train', '3:fold0', null]) assert.equal(splitOf(bad), null, String(bad));
});

test('#4597: a step opened from the gallery keeps nothing of it in the address, only what is not the gallery\'s', () => {
  const search = '?lang=en&page=2&class=cat&tag=a&scope=cluster%3A3&split=1%3Atrain&sort=name&view=v001&task=2&job=3&ids=a%2Cb&text=dog&more=3&image=a';
  assert.equal(withoutGallery(search), '?lang=en');
  assert.equal(withoutGallery('?page=2'), '');
  assert.equal(withoutGallery(''), '');
});
