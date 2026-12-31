import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Element: window.Element, HTMLElement: window.HTMLElement, localStorage: window.localStorage, location: window.location, history: window.history })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');

const { ROWS_PAGE, classTable, matching, moved } = await import('../../../../src/activelabel/web/static/js/cv/project/class_table.js');

setMessages({ 'ps.classes_title': 'Classes', 'ps.col_order': 'Order', 'ps.col_color': 'Color', 'ps.col_name': 'Name', 'ps.col_images': 'Images', 'ps.col_objects': 'Objects', 'ps.col_actions': 'Actions',
  'ps.handle': 'Reorder {name}', 'ps.name_of': 'Name of {name}', 'ps.merge_named': 'Merge {name} into…', 'ps.move_up': 'Move {name} up', 'ps.move_down': 'Move {name} down', 'ps.move_end': 'Already at the end.', 'ps.move_filtered': 'Clear the search.', 'ps.merge_only': 'No other class.', 'ps.delete_named': 'Delete {name}', 'ps.color_of': 'Color of {name}' }, 'en');

test('moved and matching are plain list helpers', () => {
  assert.deepEqual(moved(['a', 'b', 'c'], 0, 2), ['b', 'c', 'a']);
  assert.deepEqual(moved(['a', 'b', 'c'], 2, -5), ['c', 'a', 'b']);
  assert.deepEqual(matching(['Pássaro', 'Gato'], 'pass'), ['Pássaro']);
  assert.deepEqual(matching(['a', 'b'], ' '), ['a', 'b']);
});

const make = (query = '') => {
  const calls = [];
  const on = { recolor: (...a) => calls.push(['recolor', ...a]), rename: (n, to, undo) => calls.push(['rename', n, to, undo]), remove: (n) => calls.push(['remove', n]), merge: (n) => calls.push(['merge', n]), move: (f, to) => calls.push(['move', f, to]) };
  const table = classTable({ classes: ['cat', 'dog'], colors: { dog: '#112233' }, counts: { images: { cat: 3 }, objects: { cat: 5 } }, query, on });
  document.body.replaceChildren(table);
  return { table, calls };
};

test('a row has the colour, the name in an input, the counts and the handle', () => {
  const { table } = make();
  const rows = [...table.querySelectorAll('tbody tr')];
  assert.equal(rows.length, 2);
  assert.equal(rows[0].querySelector('.ps-name-input').value, 'cat');
  assert.equal(rows[0].querySelector('.ps-swatch').style.getPropertyValue('--c'), 'var(--cat-1)');
  assert.equal(rows[1].querySelector('.ps-swatch').style.getPropertyValue('--c'), '#112233');
  assert.deepEqual([...rows[0].querySelectorAll('td.num')].map((td) => td.textContent), ['3', '5']);
  assert.deepEqual([...rows[1].querySelectorAll('td.num')].map((td) => td.textContent), ['0', '0']);
  assert.ok(rows[0].querySelector('.ps-grip'));
});

test('the Objects column is marked, so a phone can hide it and the page does not scroll sideways (#1514)', () => {
  const { table } = make();
  assert.equal(table.querySelectorAll('th.ps-col-objects').length, 1);
  assert.equal(table.querySelectorAll('td.ps-col-objects').length, 2);
});

test('editing the name renames on change, an empty or equal name does nothing, a refused name is said beside it, Esc undoes', () => {
  const { table, calls } = make();
  const input = table.querySelector('.ps-name-input');
  input.value = ' kitten ';
  input.dispatchEvent(new window.Event('change'));
  assert.deepEqual(calls.map((c) => c.slice(0, 3)), [['rename', 'cat', 'kitten']]);
  calls[0][3]('That name is taken.');   // a refused name: said under the field, the typed text stays
  assert.equal(input.value, ' kitten ');
  assert.equal(input.getAttribute('aria-invalid'), 'true');
  assert.equal(input.parentElement.querySelector('.field-error').textContent, 'That name is taken.');
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
  assert.equal(input.value, 'cat');
  assert.equal(input.parentElement.querySelector('.field-error').hidden, true);
  input.value = '';
  input.dispatchEvent(new window.Event('change'));
  assert.equal(calls.length, 1);
  assert.equal(input.value, 'cat');
});

test('the handle moves a class with the arrow keys, but not past the ends', () => {
  const { table, calls } = make();
  const grips = table.querySelectorAll('.ps-grip');
  grips[0].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
  assert.equal(calls.length, 0);
  grips[0].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  assert.deepEqual(calls, [['move', 0, 1]]);
});

test('while the search filters, the rows have no handle (the order is of the whole list)', () => {
  const { table } = make('do');
  assert.equal(table.querySelectorAll('tbody tr').length, 1);
  assert.equal(table.querySelector('.ps-grip'), null);
});

test('#4066: each row has up, down, Merge into… and delete in sight, and no menu; the ends and a search turn the moves off', () => {
  const { table, calls } = make();
  const rows = [...table.querySelectorAll('tbody tr')];
  assert.equal(table.querySelector('.ps-menu, .menu-wrap'), null, 'no ⋯ menu');
  const first = rows[0];
  assert.deepEqual([...first.querySelectorAll('.ps-col-menu button')].map((x) => x.getAttribute('aria-label')), ['Move cat up', 'Move cat down', 'Merge cat into…', 'Delete cat']);
  assert.equal(first.querySelector('.ps-up').getAttribute('aria-disabled'), 'true', 'the first class cannot go up');
  assert.equal(first.querySelector('.ps-up').title, 'Already at the end.');
  first.querySelector('.ps-up').click();
  assert.deepEqual(calls, [], 'an off button does nothing');
  first.querySelector('.ps-down').click();
  first.querySelector('.ps-merge').click();
  first.querySelector('.ps-delete').click();
  rows[1].querySelector('.ps-up').click();
  assert.deepEqual(calls, [['move', 0, 1], ['merge', 'cat'], ['remove', 'cat'], ['move', 1, 0]]);
  assert.equal(rows.at(-1).querySelector('.ps-down').getAttribute('aria-disabled'), 'true', 'the last class cannot go down');
  const { table: found } = make('do');
  assert.equal(found.querySelector('.ps-up').title, 'Clear the search.', 'a filtered list hides the neighbours: no move');
  const one = classTable({ classes: ['cat'], colors: {}, counts: null, query: '', on: { recolor() {}, rename() {}, remove() {}, merge() {}, move() {} } });
  assert.equal(one.querySelector('.ps-merge').getAttribute('aria-disabled'), 'true', 'nothing to merge into');
});

test('#1890: a long list draws one page of rows, and the rows keep their place in the whole list', () => {
  const classes = Array.from({ length: ROWS_PAGE * 3 }, (_, i) => `c${i}`);
  const calls = [];
  const on = { recolor: () => {}, rename: () => {}, remove: () => {}, merge: () => {}, move: (f, to) => calls.push([f, to]) };
  const table = classTable({ classes, colors: {}, counts: null, query: '', on });
  assert.equal(table.querySelectorAll('tbody tr').length, ROWS_PAGE);
  const more = classTable({ classes, colors: {}, counts: null, query: '', limit: ROWS_PAGE * 2, on });
  assert.equal(more.querySelectorAll('tbody tr').length, ROWS_PAGE * 2);
  const found = classTable({ classes, colors: {}, counts: null, query: 'c29', limit: ROWS_PAGE, on });   // the search reads the whole list, not the page
  assert.deepEqual([...found.querySelectorAll('tbody tr')].map((r) => r.dataset.class), ['c29', 'c290', 'c291', 'c292', 'c293', 'c294', 'c295', 'c296', 'c297', 'c298', 'c299']);
  document.body.replaceChildren(table);
  const grip = table.querySelectorAll('.ps-grip')[5];
  grip.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
  assert.deepEqual(calls, [[5, 6]]);
});

test('#2056: Enter on a refused name asks again with the same text and keeps the focus; one Enter then Tab asks once', () => {
  const { table, calls } = make();
  document.body.append(table);
  const input = table.querySelector('.ps-name-input');
  const enter = () => input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
  input.focus();
  input.value = 'dog';
  enter();   // the first Enter leaves the field, as before: the change event sends the name
  input.dispatchEvent(new window.Event('change'));
  assert.equal(calls.length, 1);
  calls[0][3]('That name is taken.');
  input.focus();
  enter();   // no change event comes for the same text: Enter asks by itself
  assert.equal(calls.length, 2, 'the refused name is asked again');
  assert.deepEqual(calls[1].slice(0, 3), ['rename', 'cat', 'dog']);
  assert.equal(document.activeElement, input, 'the focus stays on the field');
  input.dispatchEvent(new window.Event('change'));   // leaving the field afterwards does not ask a third time
  assert.equal(calls.length, 2);
  table.remove();
});

test('the targets of a regression project have no Objects column: it would repeat Images', () => {
  const on = { recolor() {}, rename() {}, remove() {}, merge() {}, move() {} };
  const table = classTable({ classes: ['age'], colors: {}, counts: { images: { age: 3 }, objects: { age: 3 } }, query: '', on, targets: true });
  assert.equal(table.querySelectorAll('.ps-col-objects').length, 0);
  assert.deepEqual([...table.querySelectorAll('thead th')].map((th) => th.textContent), ['Order', 'Color', 'Name', 'Images', 'Actions']);
  assert.deepEqual([...table.querySelectorAll('td.num')].map((td) => td.textContent), ['3']);
  assert.equal(table.querySelector('tbody tr').textContent.includes('null'), false, 'no stray text in the row');
});

test('#2636: a classification project (one class per image) has no Objects column either: it would repeat Images', () => {
  const on = { recolor() {}, rename() {}, remove() {}, merge() {}, move() {} };
  const table = classTable({ classes: ['cat'], colors: {}, counts: { images: { cat: 3 }, objects: { cat: 3 } }, query: '', on, single: true });
  assert.equal(table.querySelectorAll('.ps-col-objects').length, 0);
  assert.deepEqual([...table.querySelectorAll('thead th')].map((th) => th.textContent), ['Order', 'Color', 'Name', 'Images', 'Actions']);
  assert.equal(table.querySelectorAll('.ps-col-menu .ps-merge').length, 1, 'a class of a classification project merges');
});
