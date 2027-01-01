// @ts-check
/* The one button that selects every image of the filter or, once all are selected, clears it (#3569, #4399): the same in Images,
 * Explore and Curation, with the same size, the same disabled state with an empty filter and the same title (#3754). */
import { el } from './dom.js';
import { num, t } from './i18n.js';
import { toastError } from './toast.js';

/**
 * Selects every image of the filter of the grid.
 * @param {{allIds: () => Promise<string[]|null>, setSelected: (ids: string[]) => void}} grid The grid.
 * @param {{from: (source: string) => void}|null} line The selection line that says where the selection came from, if
 *   the screen has one.
 */
export async function selectAll(grid, line) {
  try {
    const ids = await grid.allIds();
    if (ids) { if (line) line.from('all'); grid.setSelected(ids); }   // null: the filter changed meanwhile, its selection is dropped
  } catch (err) { toastError(err); }
}

/**
 * Whether every image of the filter is selected: the one moment the toggle reads Clear selection.
 * @param {{selected: Set<string>}} grid The grid.
 * @param {number} total The images of the filter, on every page.
 * @returns {boolean} True when there is at least one image and all of them are selected.
 */
export function allSelected(grid, total) {
  return total > 0 && grid.selected.size >= total;
}

/**
 * The one button of the top of the screen (#3569, #4399), as `paintSelection` of the Continuous Learning
 * (web/static/js/components/data/data-paint.js): "Select all (N)" while the selection is empty or partial, so the whole
 * filter is one click away, and "Clear selection (n)" only once everything is selected. It then keeps the width it had
 * as "Select all", so it does not jump.
 * @param {{selected: Set<string>, allIds: () => Promise<string[]|null>, setSelected: (ids: string[]) => void}} grid The grid.
 * @param {{from: (source: string) => void}|null} line The selection line, if the screen has one.
 * @param {number} total The images of the filter, on every page.
 * @param {Element|null} [previous] The button it replaces, whose width the clearing state keeps.
 * @returns {HTMLButtonElement} The button: data-act "clear" with everything selected, "all" otherwise.
 */
export function selectToggle(grid, line, total, previous = null) {
  if (allSelected(grid, total)) {
    const was = /** @type {HTMLElement|null} */ (previous);
    const width = was && was.isConnected ? (was.dataset.act === 'all' ? was.offsetWidth : parseFloat(was.style.minWidth) || 0) : 0;
    const style = width ? `min-width: ${width}px` : null;
    return /** @type {HTMLButtonElement} */ (el('button', { type: 'button', class: 'btn', 'data-act': 'clear', 'aria-pressed': 'true', style, onclick: () => grid.setSelected([]) }, t('gal.clear_n', { n: num(grid.selected.size) })));
  }
  return /** @type {HTMLButtonElement} */ (el('button', { type: 'button', class: 'btn', 'data-act': 'all', 'aria-pressed': 'false', disabled: !total, title: t('cur.select_all'), onclick: () => selectAll(grid, line) }, t('cur.select_all_n', { n: num(total) })));
}
