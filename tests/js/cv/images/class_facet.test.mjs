import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { PAGE, classFacet, freshClassUi, splitClasses } = await import('../../../../src/activelabel/web/static/js/cv/images/class_facet.js');
setMessages({
  'gal.classes_search': 'Search class', 'gal.classes_empty_one': '{n} class without images', 'gal.classes_empty_other': '{n} classes without images',
  'gal.classes_more_one': 'Show {n} more class', 'gal.classes_more_other': 'Show {n} more classes', 'gal.classes_none': 'No class with {name}.', 'gal.classes_shown': 'Showing {n} of {total}',
}, 'en');

const names = Array.from({ length: 300 }, (_, i) => `c${i}`);
const counts = Object.fromEntries(names.map((c, i) => [c, i < 12 ? 12 - i + 1 : 0]));
const make = (o = {}) => classFacet({
  classes: names, ui: freshClassUi(), count: (c) => counts[c], checked: () => false,
  row: (c) => { const d = document.createElement('div'); d.className = 'row'; d.textContent = c; return d; }, ...o,
});

test('#1679: classes sorted by images, the empty ones folded under one line', () => {
  const split = splitClasses(['a', 'b', 'c'], (c) => ({ a: 1, b: 5, c: 0 })[c], () => false, '');
  assert.deepEqual(split, { used: ['b', 'a'], empty: ['c'] });
  const box = make();
  assert.equal(box.querySelectorAll('.gf-classes > .row').length, 12);
  assert.equal(box.querySelector('.gf-empty summary').textContent, '288 classes without images');
  assert.equal(box.querySelector('.gf-empty').open, false);
});

test('#1679: a checked class stays listed even with no images; the unknown counts are not folded', () => {
  assert.deepEqual(splitClasses(['a', 'b'], () => 0, (c) => c === 'b', '').used, ['b']);
  assert.deepEqual(splitClasses(['a', 'b'], () => null, () => false, '').empty, []);
});

test('#1679: the search finds a class by part of the name, empty ones too', () => {
  const box = make();
  const input = box.querySelector('input');
  input.value = 'C29';
  input.dispatchEvent(new window.Event('input'));
  assert.equal(box.querySelectorAll('.row').length, 11);   // c29 and c290..c299
  assert.equal(box.querySelector('.gf-empty'), null);
  input.value = 'zzz';
  input.dispatchEvent(new window.Event('input'));
  assert.ok(box.querySelector('.gf-none'));
});

test('#1679: a long list shows in pages with Show more', () => {
  const all = Object.fromEntries(names.map((c) => [c, 1]));
  const box = make({ count: (c) => all[c] });
  assert.equal(box.querySelectorAll('.gf-classes > .row').length, PAGE);
  assert.equal(box.querySelector('.gf-more').textContent, `Show ${300 - PAGE} more classes`);
  box.querySelector('.gf-more').click();
  assert.equal(box.querySelectorAll('.gf-classes > .row').length, PAGE * 2);
});

test('#1679: few classes get no search box', () => {
  assert.equal(make({ classes: ['a', 'b'] }).querySelector('input'), null);
});

test('#1890: the folded empty classes are drawn only when the fold opens, a page at a time; the line says N of M', () => {
  const box = make();
  const fold = box.querySelector('.gf-empty');
  assert.equal(fold.querySelectorAll('.row').length, 0, 'nothing drawn while folded');
  fold.open = true;
  fold.dispatchEvent(new window.Event('toggle'));
  const open = box.querySelector('.gf-empty');
  assert.equal(open.open, true);
  assert.equal(open.querySelectorAll('.row').length, PAGE);
  assert.equal(open.querySelector('.gf-more').textContent, `Show ${288 - PAGE} more classes`);
  const all = Object.fromEntries(names.map((c) => [c, 1]));
  const long = make({ count: (c) => all[c] });
  assert.equal(long.querySelector('.gf-shown').textContent, `Showing ${PAGE} of 300`);
});
