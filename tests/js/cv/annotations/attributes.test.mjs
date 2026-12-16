import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const {
  TYPES, parseOptions, appliesTo, labelValues, valueText, valueLabel, specOf, attributeEditor,
} = await import('../../../../src/activelabel/web/static/js/cv/annotations/attributes.js');

setMessages({
  'attr.yes': 'yes', 'attr.no': 'no', 'attr.title': 'Attributes', 'attr.add': 'Add attribute', 'attr.none': 'No attributes',
  'attr.name_of': 'Name of attribute {n}', 'attr.type_of': 'Type of attribute {n}', 'attr.options_of': 'Options of attribute {n}',
  'attr.default_of': 'Default of attribute {n}', 'attr.classes_of': 'Classes of attribute {n}', 'attr.remove_of': 'Remove attribute {n}',
  'attr.all_classes': 'All classes', 'attr.no_classes': 'No classes yet', 'attr.mutable': 'Changes between frames',
  'attr.first_option': 'First option', 'attr.default_true': 'Yes by default',
  'attr.type.text': 'Text', 'attr.type.number': 'Number', 'attr.type.bool': 'Yes/no', 'attr.type.choice': 'Choice',
}, 'en');

const mount = (initial, classes = ['car', 'dog']) => {
  const state = { classes };
  const editor = attributeEditor(initial, () => state.classes);
  document.body.replaceChildren(editor.node);
  return { editor, state };
};
const rows = () => [...document.querySelectorAll('.attr-row')];
const field = (n, label) => document.querySelector(`[data-row="${n}"] [aria-label="${label} ${n + 1}"]`);
const input = (node, value) => {
  node.value = value;
  node.dispatchEvent(new window.Event('input'));
};
const change = (node, value) => {
  if (value !== undefined) node.value = value;
  node.dispatchEvent(new window.Event('change'));
};
const click = (selector) => document.querySelector(selector).click();

test('#702: options are typed in one field, trimmed, without empty or repeated ones', () => {
  assert.deepEqual(parseOptions(' red , Blue,,red, RED ,green'), ['red', 'Blue', 'green']);
  assert.deepEqual(parseOptions(''), []);
  assert.deepEqual(parseOptions(null), []);
});

test('#702: an attribute applies to the classes it names (ignoring case), or to all when it names none', () => {
  assert.equal(appliesTo({ classes: [] }, 'car'), true);
  assert.equal(appliesTo({}, 'car'), true);
  assert.equal(appliesTo({ classes: ['Car'] }, 'car'), true);
  assert.equal(appliesTo({ classes: ['car'] }, 'dog'), false);
});

test('#702: a label has its own values and the defaults of the other attributes of its class', () => {
  const specs = [
    { name: 'color', default: 'red', classes: ['car'] },
    { name: 'parked', default: false, classes: [] },
    { name: 'tail', default: 'short', classes: ['dog'] },
  ];
  assert.deepEqual(labelValues(specs, { label: 'car', attributes: { color: 'blue' } }), [
    { name: 'color', value: 'blue', isDefault: false },
    { name: 'parked', value: false, isDefault: true },
  ]);
  assert.deepEqual(labelValues(specs, { label: 'dog' }).map((v) => [v.name, v.isDefault]), [['parked', true], ['tail', true]]);
  assert.deepEqual(labelValues(null, { label: 'car' }), []);
  assert.deepEqual(labelValues([], { label: 'car', attributes: { x: 1 } }), []);
  assert.equal(labelValues([{ name: 'weight', default: 0, classes: [] }], { label: 'car', attributes: { weight: 0 } })[0].isDefault, false);
});

test('#702: values are written as people read them (yes/no, a dash for nothing), and the summary keys too', () => {
  assert.equal(valueText(true), 'yes');
  assert.equal(valueText(false), 'no');
  assert.equal(valueText(2.5), '2.5');
  assert.equal(valueText(0), '0');
  assert.equal(valueText('blue'), 'blue');
  for (const empty of ['', null, undefined]) assert.equal(valueText(empty), '—');
  assert.equal(valueLabel('true'), 'yes');
  assert.equal(valueLabel('false'), 'no');
  assert.equal(valueLabel('blue'), 'blue');
  assert.equal(valueLabel('2.5'), '2.5');
  assert.deepEqual(TYPES, ['text', 'number', 'bool', 'choice']);
});

test('#702: each type sends what the server needs, and leaves the default out when it is not given', () => {
  const base = { name: ' size ', classes: ['car'], mutable: false };
  assert.deepEqual(specOf({ ...base, type: 'text', options: '', default: '' }), { name: 'size', type: 'text', classes: ['car'], mutable: false });
  assert.equal(specOf({ ...base, type: 'text', options: '', default: 'big' }).default, 'big');
  assert.equal(specOf({ ...base, type: 'number', options: '', default: '' }).default, null);
  assert.equal(specOf({ ...base, type: 'number', options: '', default: '2.5' }).default, 2.5);
  assert.equal(specOf({ ...base, type: 'bool', options: '', default: true }).default, true);
  assert.equal(specOf({ ...base, type: 'bool', options: '', default: '' }).default, false);
  const choice = specOf({ ...base, type: 'choice', options: 'red, blue, red', default: 'blue' });
  assert.deepEqual([choice.options, choice.default], [['red', 'blue'], 'blue']);
  assert.equal('options' in specOf({ ...base, type: 'text', options: 'a', default: '' }), false);
});

test('#702: the editor starts with the project attributes and gives them back', () => {
  const { editor } = mount([{ name: 'color', type: 'choice', options: ['red', 'blue'], default: 'blue', classes: ['car'], mutable: false }]);
  assert.equal(rows().length, 1);
  assert.equal(field(0, 'Name of attribute').value, 'color');
  assert.equal(field(0, 'Type of attribute').value, 'choice');
  assert.equal(field(0, 'Options of attribute').value, 'red, blue');
  assert.equal(field(0, 'Default of attribute').value, 'blue');
  assert.equal(document.querySelector('#e-attr-empty').hidden, true);
  assert.deepEqual(editor.get().attributes, [{ name: 'color', type: 'choice', classes: ['car'], mutable: false, options: ['red', 'blue'], default: 'blue' }]);
});

test('#702: an empty editor says there are none and gives an empty list', () => {
  const { editor } = mount(undefined);
  assert.equal(rows().length, 0);
  assert.equal(document.querySelector('#e-attr-empty').hidden, false);
  assert.deepEqual(editor.get(), { attributes: [] });
});

test('#702: a row is added, named, typed and removed; rows without a name are left out', () => {
  const { editor } = mount([]);
  click('#e-attr-add');
  click('#e-attr-add');
  assert.equal(rows().length, 2);
  assert.equal(document.querySelector('#e-attr-empty').hidden, true);
  assert.equal(document.activeElement, field(1, 'Name of attribute'));   // the new row takes the focus
  input(field(0, 'Name of attribute'), ' size ');
  assert.deepEqual(editor.get().attributes, [{ name: 'size', type: 'text', classes: [], mutable: true }]);   // the unnamed row is left out
  input(field(1, 'Name of attribute'), 'tall');
  click('[data-row="0"] button[aria-label="Remove attribute 1"]');
  assert.deepEqual(editor.get().attributes.map((a) => a.name), ['tall']);
  click('button[aria-label="Remove attribute 1"]');
  assert.equal(rows().length, 0);
  assert.equal(document.querySelector('#e-attr-empty').hidden, false);
});

test('#702: changing the type to choice shows the options and a default select that follows them', () => {
  const { editor } = mount([{ name: 'color', type: 'text', default: 'red' }]);
  assert.equal(field(0, 'Options of attribute'), null);
  change(field(0, 'Type of attribute'), 'choice');
  assert.equal(field(0, 'Default of attribute').tagName, 'SELECT');   // a new type forgets the old default
  assert.equal(field(0, 'Options of attribute') !== null, true);
  change(field(0, 'Options of attribute'), 'red, blue');
  const select = field(0, 'Default of attribute');
  assert.deepEqual([...select.options].map((o) => o.value), ['', 'red', 'blue']);
  change(select, 'blue');
  assert.deepEqual(editor.get().attributes[0], { name: 'color', type: 'choice', classes: [], mutable: true, options: ['red', 'blue'], default: 'blue' });
  change(field(0, 'Options of attribute'), 'green');   // the chosen default is no option any more: back to the first one
  assert.equal(field(0, 'Default of attribute').value, '');
  change(field(0, 'Type of attribute'), 'text');
  assert.equal(field(0, 'Options of attribute'), null);
});

test('#702: a bool has a checkbox for its default and a number an input of type number', () => {
  const { editor } = mount([{ name: 'parked', type: 'bool', default: false }, { name: 'weight', type: 'number', default: 2 }]);
  const box = document.querySelector('[data-row="0"] .attr-default input');
  assert.equal(box.type, 'checkbox');
  box.checked = true;
  change(box);
  const weight = field(1, 'Default of attribute');
  assert.equal(weight.type, 'number');
  assert.equal(weight.value, '2');
  input(weight, '3.5');
  assert.deepEqual(editor.get().attributes.map((a) => a.default), [true, 3.5]);
  input(weight, '');
  assert.equal(editor.get().attributes[1].default, null);
});

test('#702: the classes of an attribute are picked from the dialog classes, read again whenever the list is opened', () => {
  const { editor, state } = mount([{ name: 'color', type: 'text', classes: ['car'] }]);
  const details = document.querySelector('.attr-classes');
  const boxes = () => [...details.querySelectorAll('.attr-class-list input')];
  assert.equal(details.querySelector('summary').textContent, 'car');
  assert.deepEqual(boxes().map((b) => [b.value, b.checked]), [['car', true], ['dog', false]]);
  state.classes = ['car', 'dog', 'bird'];   // a chip added in the dialog since
  details.open = true;
  details.dispatchEvent(new window.Event('toggle'));
  assert.deepEqual(boxes().map((b) => b.value), ['car', 'dog', 'bird']);
  boxes()[1].checked = true;
  change(boxes()[1]);
  assert.deepEqual(editor.get().attributes[0].classes, ['car', 'dog']);
  assert.equal(details.querySelector('summary').textContent, 'car, dog');
  boxes()[0].checked = false;
  boxes()[1].checked = false;
  change(boxes()[0]);
  assert.deepEqual(editor.get().attributes[0].classes, []);
  assert.equal(details.querySelector('summary').textContent, 'All classes');
});

test('#702: without classes in the dialog the picker says so', () => {
  mount([{ name: 'color', type: 'text' }], []);
  assert.match(document.querySelector('.attr-class-list').textContent, /No classes yet/);
});

test('#702: the mutable flag is a checkbox that starts on and is kept', () => {
  const { editor } = mount([{ name: 'a', type: 'text' }, { name: 'b', type: 'text', mutable: false }]);
  const flags = [...document.querySelectorAll('.attr-more > label input')];
  assert.deepEqual(flags.map((f) => f.checked), [true, false]);
  flags[0].checked = false;
  change(flags[0]);
  assert.deepEqual(editor.get().attributes.map((a) => a.mutable), [false, false]);
});
