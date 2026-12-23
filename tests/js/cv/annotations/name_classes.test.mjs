import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { nameClassesBlock, unnamedClasses } = await import('../../../../src/activelabel/web/static/js/cv/annotations/name_classes.js');
const { ROWS_SHOWN } = await import('../../../../src/activelabel/web/static/js/cv/annotations/class_map.js');

setMessages({
  'ann.show_all': 'Show all ({n})',
  'ann.show_less': 'Show less',
  'ann.classes_search': 'Search class',
  'ann.class_names_title': 'Name the classes',
  'ann.class_names_help': 'Type the names.',
  'ann.class_name_placeholder': 'Name of the class',
  'ann.class_map_count_one': '{n} annotation',
  'ann.class_map_count_other': '{n} annotations',
}, 'en');

const type = (input, text) => { input.value = text; input.dispatchEvent(new window.Event('input')); };

test('#2359: only the numbered classes with annotations are offered, in number order', () => {
  const found = ['class_10', 'person', 'class_2', 'class_5'];
  assert.deepEqual(unnamedClasses(found, { class_10: 1, person: 4, class_2: 2, class_5: 0 }), ['class_2', 'class_10']);
});

test('#2359: nothing to name gives no block', () => {
  const block = nameClassesBlock([], {});
  assert.equal(block.node, null);
  assert.deepEqual(block.value(), {});
});

test('#2359: the names typed come back by class, blanks left out', () => {
  const block = nameClassesBlock(['class_0', 'class_1'], { class_0: 3, class_1: 1 });
  const inputs = block.node.querySelectorAll('input[data-class]');
  type(inputs[0], '  person ');
  type(inputs[1], '   ');
  assert.deepEqual(block.value(), { class_0: 'person' });
});

test('#2359: a class sent to a class of the project is not named', () => {
  const block = nameClassesBlock(['class_0', 'class_1'], { class_0: 3, class_1: 1 });
  const inputs = block.node.querySelectorAll('input[data-class]');
  type(inputs[0], 'person');
  type(inputs[1], 'car');
  block.skip({ class_0: 'dog' });
  assert.equal(inputs[0].disabled, true);
  assert.deepEqual(block.value(), { class_1: 'car' });
});

test('#2359: many classes show the first rows and "Show all"', () => {
  const names = Array.from({ length: 30 }, (_, i) => `class_${i}`);
  const block = nameClassesBlock(names, Object.fromEntries(names.map((n) => [n, 1])));
  assert.equal(block.node.querySelectorAll('input[data-class]').length, ROWS_SHOWN);
  block.node.querySelector('[data-role=show-all]').click();
  assert.equal(block.node.querySelectorAll('input[data-class]').length, 30);
});
