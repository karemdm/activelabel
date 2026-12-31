import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html lang="en"><body><nav id="crumbs"></nav><main id="page"></main></body></html>', { url: 'http://localhost/settings' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event, CustomEvent: window.CustomEvent, location: window.location })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
window.scrollTo = () => {};
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const m = await import('../../../src/activelabel/web/static/js/pages/settings_sections.js');

setMessages({ 'settings.title': 'App settings', 'app.name': 'ActiveLabel', 'settings.nav_label': 'Sections of the settings' }, 'en');

const IDS = ['general', 'shortcuts', 'trash'];

/** Three sections and the list of them, drawn on the page; returns the list, the sections and what each was told. */
function draw() {
  const shown = [];
  const sections = IDS.map((id) => {
    const node = document.createElement('section');
    node.id = id;
    node.addEventListener(m.SHOWN_EVENT, () => shown.push(id));
    return { id, label: () => id[0].toUpperCase() + id.slice(1), node };
  });
  const page = document.getElementById('page');
  page.replaceChildren();
  const nav = m.settingsSections(sections);
  page.append(nav, ...sections.map((s) => s.node));
  return { nav, sections, shown };
}

/** The sections not hidden. */
const visible = (sections) => sections.filter((s) => !s.node.hidden).map((s) => s.id);

/** The texts of the breadcrumb. */
const crumbs = () => [...document.querySelectorAll('#crumbs li')].map((li) => li.textContent);

test('the section an address names, the first one when it names none; #look still opens General', () => {
  assert.equal(m.sectionOf('', IDS), 'general');
  assert.equal(m.sectionOf('#trash', IDS), 'trash');
  assert.equal(m.sectionOf('#look', IDS), 'general');
  assert.equal(m.sectionOf('#nowhere', IDS), 'general');
});

test('General is the page itself, the other sections the page and their name; a query is kept', () => {
  window.history.replaceState(null, '', '/settings?from=import');
  assert.equal(m.sectionAddress('general', IDS), '/settings?from=import');
  assert.equal(m.sectionAddress('trash', IDS), '/settings?from=import#trash');
  window.history.replaceState(null, '', '/settings');
});

test('the page opens on the section of its address, its link marked and the breadcrumb naming it', () => {
  window.history.replaceState(null, '', '/settings#shortcuts');
  const { nav, sections } = draw();
  assert.deepEqual(visible(sections), ['shortcuts']);
  assert.deepEqual([...nav.querySelectorAll('[aria-current="page"]')].map((a) => a.dataset.section), ['shortcuts']);
  assert.deepEqual(crumbs(), ['App settings', 'Shortcuts']);
  assert.equal(document.querySelector('#crumbs a').getAttribute('href'), '/settings');
  assert.equal(document.title, 'Shortcuts · App settings · ActiveLabel');
  window.history.replaceState(null, '', '/settings');
});

test('General has the breadcrumb of the page only, as in Continuous Learning', () => {
  window.history.replaceState(null, '', '/settings');
  const { sections } = draw();
  assert.deepEqual(visible(sections), ['general']);
  assert.deepEqual(crumbs(), ['App settings']);
  assert.equal(document.title, 'App settings · ActiveLabel');
});

test('a link opens its section with a new address in the history; Back comes back to the one before', () => {
  window.history.replaceState(null, '', '/settings');
  const { nav, sections, shown } = draw();
  const before = window.history.length;
  nav.querySelector('[data-section="trash"]').click();
  assert.equal(location.hash, '#trash');
  assert.equal(window.history.length, before + 1, 'a new entry: Back works');
  assert.deepEqual(visible(sections), ['trash']);
  assert.deepEqual(shown, ['trash'], 'the section is told it is shown again (the Trash reads its list)');
  nav.querySelector('[data-section="trash"]').click();
  assert.equal(window.history.length, before + 1, 'the section shown already adds nothing');
  window.history.replaceState(null, '', '/settings');
  window.dispatchEvent(new window.PopStateEvent('popstate'));
  window.dispatchEvent(new window.HashChangeEvent('hashchange'));
  assert.deepEqual(visible(sections), ['general']);
  assert.deepEqual(shown, ['trash', 'general'], 'popstate and hashchange of one move show it once');
  assert.deepEqual(crumbs(), ['App settings']);
});

test('a click with Ctrl or the middle button is left to the browser (a new tab)', () => {
  window.history.replaceState(null, '', '/settings');
  const { nav, sections } = draw();
  const link = nav.querySelector('[data-section="shortcuts"]');
  const ev = new window.MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true });
  link.addEventListener('click', (e) => e.preventDefault());   // jsdom would try to navigate
  link.dispatchEvent(ev);
  assert.deepEqual(visible(sections), ['general']);
});

test('the arrows, Home and End move the focus along the links', () => {
  window.history.replaceState(null, '', '/settings');
  const { nav } = draw();
  const links = [...nav.querySelectorAll('a')];
  links[0].focus();
  const key = (k) => links.find((a) => a === document.activeElement).dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  key('ArrowDown');
  assert.equal(document.activeElement, links[1]);
  key('End');
  assert.equal(document.activeElement, links[2]);
  key('ArrowDown');
  assert.equal(document.activeElement, links[2], 'the last stays');
  key('Home');
  assert.equal(document.activeElement, links[0]);
  key('x');
  assert.equal(document.activeElement, links[0]);
});

test('a list taken off the page stops following the address', () => {
  window.history.replaceState(null, '', '/settings');
  const { nav, sections } = draw();
  nav.remove();
  window.history.replaceState(null, '', '/settings#trash');
  window.dispatchEvent(new window.HashChangeEvent('hashchange'));
  assert.deepEqual(visible(sections), ['general']);
  window.history.replaceState(null, '', '/settings');
});
