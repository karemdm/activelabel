import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const s = await import('../../../../src/activelabel/web/static/js/cv/annotator/side_splitter.js');

setMessages({ 'annotator.resize_panel': 'Panel width' }, 'en');

const key = (node, name) => node.dispatchEvent(new window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));

test('#1661: the width stays between 240 and 520 px, the default for anything else', () => {
  assert.equal(s.clampWidth(100), 240);
  assert.equal(s.clampWidth(900), 520);
  assert.equal(s.clampWidth(333.4), 333);
  assert.equal(s.clampWidth(Number.NaN), 300);
  assert.equal(s.widthForKey('ArrowLeft', 300), 316, 'the divider is left of the panel: ← widens it');
  assert.equal(s.widthForKey('ArrowRight', 300), 284);
  assert.equal(s.widthForKey('Home', 300), 240);
  assert.equal(s.widthForKey('End', 300), 520);
  assert.equal(s.widthForKey('a', 300), undefined);
});

test('#1661: the arrows, Home, End and a double click move the divider; the width is kept in the browser', () => {
  localStorage.clear();
  const layout = document.createElement('div');
  const bar = s.createSplitter({ layout });
  assert.equal(bar.element.getAttribute('role'), 'separator');
  assert.equal(layout.style.getPropertyValue('--side-w'), '', 'never moved: the width of the style sheet, narrower on a smaller screen');
  assert.equal(bar.element.getAttribute('aria-valuenow'), '300');
  key(bar.element, 'End');
  assert.equal(layout.style.getPropertyValue('--side-w'), '520px');
  assert.equal(bar.element.getAttribute('aria-valuenow'), '520');
  key(bar.element, 'ArrowRight');
  assert.equal(bar.width(), 504);
  assert.equal(localStorage.getItem(s.SIDE_KEY), '504');
  const again = s.createSplitter({ layout: document.createElement('div') });
  assert.equal(again.width(), 504, 'a reload keeps the width');
  bar.element.dispatchEvent(new window.MouseEvent('dblclick'));
  assert.equal(bar.width(), 300);
  localStorage.clear();
});
