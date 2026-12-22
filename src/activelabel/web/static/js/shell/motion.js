// @ts-check
/* Scrolling that respects "reduce motion": the CSS `scroll-behavior: auto` does not reach a `behavior: 'smooth'` that the
 * script asks for, so every smooth scroll goes through here (#2063). */

/**
 * Whether the person asked the system for less motion.
 * @returns {boolean} True when `prefers-reduced-motion: reduce` matches.
 */
export function prefersReducedMotion() {
  return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
}

/**
 * Scrolls an element into view: smoothly, or at once when the person prefers less motion.
 * @param {Element} node The element to bring into view.
 * @param {ScrollLogicalPosition} [block] Where it lands in the window (default: the start).
 * @returns {void}
 */
export function scrollToNode(node, block = 'start') {
  node.scrollIntoView({ block, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
}
