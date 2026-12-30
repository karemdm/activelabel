// @ts-check
/* Short messages at the bottom of the page (or inside the open modal dialog, which would hide them otherwise). */
import { el, icon } from './dom.js';
import { t } from './i18n.js';
import { isConnected } from './online.js';

/** Where toasts go: the page's own box, or one inside the open modal dialog (a modal sits in the top layer
 *  above everything else, and makes the rest of the page inert, so a toast outside it would be unseen).
 * @returns {Element|null} The box.
 */
function toastBox() {
  const modals = document.querySelectorAll('dialog:modal');
  const dialog = modals.length ? modals[modals.length - 1] : null;
  if (!dialog) return document.getElementById('toasts');
  let box = dialog.querySelector(':scope > .toasts');
  if (!box) {
    box = el('div', { class: 'toasts' });   // not a live region: each toast is one (role status or alert), so nothing is read twice (#2064)
    dialog.appendChild(box);
    dialog.addEventListener('close', keepToasts);
  }
  return box;
}

/**
 * Moves the toasts of a dialog that closes to the page, so a message shown as it saves stays to be read (the
 * "Saved" of a rename was shown inside the dialog and went away with it, #4069).
 * @param {Event} event The close event of the dialog.
 * @returns {void}
 */
function keepToasts(event) {
  const dialog = /** @type {Element} */ (event.currentTarget);
  const box = dialog.querySelector(':scope > .toasts');
  const page = document.getElementById('toasts');
  if (box && page) page.append(...box.children);
}

/**
 * The text of a message with each web address as a link that opens in another tab (the "Help: ..." of an error).
 * @param {string|Node} message The text (or a node, which is returned as it is).
 * @returns {Array<string|Node>} The pieces: text and links.
 */
function linked(message) {
  if (typeof message !== 'string') return [message];
  return message.split(/(https?:\/\/[^\s)]*[^\s).,;])/).map((part, i) => (i % 2 ? el('a', { href: part, target: '_blank', rel: 'noopener noreferrer' }, part) : part));
}

/**
 * Shows a message for a while; the same message is shown once, and inside an open dialog it appears in the dialog.
 * @param {string|Node} message The text (or a node).
 * @param {string} [kind] The look of the toast: info, success, warning or error (default 'info').
 * @param {number} [ms] How long it stays, in milliseconds; 0 keeps it (default 5000).
 * @returns {HTMLElement|null} The toast (so a progress message can be closed when its action ends), or null when there is no box.
 */
export function toast(message, kind = 'info', ms = 5000) {
  const box = toastBox();
  if (!box) return null;
  /** @type {(HTMLElement & {timer?: *})|null|undefined} */
  const same = typeof message === 'string' ? /** @type {HTMLElement[]} */ ([...box.children]).find((n) => n.dataset.kind === kind && n.dataset.text === message) : null;
  if (same) { clearTimeout(same.timer); same.timer = ms ? setTimeout(() => same.remove(), ms) : 0; return same; }   // the same message is shown once
  const node = el(
    'div',
    { class: `toast toast-${kind}`, 'data-kind': kind, 'data-text': typeof message === 'string' ? message : '', role: kind === 'error' ? 'alert' : 'status' },
    icon(kind === 'error' ? 'error' : kind === 'success' ? 'check' : 'info'),
    el('div', { class: 'toast-text' }, ...linked(message)),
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

/** Space between the toasts and the bar they stay above, in pixels. */
const ANCHOR_GAP = 8;

/**
 * Places the toasts above the target: over the side panel when it stands beside the target (off the image), else
 * left aligned with the target.
 * @param {{target: HTMLElement, region: HTMLElement, side: HTMLElement|null}} s The bar, the toasts and the panel.
 */
function placeToasts(s) {
  const { target, region, side } = s;
  const box = target.getBoundingClientRect();
  const shown = box.width > 0 && box.height > 0;   // a phone hides the bar (its own bottom bar has the buttons): the corner then
  region.classList.toggle('toasts-anchored', shown);
  if (!shown) { region.classList.remove('toasts-beside'); return; }
  const panel = side?.getBoundingClientRect();
  const beside = Boolean(panel && panel.width > 0 && panel.left >= box.right - 1);
  region.classList.toggle('toasts-beside', beside);
  if (beside && panel) {
    region.style.setProperty('--toast-right', `${Math.round(Math.max(window.innerWidth - panel.right, ANCHOR_GAP))}px`);
    region.style.setProperty('--toast-width', `${Math.round(panel.width)}px`);
  } else {
    region.style.removeProperty('--toast-right');
    region.style.removeProperty('--toast-width');
  }
  region.style.setProperty('--toast-bottom', `${Math.round(Math.max(window.innerHeight - box.top + ANCHOR_GAP, ANCHOR_GAP))}px`);
  region.style.setProperty('--toast-left', `${Math.round(Math.max(box.left, ANCHOR_GAP))}px`);
}

/**
 * Keeps the page's toasts above a bar of a workspace (the row under the image, with Mark as complete or Accept)
 * instead of in the corner, so they never hide its buttons, as in Continuous Learning (#3164). With a side panel
 * beside the bar they go over the panel, above the bar's line, off the image.
 * @param {HTMLElement} target The bar the toasts stay above.
 * @param {HTMLElement|null} [side] The panel beside it, where the toasts go when it stands to the right.
 */
export function anchorToasts(target, side = null) {
  const region = document.getElementById('toasts');
  if (!region) return;
  const place = placeToasts.bind(null, { target, region, side });
  place();
  window.addEventListener('resize', place);
  document.addEventListener('scroll', place, { capture: true, passive: true });
  if (typeof ResizeObserver !== 'function' || typeof MutationObserver !== 'function') return;   // an engine without them keeps the placing of each resize
  new ResizeObserver(place).observe(target);
  new MutationObserver(place).observe(region, { childList: true });   // the bar can move without changing size: place again for each new toast
}
