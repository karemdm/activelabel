import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { seriesTable, tableRows, tableToggle } = await import('../../../../src/activelabel/web/static/js/cv/training/chart_table.js');

setMessages({ 'tr.chart_epoch': 'Epoch', 'tr.chart_table': 'View as a table', 'tr.chart_hide_table': 'Hide the table' }, 'en');
const TRAIN = { name: 'Training', points: [[1, 1.2], [2, 0.61], [3, 0.42]] };
const VAL = { name: 'Validation', points: [[1, 1.3], [2, 0.7], [3, null], [4, 0.5]] };

test('#4103: tableRows has one row per epoch with a value, and an empty cell where a series has none', () => {
  assert.deepEqual(tableRows([TRAIN, VAL]), [
    { epoch: 1, values: [1.2, 1.3] }, { epoch: 2, values: [0.61, 0.7] }, { epoch: 3, values: [0.42, null] }, { epoch: 4, values: [null, 0.5] },
  ]);
});

test('#4103: seriesTable has the epoch then each series, with the values written as the chart writes them', () => {
  const frame = seriesTable('Loss', [TRAIN, VAL], (v) => v.toFixed(2));
  assert.deepEqual([...frame.querySelectorAll('thead th')].map((th) => th.textContent), ['Epoch', 'Training', 'Validation']);
  assert.deepEqual([...frame.querySelectorAll('tbody tr')].map((tr) => [...tr.children].map((c) => c.textContent)),
    [['1', '1.20', '1.30'], ['2', '0.61', '0.70'], ['3', '0.42', '—'], ['4', '—', '0.50']]);
  assert.equal(frame.querySelector('caption').textContent, 'Loss');
});

test('#4103: the button shows and hides the table, names what it does with the chart, and a keyed table stays open when drawn again', () => {
  const frame = seriesTable('Loss', [TRAIN], String);
  const toggle = tableToggle(frame, 'Loss', 'loss');
  assert.equal(frame.hidden, true);
  assert.equal(toggle.textContent, 'View as a table');
  assert.equal(toggle.getAttribute('aria-controls'), frame.id);
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  toggle.click();
  assert.equal(frame.hidden, false);
  assert.equal(toggle.textContent, 'Hide the table');
  assert.equal(toggle.getAttribute('aria-label'), 'Hide the table: Loss');
  const again = seriesTable('Loss', [TRAIN], String);
  assert.equal(tableToggle(again, 'Loss', 'loss').getAttribute('aria-expanded'), 'true', 'drawn again, it is still open');
  assert.equal(again.hidden, false);
  toggle.click();
  const third = seriesTable('Loss', [TRAIN], String);
  tableToggle(third, 'Loss', 'loss');
  assert.equal(third.hidden, true, 'closed, it stays closed');
  const other = seriesTable('LR', [TRAIN], String);
  tableToggle(other, 'LR');
  assert.equal(other.hidden, true);
});
