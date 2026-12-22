import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { hiddenSides, markOverflow } = await import('../../../../src/activelabel/web/static/js/cv/project/tab_overflow.js');

test('a bar that fits has no hidden side; a scrolled one has the sides with more tabs', () => {
  assert.equal(hiddenSides({ scrollLeft: 0, scrollWidth: 700, clientWidth: 700 }), '');
  assert.equal(hiddenSides({ scrollLeft: 0, scrollWidth: 900, clientWidth: 700 }), 'end');
  assert.equal(hiddenSides({ scrollLeft: 100, scrollWidth: 900, clientWidth: 700 }), 'start end');
  assert.equal(hiddenSides({ scrollLeft: 200, scrollWidth: 900, clientWidth: 700 }), 'start');
});

test('markOverflow writes data-more on the bar and follows its scrolling', () => {
  const bar = document.createElement('div');
  const box = { scrollLeft: 0, scrollWidth: 900, clientWidth: 700 };
  for (const key of Object.keys(box)) Object.defineProperty(bar, key, { get: () => box[key] });
  markOverflow(bar);
  assert.equal(bar.dataset.more, 'end');
  box.scrollLeft = 200;
  bar.dispatchEvent(new window.Event('scroll'));
  assert.equal(bar.dataset.more, 'start');
  box.scrollWidth = 700;
  box.scrollLeft = 0;
  bar.dispatchEvent(new window.Event('scroll'));
  assert.equal('more' in bar.dataset, false);
});
