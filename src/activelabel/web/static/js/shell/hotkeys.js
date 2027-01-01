// @ts-check
/* Keyboard shortcuts by scope (#1417), for the annotator and any screen that wants one-key commands.
 *
 * A shortcut belongs to a scope ('annotator', 'review', 'picker'...). Only the scopes that are active can fire, plus
 * the 'global' one, and when two active scopes use the same key the one activated last wins (a picker over the
 * annotator takes the digits). A shortcut is matched by the physical key (`event.code`), so it works on every
 * keyboard layout; a binding with `byKey` also matches the typed character (the help key `?`, which sits on a different
 * key per layout). Nothing fires while a text field has the focus or a dialog is open, and not with Ctrl, Alt or Meta
 * held, unless the binding asks for `mod` (Ctrl or Command, for Undo). Enter and Space on a focused button, link or checkbox
 * press it and fire no shortcut. The one-key shortcuts can all be turned off
 * (WCAG 2.1.4); the choice is kept in the browser. */
import { readItem, removeItem, writeItem } from './storage.js';

/** The key in localStorage that keeps the one-key shortcuts turned off ('off') or on. */
export const STORAGE_KEY = 'al-hotkeys';

/**
 * Whether the one-key shortcuts are on (they are, unless the person turned them off).
 * @param {import('./storage.js').Store} [storage] Where the choice is kept (default: localStorage).
 * @returns {boolean} False when the stored choice is 'off'.
 */
export function oneKeyEnabled(storage = undefined) {
  return readItem(STORAGE_KEY, null, storage) !== 'off';
}

/**
 * Keeps the choice of the one-key shortcuts in the browser, for the annotator and for Settings.
 * @param {boolean} on True to turn them on.
 * @param {import('./storage.js').Store} [storage] Where the choice is kept (default: localStorage).
 * @returns {void}
 */
export function storeOneKey(on, storage = undefined) {
  if (on) removeItem(STORAGE_KEY, storage);
  else writeItem(STORAGE_KEY, 'off', storage);
}

/** The scope whose shortcuts are always active. */
const GLOBAL = 'global';

const SYMBOLS = { Slash: '/', Comma: ',', Period: '.', Minus: '-', Equal: '=', Semicolon: ';', Backquote: '`', Space: 'Space', Escape: 'Esc', Delete: 'Del', ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓' };

/**
 * A shortcut.
 * @typedef {object} Binding
 * @property {string} [id] The name of the command ('label.next').
 * @property {string[]} [codes] The `event.code` values that trigger it (['Digit1', 'Numpad1']).
 * @property {boolean} [shift] Whether Shift must be held (false: it must not).
 * @property {boolean} [mod] Whether Ctrl or Command must be held (false: they must not).
 * @property {boolean} [byKey] Also match the character typed that is equal to `label`, whatever the key and Shift.
 * @property {boolean} [repeat] Also fire while the key is held down (arrows); the default is once per press.
 * @property {boolean} [inField] Also fire while a text field has the focus (a `mod` shortcut such as Save).
 * @property {string} [label] What the help shows as the key; the default is worked out from `codes`.
 * @property {string|(() => string)} [listLabel] The key as the help shows it when several bindings share one line ("1–9"): the
 *   first of them is listed with this label and the others are left out. A function is asked each time the help opens
 *   and may answer '' to leave the line out.
 * @property {(event: KeyboardEvent) => boolean} [when] Fires only when this answers true for the key press (Tab takes
 *   the shapes only while the focus is on the canvas); otherwise the key goes on to the next binding or the page.
 * @property {() => string} description The meaning, translated each time it is listed.
 * @property {(event: KeyboardEvent) => void} handler What to do.
 */

/**
 * Names a physical key for people.
 * @param {string} code An `event.code`: "KeyD", "Digit1", "Slash".
 * @returns {string} "D", "1", "/".
 */
export function keyName(code) {
  return SYMBOLS[/** @type {keyof typeof SYMBOLS} */ (code)] ?? code.replace(/^(Key|Digit|Numpad)/, '');
}

/**
 * Whether the event comes from somewhere the person is typing.
 * @param {EventTarget|null} target Where the key was pressed.
 * @returns {boolean} True for inputs, textareas, selects and editable content.
 */
export function isTypingTarget(target) {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || target.closest('input, textarea, select, [contenteditable]') !== null;
}

/**
 * Whether the key is one that presses a focused control (Enter and Space) and the focus is on such a control: a
 * button, a link, a checkbox or a summary. Its own press wins over a shortcut of the same key (#1807: Enter on "Reject
 * under" opened nothing and accepted the image instead). A shape on the canvas is focusable but is no control: Enter on a
 * suggestion reached with Tab accepts it in review (#3095).
 * @param {KeyboardEvent} e The event.
 * @returns {boolean} True when the key belongs to the focused control.
 */
export function pressesControl(e) {
  if (!['Enter', 'NumpadEnter', 'Space'].includes(e.code) || !(e.target instanceof HTMLElement)) return false;
  if (e.target.closest('.canvas-layer [data-place]')) return false;
  return e.target.closest('button, a[href], summary, [role="button"], input[type="checkbox"], input[type="radio"]') !== null;
}

/**
 * The key of a binding, as the help shows it.
 * @param {Binding} b The binding.
 * @returns {string} Its `label`, else "Ctrl / ⌘ + Shift + D" from its first key.
 */
export function labelOf(b) {
  if (b.label) return b.label;
  return `${b.mod ? 'Ctrl / ⌘ + ' : ''}${b.shift ? 'Shift + ' : ''}${keyName((b.codes || [''])[0])}`;
}

/**
 * Whether a key press is this binding (modifiers included).
 * @param {Binding} b The binding.
 * @param {KeyboardEvent} e The event.
 * @returns {boolean} True when the key, Shift and Ctrl/Command are as the binding asks and Alt is not held.
 */
export function matches(b, e) {
  if (e.altKey) return false;
  if (Boolean(b.mod) !== (e.ctrlKey || e.metaKey)) return false;
  if (b.byKey && b.label && e.key === b.label) return true;
  if (Boolean(b.shift) !== e.shiftKey) return false;
  return (b.codes || []).includes(e.code);
}

/**
 * The digit shortcuts 1 to 9 (the number keys of the class list), also on the numeric keypad.
 * @param {(n: number) => void} onDigit Called with 1 to 9.
 * @param {() => string} description The meaning, in the help.
 * @param {boolean} [shift] With Shift held (the recent classes, Shift + 1 to Shift + 3, use the same keys); the label says so.
 * @param {() => number} [count] How many of the keys reach something now; the help names only those ("1–3", "1" for one,
 *   no line for none). Default: all nine.
 * @returns {Binding[]} Nine bindings.
 */
export function digitBindings(onDigit, description, shift = false, count = () => 9) {
  const mark = shift ? 'Shift + ' : '';
  const range = () => { const n = Math.min(9, count()); return n < 1 ? '' : `${mark}1${n > 1 ? `–${n}` : ''}`; };
  return Array.from({ length: 9 }, (_, i) => ({
    id: `${mark ? 'shift.' : ''}digit.${i + 1}`, codes: [`Digit${i + 1}`, `Numpad${i + 1}`], shift, label: `${mark}${i + 1}`, listLabel: range, description, handler: () => onDigit(i + 1),
  }));
}

/**
 * Whether a dialog is open on the page, which owns the keyboard then.
 * @param {Document} doc The document.
 * @returns {boolean} True when a `dialog[open]` or an `aria-modal` element exists.
 */
function dialogOpen(doc) {
  return doc.querySelector('dialog[open], [aria-modal="true"]') !== null;
}

/**
 * The key of a binding as the help lists it.
 * @param {Binding} b The binding.
 * @returns {string} Its `listLabel` (asked now when it is a function), else {@link labelOf}.
 */
const shownLabel = (b) => (typeof b.listLabel === 'function' ? b.listLabel() : b.listLabel ?? labelOf(b));

/**
 * The lines of the help: one per key, for the scope that takes it (the top one). The other meanings the key has in that
 * scope (one per mode, as Esc that drops the selection or goes back to Select) share its line, side by side, as in
 * Continuous Learning (`shell/shortcuts-dialog.js`, #4091).
 * @param {Array<{scope: string, binding: Binding}>} items The bindings that can fire now, top scope first.
 * @returns {Array<{id: string, scope: string, label: string, description: string}>} The lines, in the order of the list.
 */
function listed(items) {
  /** @type {Map<string, {id: string, scope: string, label: string, meanings: string[]}>} */
  const lines = new Map();
  for (const { scope, binding: b } of items) {
    const label = shownLabel(b);
    if (label === '') continue;
    const line = lines.get(label) ?? { id: b.id || '', scope, label, meanings: [] };
    lines.set(label, line);
    const meaning = b.description();
    if (line.scope === scope && !line.meanings.includes(meaning)) line.meanings.push(meaning);
  }
  return [...lines.values()].map(({ meanings, ...line }) => ({ ...line, description: meanings.join(' · ') }));
}

/**
 * The shortcuts of a page.
 * @param {object} [o] Where it works.
 * @param {Document} [o.doc] The document whose keys it listens to (default: the page).
 * @param {import('./storage.js').Store} [o.storage] Where the on/off choice is kept (default: localStorage).
 * @returns {{
 *   register: (scope: string, list: Binding[], signal?: AbortSignal) => () => void,
 *   activate: (scope: string) => () => void,
 *   list: () => Array<{id: string, scope: string, label: string, description: string}>,
 *   isEnabled: () => boolean,
 *   setEnabled: (on: boolean) => void,
 *   destroy: () => void,
 * }} `register`: adds the shortcuts of a scope (removed by the function it returns or when the signal aborts);
 *   `activate`: makes a scope active, on top of the others, until the function it returns is called; `list`: what works
 *   now, for the help (a key is listed once, for the scope above, with its meanings there side by side); `setEnabled`: turns the one-key shortcuts on or off; `destroy`:
 *   stops listening.
 */
export function createHotkeys(o = {}) {
  const doc = o.doc || document;
  const storage = o.storage;
  /** @type {Array<{scope: string, binding: Binding}>} */
  let items = [];
  /** @type {string[]} Active scopes, the last one is the top. */
  let active = [];
  let enabled = oneKeyEnabled(storage);

  /**
   * The bindings that can fire now, top scope first.
   * @returns {Array<{scope: string, binding: Binding}>} The bindings, top scope first, the global ones last.
   */
  const current = () => {
    const order = [...active].reverse();
    order.push(GLOBAL);
    return order.flatMap((scope) => items.filter((i) => i.scope === scope));
  };

  const onKey = (/** @type {KeyboardEvent} */ e) => {
    if (e.defaultPrevented || e.isComposing) return;
    const typing = isTypingTarget(e.target);
    const dialog = dialogOpen(doc);
    const hit = current().find(({ binding: b }) => {
      if (e.repeat && !b.repeat) return false;
      if (!b.mod && !enabled) return false;
      if ((typing && !(b.inField && b.mod)) || (dialog && !b.inField)) return false;
      if (!b.mod && pressesControl(e)) return false;
      return matches(b, e) && (!b.when || b.when(e));
    });
    if (!hit) return;
    e.preventDefault();
    hit.binding.handler(e);
  };
  doc.addEventListener('keydown', onKey);

  return {
    register(scope, list, signal) {
      const mine = list.map((binding) => ({ scope, binding }));
      items = [...items, ...mine];
      const remove = () => { items = items.filter((i) => !mine.includes(i)); };
      signal?.addEventListener('abort', remove, { once: true });
      return remove;
    },
    activate(scope) {
      active = [...active, scope];
      return () => {
        const at = active.lastIndexOf(scope);
        if (at >= 0) active = active.filter((_, i) => i !== at);
      };
    },
    list() {
      return listed(current());
    },
    isEnabled: () => enabled,
    setEnabled(on) {
      enabled = on;
      storeOneKey(on, storage);
    },
    destroy() {
      doc.removeEventListener('keydown', onKey);
      items = [];
      active = [];
    },
  };
}
