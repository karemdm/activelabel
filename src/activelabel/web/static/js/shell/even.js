// @ts-check
/* Sibling buttons of one row share one width (#2243): the widest sets it for all, and a row that does not fit wraps
 * with the same width on every line. The width is read again whenever the row changes size (shown, redrawn, another
 * language), so a row drawn while hidden gets its width once it appears. A row that fits on one line only at the
 * natural widths keeps them, so the shared width never sends one button alone to a second line. */

/** @type {WeakSet<HTMLElement>} */
const watched = new WeakSet();

/** The children that take the shared width: the buttons, not a hint or a count beside them. */
const EVEN = ':scope > button, :scope > .btn';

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
 * Whether the shared width would wrap a row that fits on one line at the natural widths of its buttons.
 * @param {HTMLElement} row The row of buttons, with no shared width set.
 * @param {number} width The shared width in px.
 * @returns {boolean} True when the row should keep the natural widths.
 */
export function evenWraps(row, width) {
  if (row.clientWidth <= 0) return false;
  const style = window.getComputedStyle(row);
  const room = row.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
  const buttons = [...row.querySelectorAll(EVEN)].map((c) => Math.ceil(c.getBoundingClientRect().width)).filter(Boolean);
  if (room <= 0 || buttons.length < 2) return false;
  const gaps = (parseFloat(style.columnGap) || 0) * (buttons.length - 1);
  return width * buttons.length + gaps > room && buttons.reduce((sum, w) => sum + w, 0) + gaps <= room;
}

/**
 * Gives every button of a row the width of the widest one, unless that alone would wrap the row.
 * @param {HTMLElement} row The row, with the class `btn-even`.
 */
export function evenWidths(row) {
  const width = widest(row);
  if (width && !evenWraps(row, width)) row.style.setProperty('--even-w', `${width}px`);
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
