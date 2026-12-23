// @ts-check
/* Sibling buttons of one row share one width (#2243): the widest sets it for all, and a row that does not fit wraps
 * with the same width on every line. The width is read again whenever the row changes size (shown, redrawn, another
 * language), so a row drawn while hidden gets its width once it appears. */

/** @type {WeakSet<HTMLElement>} */
const watched = new WeakSet();

/** The children that take the shared width: the buttons, not a hint or a count beside them. */
export const EVEN = ':scope > button, :scope > .btn';

/**
 * The widest natural width among the buttons of a row.
 * @param {HTMLElement} row The row of buttons.
 * @returns {number} The width in px (0 when nothing is shown).
 */
export function widest(row) {
  row.style.removeProperty('--even-w');
  return Math.ceil(Math.max(0, ...[...row.querySelectorAll(EVEN)].map((c) => c.getBoundingClientRect().width)));
}

/**
 * Gives every button of a row the width of the widest one.
 * @param {HTMLElement} row The row, with the class `btn-even`.
 */
export function evenWidths(row) {
  const width = widest(row);
  if (width) row.style.setProperty('--even-w', `${width}px`);
}

/**
 * Keeps the buttons of a row the same width from now on (once per row; it is safe to call after each redraw).
 * @param {HTMLElement} row The row, with the class `btn-even`.
 * @returns {HTMLElement} The same row.
 */
export function keepEven(row) {
  evenWidths(row);
  if (!watched.has(row) && typeof ResizeObserver !== 'undefined') {
    watched.add(row);
    new ResizeObserver(() => requestAnimationFrame(() => evenWidths(row))).observe(row);
  }
  return row;
}
