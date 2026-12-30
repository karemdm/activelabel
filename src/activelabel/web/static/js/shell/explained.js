// @ts-check
/* A short text with an explanation that only a mouse could read (a `title`): the explanation is also a hidden text
 * inside it, which a screen reader reads, and the text takes the keyboard focus, which shows it (#3856). The `title` stays
 * as an extra. The pattern of the map's info mark (`keysHint`). */
import { el } from './dom.js';

/**
 * Gives an element its explanation for the keyboard, the touch and screen readers.
 * @template {HTMLElement} N
 * @param {N} node The element with the short text (a score, a badge, a reason).
 * @param {string|null|undefined} text The explanation, in the language in use; none: the element is left as it is.
 * @param {boolean} [focusable] Whether the keyboard stops on it (not for the many small marks of a grid or a table, which
 *   are read with their row but not each one a stop).
 * @returns {N} The element.
 */
export function explained(node, text, focusable = true) {
  if (!text) return node;
  node.setAttribute('title', text);
  if (text.trim() === (node.textContent || '').trim()) return node;   // the text says it already (a name cut short by the style sheet)
  if (focusable) {
    node.setAttribute('tabindex', '0');
    node.setAttribute('data-tip', text);
    node.classList.add('has-tip');
  }
  node.appendChild(el('span', { class: 'sr-only' }, ` (${text})`));
  return node;
}

/** What the keyboard can stop on by itself. */
const FOCUSABLE = 'a[href], button, input, select, textarea, summary, [tabindex]';

/**
 * Gives a name that the style sheet cuts with an ellipsis its whole text for the keyboard: it shows in the focus tip of the
 * name, or of the row or button that holds it (the name is read whole by a screen reader already: it is in the DOM). The
 * `title` stays as an extra.
 * @template {HTMLElement} N
 * @param {N} node The element with the cut name.
 * @param {string|null|undefined} name The whole name; none: the element is left as it is.
 * @param {HTMLElement|null} [host] The row or button the keyboard stops on, when it is not the name itself (a table or a list does
 *   not get one more stop for each name); by default the name, which gets the stop unless it has one; null when the markup
 *   of that row or button has the class `tip-row` already.
 * @returns {N} The element.
 */
export function fullName(node, name, host = node) {
  if (!name) return node;
  if (!node.hasAttribute('title')) node.setAttribute('title', name);
  node.setAttribute('data-tip', name);
  node.classList.add('is-cut');
  if (host && host !== node) host.classList.add('tip-row');
  else if (host === node && !node.matches(FOCUSABLE)) node.setAttribute('tabindex', '0');
  return node;
}
