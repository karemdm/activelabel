import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { NAME_MAX, nameLimitNote } = await import('../../../src/activelabel/web/static/js/shell/name_limit.js');

setMessages({ 'common.chars_used': '{n} of {max} characters', 'common.chars_limit': 'Limit of {max} characters reached' }, 'en');

const type = (input, text) => { input.value = text; input.dispatchEvent(new window.Event('input')); };

test('the note stays hidden far from the limit, counts near it and says when the limit is reached', () => {
  const input = document.createElement('input');
  const note = nameLimitNote(input);
  assert.equal(input.maxLength, NAME_MAX);
  assert.equal(note.hidden, true);
  type(input, 'a'.repeat(79));
  assert.equal(note.hidden, true);
  type(input, 'a'.repeat(85));
  assert.equal(note.hidden, false);
  assert.equal(note.textContent, '85 of 100 characters');
  type(input, 'a'.repeat(100));
  assert.equal(note.textContent, 'Limit of 100 characters reached');
  assert.equal(note.classList.contains('is-full'), true);
  type(input, 'a');
  assert.equal(note.hidden, true);
  assert.equal(note.classList.contains('is-full'), false);
});

test('a field that starts long shows the note at once', () => {
  const input = document.createElement('input');
  input.value = 'b'.repeat(90);
  assert.equal(nameLimitNote(input).hidden, false);
});
