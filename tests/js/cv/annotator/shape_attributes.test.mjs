import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const a = await import('../../../../src/activelabel/web/static/js/cv/annotator/shape_attributes.js');

setMessages({ 'annotator.attributes': 'Attributes' }, 'en');

const SPECS = [
  { name: 'occluded', type: 'bool', default: false, classes: [] },
  { name: 'color', type: 'choice', options: ['red', 'blue'], default: 'red', classes: ['car'] },
  { name: 'speed', type: 'number', default: 0, classes: [] },
  { name: 'plate', type: 'text', default: '', classes: ['car'] },
];

test('#1667: a shape shows the attributes of its class, with its values or the defaults', () => {
  assert.deepEqual(a.specsFor(SPECS, 'person').map((x) => x.name), ['occluded', 'speed']);
  assert.equal(a.attributeForm({ specs: [], label: { label: 'car' }, editable: true, onChange: () => {} }), null);
  const form = a.attributeForm({ specs: SPECS, label: { label: 'car', attributes: { color: 'blue', occluded: true } }, editable: true, onChange: () => {} });
  assert.equal(form.querySelector('legend').textContent, 'Attributes');
  assert.equal(form.querySelector('[data-attr="occluded"]').checked, true);
  assert.equal(form.querySelector('[data-attr="color"]').value, 'blue');
  assert.equal(form.querySelector('[data-attr="speed"]').value, '0');
  assert.equal(form.querySelector('[data-attr="speed"]').type, 'number');
  assert.equal(form.querySelector('[data-attr="plate"]').value, '');
  const locked = a.attributeForm({ specs: SPECS, label: { label: 'car' }, editable: false, onChange: () => {} });
  assert.equal(locked.querySelector('[data-attr="color"]').disabled, true);
});

test('#1667: a change tells the value in the type of the attribute; a bad number is not a change; typing is not a shortcut', () => {
  const told = [];
  const form = a.attributeForm({ specs: SPECS, label: { label: 'car' }, editable: true, onChange: (spec, value) => told.push([spec.name, value]) });
  document.body.append(form);
  const box = form.querySelector('[data-attr="occluded"]');
  box.click();
  const color = form.querySelector('[data-attr="color"]');
  color.value = 'blue';
  color.dispatchEvent(new window.Event('change'));
  const speed = form.querySelector('[data-attr="speed"]');
  speed.value = '2.5';
  speed.dispatchEvent(new window.Event('change'));
  speed.value = '';
  speed.dispatchEvent(new window.Event('change'));
  assert.deepEqual(told, [['occluded', true], ['color', 'blue'], ['speed', 2.5]]);
  let reached = false;
  window.addEventListener('keydown', () => { reached = true; }, { once: true });
  form.querySelector('[data-attr="plate"]').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'd', bubbles: true }));
  assert.equal(reached, false);
});

test('#1667: only the values that differ from the default are kept, and an unchanged value keeps the same list', () => {
  const labels = [{ label: 'car', bbox: [0, 0, 1, 1] }, { label: 'car', attributes: { color: 'blue' } }];
  const set = a.withAttribute(labels, 0, SPECS[1], 'blue');
  assert.deepEqual(set[0], { label: 'car', bbox: [0, 0, 1, 1], attributes: { color: 'blue' } });
  assert.equal(set[1], labels[1]);
  assert.deepEqual(a.withAttribute(labels, 1, SPECS[1], 'red')[1], { label: 'car' }, 'back to the default: no attributes left');
  assert.equal(a.withAttribute(labels, 0, SPECS[1], 'red'), labels);
  assert.equal(a.withAttribute(labels, 0, { name: 'x', type: 'bool' }, false), labels, 'a project default left out is the type default');
});
