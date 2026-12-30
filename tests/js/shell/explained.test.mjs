import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { explained, fullName } = await import('../../../src/activelabel/web/static/js/shell/explained.js');

test('an explained text can be focused, is read with its explanation and keeps the title', () => {
  const node = explained(document.createElement('span'), 'From 0 (sure) to 1');
  node.prepend('0.42');
  assert.equal(node.getAttribute('tabindex'), '0');
  assert.equal(node.title, 'From 0 (sure) to 1');
  assert.equal(node.dataset.tip, 'From 0 (sure) to 1');
  assert.match(node.querySelector('.sr-only').textContent, /From 0 \(sure\) to 1/);
});

test('without an explanation the element is left as it is', () => {
  const node = explained(document.createElement('span'), '');
  assert.equal(node.hasAttribute('tabindex'), false);
  assert.equal(node.childNodes.length, 0);
});

test('a mark that is only read with its row is not a keyboard stop, but is still read', () => {
  const node = explained(document.createElement('span'), 'Added', false);
  assert.equal(node.hasAttribute('tabindex'), false);
  assert.equal(node.title, 'Added');
  assert.match(node.querySelector('.sr-only').textContent, /Added/);
});

test('a cut name has its whole text for the focus tip and takes the stop itself unless it already has one', () => {
  const span = fullName(document.createElement('span'), 'IMG_20240101_long_name.jpg');
  assert.equal(span.getAttribute('tabindex'), '0');
  assert.equal(span.dataset.tip, 'IMG_20240101_long_name.jpg');
  assert.equal(span.title, 'IMG_20240101_long_name.jpg');
  assert.ok(span.classList.contains('is-cut'));
  assert.equal(span.querySelector('.sr-only'), null, 'the name is in the DOM already: it is not read twice');
  const button = fullName(document.createElement('button'), 'name');
  assert.equal(button.hasAttribute('tabindex'), false);
});

test('a cut name in a row leaves the stop to the row', () => {
  const row = document.createElement('li');
  const name = fullName(document.createElement('span'), 'A long class name', row);
  assert.equal(name.hasAttribute('tabindex'), false);
  assert.ok(row.classList.contains('tip-row'));
  assert.equal(fullName(document.createElement('span'), '').hasAttribute('data-tip'), false);
});

test('a cut name whose row is marked in the markup takes no stop and marks nothing', () => {
  const name = fullName(document.createElement('span'), 'A long name', null);
  assert.equal(name.hasAttribute('tabindex'), false);
  assert.equal(name.dataset.tip, 'A long name');
});

test('a cut name keeps the title it already has', () => {
  const link = document.createElement('a');
  link.title = 'See the images of the task';
  assert.equal(fullName(link, 'Task name').title, 'See the images of the task');
  assert.equal(link.dataset.tip, 'Task name');
});
