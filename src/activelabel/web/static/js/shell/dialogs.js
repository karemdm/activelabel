// @ts-check
/* Modal dialogs (choice, confirm), the menu button and the once() click guard. A form dialog opened with
 * `openModal(dlg, { dirty })` asks "Discard your changes?" before Esc, its X or the browser's Back close it with
 * something typed (#852). */
import { add, el, icon, safeHref } from './dom.js';
import { t } from './i18n.js';
import { openInView } from './in_view.js';

/* the form dialogs that ask before closing with changes: dialog -> { dirty, asking } */
const guards = new WeakMap();

/**
 * The values of the fields of a dialog, to tell whether something was changed since it opened
 * @param {any} dlg The dialog.
 * @returns {string} The values as one text.
 */
function fieldValues(dlg) {
  return JSON.stringify([...dlg.querySelectorAll('input, select, textarea')].map((f) => {
    if (f.type === 'checkbox' || f.type === 'radio') return f.checked;
    if (f.type === 'file') return [...(f.files || [])].map((x) => x.name);
    if (f.multiple && f.selectedOptions) return [...f.selectedOptions].map((o) => o.value);
    return f.value;
  }));
}

/**
 * The default test of a form dialog's changes: its fields (and what `extra` returns, for editors that are not
 * fields, like the chips of the classes) against their values now. `.reset()` takes the values again.
 * @param {HTMLElement} dlg The dialog.
 * @param {function} [extra] More state to compare (anything JSON can write).
 * @returns {function(): boolean} Whether something changed since then.
 */
export function fieldsChanged(dlg, extra = () => null) {
  const now = () => JSON.stringify([fieldValues(dlg), extra()]);
  let start = now();
  const changed = () => now() !== start;
  changed.reset = () => { start = now(); };
  return changed;
}

/**
 * Whether a dialog guarded by `openModal(dlg, { dirty })` has changes that closing would lose.
 * @param {HTMLDialogElement} dlg The dialog.
 * @returns {boolean} True when it is open and has changes.
 */
export function isDirty(dlg) {
  const guard = guards.get(dlg);
  return !!guard && dlg.open && !!guard.dirty();
}

/**
 * Whether an open form dialog has changes (leaving the page then asks first, #852).
 * @returns {boolean} True when one has.
 */
export const dirtyDialogOpen = () => [...document.querySelectorAll('dialog[open]')].some(isDirty);

/**
 * Takes the current values of a guarded dialog as its starting point (after the dialog filled its own fields).
 * @param {HTMLDialogElement} dlg The dialog.
 */
export function markClean(dlg) {
  const guard = guards.get(dlg);
  if (guard && guard.dirty.reset) guard.dirty.reset();
}

/**
 * Closes a dialog, asking first when it has changes: "Keep editing" (which has the focus) leaves it open with the
 * keyboard back where it was. Resolves true when it closed.
 * @param {HTMLDialogElement} dlg The dialog.
 * @returns {Promise<boolean>} Whether it closed.
 */
export function requestClose(dlg) {
  const guard = guards.get(dlg);
  if (!isDirty(dlg)) { dlg.close(); return Promise.resolve(true); }
  if (guard.asking) return guard.asking;  // Esc pressed again while the question is open
  const focused = dlg.contains(document.activeElement) ? document.activeElement : null;
  guard.asking = confirmDialog({
    title: t('discard.title'), text: t('discard.text'), confirmLabel: t('discard.confirm'), cancelLabel: t('discard.keep'),
  }).then((discard) => {
    guard.asking = null;
    if (discard) { dlg.close(); return true; }
    returnFocus(focused, dlg.querySelector('input:not([type="hidden"]), select, textarea'), dlg);
    return false;
  });
  return guard.asking;
}

/**
 * The Cancel button of a form dialog (put it inside the dialog): it closes like the X and Esc do, asking first when
 * the form has changes.
 * @returns {HTMLButtonElement} The button.
 */
export function dialogCancelButton() {
  const onclick = (/** @type {Event} */ e) => {
    const dlg = /** @type {HTMLDialogElement|null} */ (/** @type {HTMLElement} */ (e.currentTarget).closest('dialog'));
    if (dlg) requestClose(dlg);
  };
  return /** @type {HTMLButtonElement} */ (el('button', { type: 'button', class: 'btn', 'data-leave': 'cancel', onclick }, t('common.cancel')));
}

/** Closes every open dialog, except one that refuses to be canceled (an upload in progress); a form dialog with
 *  changes asks first (#852). Resolves false when one was kept open.
 *  @param {string} [keep] A selector of the dialogs to leave open (the one the new address opens itself).
 *  @returns {Promise<boolean>} */
export async function closeOpenDialogs(keep = '') {
  for (const dlg of /** @type {HTMLDialogElement[]} */ ([...document.querySelectorAll('dialog[open]')])) {
    if (keep && dlg.matches(keep)) continue;
    if (isDirty(dlg)) {
      if (!(await requestClose(dlg))) return false;
    } else if (dlg.dispatchEvent(new Event('cancel', { cancelable: true }))) {
      dlg.close();
    }
  }
  return true;
}

/**
 * Click handler for a button that starts something: the button stays disabled until the request settles,
 * so a double click cannot start it twice.
 * @param {(button: HTMLButtonElement) => any} fn What the click starts; it gets the button.
 * @param {() => boolean} [stillBusy] Says when the button must stay disabled after that (a job of its kind is running).
 * @returns {(e: any) => Promise<void>} The click handler.
 */
export const once = (fn, stillBusy = () => false) => async (e) => {
  const button = e.currentTarget;
  if (button.disabled) return;
  button.disabled = true;
  try {
    await fn(button);
  } finally {
    button.disabled = stillBusy();
  }
};

let closeOpenMenu = null;  // the menu that is open, closed when another one opens

/**
 * @typedef {object} MenuState What one menu button keeps while it is on the page.
 * @property {string} iconName The icon of the button.
 * @property {string} label The accessible name of the button.
 * @property {() => Array<Record<string, *>>} getItems Gives the items each time the menu opens.
 * @property {string} extraClass A class added to the button.
 * @property {string} text The text of the button (empty for an icon button).
 * @property {(() => string)|null} head Gives the line written above the items.
 * @property {HTMLElement} trigger The button.
 * @property {HTMLElement} wrap The span around the button and its menu.
 * @property {HTMLElement|null} menu The open menu, or null.
 * @property {(e: Event) => void} onOutsideFn Closes the menu on a click outside it.
 * @property {(refocus?: boolean) => void} closeFn Closes the menu.
 * @property {(it: Record<string, *>) => HTMLElement} itemFn Builds one item.
 * @property {(e: KeyboardEvent) => void} onKeyFn Moves through the items by keyboard.
 */

/**
 * An icon button that opens a small menu. `getItems()` is read each time it opens and gives
 * `{label, id?, reason?, title?, disabled?, danger?, href?, onclick?}` (`danger` writes the label in red) (an href that is not http(s)
 * makes it disabled, #903) or `{separator: true}`: a disabled item stays in the list (and in the keyboard
 * order) with its `reason` written under it. Enter, Space or ArrowDown open it on the first item; the arrows,
 * Home and End move; Escape closes it and gives the focus back to the button; Tab or a click outside close it.
 * `opts.text` makes it a button with that text instead of the icon (a trailing "▾" is drawn hidden from screen readers), with the
 * icon before the text when `opts.icon` is true (as the buttons beside it that have one); `opts.head()`, read when it opens, is a line
 * written above the items.
 * @param {string} iconName The icon of the button.
 * @param {string} label The accessible name of the button.
 * @param {() => Array<Record<string, *>>} getItems Gives the items each time the menu opens.
 * @param {string} [extraClass] A class added to the button.
 * @param {{text?: string, icon?: boolean, head?: () => string}} [opts] The text of the button, whether the icon goes before it, and the line above the items.
 * @returns {HTMLElement} The span around the button and its menu.
 */
export function menuButton(iconName, label, getItems, extraClass = '', opts = {}) {
  const text = opts.text || '';
  const trigger = buildTrigger({ iconName, label, extraClass, text, withIcon: !!opts.icon });
  /** @type {MenuState} */
  const state = {
    iconName, label, getItems, extraClass, text, head: opts.head || null,
    trigger, wrap: el('span', { class: 'menu-wrap' }, trigger), menu: null,
    onOutsideFn: (e) => onOutside(state, e),
    closeFn: (refocus) => close(state, refocus),
    itemFn: (it) => item(state, it),
    onKeyFn: (e) => onKey(state, e),
  };
  state.trigger.addEventListener('click', () => (state.menu ? close(state, true) : open(state)));
  state.trigger.addEventListener('keydown', (e) => { if (e.key === 'ArrowDown' && !state.menu) { e.preventDefault(); open(state); } });
  return state.wrap;
}

/** The button that opens the menu: the text when there is one (after the icon when `withIcon`), the icon otherwise.
 *  @param {{iconName: string, label: string, extraClass: string, text: string, withIcon?: boolean}} spec The look of the button.
 *  @returns {HTMLElement} The button. */
function buildTrigger({ iconName, label, extraClass, text, withIcon = false }) {
  const extra = extraClass ? ` ${extraClass}` : '';
  const caret = text.match(/^(.*?)(\s*▾)$/su);   // the glyph is decoration: the name of the button is its text alone (#2064)
  return text
    ? el('button', { type: 'button', class: `btn small${extra}`, 'aria-haspopup': 'menu', 'aria-expanded': 'false' }, withIcon ? icon(iconName, 14) : null, ...(caret ? [caret[1], el('span', { 'aria-hidden': 'true' }, caret[2])] : [text]))
    : el('button', { type: 'button', class: `icon-btn small${extra}`, 'aria-label': label, title: label, 'aria-haspopup': 'menu', 'aria-expanded': 'false' }, icon(iconName, 16));
}

/** @param {MenuState} state The menu.
 *  @returns {HTMLElement[]} Its items, in order. */
function entries(state) {
  return (state.menu ? /** @type {HTMLElement[]} */ ([...state.menu.querySelectorAll('[role="menuitem"]')]) : []);
}
/** @param {MenuState} state The menu.
 *  @param {Event} e The pointer event. */
function onOutside(state, e) { if (state.menu && !state.wrap.contains(/** @type {Node} */ (e.target))) close(state, false); }
/** @param {MenuState} state The menu.
 *  @param {boolean} [refocus] Whether the button gets the keyboard back. */
function close(state, refocus) {
  if (!state.menu) return;
  state.menu.remove();
  state.menu = null;
  state.trigger.setAttribute('aria-expanded', 'false');
  document.removeEventListener('pointerdown', state.onOutsideFn, true);
  if (closeOpenMenu === state.closeFn) closeOpenMenu = null;
  if (refocus) state.trigger.focus();
}
/** @param {MenuState} state The menu.
 *  @param {KeyboardEvent} e The key. */
function onKey(state, e) {
  const all = entries(state);
  const at = all.indexOf(/** @type {HTMLElement} */ (document.activeElement));
  const go = (i) => { e.preventDefault(); all[(i + all.length) % all.length].focus(); };
  if (e.key === 'Escape') { e.preventDefault(); close(state, true); }
  else if (e.key === 'Tab') close(state, false);
  else if (e.key === 'ArrowDown') go(at + 1);
  else if (e.key === 'ArrowUp') go(at < 0 ? -1 : at - 1);
  else if (e.key === 'Home') go(0);
  else if (e.key === 'End') go(-1);
  else if (e.key === ' ' && document.activeElement.tagName === 'A') { e.preventDefault(); /** @type {HTMLElement} */ (document.activeElement).click(); }
}
/** @param {MenuState} state The menu.
 *  @param {Record<string, *>} it The item.
 *  @returns {HTMLElement} Its node. */
function item(state, it) {
  if (it.separator) return el('div', { class: 'menu-sep', role: 'separator' });
  const body = [el('span', { class: 'menu-label' }, it.label), it.reason ? el('span', { class: 'menu-reason' }, it.reason) : null];
  if (it.disabled || (it.href && !safeHref(it.href))) return el('span', { class: 'menu-item', role: 'menuitem', 'aria-disabled': 'true', tabindex: '-1' }, ...body);
  if (it.href) return el('a', { class: 'menu-item', role: 'menuitem', tabindex: '-1', href: it.href, target: '_blank', rel: 'noopener', onclick: () => close(state, false) }, ...body);
  return el('button', { type: 'button', class: it.danger ? 'menu-item is-danger' : 'menu-item', role: 'menuitem', tabindex: '-1', id: it.id || null, title: it.title || null, onclick: () => { close(state, true); it.onclick(); } }, ...body);
}
/** @param {MenuState} state The menu. */
function open(state) {
  if (closeOpenMenu) closeOpenMenu(false);
  const head = state.head ? state.head() : '';
  state.menu = el('div', { class: 'menu', role: 'menu', 'aria-label': head || state.label },
    head ? el('div', { class: 'menu-head', 'aria-hidden': 'true' }, head) : null, ...state.getItems().map(state.itemFn));
  state.menu.addEventListener('keydown', state.onKeyFn);
  state.wrap.appendChild(state.menu);
  state.trigger.setAttribute('aria-expanded', 'true');
  document.addEventListener('pointerdown', state.onOutsideFn, true);
  closeOpenMenu = state.closeFn;
  const box = state.menu.getBoundingClientRect();
  /* near the bottom edge the menu opens upwards when there is room above the button */
  if (box.bottom > window.innerHeight - 8 && state.wrap.getBoundingClientRect().top - 4 - box.height >= 8) state.menu.classList.add('menu-up');
  const first = entries(state).find((x) => !x.hasAttribute('aria-disabled')) || entries(state)[0];
  openInView(state.menu, first || null);   // a button near an edge: the menu stays in the window, the page does not scroll (#2245)
}

/* Every dialog has the same head, its title and an X, and the same foot (the main action and Cancel, kept
   in view while the body scrolls). The X is added here so no dialog forgets it. */
/**
 * Give the keyboard back when a dialog closes: to the first of `candidates` still shown (the button that opened
 * it, what had the focus then, the button that replaced it...), so it never falls on the page body.
 * @param {...any} candidates The places the focus may go back to, in order of preference.
 */
export function returnFocus(...candidates) {
  const shown = (node) => !!node && node.isConnected && !node.closest('[hidden]') && typeof node.focus === 'function';
  const target = candidates.find(shown);
  if (target) target.focus();
}

/**
 * Shows a dialog as a modal, with the X in its head.
 * @param {HTMLDialogElement} dlg The dialog.
 * @param {object} [options]
 * @param {boolean|function} [options.dirty] For a form dialog: Esc, the X and the browser's Back ask "Discard your
 *   changes?" when it has changes. `true` compares its fields with their values when it opened (or at the last
 *   `markClean`); a function says it itself (`fieldsChanged(dlg, extra)` adds editors that are not fields).
 */
export function openModal(dlg, { dirty = null } = {}) {
  const title = dlg.querySelector('h2');
  if (title && !dlg.querySelector('.dlg-head')) {
    const head = el('div', { class: 'dlg-head' });
    title.replaceWith(head);
    head.append(title, el('button', { type: 'button', class: 'icon-btn', 'data-act': 'close', 'aria-label': t('common.close'), title: t('common.close'), onclick: () => requestClose(dlg) }, icon('close', 18)));
  }
  addLeaveButton(dlg);
  dlg.showModal();
  focusFirstField(dlg);
  closeOnEscape(dlg);
  if (dirty) guardDialog(dlg, dirty);
}

/**
 * Gives a dialog that has no word to leave it one in its foot (#3966): "Close" on a dialog that only shows
 * something, "Cancel" on one that asks for a choice. A dialog that already has Close or Cancel, or a button marked
 * `data-leave`, is left alone.
 * @param {HTMLDialogElement} dlg The dialog, not yet shown.
 */
function addLeaveButton(dlg) {
  const words = new Set([t('common.close'), t('common.cancel')]);
  const buttons = /** @type {HTMLElement[]} */ ([...dlg.querySelectorAll('button:not(.icon-btn)')]);
  if (buttons.some((b) => b.hasAttribute('data-leave') || words.has((b.textContent || '').trim()))) return;
  let foot = /** @type {HTMLElement|null} */ (dlg.querySelector('.form-actions'));
  const decides = !!foot && foot.querySelector('button') !== null;
  if (!foot) {
    foot = el('div', { class: 'form-actions' });
    (dlg.querySelector('.dialog-body') || dlg).append(foot);
  }
  const leave = el('button', { type: 'button', class: 'btn', 'data-leave': decides ? 'cancel' : 'close', onclick: () => requestClose(dlg) }, t(decides ? 'common.cancel' : 'common.close'));
  foot.prepend(leave);
}

/**
 * The browser puts the focus on the first control of a dialog, which is its X; a dialog with a field starts on that
 * field instead (a dialog that already moved the focus itself, or has no field, is left alone).
 * @param {HTMLDialogElement} dlg The dialog, just opened.
 */
function focusFirstField(dlg) {
  const on = document.activeElement;
  if (on && dlg.contains(on) && on !== dlg.querySelector('.dlg-head [data-act="close"]')) return;
  const field = /** @type {HTMLElement|undefined} */ ([...dlg.querySelectorAll('input:not([type="hidden"]), select, textarea')]
    .find((f) => !(/** @type {HTMLInputElement} */ (f)).disabled && f.checkVisibility?.() !== false));
  field?.focus();
}

/**
 * Esc closes the dialog even where the browser does not send `cancel` for it (WebKit, #2381): when the key was pressed
 * and no `cancel` event came right after, the dialog closes as the X does (asking first when it has changes).
 * @param {HTMLDialogElement} dlg The dialog.
 */
function closeOnEscape(dlg) {
  let cancelled = false;
  dlg.addEventListener('cancel', () => { cancelled = true; });
  dlg.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    cancelled = false;
    setTimeout(() => {
      if (!cancelled && dlg.open && dlg.getAttribute('aria-busy') !== 'true') requestClose(dlg);
    }, 0);
  });
}

/**
 * Makes Esc, `requestClose` (its X) and `closeOpenDialogs` (the browser's Back) ask before a dialog with changes
 * closes; for a dialog that opens itself instead of through `openModal` (once: a second call keeps the first test).
 * @param {HTMLDialogElement} dlg The dialog.
 * @param {boolean|function} dirty `true` compares its fields with their values now; a function says it itself.
 */
export function guardDialog(dlg, dirty) {
  if (guards.has(dlg)) return;
  guards.set(dlg, { dirty: typeof dirty === 'function' ? dirty : fieldsChanged(dlg), asking: null });
  /* Esc: the question instead of closing (an Esc to leave a field must not lose the form) */
  dlg.addEventListener('cancel', (e) => {
    /* the browser closes anyway when it does not let the page hold an Esc (no click or key since the last one):
       a question then would ask about a dialog that is already gone */
    if (!e.cancelable || !isDirty(dlg)) return;
    e.preventDefault();
    requestClose(dlg);
  });
}

/**
 * A question with several answers; resolves with the chosen value, or null when canceled.
 * @param {object} options The question.
 * @param {string} options.title The heading.
 * @param {string} options.text The explanation.
 * @param {Array<{value: *, label: string, help?: string, danger?: boolean, primary?: boolean}>} options.choices The answers.
 * @param {string|null} [options.leaveLabel] The word of the button that leaves without choosing (default Cancel; a notice
 *   that only offers a way to go on says Close, #3966).
 * @returns {Promise<*>} The `value` of the answer chosen, or null.
 */
export function choiceDialog({ title, text, choices, leaveLabel = null }) {
  return new Promise((resolve) => {
    const dlg = el('dialog', { class: 'dialog wide', 'aria-label': title });
    const cancelBtn = el('button', { type: 'button', class: 'btn', 'data-leave': 'cancel', onclick: () => dlg.close() }, leaveLabel || t('common.cancel'));
    let value = null;
    add(dlg, el('div', { class: 'dialog-body' },
      el('h2', null, title),
      el('p', null, text),
      el('ul', { class: 'choices' }, ...choices.map((c) => el('li', null,
        el('button', { type: 'button', class: `btn ${c.danger ? 'danger-outline' : c.primary ? 'primary' : ''}`, onclick: () => { value = c.value; dlg.close(); } }, c.label),
        c.help ? el('span', { class: 'muted' }, c.help) : null))),
      el('div', { class: 'form-actions' }, cancelBtn)));
    dlg.addEventListener('close', () => { dlg.remove(); resolve(value); });
    document.body.appendChild(dlg);
    openModal(dlg);
    cancelBtn.focus();  // Enter must never pick an answer (some are destructive)
  });
}

/* the questions that are open now, by title and text: asking the same one again while it is open must not stack a second dialog */
const openQuestions = new Map();

/**
 * Asks a yes/no question in a modal dialog; Cancel has the focus, so Enter never confirms by accident. The same
 * question (same title and text) is never open twice: asking it again while it is open resolves false at once,
 * so a repeated click or key cannot confirm it twice.
 * @param {object} options The question.
 * @param {string} options.title The heading.
 * @param {string} options.text The explanation.
 * @param {string} [options.warning] A warning said under the explanation, in the warning color (none when empty); with one,
 *   Cancel has the focus, as for a destructive question.
 * @param {string[]} [options.lines] What else goes with it, one short line each, as a list under the text.
 * @param {{label: string, checked?: boolean, required?: boolean}|null} [options.option] A box the person may tick before confirming
 *   (unticked by default: an extra, harder step that the plain confirmation does not take). The dialog keeps `option.checked` up to date, so
 *   the caller reads it once the question resolves true; with `required` the confirming button stays off until the box is ticked.
 * @param {string} options.confirmLabel The text of the confirming button.
 * @param {boolean} [options.danger] Whether the confirming button is the red one (default true).
 * @param {string|null} [options.requireText] A text the person must type before confirming (for a deletion).
 * @param {{label?: string, mismatch?: string}|null} [options.typing] What the typed field is called and what is said when
 *   the text is wrong (default: the project name).
 * @param {string|null} [options.cancelLabel] The text of the canceling button.
 * @param {((report: (text: string) => void) => Promise<any>)|null} [options.work] What confirming does (the request). It gets
 *   `report(text)` to replace "Working…" on the button with a progress ("Deleting… 200 of 1,000"). The dialog then stays open
 *   with its buttons off and "Working…" on the confirming one until it settles, so nothing can be confirmed twice and
 *   the person sees it is going on; it closes when done. If it throws, the dialog closes and the promise rejects
 *   with that error.
 * @returns {Promise<boolean>} True when confirmed (and `work` finished), false when canceled or closed.
 */
export function confirmDialog({ title, text, lines = [], warning = '', confirmLabel, danger = true, requireText = null, typing = null, cancelLabel = null, work = null, option = null }) {
  const key = `${title}\n${text}\n${lines.join('\n')}`;
  const existing = openQuestions.get(key);
  if (existing && existing.isConnected) return Promise.resolve(false);   // a dialog taken out of the page without closing is not open any more
  return new Promise((resolve, reject) => {
    const input = requireText
      ? el('input', { type: 'text', 'aria-label': (typing && typing.label) || t('delete.type_name'), autocomplete: 'off' })
      : null;
    const okBtn = el('button', { type: 'submit', value: 'ok', class: `btn ${danger ? 'danger' : 'primary'}` }, confirmLabel);
    const mismatch = el('p', { class: 'hint', role: 'status', hidden: true }, (typing && typing.mismatch) || t('delete.mismatch'));
    if (input) {
      okBtn.disabled = true;
      input.addEventListener('input', () => {
        okBtn.disabled = input.value !== requireText;
        mismatch.hidden = !input.value || !okBtn.disabled;  // say why the button is off
        if (mismatch.hidden) input.removeAttribute('aria-invalid'); else input.setAttribute('aria-invalid', 'true');
      });
    }
    const box = option ? el('input', { type: 'checkbox', checked: !!option.checked }) : null;
    if (option && box) {
      option.checked = box.checked;
      if (option.required) okBtn.disabled = !box.checked;
      box.addEventListener('change', () => {
        option.checked = box.checked;
        if (option.required) okBtn.disabled = !box.checked;
      });
    }
    const cancelBtn = el('button', { type: 'button', class: 'btn', 'data-leave': 'cancel', onclick: () => dlg.close('cancel') }, cancelLabel || t('common.cancel'));   // a different word when the action is itself a cancel (#603)
    const form = el('form', { method: 'dialog', class: 'dialog-body' },
      el('h2', null, title),
      el('p', null, text),
      lines.length ? el('ul', { class: 'confirm-lines' }, ...lines.map((line) => el('li', null, line))) : null,
      warning ? el('p', { class: 'model-warning' }, warning) : null,
      option ? el('label', { class: 'check confirm-option' }, box, el('span', null, option.label)) : null,
      input,
      input ? mismatch : null,
      el('div', { class: 'form-actions' },
        cancelBtn,
        okBtn));
    const dlg = el('dialog', { class: 'dialog', 'aria-label': title }, form);
    openQuestions.set(key, dlg);
    let failure = null;
    let busy = false;
    if (work) {
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (busy || okBtn.disabled) return;
        busy = true;
        okBtn.textContent = t('common.working');
        for (const b of [okBtn, cancelBtn, input, box]) if (b) b.disabled = true;
        dlg.setAttribute('aria-busy', 'true');
        try { await work((text) => { okBtn.textContent = text; }); } catch (err) { failure = err; }
        dlg.close(failure ? 'error' : 'ok');
      });
      dlg.addEventListener('cancel', (e) => { if (busy) e.preventDefault(); });   // Esc cannot leave a request half-confirmed
    }
    /* settles once, when the dialog closes: the browser sends `close` only at its next frame, which a page that is not
       painted (a tab in the background) does not get, so the closing itself (its `open` attribute going) settles too */
    let settled = false;
    const settle = () => {
      if (settled || dlg.open) return;
      settled = true;
      if (openQuestions.get(key) === dlg) openQuestions.delete(key);
      dlg.remove();
      if (failure) reject(failure); else resolve(dlg.returnValue === 'ok');
    };
    dlg.addEventListener('close', settle);
    const Observer = dlg.ownerDocument.defaultView?.MutationObserver;
    if (Observer) new Observer(settle).observe(dlg, { attributes: true, attributeFilter: ['open'] });
    document.body.appendChild(dlg);
    openModal(dlg);
    (input || (danger || warning ? cancelBtn : okBtn)).focus();  // a destructive or warned answer is never the one Enter gives
  });
}
