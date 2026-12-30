// @ts-check
/* The one "Resume (N left)" button of a stopped job that kept what it had done (#3970). */
import { el, icon } from './dom.js';

/**
 * Builds the Resume button: the primary action of a stopped job, small, with the refresh icon.
 * @param {string} label The text, such as "Resume (3 images left)".
 * @param {Record<string, any>} attrs The other attributes (id, title, data-act, disabled, onclick).
 * @returns {HTMLElement} The button.
 */
export function resumeButton(label, attrs) {
  return el('button', { type: 'button', ...attrs, class: 'btn primary small' }, icon('refresh', 14), label);
}
