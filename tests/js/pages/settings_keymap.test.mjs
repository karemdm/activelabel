import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html lang="en"><body><main id="page"></main></body></html>', { url: 'http://localhost/settings#shortcuts' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, Event: window.Event, CustomEvent: window.CustomEvent, KeyboardEvent: window.KeyboardEvent, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { keymapBlock } = await import('../../../src/activelabel/web/static/js/pages/settings_keymap.js');
const { storedKeys } = await import('../../../src/activelabel/web/static/js/shell/keymap.js');

setMessages({
  'keymap.title': 'Change keys', 'keymap.change': 'Change', 'keymap.reset': 'Reset', 'keymap.reset_all': 'Reset all keys',
  'keymap.change_for': 'Change the key of {command}', 'keymap.reset_for': 'Reset the key of {command}',
  'keymap.press': 'Press a key…', 'keymap.press_mod': 'Press the key to use with {mod}…', 'keymap.saved': '{command}: {key}',
  'keymap.reset_done': 'Key reset.', 'keymap.reset_all_done': 'All keys reset.', 'keymap.reserved': 'That key cannot be used.',
  'keymap.conflict': '{key} is already used by "{command}".', 'keymap.cmd_search': 'Open the search', 'keymap.cmd_activity': 'Open the activity',
}, 'en');

/** The block on the page, from a browser with no changed key. */
function draw() {
  localStorage.clear();
  const block = keymapBlock();
  document.getElementById('page').replaceChildren(block);
  return block;
}

/** A key press on the page. */
const press = (code, o = {}) => {
  const ev = new window.KeyboardEvent('keydown', { code, bubbles: true, cancelable: true, ...o });
  document.body.dispatchEvent(ev);
  return ev;
};

/** The keys of each row. */
const keys = (block) => [...block.querySelectorAll('.keymap-row')].map((r) => [r.dataset.command, r.querySelector('kbd').textContent]);

test('one row per command with its keys, Change and Reset; Reset all keys only once a key was changed', () => {
  const block = draw();
  assert.equal(block.querySelector('h3').textContent, 'Change keys');
  assert.deepEqual(keys(block), [['search', 'Ctrl / ⌘ + K'], ['activity', 'Alt + Q']]);
  const row = block.querySelector('[data-command="search"]');
  assert.equal(row.querySelector('[data-change]').getAttribute('aria-label'), 'Change the key of Open the search');
  assert.equal(row.querySelector('[data-reset]').disabled, true, 'its own key: nothing to reset');
  assert.equal(block.querySelector('[data-act="reset-all-keys"]').disabled, true);
});

test('Change waits for the next key: the new key works at once and the line says so; Reset gives the own key back', () => {
  const block = draw();
  block.querySelector('[data-change="search"]').click();
  assert.equal(block.querySelector('[data-change="search"]').getAttribute('aria-pressed'), 'true');
  assert.equal(block.querySelector('[data-command="search"] kbd').textContent, 'Press a key…');
  assert.equal(block.querySelector('.keymap-status').textContent, 'Press the key to use with Ctrl / ⌘…');
  press('ShiftLeft', { shiftKey: true });   // a modifier alone chooses nothing
  const ev = press('KeyP');
  assert.equal(ev.defaultPrevented, true);
  assert.deepEqual(storedKeys(), { search: { code: 'KeyP', shift: false } });
  assert.deepEqual(keys(block)[0], ['search', 'Ctrl / ⌘ + P']);
  assert.equal(block.querySelector('.keymap-status').textContent, 'Open the search: Ctrl / ⌘ + P');
  assert.equal(document.activeElement, block.querySelector('[data-change="search"]'), 'the focus returns to Change');
  assert.equal(block.querySelector('[data-act="reset-all-keys"]').disabled, false);
  press('KeyX');
  assert.deepEqual(storedKeys(), { search: { code: 'KeyP', shift: false } }, 'no longer waiting: a key changes nothing');
  block.querySelector('[data-reset="search"]').click();
  assert.deepEqual(storedKeys(), {});
  assert.equal(block.querySelector('.keymap-status').textContent, 'Key reset.');
});

test('Esc and Tab cancel; Enter, Space and Esc cannot be given; Shift goes with the key', () => {
  const block = draw();
  block.querySelector('[data-change="activity"]').click();
  press('Escape');
  assert.deepEqual(storedKeys(), {});
  assert.equal(block.querySelector('[data-change="activity"]').getAttribute('aria-pressed'), 'false');
  block.querySelector('[data-change="activity"]').click();
  const tab = press('Tab');
  assert.equal(tab.defaultPrevented, false, 'Tab still moves the focus');
  assert.equal(block.querySelector('[data-change="activity"]').getAttribute('aria-pressed'), 'false');
  block.querySelector('[data-change="activity"]').click();
  press('Enter');
  assert.equal(block.querySelector('.keymap-notice').textContent, 'That key cannot be used.');
  assert.equal(block.querySelector('[data-change="activity"]').getAttribute('aria-pressed'), 'true', 'it keeps waiting');
  press('KeyW', { shiftKey: true });
  assert.deepEqual(storedKeys(), { activity: { code: 'KeyW', shift: true } });
  assert.equal(block.querySelector('.keymap-notice'), null);
  block.querySelector('[data-act="reset-all-keys"]').click();
  assert.deepEqual(storedKeys(), {});
  assert.equal(block.querySelector('.keymap-status').textContent, 'All keys reset.');
});

test('a key another command has is refused with a line that names it, and the row keeps waiting', async () => {
  const { COMMANDS } = await import('../../../src/activelabel/web/static/js/shell/keymap.js');
  const twin = { ...COMMANDS[1], id: 'twin', title: 'keymap.cmd_search', code: 'KeyZ' };
  COMMANDS.push(twin);
  try {
    const block = draw();
    block.querySelector('[data-change="twin"]').click();
    press('KeyQ', { altKey: true });
    assert.equal(block.querySelector('[data-command="twin"] .keymap-notice').textContent, 'Alt + Q is already used by "Open the activity".');
    assert.deepEqual(storedKeys(), {});
    press('KeyY');
    assert.deepEqual(storedKeys(), { twin: { code: 'KeyY', shift: false } });
  } finally {
    COMMANDS.pop();
    localStorage.clear();
  }
});

test('a change of language draws the rows again in the new language', () => {
  const block = draw();
  setMessages({ 'keymap.cmd_search': 'Abrir a busca', 'keymap.cmd_activity': 'Abrir a atividade', 'keymap.change': 'Mudar' }, 'pt');
  document.dispatchEvent(new window.CustomEvent('al-language', { detail: { language: 'pt' } }));
  assert.equal(block.querySelector('.keymap-name').textContent, 'Abrir a busca');
  assert.equal(block.querySelector('[data-change]').textContent, 'Mudar');
});
