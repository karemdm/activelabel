// @ts-check
/* Short messages at the bottom of the page (or inside the open modal dialog, which would hide them otherwise). */
import { el, icon } from './dom.js';
import { t } from './i18n.js';
import { isConnected } from './online.js';

/** Where toasts go: the page's own box, or one inside the open modal dialog (a modal sits in the top layer
 *  above everything else, and makes the rest of the page inert, so a toast outside it would be unseen). */
function toastBox() {
  const modals = document.querySelectorAll('dialog:modal');
  const dialog = modals.length ? modals[modals.length - 1] : null;
  if (!dialog) return document.getElementById('toasts');
  let box = dialog.querySelector(':scope > .toasts');
  if (!box) {
    box = el('div', { class: 'toasts' });   // not a live region: each toast is one (role status or alert), so nothing is read twice (#2064)
    dialog.appendChild(box);
  }
  return box;
}

/**
 * Shows a message for a while; the same message is shown once, and inside an open dialog it appears in the dialog.
 * @param {string|Node} message The text (or a node).
 * @param {string} [kind] The look of the toast: info, success, warning or error (default 'info').
 * @param {number} [ms] How long it stays, in milliseconds; 0 keeps it (default 7000).
 * @returns {HTMLElement|null} The toast (so a progress message can be closed when its action ends), or null when there is no box.
 */
export function toast(message, kind = 'info', ms = 7000) {
  const box = toastBox();
  if (!box) return null;
  /** @type {(HTMLElement & {timer?: *})|null|undefined} */
  const same = typeof message === 'string' ? /** @type {HTMLElement[]} */ ([...box.children]).find((n) => n.dataset.kind === kind && n.dataset.text === message) : null;
  if (same) { clearTimeout(same.timer); same.timer = ms ? setTimeout(() => same.remove(), ms) : 0; return same; }   // the same message is shown once
  const node = el(
    'div',
    { class: `toast toast-${kind}`, 'data-kind': kind, 'data-text': typeof message === 'string' ? message : '', role: kind === 'error' ? 'alert' : 'status' },
    icon(kind === 'error' ? 'error' : kind === 'success' ? 'check' : 'info'),
    el('div', { class: 'toast-text' }, message),
    el('button', { type: 'button', class: 'icon-btn', 'aria-label': t('common.close'), onclick: () => node.remove() }, icon('close', 16)),
  );
  box.appendChild(node);
  if (ms) {
    const start = () => { node.timer = setTimeout(() => node.remove(), ms); };
    const pause = () => clearTimeout(node.timer);   // hovering or focusing a toast gives time to read it
    node.addEventListener('mouseenter', pause);
    node.addEventListener('focusin', pause);
    node.addEventListener('mouseleave', start);
    node.addEventListener('focusout', start);
    start();
  }
  return node;
}

/**
 * Closes the toast an element is in (an Undo button whose action is spent: its message must not stay next to the result).
 * @param {Element|null|undefined} inside The toast or any element in it (null: nothing to close).
 */
export function closeToast(inside) {
  const node = inside && inside.closest('.toast');
  if (node) node.remove();
}

/**
 * Closes every toast that has an element matching the selector, in the page and in open dialogs (an Undo that the
 * action just done made stale, such as the one of images that were then deleted for good).
 * @param {string} selector What marks the toasts, for example `[data-act="undo-exclude"]`.
 */
export function closeToastsWith(selector) {
  document.querySelectorAll(`.toast ${selector}`).forEach((n) => closeToast(n));
}

/**
 * The red toast with its icon already says it is an error: no "Error:" in front of the server's own words; a call
 * that reached no server raises none while the connection warning is up (shell/connection.js says it once)
 * @param {any} err The error (its `message` is shown).
 */
export function toastError(err) {
  if (err && err.offline && !isConnected()) return;
  toast(String(err && err.message ? err.message : err), 'error', 15000);
}
