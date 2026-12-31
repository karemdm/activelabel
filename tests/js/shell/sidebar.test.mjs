import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM(`<!doctype html><html><body>
  <aside id="sidebar"><a class="side-link" href="/"><span class="side-label">Projects</span></a><button type="button" class="step" aria-label="Images (done)" title="Images · 3 images">Images</button><button type="button" id="queue-toggle">Queue</button>
    <button type="button" class="side-link" id="side-collapse" aria-expanded="true"><span class="side-label">Collapse menu</span></button></aside>
  <div id="nav-scrim" hidden></div>
  <button type="button" id="menu-toggle" aria-expanded="false">Menu</button>
</body></html>`, { url: 'http://localhost/' });
let narrow = false;   // the width the page answers to matchMedia
window.matchMedia = () => ({ matches: narrow, addEventListener() {} });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { COLLAPSE_KEY, PANEL_OPEN, autoCollapsed, focusBackTo, initCollapse, initSidebar } = await import('../../../src/activelabel/web/static/js/shell/sidebar.js');

setMessages({ 'nav.collapse': 'Collapse menu', 'nav.expand': 'Expand menu' }, 'en');

const drawer = initSidebar();
const button = document.getElementById('menu-toggle');
const scrim = document.getElementById('nav-scrim');
const isOpen = () => document.body.classList.contains('nav-open');

test('the menu button opens the drawer with its overlay and says so', () => {
  button.click();
  assert.ok(isOpen());
  assert.equal(button.getAttribute('aria-expanded'), 'true');
  assert.equal(scrim.hidden, false);
  assert.equal(document.activeElement, document.querySelector('#sidebar a'));
});

test('Esc and the overlay close it and give the keyboard back to the menu button', () => {
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
  assert.ok(!isOpen());
  assert.equal(document.activeElement, button);
  drawer.open();
  scrim.click();
  assert.ok(!isOpen() && scrim.hidden);
});

test('a step chosen in the drawer closes it; the queue keeps it open', () => {
  drawer.open();
  document.getElementById('queue-toggle').click();
  assert.ok(isOpen());
  document.querySelector('#sidebar .step').click();
  assert.ok(!isOpen());
});

test('#860: a panel that opens over the page (the queue, the search) closes the drawer', () => {
  drawer.open();
  document.dispatchEvent(new window.CustomEvent(PANEL_OPEN, { detail: { panel: 'queue' } }));
  assert.ok(!isOpen() && scrim.hidden);
  assert.equal(button.getAttribute('aria-expanded'), 'false');
});

test('#4051: the switcher of projects opens inside the drawer and leaves it open', () => {
  drawer.open();
  document.dispatchEvent(new window.CustomEvent(PANEL_OPEN, { detail: { panel: 'switcher' } }));
  assert.ok(isOpen());
  drawer.close();
});

test('#860: a panel opened from the closed drawer gives the keyboard back to the menu button', () => {
  const queueButton = document.getElementById('queue-toggle');
  narrow = true;
  try {
    assert.equal(focusBackTo(queueButton), button);
    drawer.open();
    assert.equal(focusBackTo(queueButton), queueButton);
    drawer.close();
  } finally {
    narrow = false;
  }
  assert.equal(focusBackTo(queueButton), queueButton);
});

test('#860: Recolher menu folds the sidebar, says so with aria-expanded and remembers it', () => {
  const collapse = initCollapse();
  const toggle = document.getElementById('side-collapse');
  const root = document.documentElement;
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  toggle.click();
  assert.ok(root.classList.contains('side-collapsed'));
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(localStorage.getItem(COLLAPSE_KEY), 'collapsed');
  assert.equal(toggle.dataset.tip, 'Expand menu');
  toggle.click();
  assert.ok(!collapse.isCollapsed());
  assert.equal(localStorage.getItem(COLLAPSE_KEY), 'expanded');
});

test('#4083: in the annotator and under 1280 px the button opens the folded sidebar for this page only', () => {
  const collapse = initCollapse();
  const root = document.documentElement;
  localStorage.setItem(COLLAPSE_KEY, 'collapsed');
  assert.ok(!autoCollapsed(), 'a wide window on another page keeps the choice');
  document.body.dataset.page = 'annotate';
  assert.ok(autoCollapsed());
  collapse.set(false);
  assert.ok(!root.classList.contains('side-collapsed'), 'opened');
  assert.equal(localStorage.getItem(COLLAPSE_KEY), 'collapsed', 'the other pages stay folded');
  delete document.body.dataset.page;
  narrow = true;
  try {
    assert.ok(autoCollapsed());
    collapse.set(true);
    assert.equal(localStorage.getItem(COLLAPSE_KEY), 'collapsed');
    localStorage.setItem(COLLAPSE_KEY, 'expanded');
    collapse.set(true);
    assert.equal(localStorage.getItem(COLLAPSE_KEY), 'expanded', 'folding a narrow window by itself is no choice');
  } finally {
    narrow = false;
  }
  collapse.set(false);
  assert.equal(localStorage.getItem(COLLAPSE_KEY), 'expanded');
});

test('#860: folded, each item names itself in a tooltip on hover or focus, and only one tooltip shows', () => {
  const collapse = initCollapse();
  collapse.set(true);
  const tips = document.querySelectorAll('.side-tip');
  const tip = tips[tips.length - 1];
  const step = document.querySelector('#sidebar .step');
  step.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
  assert.equal(tip.hidden, false);
  assert.equal(tip.textContent, 'Images · 3 images');  // the title carries the state (#861)
  assert.equal(step.hasAttribute('title'), false);
  document.getElementById('sidebar').dispatchEvent(new window.MouseEvent('mouseleave'));
  assert.equal(tip.hidden, true);
  assert.equal(step.getAttribute('title'), 'Images · 3 images');
  document.querySelector('#sidebar a').dispatchEvent(new window.FocusEvent('focusin', { bubbles: true }));
  assert.equal(tip.textContent, 'Projects');
  /* expanded, or in the drawer, the names are on screen and no tooltip shows */
  /* #4051: a popover that opens hides the tip, so the name never covers it */
  document.dispatchEvent(new window.CustomEvent(PANEL_OPEN, { detail: { panel: 'switcher' } }));
  assert.equal(tip.hidden, true);
  collapse.set(false);
  step.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
  assert.equal(tip.hidden, true);
});

test('a page without the drawer parts is left alone', () => {
  const other = new JSDOM('<!doctype html><html><body></body></html>');
  const real = globalThis.document;
  globalThis.document = other.window.document;
  try {
    assert.equal(initSidebar(), null);
    assert.equal(initCollapse(), null);
  } finally {
    globalThis.document = real;
  }
});
