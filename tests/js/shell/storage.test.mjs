import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { readItem, writeItem, removeItem, readJson, writeJson, storedKeys } = await import('../../../src/activelabel/web/static/js/shell/storage.js');

const blocked = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); }, removeItem() { throw new Error('blocked'); } };

test('a text is kept, read and forgotten', () => {
  assert.equal(readItem('k', 'none'), 'none');
  assert.equal(writeItem('k', 'v'), true);
  assert.equal(readItem('k'), 'v');
  removeItem('k');
  assert.equal(readItem('k'), null);
});

test('#4441: the keys kept are listed, none from a blocked storage', () => {
  localStorage.clear();
  writeItem('a', '1');
  writeItem('b', '2');
  assert.deepEqual(storedKeys().sort(), ['a', 'b']);
  assert.deepEqual(storedKeys(blocked), []);
  localStorage.clear();
});

test('JSON is kept and read, and a broken text gives the fallback', () => {
  writeJson('j', { a: [1] });
  assert.deepEqual(readJson('j', null), { a: [1] });
  writeItem('j', '{broken');
  assert.deepEqual(readJson('j', []), []);
});

test('a blocked storage gives the fallback and does not throw', () => {
  assert.equal(readItem('k', 'x', blocked), 'x');
  assert.equal(writeItem('k', 'v', blocked), false);
  assert.deepEqual(readJson('k', 7, blocked), 7);
  removeItem('k', blocked);
});
