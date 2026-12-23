import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><body></body>');
Object.defineProperty(globalThis, 'window', { value: window, configurable: true, writable: true });
Object.defineProperty(globalThis, 'document', { value: window.document, configurable: true, writable: true });
const { widest, evenWidths, keepEven } = await import('../../../src/activelabel/web/static/js/shell/even.js');

/** A row whose buttons measure the given widths. */
const row = (...widths) => {
  const node = window.document.createElement('div');
  for (const w of widths) {
    const b = window.document.createElement('button');
    b.getBoundingClientRect = () => ({ width: w });
    node.append(b);
  }
  return node;
};

test('every button of a row gets the width of the widest one (#2243)', () => {
  const r = row(101, 193.4, 125);
  assert.equal(widest(r), 194);
  evenWidths(r);
  assert.equal(r.style.getPropertyValue('--even-w'), '194px');
  keepEven(r);
  assert.equal(r.style.getPropertyValue('--even-w'), '194px', 'calling it again after a redraw keeps the width');
});

test('a hidden row (nothing measured) keeps no width until it is shown (#2243)', () => {
  const r = row(0, 0);
  evenWidths(r);
  assert.equal(r.style.getPropertyValue('--even-w'), '');
  assert.equal(widest(row()), 0);
});
