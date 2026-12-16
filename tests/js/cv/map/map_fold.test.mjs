import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { foldList } = await import('../../../../src/activelabel/web/static/js/cv/map/map_fold.js');

/** Makes the window answer the media query as a narrow (or wide) screen. */
function screen(narrow) {
  window.matchMedia = () => ({ matches: narrow, addEventListener: () => {} });
}

test('#1363: on a narrow screen the lists fold, closed at first, and the person\'s choice is kept', () => {
  screen(true);
  const toggled = [];
  const list = window.document.createElement('div');
  const fold = foldList({ list, title: 'Clusters and groups', open: false, onToggle: (o) => toggled.push(o) });
  assert.equal(fold.tagName, 'DETAILS');
  assert.equal(fold.querySelector('summary').textContent, 'Clusters and groups');
  assert.ok(fold.contains(list));
  assert.equal(fold.open, false);
  fold.open = true;
  fold.dispatchEvent(new window.Event('toggle'));
  assert.deepEqual(toggled, [true]);
  assert.equal(foldList({ list, title: 'x', open: true, onToggle: () => {} }).open, true);
});

test('#1363: on a wide screen the lists are always open', () => {
  screen(false);
  const toggled = [];
  const fold = foldList({ list: window.document.createElement('div'), title: 'x', open: false, onToggle: (o) => toggled.push(o) });
  assert.equal(fold.open, true);
  fold.dispatchEvent(new window.Event('toggle'));
  assert.deepEqual(toggled, []);
});
