import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><body><div id="x"></div></body>');
Object.defineProperty(globalThis, 'window', { value: window, configurable: true, writable: true });
const { prefersReducedMotion, scrollToNode } = await import('../../../src/activelabel/web/static/js/shell/motion.js');

const reduce = (on) => { window.matchMedia = (query) => ({ matches: on && query.includes('reduce') }); };
const node = () => { const calls = []; return { calls, scrollIntoView: (o) => calls.push(o) }; };

test('scrolling is smooth, and immediate when the person prefers reduced motion (#2063)', () => {
  const a = node();
  reduce(false);
  scrollToNode(a);
  assert.deepEqual(a.calls, [{ block: 'start', behavior: 'smooth' }]);
  const b = node();
  reduce(true);
  assert.equal(prefersReducedMotion(), true);
  scrollToNode(b, 'nearest');
  assert.deepEqual(b.calls, [{ block: 'nearest', behavior: 'auto' }]);
});

test('without matchMedia the scroll stays smooth', () => {
  delete window.matchMedia;
  const a = node();
  scrollToNode(a);
  assert.equal(a.calls[0].behavior, 'smooth');
});
