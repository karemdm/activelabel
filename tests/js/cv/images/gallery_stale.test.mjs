import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { knownClasses, renamedTags, sayDropped, splitExists } = await import('../../../../src/activelabel/web/static/js/cv/images/gallery_stale.js');

setMessages({ 'gal.filter_gone': 'Removed from the filter because it no longer exists: {names}.', 'ds.fold': 'Fold {n}' }, 'en');

const versions = [{ version: 2, sizes: { train: 8, val: 2, test: 1 } }, { version: 1, sizes: { folds: [3, 3], test: 0 } }];

test('a part of a version exists only while the version and that part are there (#4532)', () => {
  assert.equal(splitExists(null, versions), true);
  assert.equal(splitExists({ n: 2, part: null, fold: null }, versions), true);
  assert.equal(splitExists({ n: 2, part: 'val', fold: null }, versions), true);
  assert.equal(splitExists({ n: 1, part: null, fold: 1 }, versions), true);
  assert.equal(splitExists({ n: 9, part: 'train', fold: null }, versions), false, 'a deleted version');
  assert.equal(splitExists({ n: 1, part: null, fold: 4 }, versions), false, 'a fold the version does not have');
  assert.equal(splitExists({ n: 1, part: 'test', fold: null }, versions), false, 'an empty test part');
  assert.equal(splitExists({ n: 1, part: 'none', fold: null }, versions), true, '#4600: the images outside a version');
  assert.equal(splitExists({ n: 9, part: 'none', fold: null }, versions), false, '#4600: outside a deleted version');
});

test('the classes the project no longer has leave the filter (#4532)', () => {
  assert.deepEqual(knownClasses(['cat', 'dog', 'old'], ['cat', 'dog']), { kept: ['cat', 'dog'], dropped: ['old'] });
  assert.deepEqual(knownClasses([], ['cat']), { kept: [], dropped: [] });
});

test('a renamed tag takes the place of the old one, joined when both were there', () => {
  assert.deepEqual(renamedTags(['a', 'b'], 'a', 'c'), ['c', 'b']);
  assert.deepEqual(renamedTags(['a', 'b'], 'a', 'b'), ['b']);
  assert.equal(renamedTags(['b'], 'a', 'c'), null);
});

test('what left the filter is said once, and nothing is said when nothing left', () => {
  document.body.replaceChildren(Object.assign(document.createElement('div'), { id: 'toasts' }));
  sayDropped([]);
  assert.equal(document.body.textContent, '');
  sayDropped(['Split v9', 'old']);
  assert.match(document.body.textContent, /no longer exists: Split v9, old\./);
});
