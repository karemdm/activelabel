import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><main id="m"><section id="a"></section><section id="b"></section><section id="c"></section></main></body></html>', { url: 'http://localhost/settings' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, history: window.history, requestAnimationFrame: (fn) => fn() })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { activeSection, subnav } = await import('../../../src/activelabel/web/static/js/shell/subnav.js');

const ITEMS = [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }, { id: 'c', label: 'C', danger: true }];
/** Puts the sections at these tops (px on screen) and returns the scrolled-to ids. */
function place(tops) {
  const scrolled = [];
  for (const [id, top] of Object.entries(tops)) {
    const sec = document.getElementById(id);
    sec.getBoundingClientRect = () => ({ top });
    sec.scrollIntoView = () => scrolled.push(id);
  }
  return scrolled;
}
const current = (nav) => [...nav.querySelectorAll('[aria-current]')].map((a) => a.dataset.section);

test('the section in view is the last one that reached the line, the first before any does', () => {
  assert.equal(activeSection([], 100), '');
  assert.equal(activeSection([{ id: 'a', top: 300 }, { id: 'b', top: 900 }], 100), 'a');
  assert.equal(activeSection([{ id: 'a', top: -500 }, { id: 'b', top: 60 }, { id: 'c', top: 400 }], 100), 'b');
});

test('the nav has one link per section, a name, and the danger one marked (#1431)', () => {
  place({ a: 0, b: 500, c: 900 });
  const { nav, destroy } = subnav(ITEMS, { label: 'Sections' });
  assert.equal(nav.getAttribute('aria-label'), 'Sections');
  assert.deepEqual([...nav.querySelectorAll('a')].map((a) => a.getAttribute('href')), ['#a', '#b', '#c']);
  assert.ok(nav.querySelector('a[data-section="c"]').classList.contains('danger'));
  destroy();
});

test('the scrollspy marks the section in view when the page scrolls', () => {
  place({ a: -600, b: 20, c: 500 });
  const { nav, destroy } = subnav(ITEMS, { label: 'S' });
  assert.deepEqual(current(nav), ['b']);
  place({ a: -1200, b: -600, c: 50 });
  window.dispatchEvent(new window.Event('scroll'));
  assert.deepEqual(current(nav), ['c'], 'only one link is current at a time');
  destroy();
  place({ a: 10, b: 500, c: 900 });
  window.dispatchEvent(new window.Event('scroll'));
  assert.deepEqual(current(nav), ['c'], 'a destroyed nav stops listening');
});

test('at the end of the page the last section is the current one, even when it is too short to reach the line', () => {
  place({ a: -900, b: -400, c: 300 });
  const { nav, destroy } = subnav(ITEMS, { label: 'S' });
  assert.deepEqual(current(nav), ['b']);
  Object.defineProperty(window, 'scrollY', { value: 900, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: 700, configurable: true });
  Object.defineProperty(document.documentElement, 'scrollHeight', { value: 1600, configurable: true });
  window.dispatchEvent(new window.Event('scroll'));
  assert.deepEqual(current(nav), ['c']);
  destroy();
  Object.defineProperty(window, 'scrollY', { value: 0, configurable: true });
});

test('a click scrolls to the section, moves the focus to it and keeps the address (#1431)', () => {
  const scrolled = place({ a: 0, b: 500, c: 900 });
  const { nav, destroy } = subnav(ITEMS, { label: 'S' });
  const click = new window.Event('click', { cancelable: true, bubbles: true });
  nav.querySelector('a[data-section="b"]').dispatchEvent(click);
  assert.equal(click.defaultPrevented, true);
  assert.deepEqual(scrolled, ['b']);
  assert.equal(window.location.hash, '#b');
  assert.equal(document.activeElement.id, 'b');
  assert.equal(document.getElementById('b').getAttribute('tabindex'), '-1');
  assert.deepEqual(current(nav), ['b']);
  destroy();
});

test('the arrow keys, Home and End move the focus along the links', () => {
  place({ a: 0, b: 500, c: 900 });
  const { nav, destroy } = subnav(ITEMS, { label: 'S' });
  document.body.append(nav);
  const [a, b, c] = nav.querySelectorAll('a');
  const press = (key) => nav.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  a.focus();
  press('ArrowDown'); assert.equal(document.activeElement, b);
  press('ArrowDown'); press('ArrowDown'); assert.equal(document.activeElement, c, 'stops at the last');
  press('ArrowUp'); assert.equal(document.activeElement, b);
  press('Home'); assert.equal(document.activeElement, a);
  press('End'); assert.equal(document.activeElement, c);
  press('x'); assert.equal(document.activeElement, c);
  destroy();
  nav.remove();
});
