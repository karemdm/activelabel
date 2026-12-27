import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><main id="m"><section id="a"></section><section id="b"></section><section id="c"></section></main></body></html>', { url: 'http://localhost/settings' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, history: window.history, requestAnimationFrame: (fn) => fn() })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { activeSection, holdSection, subnav } = await import('../../../src/activelabel/web/static/js/shell/subnav.js');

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
  place({ a: -900, b: -400, c: 600 });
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

test('a title in the upper half of the window already marks its section, and a hidden page marks nothing (#1698)', () => {
  Object.defineProperty(window, 'scrollY', { value: 0, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: 900, configurable: true });
  place({ a: -100, b: 380, c: 800 });   // b's title is above 45% of the window (405 px): it is the one being read
  const { nav, update, destroy } = subnav(ITEMS, { label: 'S' });
  assert.deepEqual(current(nav), ['b']);
  place({ a: -100, b: 450, c: 800 });
  update();
  assert.deepEqual(current(nav), ['a'], 'a section still in the lower half is not reached');
  const hidden = document.createElement('div');
  hidden.hidden = true;
  hidden.append(nav);
  place({ a: 0, b: 0, c: 0 });   // a hidden element has no place: every top reads 0
  update();
  assert.deepEqual(current(nav), ['a'], 'the mark is kept while the page is hidden');
  destroy();
});

test('a link followed near the end of the page stays marked while its title is on screen (#1698)', () => {
  Object.defineProperty(window, 'scrollY', { value: 900, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: 700, configurable: true });
  Object.defineProperty(document.documentElement, 'scrollHeight', { value: 1600, configurable: true });
  place({ a: -900, b: 100, c: 450 });
  const { nav, destroy } = subnav(ITEMS, { label: 'S' });
  assert.deepEqual(current(nav), ['c'], 'at the end the last section is the current one');
  nav.querySelector('a[data-section="b"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
  window.dispatchEvent(new window.Event('scroll'));
  assert.deepEqual(current(nav), ['b'], 'the page cannot scroll further: the link followed keeps the mark');
  place({ a: -900, b: -500, c: 50 });
  window.dispatchEvent(new window.Event('scroll'));
  assert.deepEqual(current(nav), ['c'], 'once its title leaves the screen the page decides again');
  destroy();
});

test('#2105: a short section followed by its link or opened by the address keeps the mark while its title is at the top', () => {
  Object.defineProperty(window, 'scrollY', { value: 300, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: 768, configurable: true });
  Object.defineProperty(document.documentElement, 'scrollHeight', { value: 5000, configurable: true });
  place({ a: -300, b: 0, c: 200 });   // c's title is already above the line (345 px) but b is the one scrolled to
  const { nav, pick, destroy } = subnav(ITEMS, { label: 'S' });
  assert.deepEqual(current(nav), ['c'], 'without a choice the page decides');
  pick('b');
  assert.deepEqual(current(nav), ['b'], 'opened by the address on b');
  place({ a: -300, b: -250, c: -50 });
  window.dispatchEvent(new window.Event('scroll'));
  assert.deepEqual(current(nav), ['c'], 'once its title has left the top the page decides again');
  destroy();
});

test('holdSection keeps the section of the address at the top while the page grows, and lets go when the person acts', () => {
  const watchers = [];
  globalThis.ResizeObserver = class {
    constructor(fn) { this.fn = fn; this.on = true; watchers.push(this); }
    observe() {}
    disconnect() { this.on = false; }
  };
  const scrolled = place({ a: 0, b: 500, c: 900 });
  const picked = [];
  const host = document.getElementById('m');
  const release = holdSection(host, document.getElementById('b'), { update() {}, pick: (id) => picked.push(id) }, 60000);
  watchers[0].fn();
  assert.deepEqual(scrolled, ['b']);
  assert.deepEqual(picked, ['b']);
  const updates = [];
  const spy = { update: () => updates.push('u'), pick() {} };
  const hold = holdSection(host, document.getElementById('b'), spy, 60000);
  hold();
  assert.deepEqual(updates, ['u'], 'letting go reads the page where it is');
  window.dispatchEvent(new window.Event('wheel'));
  assert.equal(watchers[0].on, false, 'a wheel turn takes the page back');
  watchers[0].fn();
  release();
  delete globalThis.ResizeObserver;
  assert.equal(typeof holdSection(host, host, { update() {}, pick() {} })(), 'undefined', 'without ResizeObserver it does nothing');
});

test('#2277: the mark follows a scroll at once, without waiting for the next frame', () => {
  const frame = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = () => {};   // a frame that never comes (a page in the background)
  Object.defineProperty(window, 'scrollY', { value: 0, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: 900, configurable: true });
  place({ a: 0, b: 600, c: 900 });
  const { nav, destroy } = subnav(ITEMS, { label: 'S' });
  assert.deepEqual(current(nav), ['a']);
  place({ a: -700, b: -100, c: 300 });
  window.dispatchEvent(new window.Event('scroll'));
  assert.deepEqual(current(nav), ['c']);
  destroy();
  globalThis.requestAnimationFrame = frame;
});

test('at the very top of the page the first section is marked, even in a tall window where the next title is already in the upper half', () => {
  Object.defineProperty(window, 'scrollY', { value: 0, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: 1080, configurable: true });
  place({ a: 100, b: 370, c: 900 });   // b's title is above 45% of the window (486 px), but nothing was scrolled
  const { nav, update, destroy } = subnav(ITEMS, { label: 'S' });
  assert.deepEqual(current(nav), ['a']);
  Object.defineProperty(window, 'scrollY', { value: 40, configurable: true });
  place({ a: 60, b: 330, c: 860 });
  update();
  assert.deepEqual(current(nav), ['b'], 'once the page is scrolled the title in the upper half marks its section');
  destroy();
});
