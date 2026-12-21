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
  'ann.target_map_title': 'Targets of the file',
  'ann.target_map_help': 'Choose the target of each column.',
  'ann.target_map_count_one': '{n} value',
  'ann.target_map_count_other': '{n} values',
  'ann.target_map_new': 'Add as a new target',
});

test('#1771: each unknown column is offered the targets of the project, and new by default', () => {
  const block = targetMapBlock({ value: 2, extra: 1 }, ['brilho', 'verde']);
  assert.ok(block.node);
  const rows = [...block.node.querySelectorAll('li')];
  assert.deepEqual(rows.map((r) => r.querySelector('label').textContent), ['value 2 values', 'extra 1 value']);
  const select = /** @type {HTMLSelectElement} */ (rows[0].querySelector('select'));
  assert.equal(rows[0].querySelector('label').getAttribute('for'), select.id);
  assert.deepEqual([...select.options].map((o) => o.textContent), ['Add as a new target', 'brilho', 'verde']);
  assert.deepEqual(block.value(), {});
  select.value = 'brilho';
  assert.deepEqual(block.value(), { value: 'brilho' });
});

test('nothing to map: no block, and no targets sent', () => {
  for (const [unknown, targets] of [[{}, ['brilho']], [{ value: 1 }, []], [undefined, ['brilho']]]) {
    const block = targetMapBlock(/** @type {*} */ (unknown), targets);
    assert.equal(block.node, null);
    assert.deepEqual(block.value(), {});
  }
});

test('each change of a choice reports the chosen targets', () => {
  const seen = [];
  const block = targetMapBlock({ value: 2, extra: 1 }, ['brilho', 'verde'], (chosen) => seen.push(chosen));
  const [first, second] = [...block.node.querySelectorAll('select')];
  first.value = 'brilho';
  first.dispatchEvent(new window.Event('change'));
  second.value = 'verde';
  second.dispatchEvent(new window.Event('change'));
  first.value = '';
  first.dispatchEvent(new window.Event('change'));
  assert.deepEqual(seen, [{ value: 'brilho' }, { value: 'brilho', extra: 'verde' }, { extra: 'verde' }]);
});
