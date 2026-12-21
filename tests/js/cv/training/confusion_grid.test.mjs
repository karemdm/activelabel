import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { confusionGrid } = await import('../../../../src/activelabel/web/static/js/cv/training/confusion_grid.js');
setMessages({ 'tr.confusion': 'Confusion matrix', 'tr.actual_vs_pred': 'Actual / predicted' }, 'en');

test('confusionGrid: a row and a column per class shown, the diagonal marked, empty cells dotted and shaded by the row share', () => {
  const grid = confusionGrid(['a', 'b', 'c'], [[8, 2, 0], [0, 10, 0], [0, 0, 0]], [0, 1]);
  assert.equal(grid.querySelectorAll('tbody tr').length, 2);
  assert.deepEqual([...grid.querySelectorAll('thead th')].map((th) => th.textContent), ['Actual / predicted', 'a', 'b']);
  assert.equal(grid.querySelectorAll('td.diag').length, 2);
  const cells = [...grid.querySelectorAll('td')];
  assert.equal(cells[0].style.getPropertyValue('--share'), '44%');   // 8 of 10 in the row, 55% at most
  assert.equal(cells[2].textContent, '·');
  assert.ok(cells[2].classList.contains('zero'));
  assert.equal(cells[1].getAttribute('title'), 'a → b: 2');
});

test('confusionGrid: the shares of a row count every cell of the row, also the classes not shown', () => {
  const grid = confusionGrid(['a', 'b'], [[5, 5], [0, 0]], [0]);
  assert.equal(grid.querySelector('td').style.getPropertyValue('--share'), '28%');   // 5 of 10, not 5 of 5
});

test('confusionGrid: the table is named by an aria-label, not by a caption that repeats the heading above it', () => {
  const grid = confusionGrid(['a', 'b'], [[1, 0], [0, 1]], [0, 1]);
  assert.equal(grid.querySelector('caption'), null);
  assert.ok(grid.querySelector('table').getAttribute('aria-label'));
});
