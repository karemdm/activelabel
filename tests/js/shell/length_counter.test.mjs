import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { lengthCounter } = await import('../../../src/activelabel/web/static/js/shell/length_counter.js');
setMessages({ 'limit.count': '{n} / {max} characters', 'limit.reached': 'Limit of {max} characters reached.' }, 'en');

test('#2966: the counter stays hidden until the text nears the limit, then says the limit is reached', () => {
  const field = document.createElement('input');
  field.maxLength = 10;
  document.body.append(field);
  const note = lengthCounter(field, 'name-count');
  field.after(note);
  const type = (value) => { field.value = value; field.dispatchEvent(new window.Event('input')); };
  assert.equal(note.hidden, true);
  assert.equal(field.getAttribute('aria-describedby'), 'name-count');
  type('1234567');
  assert.equal(note.hidden, true, '70% is far from the limit');
  type('12345678');
  assert.equal(note.hidden, false);
  assert.equal(note.textContent, '8 / 10 characters');
  type('1234567890');
  assert.equal(note.textContent, 'Limit of 10 characters reached.');
  type('abc');
  assert.equal(note.hidden, true);
});

test('#2966: the counter keeps the descriptions the field already had', () => {
  const field = document.createElement('input');
  field.maxLength = 5;
  field.setAttribute('aria-describedby', 'hint-1');
  lengthCounter(field, 'c');
  assert.equal(field.getAttribute('aria-describedby'), 'hint-1 c');
});
