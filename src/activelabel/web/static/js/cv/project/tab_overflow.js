// @ts-check
/* A tab bar that scrolls sideways fades on the side that has more tabs; a bar that fits shows no fade (#1686). */

/**
 * Which sides of a scroller have more content out of view.
 * @param {{scrollLeft: number, scrollWidth: number, clientWidth: number}} box The scroller's measures.
 * @returns {string} "start", "end", "start end" or "" when everything is in view.
 */
export function hiddenSides({ scrollLeft, scrollWidth, clientWidth }) {
  const sides = [];
  if (scrollLeft > 1) sides.push('start');
  if (scrollLeft + clientWidth < scrollWidth - 1) sides.push('end');
  return sides.join(' ');
}

/**
 * Keeps `data-more` of a tab bar in step with what is out of view, as it scrolls and is resized.
 * @param {HTMLElement} bar The tab bar.
 */
export function markOverflow(bar) {
  const update = () => {
    const sides = hiddenSides(bar);
    if (sides) bar.dataset.more = sides;
    else delete bar.dataset.more;
  };
  bar.addEventListener('scroll', update, { passive: true });
  if (typeof ResizeObserver === 'function') new ResizeObserver(update).observe(bar);
  update();
}
