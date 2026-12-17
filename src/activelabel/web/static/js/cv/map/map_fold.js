// @ts-check
/* The lists beside the similarity map on a narrow screen (#1363): the clusters and the drawn groups fold into a
 * <details> after the summary, closed at first. On a wide screen the lists are always open and the heading is hidden
 * (curation.css), so the stage shows the map, the lists and the summary side by side. */
import { SMALL_QUERY } from '../../shell/breakpoints.js';
import { el } from '../../shell/dom.js';

/** The widths where the stage is one column (as the media query of curation.css). */
export const NARROW = SMALL_QUERY;

let watching = false;

/** Whether the screen is narrow (false where the browser cannot tell). */
function isNarrow() {
  return typeof window.matchMedia === 'function' && window.matchMedia(NARROW).matches;
}

/** Opens every fold when the screen turns wide and closes them when it turns narrow (watched once for the page). */
function watch() {
  if (watching || typeof window.matchMedia !== 'function') return;
  watching = true;
  window.matchMedia(NARROW).addEventListener('change', (e) => {
    for (const fold of document.querySelectorAll('details.sim-fold')) /** @type {HTMLDetailsElement} */ (fold).open = !e.matches;
  });
}

/**
 * The lists of the map inside a fold.
 * @param {{list: HTMLElement, title: string, open: boolean, onToggle: (open: boolean) => void}} o The lists, the
 *   heading of the fold, whether the person left it open and what runs when the person opens or closes it.
 * @returns {HTMLDetailsElement} The fold: open on a wide screen, and on a narrow one only when `open`.
 */
export function foldList(o) {
  watch();
  const fold = /** @type {HTMLDetailsElement} */ (el('details', { class: 'sim-fold' }, el('summary', null, o.title), o.list));
  fold.open = !isNarrow() || o.open;
  fold.addEventListener('toggle', () => { if (isNarrow()) o.onToggle(fold.open); });
  return fold;
}
