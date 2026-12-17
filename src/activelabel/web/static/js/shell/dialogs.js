// @ts-check
/* Modal dialogs (choice, confirm), the menu button and the once() click guard. A form dialog opened with
 * `openModal(dlg, { dirty })` asks "Discard your changes?" before Esc, its X or the browser's Back close it with
 * something typed (#852). */
import { add, el, icon, safeHref } from './dom.js';
import { t } from './i18n.js';

/* the form dialogs that ask before closing with changes: dialog -> { dirty, asking } */
const guards = new WeakMap();

/* the values of the fields of a dialog, to tell whether something was changed since it opened */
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

/** Whether a dialog guarded by `openModal(dlg, { dirty })` has changes that closing would lose. */
export function isDirty(dlg) {
  const guard = guards.get(dlg);
  return !!guard && dlg.open && !!guard.dirty();
}

/** Whether an open form dialog has changes (leaving the page then asks first, #852). */
export const dirtyDialogOpen = () => [...document.querySelectorAll('dialog[open]')].some(isDirty);

/** Takes the current values of a guarded dialog as its starting point (after the dialog filled its own fields). */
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

/** Closes every open dialog, except one that refuses to be cancelled (an upload in progress); a form dialog with
 *  changes asks first (#852). Resolves false when one was kept open. */
export async function closeOpenDialogs() {
  for (const dlg of /** @type {HTMLDialogElement[]} */ ([...document.querySelectorAll('dialog[open]')])) {
    if (isDirty(dlg)) {
      if (!(await requestClose(dlg))) return false;
    } else if (dlg.dispatchEvent(new Event('cancel', { cancelable: true }))) {
      dlg.close();
    }
  }
  return true;
}

/** Click handler for a button that starts something: the button stays disabled until the request settles,
 *  so a double click cannot start it twice. `stillBusy` says when it must stay disabled after that
 *  (a job of its kind is running). */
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

/** An icon button that opens a small menu. `getItems()` is read each time it opens and gives
 *  `{label, reason?, disabled?, danger?, href?, onclick?}` (`danger` writes the label in red) (an href that is not http(s) makes it disabled, #903) or
 *  `{separator: true}`: a disabled item stays in the list (and in the keyboard
 *  order) with its `reason` written under it. Enter, Space or ArrowDown open it on the first item; the arrows,
 *  Home and End move; Escape closes it and gives the focus back to the button; Tab or a click outside close it.
 *  `opts.text` makes it a button with that text instead of the icon; `opts.head()`, read when it opens, is a line
 *  written above the items. */
export function menuButton(iconName, label, getItems, extraClass = '', opts = {}) {
  const fm = { iconName, label, getItems, extraClass, text: opts.text || '', head: opts.head || null };
  fm.onOutsideFn = (e) => onOutside(fm, e);
  fm.closeFn = (refocus) => close(fm, refocus);
  fm.itemFn = (it) => item(fm, it);
  fm.onKeyFn = (e) => onKey(fm, e);

  menuButtonStage1(fm);
  return fm.wrap;
}

function menuButtonStage1(fm) {
  const extra = fm.extraClass ? ` ${fm.extraClass}` : '';
  fm.trigger = fm.text
    ? el('button', { type: 'button', class: `btn small${extra}`, 'aria-haspopup': 'menu', 'aria-expanded': 'false' }, fm.text)
    : el('button', { type: 'button', class: `icon-btn small${extra}`, 'aria-label': fm.label, title: fm.label, 'aria-haspopup': 'menu', 'aria-expanded': 'false' }, icon(fm.iconName, 16));
  fm.wrap = el('span', { class: 'menu-wrap' }, fm.trigger);
  fm.menu = null;
  fm.trigger.addEventListener('click', () => (fm.menu ? close(fm, true) : open(fm)));
  fm.trigger.addEventListener('keydown', (e) => { if (e.key === 'ArrowDown' && !fm.menu) { e.preventDefault(); open(fm); } });
}

function entries(fm) {
  return (fm.menu ? [...fm.menu.querySelectorAll('[role="menuitem"]')] : []);
}
function onOutside(fm, e) { if (fm.menu && !fm.wrap.contains(e.target)) close(fm, false); }
function close(fm, refocus) {
  if (!fm.menu) return;
  fm.menu.remove();
  fm.menu = null;
  fm.trigger.setAttribute('aria-expanded', 'false');
  document.removeEventListener('pointerdown', fm.onOutsideFn, true);
  if (closeOpenMenu === fm.closeFn) closeOpenMenu = null;
  if (refocus) fm.trigger.focus();
}
function onKey(fm, e) {
  const all = entries(fm);
  const at = all.indexOf(document.activeElement);
  const go = (i) => { e.preventDefault(); all[(i + all.length) % all.length].focus(); };
  if (e.key === 'Escape') { e.preventDefault(); close(fm, true); }
  else if (e.key === 'Tab') close(fm, false);
  else if (e.key === 'ArrowDown') go(at + 1);
  else if (e.key === 'ArrowUp') go(at < 0 ? -1 : at - 1);
  else if (e.key === 'Home') go(0);
  else if (e.key === 'End') go(-1);
  else if (e.key === ' ' && document.activeElement.tagName === 'A') { e.preventDefault(); /** @type {HTMLElement} */ (document.activeElement).click(); }
}
function item(fm, it) {
  if (it.separator) return el('div', { class: 'menu-sep', role: 'separator' });
  const body = [el('span', { class: 'menu-label' }, it.label), it.reason ? el('span', { class: 'menu-reason' }, it.reason) : null];
  if (it.disabled || (it.href && !safeHref(it.href))) return el('span', { class: 'menu-item', role: 'menuitem', 'aria-disabled': 'true', tabindex: '-1' }, ...body);
  if (it.href) return el('a', { class: 'menu-item', role: 'menuitem', tabindex: '-1', href: it.href, target: '_blank', rel: 'noopener', onclick: () => close(fm, false) }, ...body);
  return el('button', { type: 'button', class: it.danger ? 'menu-item is-danger' : 'menu-item', role: 'menuitem', tabindex: '-1', onclick: () => { close(fm, true); it.onclick(); } }, ...body);
}
function open(fm) {
  if (closeOpenMenu) closeOpenMenu(false);
  const head = fm.head ? fm.head() : '';
  fm.menu = el('div', { class: 'menu', role: 'menu', 'aria-label': head || fm.label },
    head ? el('div', { class: 'menu-head', 'aria-hidden': 'true' }, head) : null, ...fm.getItems().map(fm.itemFn));
  fm.menu.addEventListener('keydown', fm.onKeyFn);
  fm.wrap.appendChild(fm.menu);
  fm.trigger.setAttribute('aria-expanded', 'true');
  document.addEventListener('pointerdown', fm.onOutsideFn, true);
  closeOpenMenu = fm.closeFn;
  const box = fm.menu.getBoundingClientRect();  // on a narrow screen the button may sit near the left edge: keep the menu in view
  const shift = Math.max(8 - box.left, 0) - Math.max(box.right - (window.innerWidth - 8), 0);
  if (shift) fm.menu.style.transform = `translateX(${shift}px)`;
  /* near the bottom edge the menu opens upwards when there is room above the button */
  if (box.bottom > window.innerHeight - 8 && fm.wrap.getBoundingClientRect().top - 4 - box.height >= 8) fm.menu.classList.add('menu-up');
  const first = entries(fm).find((x) => !x.hasAttribute('aria-disabled')) || entries(fm)[0];
  if (first) first.focus();
}

/* Every dialog has the same head, its title and an X, and the same foot (the main action and Cancel, kept
   in view while the body scrolls). The X is added here so no dialog forgets it. */
/** Give the keyboard back when a dialog closes: to the first of `candidates` still shown (the button that opened
    it, what had the focus then, the button that replaced it...), so it never falls on the page body. */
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
  dlg.showModal();
  if (dirty) guardDialog(dlg, dirty);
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

/** A question with several answers; resolves with the chosen value, or null when cancelled. */
export function choiceDialog({ title, text, choices }) {
  return new Promise((resolve) => {
    const dlg = el('dialog', { class: 'dialog wide', 'aria-label': title });
    const cancelBtn = el('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, t('common.cancel'));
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

/**
 * Asks a yes/no question in a modal dialog; Cancel has the focus, so Enter never confirms by accident.
 * @param {object} options The question.
 * @param {string} options.title The heading.
 * @param {string} options.text The explanation.
 * @param {string} options.confirmLabel The text of the confirming button.
 * @param {boolean} [options.danger] Whether the confirming button is the red one (default true).
 * @param {string|null} [options.requireText] A text the person must type before confirming (for a deletion).
 * @param {string|null} [options.cancelLabel] The text of the cancelling button.
 * @returns {Promise<boolean>} True when confirmed, false when cancelled or closed.
 */
export function confirmDialog({ title, text, confirmLabel, danger = true, requireText = null, cancelLabel = null }) {
  return new Promise((resolve) => {
    const input = requireText
      ? el('input', { type: 'text', 'aria-label': t('delete.type_name'), autocomplete: 'off' })
      : null;
    const okBtn = el('button', { type: 'submit', value: 'ok', class: `btn ${danger ? 'danger' : 'primary'}` }, confirmLabel);
    const mismatch = el('p', { class: 'hint', role: 'status', hidden: true }, t('delete.mismatch'));
    if (input) {
      okBtn.disabled = true;
      input.addEventListener('input', () => {
        okBtn.disabled = input.value !== requireText;
        mismatch.hidden = !input.value || !okBtn.disabled;  // say why the button is off
        if (mismatch.hidden) input.removeAttribute('aria-invalid'); else input.setAttribute('aria-invalid', 'true');
      });
    }
    const cancelBtn = el('button', { type: 'button', class: 'btn', onclick: () => dlg.close('cancel') }, cancelLabel || t('common.cancel'));   // a different word when the action is itself a cancel (#603)
    const dlg = el('dialog', { class: 'dialog', 'aria-label': title },
      el('form', { method: 'dialog', class: 'dialog-body' },
        el('h2', null, title),
        el('p', null, text),
        input,
        input ? mismatch : null,
        el('div', { class: 'form-actions' },
          cancelBtn,
          okBtn)));
    dlg.addEventListener('close', () => { dlg.remove(); resolve(dlg.returnValue === 'ok'); });
    document.body.appendChild(dlg);
    openModal(dlg);
    (input || (danger ? cancelBtn : okBtn)).focus();  // a destructive answer is never the one Enter gives
  });
}
