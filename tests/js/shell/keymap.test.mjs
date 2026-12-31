import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const page = `<!doctype html><html lang="en"><body>
<button id="search-toggle" title="Search (Ctrl K)" aria-label="Search (Ctrl K)" aria-keyshortcuts="Control+K Meta+K"><kbd class="search-kbd">Ctrl K</kbd></button>
<button id="queue-toggle" title="Running now (Alt+Q)" aria-keyshortcuts="Alt+Q"></button>
<dialog class="search-dialog"></dialog><dialog id="other"></dialog></body></html>`;
const { window } = new JSDOM(page, { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, Event: window.Event, CustomEvent: window.CustomEvent, KeyboardEvent: window.KeyboardEvent, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.close) proto.close = function close() { this.removeAttribute('open'); };
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const m = await import('../../../src/activelabel/web/static/js/shell/keymap.js');

setMessages({ 'search.open': 'Search (Ctrl K)', 'queue.shortcut': 'Running now (Alt+Q)', 'keymap.cmd_search': 'Open the search', 'keymap.cmd_activity': 'Open the activity' }, 'en');

const search = m.COMMANDS.find((c) => c.id === 'search');
const activity = m.COMMANDS.find((c) => c.id === 'activity');

/** A key press with its modifiers. */
const press = (code, o = {}) => new window.KeyboardEvent('keydown', { code, key: code.replace(/^Key/, '').toLowerCase(), bubbles: true, cancelable: true, ...o });

test('every command has its own key until it is changed, and the labels name the modifier that stays', () => {
  localStorage.clear();
  assert.deepEqual(m.keyOf(search), { code: 'KeyK', shift: false });
  assert.equal(m.keyLabel(search, m.keyOf(search)), 'Ctrl / ⌘ + K');
  assert.equal(m.keyLabel(activity, { code: 'KeyW', shift: true }), 'Alt + Shift + W');
  assert.equal(m.ariaKeys(search, { code: 'KeyP', shift: false }), 'Control+P Meta+P');
  assert.equal(m.ariaKeys(activity, { code: 'KeyQ', shift: true }), 'Alt+Shift+Q');
  assert.equal(m.shortLabel(search, { code: 'Slash', shift: false }), 'Ctrl /');
  assert.deepEqual(m.listCommands().map((c) => [c.id, c.title, c.keys, c.changed]), [['search', 'Open the search', 'Ctrl / ⌘ + K', false], ['activity', 'Open the activity', 'Alt + Q', false]]);
});

test('a changed key is kept in the browser; its own key again, or a reset, removes the change', () => {
  localStorage.clear();
  m.setKey('search', 'KeyP', false);
  assert.deepEqual(JSON.parse(localStorage.getItem(m.KEYMAP_KEY)), { search: { code: 'KeyP', shift: false } });
  assert.equal(m.listCommands()[0].changed, true);
  m.setKey('search', 'KeyK', false);
  assert.equal(localStorage.getItem(m.KEYMAP_KEY), null, 'its own key is no change');
  m.setKey('search', 'KeyP', true);
  m.setKey('activity', 'KeyW', false);
  m.resetKeys('search');
  assert.deepEqual(m.storedKeys(), { activity: { code: 'KeyW', shift: false } });
  m.resetKeys();
  assert.deepEqual(m.storedKeys(), {});
  m.setKey('nothing', 'KeyP', false);
  assert.deepEqual(m.storedKeys(), {}, 'an unknown command changes nothing');
  localStorage.setItem(m.KEYMAP_KEY, '{broken');
  assert.deepEqual(m.storedKeys(), {}, 'a broken value reads as no change');
  localStorage.clear();
});

test('a key another command has with the same modifier is a conflict that names it', () => {
  localStorage.clear();
  m.setKey('activity', 'KeyP', false);
  assert.equal(m.findConflict('search', 'KeyP', false), null, 'Alt + P and Ctrl + P are two keys');
  const sameModifier = { ...activity, id: 'other' };
  m.COMMANDS.push(sameModifier);
  try {
    assert.equal(m.findConflict('other', 'KeyP', false), activity);
    assert.equal(m.findConflict('other', 'KeyP', true), null, 'Shift makes it another key');
  } finally {
    m.COMMANDS.pop();
  }
  assert.equal(m.findConflict('nothing', 'KeyP', false), null);
  localStorage.clear();
});

test('the buttons show the key now: the key of the search, the tooltips and aria-keyshortcuts', () => {
  localStorage.clear();
  m.setKey('search', 'KeyP', false);
  m.setKey('activity', 'KeyW', true);
  const sb = document.getElementById('search-toggle');
  const qb = document.getElementById('queue-toggle');
  assert.equal(sb.querySelector('.search-kbd').textContent, 'Ctrl P');
  assert.equal(sb.title, 'Search (Ctrl P)');
  assert.equal(sb.getAttribute('aria-label'), 'Search (Ctrl P)');
  assert.equal(sb.getAttribute('aria-keyshortcuts'), 'Control+P Meta+P');
  assert.equal(qb.title, 'Running now (Alt+Shift+W)');
  m.resetKeys();
  assert.equal(sb.title, 'Search (Ctrl K)');
  assert.equal(qb.getAttribute('aria-keyshortcuts'), 'Alt+Q');
});

test('a changed key opens its command and the old key is let go; its own key is left to the search', () => {
  localStorage.clear();
  const clicks = [];
  const sb = document.getElementById('search-toggle');
  const qb = document.getElementById('queue-toggle');
  sb.onclick = () => clicks.push('search');
  qb.onclick = () => clicks.push('activity');
  const own = press('KeyK', { ctrlKey: true });
  m.routeKey(own);
  assert.equal(own.defaultPrevented, false, 'not changed: the search takes Ctrl + K itself');
  m.setKey('search', 'KeyP', false);
  m.setKey('activity', 'KeyW', false);
  const fresh = press('KeyP', { metaKey: true });
  m.routeKey(fresh);
  assert.equal(fresh.defaultPrevented, true);
  m.routeKey(press('KeyW', { altKey: true }));
  m.routeKey(press('KeyP', { ctrlKey: true, altKey: true }));   // another modifier: not the key
  m.routeKey(press('KeyW'));
  m.routeKey(press('ShiftLeft', { shiftKey: true }));
  assert.deepEqual(clicks, ['search', 'activity']);
  let stopped = false;
  const old = press('KeyK', { ctrlKey: true });
  old.stopPropagation = () => { stopped = true; };
  m.routeKey(old);
  assert.equal(stopped, true, 'Ctrl + K no longer reaches the search');
  assert.equal(old.defaultPrevented, false, 'the browser keeps its own meaning of the key');
  localStorage.clear();
});

test('with a window open the changed key of the search closes its own window and leaves the others alone', () => {
  localStorage.clear();
  m.setKey('search', 'KeyP', false);
  const clicks = [];
  document.getElementById('search-toggle').onclick = () => clicks.push('search');
  const palette = document.querySelector('.search-dialog');
  palette.setAttribute('open', '');
  m.routeKey(press('KeyP', { ctrlKey: true }));
  assert.equal(palette.hasAttribute('open'), false, 'the key closes the search as Ctrl + K does');
  const other = document.getElementById('other');
  other.setAttribute('open', '');
  const ev = press('KeyP', { ctrlKey: true });
  m.routeKey(ev);
  assert.equal(ev.defaultPrevented, false, 'another window keeps the keyboard');
  other.removeAttribute('open');
  const wait = document.body.appendChild(document.createElement('button'));
  wait.setAttribute('data-change', 'search');
  wait.setAttribute('aria-pressed', 'true');
  m.routeKey(press('KeyP', { ctrlKey: true }));
  assert.deepEqual(clicks, [], 'Change keys waiting takes the key');
  wait.remove();
  localStorage.clear();
});

test('initKeymap shows the keys and routes the presses before the page does; a language change writes the tooltips again', () => {
  localStorage.clear();
  m.setKey('activity', 'KeyW', false);
  const clicks = [];
  document.getElementById('queue-toggle').onclick = () => clicks.push('activity');
  m.initKeymap();
  document.body.dispatchEvent(press('KeyW', { altKey: true }));
  assert.deepEqual(clicks, ['activity']);
  setMessages({ 'search.open': 'Buscar (Ctrl K)', 'queue.shortcut': 'Agora (Alt+Q)' }, 'pt');
  document.dispatchEvent(new window.CustomEvent('al-language', { detail: { language: 'pt' } }));
  assert.equal(document.getElementById('queue-toggle').title, 'Agora (Alt+W)');
  localStorage.clear();
});
