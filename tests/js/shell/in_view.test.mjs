import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><body></body>');
Object.defineProperty(globalThis, 'window', { value: window, configurable: true, writable: true });
Object.defineProperty(globalThis, 'document', { value: window.document, configurable: true, writable: true });
const { shiftInto, openInView } = await import('../../../src/activelabel/web/static/js/shell/in_view.js');

test('a popover that crosses an edge moves back inside the window, one that fits stays (#2245)', () => {
  assert.equal(shiftInto({ left: 100, right: 400 }, 1024), 0);
  assert.equal(shiftInto({ left: 800, right: 1160 }, 1024), -144);
  assert.equal(shiftInto({ left: -20, right: 300 }, 1024), 28);
  assert.equal(shiftInto({ left: 0, right: 1200 }, 1024), 8, 'wider than the window: the left edge wins');
  assert.equal(shiftInto({ left: 800, right: 1160 }, 1024, { right: 990 }), -170, 'lined up with the control that opened it');
  assert.equal(shiftInto({ left: 100, right: 400 }, 1024, { right: 300 }), 0, 'a popover that fits does not move');
});

test('opening shifts the popover and focuses without scrolling the page (#2245)', () => {
  const pop = window.document.createElement('div');
  const wrap = window.document.createElement('div');
  wrap.getBoundingClientRect = () => ({ left: 900, right: 1000 });
  wrap.append(pop);
  pop.getBoundingClientRect = () => ({ left: 900, right: 1260 });
  Object.defineProperty(window.document.documentElement, 'clientWidth', { value: 1024, configurable: true });
  const calls = [];
  openInView(pop, { focus: (o) => calls.push(o) });
  assert.equal(pop.style.translate, '-260px 0', 'its right edge meets the right edge of the control');
  assert.deepEqual(calls, [{ preventScroll: true }]);
  pop.getBoundingClientRect = () => ({ left: 10, right: 300 });
  openInView(pop);
  assert.equal(pop.style.translate, '');
});
