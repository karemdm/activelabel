import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { markLoaded, watchImageLoads } = await import('../../../src/activelabel/web/static/js/shell/image_loading.js');

test('#3699: a thumbnail that loads ends the placeholder of its tile, and so does one that fails', () => {
  document.body.innerHTML = '<button class="thumb-btn"><img id="a"></button><button class="thumb-btn"><img id="b"></button><img id="c">';
  watchImageLoads();
  const tile = (id) => document.getElementById(id).closest('.thumb-btn');
  assert.equal(tile('a').classList.contains('is-loaded'), false);
  document.getElementById('a').dispatchEvent(new window.Event('load'));
  document.getElementById('b').dispatchEvent(new window.Event('error'));
  assert.equal(tile('a').classList.contains('is-loaded'), true);
  assert.equal(tile('b').classList.contains('is-loaded'), true);
  document.getElementById('c').dispatchEvent(new window.Event('load'));   // an image outside a tile is left alone
});

test('markLoaded ignores what is not an image in a tile', () => {
  markLoaded(null);
  markLoaded(document.body);
  assert.equal(document.querySelectorAll('.is-loaded').length, 2);
});
