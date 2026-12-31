// @ts-check
/* The keys of the shortcuts of the whole app that a person can change (#4055), as Change keys of Continuous Learning:
 * open the search (Ctrl / ⌘ + K) and open the activity (Alt + Q). The modifier of a command stays; the person chooses
 * the key that goes with it (the physical key, `event.code`, so it works on ABNT2 and other layouts) and Shift if they
 * want. The keys are kept in this browser. A changed key works at once: a listener that runs before the ones of the
 * search and of the activity opens the command with its new key (a click on its button) and frees its old one. */
import { keyName } from './hotkeys.js';
import { t } from './i18n.js';
import { LANGUAGE_EVENT } from './language.js';

/** The key in localStorage that keeps the changed keys: `{ id: { code, shift } }`. */
export const KEYMAP_KEY = 'al-keymap';

/** The keys that cannot be given to a command: they press buttons, move the focus or close a window. */
export const RESERVED_CODES = new Set(['Enter', 'NumpadEnter', 'Space', 'Escape', 'Tab']);

/** Pressing only these keys does not choose a key. */
export const MODIFIER_CODES = /^(Shift|Control|Alt|Meta|OS)(Left|Right)?$/;

/**
 * A command whose key can change.
 * @typedef {object} KeyCommand
 * @property {string} id Its name in the browser storage.
 * @property {string} title The key of its text.
 * @property {'mod'|'alt'} with The modifier that stays: Ctrl / ⌘, or Alt.
 * @property {string} code The physical key it has by default.
 * @property {string} button The id of the button the command presses.
 * @property {string} [kbd] A selector, inside the button, of the key it shows.
 * @property {string} [toggles] A selector of the window the command opens: its key closes it again.
 * @property {Record<string, string>} tips The attributes of the button that end with its key between brackets, and
 *   the key of their text.
 */

/** @type {KeyCommand[]} */
export const COMMANDS = [
  { id: 'search', title: 'keymap.cmd_search', with: 'mod', code: 'KeyK', button: 'search-toggle', kbd: '.search-kbd', toggles: '.search-dialog', tips: { title: 'search.open', 'aria-label': 'search.open' } },
  { id: 'activity', title: 'keymap.cmd_activity', with: 'alt', code: 'KeyQ', button: 'queue-toggle', tips: { title: 'queue.shortcut' } },
];

/** @typedef {{ code: string, shift: boolean }} Key */

/**
 * The keys a person changed, as the browser keeps them.
 * @param {Storage} [storage] Where they are kept; the browser's by default.
 * @returns {Record<string, Key>} The changed key of each command; a command left out has its own key.
 */
export function storedKeys(storage = localStorage) {
  try {
    const kept = JSON.parse(storage.getItem(KEYMAP_KEY) || '{}');
    return kept && typeof kept === 'object' ? kept : {};
  } catch {
    return {};
  }
}

/**
 * The key a command has now.
 * @param {KeyCommand} cmd The command.
 * @param {Storage} [storage] Where the changed keys are kept.
 * @returns {Key} Its changed key, or its own one.
 */
export function keyOf(cmd, storage = localStorage) {
  const kept = storedKeys(storage)[cmd.id];
  return kept && typeof kept.code === 'string' ? { code: kept.code, shift: Boolean(kept.shift) } : { code: cmd.code, shift: false };
}

/**
 * The keys of a command as people read them.
 * @param {KeyCommand} cmd The command.
 * @param {Key} key Its key.
 * @returns {string} "Ctrl / ⌘ + K", "Alt + Shift + Q".
 */
export function keyLabel(cmd, key) {
  return `${cmd.with === 'mod' ? 'Ctrl / ⌘' : 'Alt'} + ${key.shift ? 'Shift + ' : ''}${keyName(key.code)}`;
}

/**
 * The keys of a command as `aria-keyshortcuts` writes them.
 * @param {KeyCommand} cmd The command.
 * @param {Key} key Its key.
 * @returns {string} "Control+K Meta+K", "Alt+Q".
 */
export function ariaKeys(cmd, key) {
  const name = `${key.shift ? 'Shift+' : ''}${keyName(key.code)}`;
  return cmd.with === 'mod' ? `Control+${name} Meta+${name}` : `Alt+${name}`;
}

/**
 * Whether a key press is this key of a command.
 * @param {KeyCommand} cmd The command.
 * @param {Key} key The key.
 * @param {KeyboardEvent} e The key press.
 * @returns {boolean} True when the key, Shift and the modifier of the command are pressed, and no other modifier.
 */
export function pressed(cmd, key, e) {
  const mod = e.ctrlKey || e.metaKey;
  if (cmd.with === 'mod' ? (!mod || e.altKey) : (!e.altKey || mod)) return false;
  return e.code === key.code && e.shiftKey === key.shift;
}

/**
 * The command that has a key already, other than the one being changed.
 * @param {string} id The command being changed.
 * @param {string} code The physical key pressed.
 * @param {boolean} shift Whether Shift was held.
 * @param {Storage} [storage] Where the changed keys are kept.
 * @returns {KeyCommand|null} The command with that key and the same modifier, or null when the key is free.
 */
export function findConflict(id, code, shift, storage = localStorage) {
  const changing = COMMANDS.find((c) => c.id === id);
  if (!changing) return null;
  return COMMANDS.find((c) => {
    if (c.id === id || c.with !== changing.with) return false;
    const key = keyOf(c, storage);
    return key.code === code && key.shift === shift;
  }) || null;
}

/**
 * Gives a command a new key, kept in the browser; its own key is kept as no change.
 * @param {string} id The command.
 * @param {string} code The physical key.
 * @param {boolean} shift Whether Shift goes with it.
 * @param {Storage} [storage] Where the changed keys are kept.
 */
export function setKey(id, code, shift, storage = localStorage) {
  const cmd = COMMANDS.find((c) => c.id === id);
  if (!cmd) return;
  const kept = storedKeys(storage);
  if (code === cmd.code && !shift) delete kept[id];
  else kept[id] = { code, shift };
  saveKeys(kept, storage);
}

/**
 * Gives one command, or all of them, their own key back.
 * @param {string} [id] The command; all when left out.
 * @param {Storage} [storage] Where the changed keys are kept.
 */
export function resetKeys(id = undefined, storage = localStorage) {
  if (id === undefined) { saveKeys({}, storage); return; }
  const kept = storedKeys(storage);
  delete kept[id];
  saveKeys(kept, storage);
}

/**
 * Keeps the changed keys and shows them on the buttons of the commands.
 * @param {Record<string, Key>} kept The changed keys.
 * @param {Storage} storage Where they are kept.
 */
function saveKeys(kept, storage) {
  try {
    if (Object.keys(kept).length) storage.setItem(KEYMAP_KEY, JSON.stringify(kept));
    else storage.removeItem(KEYMAP_KEY);
  } catch { /* a browser that keeps nothing: the change lasts until the page is left */ }
  showKeys(storage);
}

/**
 * The keys of a command as the top bar writes them, short: "Ctrl K", "Alt+Q".
 * @param {KeyCommand} cmd The command.
 * @param {Key} key Its key.
 * @returns {string} The keys.
 */
export function shortLabel(cmd, key) {
  const name = `${key.shift ? 'Shift+' : ''}${keyName(key.code)}`;
  return cmd.with === 'mod' ? `Ctrl ${name}` : `Alt+${name}`;
}

/**
 * Writes the key of each command on its button: the key it shows, the one between brackets at the end of its
 * tooltip and its `aria-keyshortcuts`.
 * @param {Storage} [storage] Where the changed keys are kept.
 */
export function showKeys(storage = localStorage) {
  for (const cmd of COMMANDS) {
    const button = document.getElementById(cmd.button);
    if (!button) continue;
    const key = keyOf(cmd, storage);
    const short = shortLabel(cmd, key);
    button.setAttribute('aria-keyshortcuts', ariaKeys(cmd, key));
    for (const [name, textKey] of Object.entries(cmd.tips)) {
      const text = t(textKey);
      if (/\([^()]*\)$/.test(text)) button.setAttribute(name, text.replace(/\([^()]*\)$/, `(${short})`));
    }
    const kbd = cmd.kbd ? button.querySelector(cmd.kbd) : null;
    if (kbd) kbd.textContent = short;
  }
}

/**
 * Takes a key press before the search and the activity do: a changed key opens its command; the key a command had
 * before is let go (the browser keeps its own meaning).
 * @param {KeyboardEvent} e The key press.
 * @param {Storage} [storage] Where the changed keys are kept.
 */
export function routeKey(e, storage = localStorage) {
  if (MODIFIER_CODES.test(e.code)) return;
  if (document.querySelector('[data-change][aria-pressed="true"]')) return;   // Change keys waits for this key
  for (const cmd of COMMANDS) {
    const key = keyOf(cmd, storage);
    if (key.code === cmd.code && !key.shift) continue;   // its own key: the search and the activity take it
    if (pressed(cmd, key, e)) {
      runCommand(cmd, e);
      return;
    }
    if (pressed(cmd, { code: cmd.code, shift: false }, e)) e.stopPropagation();   // the old key no longer opens it
  }
}

/**
 * Runs a command from its changed key, as its own key does: a click on its button; its window, when open, closes;
 * another window open on top keeps the keyboard.
 * @param {KeyCommand} cmd The command.
 * @param {KeyboardEvent} e The key press.
 */
function runCommand(cmd, e) {
  const open = /** @type {HTMLDialogElement|null} */ (document.querySelector('dialog[open]'));
  if (open && !(cmd.toggles && open.matches(cmd.toggles))) return;
  e.preventDefault();
  e.stopPropagation();
  if (open) { open.close(); return; }
  const button = document.getElementById(cmd.button);
  if (button) button.click();
}

/** Starts the changed keys of the page: they show on the buttons and work. */
export function initKeymap() {
  showKeys();
  window.addEventListener('keydown', (e) => routeKey(e), true);
  document.addEventListener(LANGUAGE_EVENT, () => showKeys());   // the tooltips are written again in the new language
}

/**
 * The commands with their keys now, for Change keys.
 * @param {Storage} [storage] Where the changed keys are kept.
 * @returns {Array<{ id: string, title: string, keys: string, changed: boolean, mod: string }>} One per command.
 */
export function listCommands(storage = localStorage) {
  return COMMANDS.map((cmd) => {
    const key = keyOf(cmd, storage);
    return { id: cmd.id, title: t(cmd.title), keys: keyLabel(cmd, key), changed: key.code !== cmd.code || key.shift, mod: cmd.with === 'mod' ? 'Ctrl / ⌘' : 'Alt' };
  });
}
