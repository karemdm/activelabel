import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { byClass, findClash, mappingEditor } = await import('../../../src/activelabel/web/static/js/cv/class_mapping.js');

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
