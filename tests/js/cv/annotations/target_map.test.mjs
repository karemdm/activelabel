import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { targetMapBlock } = await import('../../../../src/activelabel/web/static/js/cv/annotations/target_map.js');

setMessages({
  'ann.targets_found': 'Targets found',
  'ann.targets_found_help': 'Check the range.',
  'ann.target_col_target': 'Target',
  'ann.target_col_values': 'Values',
  'ann.target_col_min': 'Min.',
  'ann.target_col_max': 'Max.',
  'ann.target_col_goes': 'Goes to',
  'ann.target_in_project': 'Target of the project',
  'ann.target_is_new': 'New target',
  'ann.target_map_new': 'Add as a new target',
}, 'en');

const FOUND = { brilho: { values: 30, min: 0.1, max: 0.9 }, value: { values: 2, min: 1, max: 12.5 }, peso: { values: 3, min: 60, max: 80 } };
const UNKNOWN = { value: 2, peso: 3 };
const cells = (row) => [...row.querySelectorAll('td')].map((c) => c.textContent);

test('#2356: one table lists every target of the file with its values and its range', () => {
  const block = targetMapBlock(FOUND, UNKNOWN, ['brilho', 'verde']);
  const rows = [...block.node.querySelectorAll('tbody tr')];
  assert.deepEqual(rows.map((r) => cells(r).slice(0, 4)), [['brilho', '30', '0.1', '0.9'], ['value', '2', '1', '12.5'], ['peso', '3', '60', '80']]);
  assert.equal(cells(rows[0])[4], 'Target of the project');
  assert.equal(block.node.querySelectorAll('h4').length, 1, 'one block, not two');
});

test('#1771: each unknown column is offered the targets of the project, and new by default', () => {
  const block = targetMapBlock(FOUND, UNKNOWN, ['brilho', 'verde']);
  const selects = block.node.querySelectorAll('select');
  assert.equal(selects.length, 2, 'only the targets the project lacks');
  assert.deepEqual([...selects[0].options].map((o) => o.textContent), ['Add as a new target', 'brilho', 'verde']);
  assert.deepEqual(block.value(), {});
  selects[0].value = 'brilho';
  assert.deepEqual(block.value(), { value: 'brilho' });
});

test('a project without targets takes every target of the file as new: no choice is offered', () => {
  const block = targetMapBlock(FOUND, {}, []);
  assert.equal(block.node.querySelectorAll('select').length, 0);
  assert.equal(block.node.querySelector('.hint'), null);
  assert.deepEqual(block.value(), {});
  const lacking = targetMapBlock(FOUND, UNKNOWN, []);
  assert.equal(cells(lacking.node.querySelectorAll('tbody tr')[1])[4], 'New target');
});

test('no target in the file: no block', () => {
  for (const found of [{}, undefined]) assert.equal(targetMapBlock(/** @type {*} */ (found), {}, ['brilho']).node, null);
});

test('each change of a choice reports the chosen targets', () => {
  const seen = [];
  const block = targetMapBlock(FOUND, UNKNOWN, ['brilho', 'verde'], (chosen) => seen.push(chosen));
  const [first, second] = [...block.node.querySelectorAll('select')];
  first.value = 'brilho';
  first.dispatchEvent(new window.Event('change'));
  second.value = 'verde';
  second.dispatchEvent(new window.Event('change'));
  first.value = '';
  first.dispatchEvent(new window.Event('change'));
  assert.deepEqual(seen, [{ value: 'brilho' }, { value: 'brilho', peso: 'verde' }, { peso: 'verde' }]);
});
