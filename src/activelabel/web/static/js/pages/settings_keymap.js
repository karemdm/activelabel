// @ts-check
/* App settings > Shortcuts > Change keys (#4055), as in Continuous Learning: one row per command with its keys,
 * Change and Reset, and Reset all keys under the list. Change waits for the next key: the physical key with Shift as
 * it is pressed, the modifier of the command (Ctrl / ⌘ or Alt) staying. Esc or Tab cancels; Enter, Space and Esc cannot
 * be given; a key another command has is refused with a line that names that command, and the row keeps waiting for
 * a free key. A change works at once and is kept in this browser (shell/keymap.js). */
import { el, fill } from '../shell/dom.js';
import { t } from '../shell/i18n.js';
import { COMMANDS, MODIFIER_CODES, RESERVED_CODES, findConflict, keyLabel, listCommands, resetKeys, setKey } from '../shell/keymap.js';
import { onLanguage } from '../shell/language.js';

/**
 * The state of the list.
 * @typedef {object} Keymap
 * @property {HTMLElement} list The rows.
 * @property {HTMLElement} status The line that says what happened (`role="status"`).
 * @property {HTMLButtonElement} resetAll Reset all keys.
 * @property {string|null} waiting The command that waits for a key.
 * @property {{ id: string, text: string }|null} notice Why the last key was refused, under the row of its command.
 * @property {(e: KeyboardEvent) => void} onKey Takes the key while a command waits.
 */

/**
 * Stops waiting for a key.
 * @param {Keymap} k The list.
 */
function disarm(k) {
  document.removeEventListener('keydown', k.onKey, true);
  k.waiting = null;
}

/**
 * Starts waiting for the key of a command.
 * @param {Keymap} k The list.
 * @param {string} id The command.
 */
function arm(k, id) {
  disarm(k);
  k.notice = null;
  k.waiting = id;
  document.addEventListener('keydown', k.onKey, true);
  const item = listCommands().find((c) => c.id === id);
  k.status.textContent = t('keymap.press_mod', { mod: item ? item.mod : '' });
  draw(k);
  focusChange(k, id);
}

/**
 * Takes the key pressed for the command that waits for it.
 * @param {Keymap} k The list.
 * @param {KeyboardEvent} e The key press.
 */
export function takeKey(k, e) {
  if (MODIFIER_CODES.test(e.code) || !k.waiting) return;
  const id = k.waiting;
  if (e.code === 'Tab') { disarm(k); k.status.textContent = ''; draw(k); return; }   // Tab keeps moving the focus
  e.preventDefault();
  e.stopPropagation();
  if (e.code === 'Escape') { disarm(k); k.notice = null; k.status.textContent = ''; draw(k); focusChange(k, id); return; }
  const cmd = COMMANDS.find((c) => c.id === id);
  if (!cmd) return;
  const shift = Boolean(e.shiftKey);
  const conflict = RESERVED_CODES.has(e.code) ? null : findConflict(id, e.code, shift);
  if (RESERVED_CODES.has(e.code) || conflict) {
    const text = conflict
      ? t('keymap.conflict', { key: keyLabel(cmd, { code: e.code, shift }), command: t(conflict.title) })
      : t('keymap.reserved');
    k.notice = { id, text };
    k.status.textContent = text;
    draw(k);
    return;
  }
  disarm(k);
  k.notice = null;
  setKey(id, e.code, shift);
  const now = listCommands().find((c) => c.id === id);
  k.status.textContent = now ? t('keymap.saved', { command: now.title, key: now.keys }) : '';
  draw(k);
  focusChange(k, id);
}

/**
 * Gives one command, or all of them, their own key back.
 * @param {Keymap} k The list.
 * @param {string} [id] The command; all when left out.
 */
function reset(k, id = undefined) {
  disarm(k);
  k.notice = null;
  resetKeys(id);
  k.status.textContent = t(id === undefined ? 'keymap.reset_all_done' : 'keymap.reset_done');
  draw(k);
}

/**
 * Puts the focus back on the Change button of a row.
 * @param {Keymap} k The list.
 * @param {string} id The command.
 */
function focusChange(k, id) {
  const button = /** @type {HTMLElement|null} */ (k.list.querySelector(`[data-change="${id}"]`));
  if (button) button.focus();
}

/**
 * One row: the command, its keys, Change and Reset, and why a key was refused.
 * @param {Keymap} k The list.
 * @param {{ id: string, title: string, keys: string, changed: boolean }} item The command.
 * @returns {HTMLElement} The row.
 */
function rowFor(k, item) {
  const waiting = k.waiting === item.id;
  const notice = k.notice && k.notice.id === item.id ? el('p', { class: 'field-error keymap-notice' }, k.notice.text) : null;
  return el('li', { class: 'keymap-row', 'data-command': item.id },
    el('span', { class: 'keymap-name' }, item.title),
    el('kbd', { class: 'keymap-keys' }, waiting ? t('keymap.press') : item.keys),
    el('button', {
      type: 'button', class: 'btn', 'data-change': item.id, 'aria-pressed': String(waiting),
      'aria-label': t('keymap.change_for', { command: item.title }), onclick: () => arm(k, item.id),
    }, t('keymap.change')),
    el('button', {
      type: 'button', class: 'link-btn', 'data-reset': item.id, disabled: !item.changed,
      'aria-label': t('keymap.reset_for', { command: item.title }), onclick: () => reset(k, item.id),
    }, t('keymap.reset')),
    notice);
}

/**
 * Draws the rows again and Reset all keys, usable only when a key was changed.
 * @param {Keymap} k The list.
 */
function draw(k) {
  const items = listCommands();
  fill(k.list, ...items.map((item) => rowFor(k, item)));
  k.resetAll.disabled = !items.some((item) => item.changed);
}

/**
 * The Change keys part of the Shortcuts card.
 * @returns {HTMLElement} Its title, its text, the rows, the line of what happened and Reset all keys.
 */
export function keymapBlock() {
  /** @type {Keymap} */
  const k = {
    list: el('ul', { class: 'plain keymap' }),
    status: el('p', { class: 'muted keymap-status', role: 'status' }),
    resetAll: /** @type {HTMLButtonElement} */ (el('button', { type: 'button', class: 'btn', 'data-act': 'reset-all-keys' }, t('keymap.reset_all'))),
    waiting: null,
    notice: null,
    onKey: () => {},
  };
  k.onKey = (e) => takeKey(k, e);
  k.resetAll.addEventListener('click', () => reset(k));
  const block = el('div', { class: 'keymap-block', role: 'group', 'aria-labelledby': 'set-keymap' },
    el('h3', { id: 'set-keymap' }, t('keymap.title')),
    el('p', { class: 'muted' }, t('keymap.intro')),
    k.list, k.status, el('p', null, k.resetAll));
  draw(k);
  onLanguage(block, () => draw(k));   // each row joins a command and its keys: drawn again, not swapped
  return block;
}
