import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { explained } = await import('../../../src/activelabel/web/static/js/shell/explained.js');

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
