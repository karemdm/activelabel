import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><body></body>');
Object.defineProperty(globalThis, 'window', { value: window, configurable: true, writable: true });
Object.defineProperty(globalThis, 'document', { value: window.document, configurable: true, writable: true });
const { widest, evenWidths, evenWraps, keepEven } = await import('../../../src/activelabel/web/static/js/shell/even.js');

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

test('a row that fits only at the natural widths keeps them, so no button wraps alone', () => {
  const r = row(143, 128, 166, 114, 147, 148);
  r.style.columnGap = '8px';
  Object.defineProperty(r, 'clientWidth', { value: 976 });
  assert.equal(evenWraps(r, 166), true, '6 x 166 + gaps is 1036 px, the natural widths are 886 px');
  evenWidths(r);
  assert.equal(r.style.getPropertyValue('--even-w'), '');
  const wide = row(143, 128, 166);
  wide.style.columnGap = '8px';
  Object.defineProperty(wide, 'clientWidth', { value: 976 });
  evenWidths(wide);
  assert.equal(wide.style.getPropertyValue('--even-w'), '166px', 'a row that fits with the shared width keeps it');
  const narrow = row(300, 300, 300, 300);
  Object.defineProperty(narrow, 'clientWidth', { value: 500 });
  assert.equal(evenWraps(narrow, 300), false, 'a row that wraps anyway keeps the shared width');
});
