import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { MANY, SHOWN, byClass, findClash, matchCategories, mappingEditor } = await import('../../../../src/activelabel/web/static/js/cv/models/class_mapping.js');

setMessages({ 'md.mapping_summary': '{n} of {total}', 'md.mapping_add': 'Add…', 'md.mapping_used': '{category} ({cls})' }, 'en');

test('a mapping turns into the categories of each class, and a category of two classes is found', () => {
  assert.deepEqual(byClass({ car: 'vehicle', bus: 'vehicle', cat: 'animal' }), { vehicle: ['car', 'bus'], animal: ['cat'] });
  assert.deepEqual(byClass(null), {});
  assert.equal(findClash({ a: ['x'], b: ['y'] }), null);
  assert.deepEqual(findClash({ a: ['x'], b: ['x'] }), { category: 'x', classes: ['a', 'b'] });
});

test('the editor adds a category with Add, says each change and starts again for other categories (#728)', () => {
  let changes = 0;
  const editor = mappingEditor({ categories: ['car', 'bus', 'cat'], projectClasses: ['vehicle', 'animal'], initial: { car: 'vehicle' }, onChange: () => { changes += 1; }, idPrefix: 'x-map' });
  document.body.appendChild(editor.node);
  const list = document.getElementById('x-map-0');
  assert.deepEqual([...list.options].map((o) => o.value), ['', 'bus', 'cat']);
  list.value = 'bus';
  editor.node.querySelector('.md-map-addbtn').click();
  assert.equal(changes, 1);
  assert.deepEqual(editor.mapping(), { car: 'vehicle', bus: 'vehicle' });
  const taken = [...document.getElementById('x-map-1').options].find((o) => o.value === 'car');
  assert.equal(taken.disabled, true, 'a category of another class is listed but cannot be chosen');
  assert.equal(editor.clash(), null);
  editor.reset(['dog'], { dog: 'animal' });
  assert.deepEqual(editor.mapping(), { dog: 'animal' });
  assert.deepEqual([...document.getElementById('x-map-0').options].map((o) => o.value), ['', 'dog']);
  editor.node.remove();
});

test('categories are searched ignoring case and accents, words that start with the text first (#728)', () => {
  const names = ['tabby', 'tiger cat', 'Egyptian cat', 'café', 'goldfish'];
  assert.deepEqual(matchCategories(names, ' CAT ', ['tabby']), ['tiger cat', 'Egyptian cat']);
  assert.deepEqual(matchCategories(names, 'cafe'), ['café']);
  assert.deepEqual(matchCategories(names, ''), names);
  assert.deepEqual(matchCategories(['oystercatcher', 'tiger cat', 'catamaran'], 'cat'), ['tiger cat', 'catamaran', 'oystercatcher'], 'words that start with it come first');
});

test('with the 1000 ImageNet categories each row searches them and lists only a few at once (#728)', () => {
  setMessages({ 'md.mapping_summary': '{n} of {total}', 'md.mapping_add': 'Add…', 'md.mapping_used': '{category} ({cls})', 'md.mapping_more': '{n} more', 'md.mapping_no_match': 'None' }, 'en');
  const categories = Array.from({ length: 1000 }, (_, k) => `cat${k}`);
  assert.ok(categories.length > MANY);
  const editor = mappingEditor({ categories, projectClasses: ['a', 'b'], initial: { cat5: 'b' }, idPrefix: 'y-map' });
  document.body.appendChild(editor.node);
  const list = document.getElementById('y-map-0');
  assert.equal(list.options.length, SHOWN + 2, 'the first ones, the choice line and how many more');
  assert.equal(list.options[list.options.length - 1].textContent, `${1000 - SHOWN} more`);
  assert.equal(document.querySelector('label[for="y-map-0-q"]').textContent, 'a', 'the class names its search');
  const search = document.getElementById('y-map-0-q');
  search.value = 'cat99';
  search.dispatchEvent(new window.Event('input'));
  assert.deepEqual([...list.options].map((o) => o.value), ['', 'cat99', 'cat990', 'cat991', 'cat992', 'cat993', 'cat994', 'cat995', 'cat996', 'cat997', 'cat998', 'cat999']);
  assert.equal(list.value, 'cat99', 'the first match is chosen');
  search.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
  assert.deepEqual(editor.mapping(), { cat5: 'b', cat99: 'a' });
  assert.equal(document.activeElement.id, 'y-map-0-q', 'the search keeps the focus for the next one');
  const other = document.getElementById('y-map-1-q');
  other.value = 'cat5';
  other.dispatchEvent(new window.Event('input'));
  const first = document.getElementById('y-map-1');
  assert.equal(first.value, 'cat50', 'a category of the class itself is not listed again');
  other.value = 'zebra';
  other.dispatchEvent(new window.Event('input'));
  assert.deepEqual([...first.options].map((o) => o.textContent), ['None']);
  editor.node.remove();
});
