// @ts-check
/* The one button that selects every image of the filter or, with a selection, clears it (#3569): the same in Images,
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
 * The one button that selects every image of the filter or, with a selection, clears it (#3569).
 * @param {{selected: Set<string>, allIds: () => Promise<string[]|null>, setSelected: (ids: string[]) => void}} grid The grid.
 * @param {{from: (source: string) => void}|null} line The selection line, if the screen has one.
 * @param {number} total The images of the filter, on every page.
 * @returns {HTMLButtonElement} The button: data-act "clear" with a selection, "all" without one.
 */
export function selectToggle(grid, line, total) {
  const n = grid.selected.size;
  if (n) return /** @type {HTMLButtonElement} */ (el('button', { type: 'button', class: 'btn', 'data-act': 'clear', 'aria-pressed': 'true', onclick: () => grid.setSelected([]) }, t('gal.clear_n', { n: num(n) })));
  return /** @type {HTMLButtonElement} */ (el('button', { type: 'button', class: 'btn', 'data-act': 'all', 'aria-pressed': 'false', disabled: !total, title: t('cur.select_all'), onclick: () => selectAll(grid, line) }, t('cur.select_all_n', { n: num(total) })));
}
