import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { downloadFile } = await import('../../../src/activelabel/web/static/js/shell/download.js');

test('downloadFile clicks a link with the address and download set, and leaves nothing in the page', () => {
  const seen = [];
  window.HTMLAnchorElement.prototype.click = function click() { seen.push([this.getAttribute('href'), this.hasAttribute('download')]); };
  downloadFile('/api/x/1');
  assert.deepEqual(seen, [['/api/x/1', true]]);
  assert.equal(document.querySelector('a'), null);
});
