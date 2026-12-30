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
