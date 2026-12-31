// @ts-check
/* "Go to image [n] of 5,000 [Go]" over the grid of the gallery (#4122), as in the Continuous Learning: the page of that
 * image opens, with the filters as they are, and the image gets the focus. */
import { el } from '../../shell/dom.js';
import { num, t } from '../../shell/i18n.js';

/**
 * @typedef {object} GridJump
 * @property {HTMLFormElement} node The form.
 * @property {(total: number, size: number) => void} draw Writes its texts again for `total` images in pages of `size`;
 *   hidden while one page holds them all.
 */

let made = 0;   // each form gets its own id for its label

/**
 * The position asked for in the field, kept between the first and the last image.
 * @param {string} typed What the field holds.
 * @param {number} total The images of the filter.
 * @returns {number|null} The position (counted from 0), or null when the field is empty or holds no number.
 */
export function wantedPosition(typed, total) {
  const n = Math.round(Number(typed));
  if (!String(typed).trim() || !Number.isFinite(n) || total < 1) return null;
  return Math.max(1, Math.min(n, total)) - 1;
}

/**
 * Builds the form.
 * @param {(position: number) => void} onGo Called with the position asked for, counted from 0.
 * @returns {GridJump} The form and how to draw it.
 */
export function gridJump(onGo) {
  made += 1;
  const id = `grid-jump-${made}`;
  const label = el('label', { for: id });
  const input = /** @type {HTMLInputElement} */ (el('input', { type: 'number', class: 'grid-jump-input', id, min: '1', step: '1', inputmode: 'numeric' }));
  const of = el('span', { class: 'muted grid-jump-of' });
  const go = el('button', { type: 'submit', class: 'btn small' });
  const node = /** @type {HTMLFormElement} */ (el('form', { class: 'grid-jump', novalidate: true, hidden: true }, label, input, of, go));
  let total = 0;
  node.addEventListener('submit', (e) => {
    e.preventDefault();
    const position = wantedPosition(input.value, total);
    if (position !== null) onGo(position);
  });
  return {
    node,
    draw: (all, size) => {
      total = all;
      node.hidden = all <= size;   // a list of one page needs no jump
      label.textContent = t('grid.jump');
      input.max = String(Math.max(1, all));
      of.textContent = t('grid.jump_of', { total: num(all) });
      go.textContent = t('grid.jump_go');
    },
  };
}
