// @ts-check
/* Full screen in the annotator (#1661), as in Continuous Learning (components/label-fullscreen.js): the button of the
 * toolbar or F hides the top bar of the screen and asks the browser for real full screen. What the work needs
 * stays: the queue, the tools, the canvas, the side panel, every shortcut, dialogs and messages. The same button, F or
 * Esc leaves; an Esc that closes a dialog, cancels a drawing or lets a shape go does only that. Where the browser
 * refuses full screen, the page still hides its bar. */
import { fill, icon } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';

/** The attribute of the annotator root that hides its top bar. */
export const FULL_ATTRIBUTE = 'data-full';

/**
 * Whether the annotator is in full screen.
 * @param {HTMLElement} root The annotator root.
 * @returns {boolean} True while its top bar is hidden.
 */
export const isFull = (root) => root.hasAttribute(FULL_ATTRIBUTE);

/**
 * Draws the button for the state: its icon, its name and whether it is pressed.
 * @param {HTMLElement|null} button The button.
 * @param {boolean} on Whether the screen is full.
 */
function paintButton(button, on) {
  if (!button) return;
  const name = t(on ? 'annotator.full_leave' : 'annotator.full_enter');
  fill(button, icon(on ? 'collapse' : 'expand', 16));
  button.setAttribute('aria-pressed', String(on));
  button.setAttribute('aria-label', name);
  button.title = name;
}

/**
 * Hides the top bar and asks the browser for full screen (a refusal keeps the bar hidden all the same).
 * @param {HTMLElement} root The annotator root.
 * @param {HTMLElement|null} button The button to draw again.
 * @param {Document} [doc] The document.
 */
function enterFull(root, button, doc = document) {
  root.setAttribute(FULL_ATTRIBUTE, '');
  paintButton(button, true);
  const page = doc.documentElement;
  if (typeof page.requestFullscreen === 'function' && !doc.fullscreenElement) page.requestFullscreen().catch(() => undefined);
}

/**
 * Shows the top bar again and leaves the full screen of the browser.
 * @param {HTMLElement} root The annotator root.
 * @param {HTMLElement|null} button The button to draw again.
 * @param {Document} [doc] The document.
 */
function leaveFull(root, button, doc = document) {
  root.removeAttribute(FULL_ATTRIBUTE);
  paintButton(button, false);
  if (doc.fullscreenElement && typeof doc.exitFullscreen === 'function') doc.exitFullscreen().catch(() => undefined);
}

/**
 * Enters or leaves full screen.
 * @param {HTMLElement} root The annotator root.
 * @param {HTMLElement|null} button The button to draw again.
 * @param {Document} [doc] The document.
 */
function toggleFull(root, button, doc = document) {
  if (isFull(root)) leaveFull(root, button, doc);
  else enterFull(root, button, doc);
}

/**
 * Leaves on an Esc nothing else used (read once the key went through every listener of the page).
 * @param {HTMLElement} root The annotator root.
 * @param {HTMLElement} button The button.
 * @param {KeyboardEvent} event The key.
 * @param {Document} doc The document.
 */
function leaveOnFreeEscape(root, button, event, doc) {
  if (!event.defaultPrevented && isFull(root) && !doc.querySelector('dialog[open]')) leaveFull(root, button, doc);
}

/**
 * Wires the button: a click toggles, the browser leaving its full screen (its own Esc or F11) shows the bar again,
 * and a free Esc leaves.
 * @param {object} o The annotator root, the button and the document.
 * @param {HTMLElement} o.root The annotator root, the element that goes full screen.
 * @param {HTMLElement} o.button The button that toggles it.
 * @param {Document} [o.doc] The document (default: the page's).
 * @returns {() => void} What the key F does: enter or leave.
 */
export function mountFullscreen({ root, button, doc = document }) {
  paintButton(button, isFull(root));
  button.addEventListener('click', () => toggleFull(root, button, doc));
  doc.addEventListener('fullscreenchange', () => { if (!doc.fullscreenElement && isFull(root)) leaveFull(root, button, doc); });
  doc.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && isFull(root)) setTimeout(() => leaveOnFreeEscape(root, button, event, doc), 0);
  });
  return () => toggleFull(root, button, doc);
}
