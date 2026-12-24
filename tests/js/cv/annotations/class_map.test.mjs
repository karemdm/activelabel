import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { byCount, byNumber, classMapBlock, foundChips, mappingSummary, CHIPS_SHOWN, ROWS_SHOWN, SEARCH_FROM } =
  await import('../../../../src/activelabel/web/static/js/cv/annotations/class_map.js');

setMessages({
  'ann.new': 'new',
  'ann.show_all': 'Show all ({n})',
  'ann.show_less': 'Show less',
  'ann.classes_search': 'Search class',
  'ann.class_map_title': 'Classes the project does not have',
  'ann.class_map_help': 'Choose a class.',
  'ann.class_map_count_one': '{n} annotation',
  'ann.class_map_count_other': '{n} annotations',
  'ann.class_map_new': 'New class',
  'ann.class_map_by_number': 'Match by number',
  'ann.class_map_reset': 'All as new classes',
  'ann.class_map_created_one': '{n} new class will be created.',
  'ann.class_map_created_other': '{n} new classes will be created.',
  'ann.class_map_mapped_one': '{n} class goes to a class of the project ({labels} annotations).',
  'ann.class_map_mapped_other': '{n} classes go to classes of the project ({labels} annotations).',
}, 'en');

const change = (select, value) => { select.value = value; select.dispatchEvent(new window.Event('change')); };

test('#2155: the classes found come the most used first, ties in number order', () => {
  assert.deepEqual(byCount(['class_10', 'class_2', 'class_1'], { class_10: 5, class_2: 1, class_1: 1 }), ['class_10', 'class_1', 'class_2']);
});

test('#2155: many classes found show the first ones and "Show all (N)"', () => {
  const names = Array.from({ length: 80 }, (_, i) => `class_${i}`);
  const perClass = Object.fromEntries(names.map((n, i) => [n, i]));
  const chips = foundChips(names, perClass, new Set(names));
  const shown = () => [...chips.node.querySelectorAll('li')].map((li) => li.firstChild.textContent);
  assert.equal(shown().length, CHIPS_SHOWN);
  assert.equal(shown()[0], 'class_79', 'the most used first');
  const more = chips.node.querySelector('[data-role=show-all]');
  assert.equal(more.textContent, 'Show all (80)');
  more.click();
  assert.equal(shown().length, 80);
  assert.equal(more.textContent, 'Show less');
});

test('a chip says the class of the project it goes to once mapped, and "new" again when unmapped', () => {
  const chips = foundChips(['class_0', 'cat'], { class_0: 2, cat: 1 }, new Set(['class_0']));
  const first = () => chips.node.querySelector('li');
  assert.ok(first().classList.contains('is-new'));
  chips.mark({ class_0: 'person' });
  assert.equal(first().querySelector('[data-role=mapped]').textContent, '→ person');
  assert.ok(!first().classList.contains('is-new'));
  chips.mark({});
  assert.equal(first().querySelector('.new-mark').textContent, 'new');
});

test('#2155: each class the project lacks can go to a class of the project, new by default, and the line says what happens', () => {
  const seen = [];
  const block = classMapBlock(['class_1', 'class_0'], { class_0: 8, class_1: 3 }, ['person', 'car'], (c) => seen.push(c));
  const rows = [...block.node.querySelectorAll('li')];
  assert.deepEqual(rows.map((r) => r.querySelector('label').textContent), ['class_0 8 annotations', 'class_1 3 annotations']);
  const select = rows[0].querySelector('select');
  assert.equal(rows[0].querySelector('label').getAttribute('for'), select.id);
  assert.deepEqual([...select.options].map((o) => o.textContent), ['New class', 'person', 'car']);
  assert.deepEqual(block.value(), {});
  const summary = block.node.querySelector('[data-role=class-map-summary]');
  assert.equal(summary.textContent, '2 new classes will be created.');
  change(select, 'person');
  assert.deepEqual(block.value(), { class_0: 'person' });
  assert.equal(summary.textContent, '1 class goes to a class of the project (8 annotations). 1 new class will be created.');
  assert.deepEqual(seen, [{ class_0: 'person' }]);
});

test('"Match by number" proposes the class at the same position, and "All as new classes" undoes it', () => {
  assert.deepEqual(byNumber(['class_0', 'class_2', 'cat'], ['person', 'car']), { class_0: 'person' });
  const seen = [];
  const block = classMapBlock(['class_0', 'class_1', 'class_5'], { class_0: 1, class_1: 1, class_5: 1 }, ['person', 'car'], (c) => seen.push(c));
  block.node.querySelector('[data-action=class-map-number]').click();
  assert.deepEqual(block.value(), { class_0: 'person', class_1: 'car' }, 'class_5 has no class at its position: it stays new');
  assert.equal(block.node.querySelector('[data-role=class-map-summary]').textContent,
    '2 classes go to classes of the project (2 annotations). 1 new class will be created.');
  block.node.querySelector('select[data-class=class_5]').value = 'person';
  block.node.querySelector('select[data-class=class_5]').dispatchEvent(new window.Event('change'));
  assert.equal(block.node.querySelector('[data-role=class-map-summary]').textContent,
    '3 classes go to classes of the project (3 annotations).', 'no "0 new classes"');
  block.node.querySelector('[data-action=class-map-reset]').click();
  assert.deepEqual(block.value(), {});
  assert.deepEqual(seen, [{ class_0: 'person', class_1: 'car' }, { class_0: 'person', class_1: 'car', class_5: 'person' }, {}]);
});

test('one class on each side is linked by default, as the one choice made (#2289)', () => {
  const block = classMapBlock(['class_0'], { class_0: 4 }, ['person']);
  assert.deepEqual(block.value(), { class_0: 'person' });
  assert.equal(classMapBlock(['class_0', 'class_1'], { class_0: 1, class_1: 1 }, ['person']).value().class_0, undefined);
});

test('names that are not numbered get no "Match by number"', () => {
  const block = classMapBlock(['dog'], { dog: 1 }, ['cat']);
  assert.equal(block.node.querySelector('[data-action=class-map-number]'), null);
});

test('many classes to map: the first rows, "Show all", a search, and hidden rows keep their choice', () => {
  const names = Array.from({ length: SEARCH_FROM + 5 }, (_, i) => `class_${i}`);
  const block = classMapBlock(names, Object.fromEntries(names.map((n) => [n, 1])), ['person']);
  const visible = () => block.node.querySelectorAll('.class-map-rows li').length;
  assert.equal(visible(), ROWS_SHOWN);
  const search = block.node.querySelector('input[type=search]');
  assert.equal(search.hidden, false);
  search.value = 'class_24';
  search.dispatchEvent(new window.Event('input'));
  assert.equal(visible(), 1);
  change(block.node.querySelector('.class-map-rows select'), 'person');
  search.value = '';
  search.dispatchEvent(new window.Event('input'));
  assert.equal(visible(), ROWS_SHOWN);
  assert.deepEqual(block.value(), { class_24: 'person' }, 'a row out of view still counts');
  block.node.querySelector('[data-role=show-all]').click();
  assert.equal(visible(), names.length);
});

test('nothing to map: no block and nothing sent', () => {
  for (const [fresh, classes] of [[[], ['person']], [['class_0'], []]]) {
    const block = classMapBlock(fresh, { class_0: 1 }, classes);
    assert.equal(block.node, null);
    assert.deepEqual(block.value(), {});
  }
  assert.deepEqual(mappingSummary(['a', 'b'], { a: 2, b: 3 }, { b: 'x' }), { created: 1, mapped: 1, labels: 3 });
});

test('#2517: a class that differs from one of the project only in case says the class it joins', () => {
  const chips = foundChips(['person', 'Cat'], { person: 3, Cat: 1 }, new Set(), { person: 'Person' });
  const [first, second] = chips.node.querySelectorAll('li');
  assert.equal(first.querySelector('[data-role=merged]').textContent, '→ Person');
  assert.equal(second.querySelector('[data-role=merged]'), null);
});
