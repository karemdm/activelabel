// @ts-check
/* The finding of a gallery thumbnail (#1335): one small icon that names every finding of the image in its tooltip and
 * for a screen reader; it shows on hover and focus, and on every card while the grid is filtered by a finding. */
import { el, icon } from '../../shell/dom.js';
import { tn } from '../../shell/i18n.js';
import { issueName } from '../common/names.js';

/**
 * The icon of an image's findings.
 * @param {string[]} issues The findings of the image (duplicate, odd aspect, dark and so on).
 * @returns {HTMLElement|null} The icon, or null when the image has no finding.
 */
export function findingIcon(issues) {
  if (!issues || !issues.length) return null;
  const text = tn('grid.finding', issues.length, { names: issues.map(issueName).join(', ') });
  return el('span', { class: 'thumb-flag', title: text }, icon('warning', 14), el('span', { class: 'sr-only' }, text));
}
