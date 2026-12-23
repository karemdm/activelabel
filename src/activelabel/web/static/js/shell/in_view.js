// @ts-check
/* Popovers open on top of the page and never push or scroll it (#2245): a menu, a picker or a palette that would
 * cross the left or right edge of the window is shifted back inside it, and its first control takes the focus
 * without scrolling anything (a focus that scrolls moves the whole page sideways when the popover sticks out). */

/** The space kept between a popover and the edge of the window (px). */
export const EDGE = 8;

/**
 * How far a box must move sideways to stay inside the window. A popover that crosses the right edge lines up with
 * the right edge of the control that opened it, like a menu opened from the end of a toolbar.
 * @param {{left: number, right: number}} box The box of the popover.
 * @param {number} width The width of the window, without its scroll bar.
 * @param {{right: number}|null} [anchor] The box of the control that opened it.
 * @param {number} [edge] The space kept from each edge.
 * @returns {number} The shift in px (positive: to the right); 0 when it fits.
 */
export function shiftInto(box, width, anchor = null, edge = EDGE) {
  const over = box.right - (width - edge);
  const right = over > 0 ? Math.max(over, anchor ? box.right - Math.min(anchor.right, width - edge) : 0) : 0;
  const left = Math.max(edge - (box.left - right), 0);
  return left - right;
}

/**
 * Keeps a popover that was just opened (positioned in its parent) inside the window, shifted sideways when it sticks out, and focuses its first
 * control (or `focus`) without scrolling the page.
 * @param {HTMLElement} pop The popover, already shown.
 * @param {HTMLElement|null} [focus] What takes the focus.
 */
export function openInView(pop, focus = null) {
  pop.style.translate = '';
  const anchor = pop.parentElement ? pop.parentElement.getBoundingClientRect() : null;
  const shift = shiftInto(pop.getBoundingClientRect(), document.documentElement.clientWidth || window.innerWidth, anchor);
  if (shift) pop.style.translate = `${shift}px 0`;
  if (focus) focus.focus({ preventScroll: true });
}
