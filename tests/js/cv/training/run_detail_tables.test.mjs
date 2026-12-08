import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { confusionTable, perClassTable, partResults, toYaml } = await import('../../../../src/activelabel/web/static/js/cv/training/run_detail_tables.js');
const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
setMessages(en, 'en');

test('toYaml: scalars, quoted words, lists, nested maps and empty maps', () => {
  const text = toYaml({ model: 'yolo', epochs: 10, ema: true, name: 'yes', note: 'a b', lr: [0.1, 'x'], aug: { flip: true, none: {} }, gone: null });
  assert.equal(text, ['model: yolo', 'epochs: 10', 'ema: true', 'name: "yes"', 'note: "a b"', 'lr: [0.1, x]', 'aug:', '  flip: true', '  none: {}', 'gone: null'].join('\n'));
});

test('confusionTable: nothing for an empty matrix, the diagonal marked, empty classes hidden with a note', () => {
  assert.equal(confusionTable([[0, 0], [0, 0]], ['a', 'b']), null);
  const block = confusionTable([[8, 0, 0], [1, 9, 0], [0, 0, 0]], ['a', 'b', 'c']);
  assert.equal(block.querySelectorAll('tbody tr').length, 2);
  assert.equal(block.querySelectorAll('td.diag').length, 2);
  assert.ok(block.querySelector('td.zero'), 'a zero cell is marked');
  assert.match(block.textContent, new RegExp(en['tr.hidden_classes_one'].replace('{n}', '1')));
});

test('perClassTable: nothing without classes; columns in the usual order; classes without support left out', () => {
  assert.equal(perClassTable({}), null);
  const block = perClassTable({ cat: { f1: 0.5, precision: 0.4, recall: 0.6, support: 10 }, dog: { f1: 0, precision: 0, recall: 0, support: 0 } });
  assert.deepEqual([...block.querySelectorAll('thead th')].slice(1, 4).map((th) => th.textContent.length > 0), [true, true, true]);
  assert.equal(block.querySelectorAll('tbody tr').length, 1);
  assert.equal(block.querySelector('tbody th').textContent, 'cat');
});

test('partResults: the scalar numbers of a part, then its tables', () => {
  const part = { images: 12, accuracy: 0.9, per_class: { a: { precision: 1, support: 3 } }, confusion_matrix: [[3]], classes: ['a'] };
  const node = partResults(part);
  assert.equal(node.querySelectorAll('.tr-stat').length, 2);
  assert.ok(node.querySelector('.tr-confusion'));
  assert.ok(node.querySelector('.tr-table'));
});
