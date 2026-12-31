import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { fmtDateTime, setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { dataTable, dateCell, nextSort, sortRows } = await import('../../../src/activelabel/web/static/js/shell/data_table.js');

setMessages({ 'dt.best': 'Best' }, 'en');
const score = { key: 'score', label: 'Score', numeric: true, starred: (r) => r.name === 'a2', value: (r) => r.score };
const name = { key: 'name', label: 'Name', value: (r) => r.name };
const ROWS = [{ name: 'b', score: 0.5 }, { name: 'A10', score: null }, { name: 'a2', score: 0.9 }, { name: 'c', score: 0.5 }];

test('#866: sortRows sorts numbers and texts both ways, keeps ties in order and empty values last', () => {
  assert.deepEqual(sortRows(ROWS, score, 'descending').map((r) => r.name), ['a2', 'b', 'c', 'A10']);
  assert.deepEqual(sortRows(ROWS, score, 'ascending').map((r) => r.name), ['b', 'c', 'a2', 'A10']);
  assert.deepEqual(sortRows(ROWS, name, 'ascending').map((r) => r.name), ['a2', 'A10', 'b', 'c']);   // numbers inside names, any case
  assert.deepEqual(sortRows(ROWS, null, 'ascending'), ROWS);
});

test('#4102: a row whose value does not rank goes after the others in both directions, before the empty ones', () => {
  const marked = { ...score, last: (r) => r.name === 'a2' };
  assert.deepEqual(sortRows(ROWS, marked, 'descending').map((r) => r.name), ['b', 'c', 'a2', 'A10']);
  assert.deepEqual(sortRows(ROWS, marked, 'ascending').map((r) => r.name), ['b', 'c', 'a2', 'A10']);
});

test('#866: a head click flips the sorted column, else numbers go largest first', () => {
  assert.deepEqual(nextSort(null, score), { key: 'score', dir: 'descending' });
  assert.deepEqual(nextSort(null, name), { key: 'name', dir: 'ascending' });
  assert.deepEqual(nextSort({ key: 'score', dir: 'descending' }, score), { key: 'score', dir: 'ascending' });
});

test('#866: the table says its sort with aria-sort, sorts on a click of the head and stars the best value', () => {
  let sort = { key: 'score', dir: 'descending' };
  const draw = () => dataTable({ columns: [name, score, { key: 'x', label: 'X', secondary: true, cell: () => 'x' }], rows: ROWS, sort, onSort: (s) => { sort = s; }, rowKey: (r) => r.name, caption: 'Rows' });
  const box = draw();
  const heads = box.querySelectorAll('thead th');
  assert.equal(heads[1].getAttribute('aria-sort'), 'descending');
  assert.equal(heads[0].hasAttribute('aria-sort'), false);
  assert.equal(heads[2].querySelector('button'), null);   // no value: no sort
  assert.ok(heads[2].classList.contains('dt-secondary'));
  assert.deepEqual([...box.querySelectorAll('tbody tr')].map((tr) => tr.dataset.key), ['a2', 'b', 'c', 'A10']);
  assert.equal(box.querySelectorAll('.dt-best').length, 1);
  assert.ok(box.querySelector('tr[data-key="a2"] .dt-best'));
  assert.ok(box.querySelector('tbody td.num'));
  assert.equal(box.querySelector('caption').textContent, 'Rows');
  heads[0].querySelector('button').click();
  assert.deepEqual(sort, { key: 'name', dir: 'ascending' });
  assert.equal(draw().querySelector('thead th').getAttribute('aria-sort'), 'ascending');
});

test('#1433, #2160: dateCell writes the moment as fmtDateTime does, with the full date as the tooltip, and a dash for a bad date', () => {
  const iso = new Date(2026, 11, 13, 14, 5).toISOString();
  const cell = dateCell(iso);
  assert.ok(cell.textContent.startsWith(fmtDateTime(iso)));
  assert.match(cell.textContent, /^Dec 13, 2026, 2:05 PM(?= \()/);
  assert.ok(cell.title.includes('2:05:00'));
  assert.equal(dateCell('nope'), '—');
  assert.equal(dateCell(null), '—');
});

test('#2270: subRows put rows under a row with a cell under each head, or one box over all of them', () => {
  const table = dataTable({
    columns: [name, score], rows: [{ name: 'a', score: 1 }, { name: 'b', score: 2 }], rowKey: (r) => r.name,
    subRows: (r) => (r.name === 'a' ? [{ key: '1', className: 'x', cells: { score: '1/2' } }, { key: 'more', full: 'more' }] : null),
  });
  assert.deepEqual([...table.querySelectorAll('tbody tr')].map((tr) => tr.dataset.key || `sub:${tr.dataset.sub}`), ['a', 'sub:1', 'sub:more', 'b']);
  const [first, more] = table.querySelectorAll('tr.dt-sub');
  assert.equal(first.querySelectorAll('td').length, 2);
  assert.equal(first.querySelector('[data-col="score"]').textContent, '1/2');
  assert.equal(first.querySelector('[data-col="name"]').textContent, '');
  assert.equal(more.querySelector('td').getAttribute('colspan'), '2');
});

test('a11y round 2: after a head sort redraws the table, the keyboard returns to the new button of the same column', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  let sort = null;
  const draw = () => host.replaceChildren(dataTable({ columns: [name, score], rows: ROWS, sort, className: 'focus-table', onSort: (s) => { sort = s; draw(); } }));
  draw();
  const button = host.querySelector('[data-sort="score"]');
  button.focus();
  button.click();   // the redraw removed the focused button: the focus is on the page body until the next tick
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(document.activeElement, host.querySelector('[data-sort="score"]'));
  assert.notEqual(document.activeElement, button);
  host.remove();
});
