import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { pager, shownPages } = await import('../../../src/activelabel/web/static/js/shell/pager.js');

setMessages({ 'grid.range': '{from}–{to} of {total}', 'grid.pages': 'Pages', 'grid.prev': 'Previous page', 'grid.next': 'Next page' }, 'en');

test('shownPages: the first, the last and the pages around the current one, with gaps', () => {
  assert.deepEqual(shownPages(0, 1), [0]);
  assert.deepEqual(shownPages(0, 3), [0, 1, 2]);
  assert.deepEqual(shownPages(0, 4), [0, 1, 2, 3], 'a gap of one page shows the page');
  assert.deepEqual(shownPages(5, 10), [0, null, 4, 5, 6, null, 9]);
  assert.deepEqual(shownPages(9, 10), [0, null, 8, 9]);
  assert.deepEqual(shownPages(1, 10), [0, 1, 2, null, 9]);
});

test('pager: the range, the current page marked and a click asks for that page', () => {
  const asked = [];
  const node = pager({ id: 'pg', page: 1, size: 50, total: 198, onGo: (p) => asked.push(p) });
  assert.equal(node.id, 'pg');
  assert.equal(node.querySelector('.pager-range').textContent, '51–100 of 198');
  const buttons = [...node.querySelectorAll('button')];
  assert.deepEqual(buttons.map((b) => b.textContent), ['‹', '1', '2', '3', '4', '›']);
  assert.equal(node.querySelector('[aria-current="page"]').textContent, '2');
  buttons[0].click();
  buttons.at(-1).click();
  buttons[4].click();
  assert.deepEqual(asked, [0, 2, 3]);
});

test('pager: the first and last pages disable previous and next; one page shows no pager (#3772)', () => {
  const first = pager({ page: 0, size: 50, total: 120, onGo: () => {} });
  assert.equal(first.querySelector('[aria-label="Previous page"]').disabled, true);
  const last = pager({ page: 2, size: 50, total: 120, onGo: () => {} });
  assert.equal(last.querySelector('[aria-label="Next page"]').disabled, true);
  assert.equal(pager({ page: 0, size: 50, total: 7, onGo: () => {} }), null);
  assert.equal(pager({ page: 0, size: 50, total: 50, onGo: () => {} }), null);
  assert.equal(pager({ page: 0, size: 50, total: 0, onGo: () => {} }), null);
});

test('#3688: the page size select shows once the list is longer than the smallest size, and tells the size chosen', () => {
  const sizes = [];
  setMessages({ 'grid.range': '{from}–{to} of {total}', 'grid.pages': 'Pages', 'grid.per_page': 'Per page' }, 'en');
  const none = pager({ page: 0, size: 60, total: 50, onGo: () => {}, sizes: [60, 120], onSize: (n) => sizes.push(n) });
  assert.equal(none, null, 'a list that fits the smallest size has no pager and no select');
  const one = pager({ page: 0, size: 120, total: 100, onGo: () => {}, sizes: [60, 120], onSize: (n) => sizes.push(n) });
  assert.equal(one.querySelector('button'), null, 'one page of a longer list keeps the select, not the page buttons');
  assert.ok(one.querySelector('.pager-size select'));
  const node = pager({ page: 0, size: 60, total: 130, onGo: () => {}, sizes: [60, 120], onSize: (n) => sizes.push(n) });
  const select = node.querySelector('.pager-size select');
  assert.equal(select.value, '60');
  select.value = '120';
  select.dispatchEvent(new window.Event('change'));
  assert.deepEqual(sizes, [120]);
});
