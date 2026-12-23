import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const p = await import('../../../../src/activelabel/web/static/js/cv/annotator/panel_tabs.js');

setMessages({ a: 'Classes', b: 'Shapes', c: 'Info' }, 'en');

const tabsOf = () => ['a', 'b', 'c'].map((id) => ({ id, text: id, panel: document.createElement('div') }));

test('#1661: the arrows, Home and End move between the tabs; only the panel of the chosen tab shows', () => {
  assert.equal(p.tabForKey(['a', 'b', 'c'], 'c', 'ArrowRight'), 'a');
  assert.equal(p.tabForKey(['a', 'b', 'c'], 'a', 'ArrowLeft'), 'c');
  assert.equal(p.tabForKey(['a', 'b', 'c'], 'b', 'End'), 'c');
  assert.equal(p.tabForKey(['a', 'b', 'c'], 'b', 'Home'), 'a');
  assert.equal(p.tabForKey(['a', 'b', 'c'], 'b', 'Enter'), undefined);
  localStorage.clear();
  const tabs = tabsOf();
  const bar = p.createPanelTabs({ tabs });
  document.body.append(bar.element);
  const buttons = [...bar.element.querySelectorAll('[role="tab"]')];
  assert.deepEqual(tabs.map((tab) => tab.panel.hidden), [false, true, true]);
  buttons[0].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  assert.deepEqual(tabs.map((tab) => tab.panel.hidden), [true, false, true]);
  assert.equal(document.activeElement, buttons[1]);
  assert.equal(buttons[1].tabIndex, 0);
  assert.equal(buttons[0].tabIndex, -1);
  bar.element.remove();
});

test('#1661: the tab chosen is kept for the next visit, and a count follows the name', () => {
  localStorage.clear();
  let n = 0;
  const tabs = tabsOf();
  tabs[1].count = () => n;
  const bar = p.createPanelTabs({ tabs });
  const buttons = bar.element.querySelectorAll('[role="tab"]');
  assert.equal(buttons[1].textContent, 'Shapes');
  n = 12;
  bar.refresh();
  assert.equal(buttons[1].querySelector('.annot-tab-count').textContent, '12');
  buttons[2].click();
  assert.equal(localStorage.getItem(p.TAB_KEY), 'c');
  const next = tabsOf();
  p.createPanelTabs({ tabs: next });
  assert.deepEqual(next.map((tab) => tab.panel.hidden), [true, true, false]);
  const without = tabsOf().filter((tab) => tab.id !== 'c');
  p.createPanelTabs({ tabs: without });
  assert.equal(without[0].panel.hidden, false, 'a tab kept that this type has not falls back to the first');
  localStorage.clear();
});
