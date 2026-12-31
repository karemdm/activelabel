import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM(`<!doctype html><html><body>
  <div id="wrap"><button type="button" id="btn">More</button>
    <div id="panel" hidden><a class="popover-item" href="#a">A</a><button type="button" class="popover-item" disabled>B</button><a class="popover-item" href="#c">C</a></div></div>
  <button type="button" id="outside">Outside</button>
</body></html>`, { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { createPopover } = await import('../../../src/activelabel/web/static/js/shell/popover.js');

const wrapper = document.getElementById('wrap');
const button = document.getElementById('btn');
const panel = document.getElementById('panel');
let opened = 0;
const pop = createPopover({ wrapper, button, panel, onOpen: () => { opened += 1; } });
const key = (k) => wrapper.dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));

test('the button opens the panel on its first item and says so; a second click closes it', () => {
  assert.equal(button.getAttribute('aria-expanded'), 'false');
  button.click();
  assert.ok(pop.isOpen() && !panel.hidden && opened === 1);
  assert.equal(button.getAttribute('aria-expanded'), 'true');
  assert.equal(document.activeElement.getAttribute('href'), '#a');
  button.click();
  assert.ok(!pop.isOpen());
  assert.equal(document.activeElement, button);
});

test('the arrows, Home and End move between the enabled items; Esc closes and gives the focus back', () => {
  pop.open();
  key('ArrowDown');
  assert.equal(document.activeElement.getAttribute('href'), '#c', 'the disabled item is skipped');
  key('ArrowDown');
  assert.equal(document.activeElement.getAttribute('href'), '#a', 'it wraps around');
  key('ArrowUp');
  assert.equal(document.activeElement.getAttribute('href'), '#c');
  key('Home');
  assert.equal(document.activeElement.getAttribute('href'), '#a');
  key('End');
  assert.equal(document.activeElement.getAttribute('href'), '#c');
  key('x');
  assert.ok(pop.isOpen(), 'another key changes nothing');
  key('Escape');
  assert.ok(!pop.isOpen());
  assert.equal(document.activeElement, button);
  key('Escape');   // closed: nothing happens
});

test('a click or the focus outside the wrapper closes it', () => {
  pop.open();
  panel.querySelector('a').dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
  assert.ok(pop.isOpen(), 'a click inside keeps it');
  document.getElementById('outside').dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
  assert.ok(!pop.isOpen());
  pop.open();
  wrapper.dispatchEvent(new window.FocusEvent('focusout', { relatedTarget: panel.querySelector('a') }));
  assert.ok(pop.isOpen(), 'the focus moving inside keeps it');
  wrapper.dispatchEvent(new window.FocusEvent('focusout', { relatedTarget: document.getElementById('outside') }));
  assert.ok(!pop.isOpen());
  pop.close();   // already closed: nothing happens
});
