import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { bestOf, dataTable, dateCell, nextSort, sortRows, tableDate } = await import('../../../src/activelabel/web/static/js/shell/data_table.js');

setMessages({ 'dt.best': 'Best' }, 'en');
const score = { key: 'score', label: 'Score', numeric: true, best: 'max', value: (r) => r.score };
const name = { key: 'name', label: 'Name', value: (r) => r.name };
const ROWS = [{ name: 'b', score: 0.5 }, { name: 'A10', score: null }, { name: 'a2', score: 0.9 }, { name: 'c', score: 0.5 }];

test('#866: sortRows sorts numbers and texts both ways, keeps ties in order and empty values last', () => {
  assert.deepEqual(sortRows(ROWS, score, 'descending').map((r) => r.name), ['a2', 'b', 'c', 'A10']);
  assert.deepEqual(sortRows(ROWS, score, 'ascending').map((r) => r.name), ['b', 'c', 'a2', 'A10']);
  assert.deepEqual(sortRows(ROWS, name, 'ascending').map((r) => r.name), ['a2', 'A10', 'b', 'c']);   // numbers inside names, any case
  assert.deepEqual(sortRows(ROWS, null, 'ascending'), ROWS);
});

test('#866: the best value needs two numbers; a head click flips the sorted column, else numbers go largest first', () => {
  assert.equal(bestOf(ROWS, score), 0.9);
  assert.equal(bestOf(ROWS, { ...score, best: 'min' }), 0.5);
  assert.equal(bestOf([{ score: 1 }], score), null);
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

test('#1433: dateCell writes "dd/mm hh:mm" with the full date as the tooltip, and a dash for a bad date', () => {
  const now = new Date();
  const cell = dateCell(new Date(now.getFullYear(), 11, 13, 14, 5).toISOString());
  assert.match(cell.textContent, /^(13\/12|12\/13) 14:05$/);
  assert.ok(cell.title.length > 8);
  assert.equal(dateCell('nope'), '—');
  assert.equal(dateCell(null), '—');
  assert.equal(tableDate('nope').date, '');
});

test('#1433: a menu column is the 44 px action column of the row', () => {
  const box = dataTable({ columns: [{ key: 'a', label: 'A', value: (r) => r.a }, { key: 'go', menu: true, label: 'Go', cell: () => 'x' }], rows: [{ a: 1 }] });
  assert.ok(box.querySelector('th.dt-menu'));
  assert.ok(box.querySelector('td.dt-menu'));
});

test('#1433: rowDetail puts a box under its row over all the columns, and only for the rows that have one', () => {
  const columns = [{ key: 'a', label: 'A', value: (r) => r.a }, { key: 'b', label: 'B', value: (r) => r.b }];
  const rows = [{ a: 1, b: 2, more: true }, { a: 3, b: 4 }];
  const box = dataTable({ columns, rows, rowKey: (r) => String(r.a), rowDetail: (r) => (r.more ? document.createElement('p') : null) });
  const trs = [...box.querySelectorAll('tbody tr')];
  assert.equal(trs.length, 3);
  assert.equal(trs[1].className, 'dt-detail');
  assert.equal(trs[1].querySelector('td').getAttribute('colspan'), '2');
  assert.equal(trs[1].dataset.detail, '1');
  assert.equal(trs[2].dataset.key, '3');
});

test('#1701: presorted rows (a page sorted by the server) keep their order and the head still says the sort', () => {
  const box = dataTable({ columns: [name, score], rows: ROWS, sort: { key: 'score', dir: 'descending' }, presorted: true, rowKey: (r) => r.name });
  assert.deepEqual([...box.querySelectorAll('tbody tr')].map((tr) => tr.getAttribute('data-key')), ROWS.map((r) => r.name));
  assert.equal(box.querySelector('th[aria-sort]').getAttribute('aria-sort'), 'descending');
});
