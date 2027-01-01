import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle } from '../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/projects/1' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage, CustomEvent: window.CustomEvent })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { RECENT_KEY, recentIds, rememberProject, switcherItems, switchHref, projectSwitcher } =
  await import('../../../src/activelabel/web/static/js/shell/project_switcher.js');

setMessages({ 'switcher.label': 'Switch project', 'switcher.search': 'Search projects', 'switcher.recent': 'Recent projects', 'switcher.all': 'All projects', 'search.none': 'Nothing found' }, 'en');

const PROJECTS = ['Cats', 'Dogs', 'Birds', 'Fish', 'Horses', 'Lions', 'Catfish'].map((name, i) => ({ id: i + 1, name, task: 'detection', counts: { active: 10 * i } }));

test('the recent projects keep the last five, newest first, without repeats', () => {
  localStorage.removeItem(RECENT_KEY);
  [1, 2, 3, 4, 5, 6, 2].forEach(rememberProject);
  assert.deepEqual(recentIds(), ['2', '6', '5', '4', '3']);
  localStorage.setItem(RECENT_KEY, 'not json');
  assert.deepEqual(recentIds(), [], 'a broken value is ignored');
});

test('without a search the popover lists the recent ones, then the newest; with one, the names that have it, the starts first', () => {
  assert.deepEqual(switcherItems(PROJECTS, '', ['3', '1', '99']).map((p) => p.name), ['Birds', 'Cats', 'Catfish', 'Lions', 'Horses'], '#4051');
  assert.deepEqual(switcherItems(PROJECTS, '', []).map((p) => p.name), ['Catfish', 'Lions', 'Horses', 'Fish', 'Birds'], 'nothing stored: the five newest');
  assert.deepEqual(switcherItems(PROJECTS, 'cat', []).map((p) => p.name), ['Cats', 'Catfish']);
  assert.deepEqual(switcherItems(PROJECTS, 'ISH', []).map((p) => p.name), ['Fish', 'Catfish']);
});

test('a project opens on the same step; an unknown step opens the overview', () => {
  assert.equal(switchHref(4, 'training', ['overview', 'training']), '/projects/4#training');
  assert.equal(switchHref(4, 'explore', ['overview', 'training']), '/projects/4');
  assert.equal(switchHref(4, null, ['training']), '/projects/4');
});

test('the switcher shows the name, a skeleton while it is read, and opens a popover and Esc closes it', async () => {
  const loading = projectSwitcher({ projectId: '1', name: '', step: null, steps: [] });
  assert.ok(loading.querySelector('.side-switch-skeleton'));
  const node = projectSwitcher({ projectId: '1', name: 'Cats', step: 'training', steps: ['training'] });
  document.body.append(node);
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(PROJECTS) });
  const button = node.querySelector('button');
  assert.equal(button.querySelector('.side-switch-name').textContent, 'Cats');   // #4051: one button with the initial, the name and the arrow
  assert.equal(button.querySelector('.side-switch-dot').textContent, 'C');
  assert.equal(button.getAttribute('aria-expanded'), 'false');
  button.click();
  await settle();
  assert.equal(node.querySelector('.switch-panel').hidden, false);
  assert.equal(button.getAttribute('aria-expanded'), 'true');
  assert.ok(node.querySelectorAll('[role="option"]').length >= 1);
  assert.equal(node.querySelector('.switch-all').getAttribute('href'), '/');
  assert.equal(node.querySelector('input').getAttribute('type'), 'text', '#4460: not type=search, where the first Esc only empties the field');
  node.querySelector('input').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(node.querySelector('.switch-panel').hidden, true, 'Esc closes it');
});

test('#2054: drawing the header again does not add listeners to the document, and a click outside still closes the one on the page', () => {
  const added = [];
  const real = document.addEventListener;
  document.addEventListener = function spy(type, ...rest) { added.push(type); return real.call(this, type, ...rest); };
  let live = null;
  try {
    for (let i = 0; i < 20; i += 1) {
      live?.remove();
      live = projectSwitcher({ projectId: '1', name: 'Cats', step: null, steps: [] });
      document.body.append(live);
    }
  } finally {
    document.addEventListener = real;
  }
  assert.ok(added.length <= 2, `the document got ${added.length} listeners from 20 redraws`);
  live.querySelector('.side-switch-btn').click();
  assert.equal(live.querySelector('.switch-panel').hidden, false, 'the popover opens');
  document.body.click();
  assert.equal(live.querySelector('.switch-panel').hidden, true, 'a click outside closes it');
  live.remove();
});

test('#2201: the name of the project is marked as a name the person wrote, the skeleton and the options too', async () => {
  const named = projectSwitcher({ projectId: '1', name: 'Explore', step: null, steps: [] });
  assert.equal(named.querySelector('button').getAttribute('translate'), 'no');
  assert.equal(projectSwitcher({ projectId: '1', name: '', step: null, steps: [] }).querySelector('button').hasAttribute('translate'), false);
  document.body.append(named);
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(PROJECTS) });
  named.querySelector('button').click();
  await settle();
  assert.ok([...named.querySelectorAll('[role="option"]')].every((o) => o.getAttribute('translate') === 'no'));
  named.remove();
});

test('a11y round 2: the button is named by the project name it shows, then what it does (WCAG 2.5.3)', () => {
  const live = projectSwitcher({ projectId: '1', name: 'Cats', step: null, steps: [] });
  document.body.append(live);
  const button = live.querySelector('.side-switch-btn');
  const text = (id) => document.getElementById(id).textContent;
  assert.deepEqual(button.getAttribute('aria-labelledby').split(' ').map(text), ['Cats', 'Switch project']);
  live.remove();
  const loading = projectSwitcher({ projectId: '1', name: '', step: null, steps: [] });
  document.body.append(loading);
  assert.equal(loading.querySelector('.side-switch-btn').getAttribute('aria-labelledby'), 'side-switch-act', 'before the name is read: what it does');
  loading.remove();
});

test('#4051: in the sidebar the switcher is one button; its popover lists the projects and ends with All projects', async () => {
  const live = projectSwitcher({ projectId: '4', name: 'Cats', step: 'training', steps: ['training'] });
  document.body.append(live);
  assert.equal(live.className, 'side-switch');
  assert.equal(live.querySelector('a'), live.querySelector('.switch-all'), 'no link but All projects: the overview is the item under it');
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(PROJECTS) });
  live.querySelector('.side-switch-btn').click();
  await settle();
  assert.equal(live.querySelector('#proj-switch-panel').hidden, false);
  assert.equal(live.querySelector('.switch-panel').lastElementChild.textContent, 'All projects');
  live.remove();
});
