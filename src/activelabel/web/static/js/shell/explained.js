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
 * @returns {N} The element.
 */
export function explained(node, text) {
  if (!text) return node;
  node.setAttribute('title', text);
  node.setAttribute('tabindex', '0');
  node.setAttribute('data-tip', text);
  node.classList.add('has-tip');
  node.appendChild(el('span', { class: 'sr-only' }, ` (${text})`));
  return node;
}
