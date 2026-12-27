// @ts-check
/* The columns of the Images gallery (#1395): by default as many as fit (a thumbnail of about 112 px, which is around
 * 8 columns on a 1600 px screen); the slider picks 4 to 12 by hand, and that choice is kept in the browser until the
 * person goes back to the automatic one. The slider never goes past what fits: a card narrower than the automatic
 * thumbnail cannot show its name, colors and summary (#1682), so the most is the automatic count of the width. */
import { el, icon } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { readItem, removeItem, writeItem } from '../../shell/storage.js';

/** The fewest and the most columns the slider offers. */
export const COLUMNS = { min: 4, max: 12 };

/** The narrowest thumbnail of the automatic layout, in pixels, and the gap between thumbnails (the grid's `--space-3`). */
const AUTO_TILE = 112;
const GAP = 12;
const PREF_KEY = 'al-gallery-cols';

/**
 * How many columns the automatic layout gives a grid of this width.
 * @param {number} width The width of the grid in pixels.
 * @returns {number} The number of thumbnails that fit, kept between the slider's ends.
 */
export function autoColumns(width) {
  const fit = Math.floor((width + GAP) / (AUTO_TILE + GAP));
  return Math.min(COLUMNS.max, Math.max(COLUMNS.min, fit));
}

/**
 * The most columns the slider offers for a grid of this width: as many as the automatic layout fits, so a card is
 * never narrower than a thumbnail of the automatic layout.
 * @param {number} width The width of the grid in pixels.
 * @returns {number} The most columns (from 4 to 12).
 */
export function maxColumns(width) {
  return autoColumns(width);
}

/**
 * The columns the person chose.
 * @returns {number|null} The saved number (4 to 12), or null when the layout is automatic or nothing can be read.
 */
export function savedColumns() {
  const n = Number(readItem(PREF_KEY));   // no storage: always automatic
  return Number.isInteger(n) && n >= COLUMNS.min && n <= COLUMNS.max ? n : null;
}

/**
 * Keeps the number of columns chosen in this browser, or forgets it for the automatic one.
 * @param {number|null} n The columns, or null for automatic.
 */
function remember(n) {
  if (n == null) removeItem(PREF_KEY); else writeItem(PREF_KEY, String(n));
}

/**
 * The "Columns" control: a slider from 4 to 12 and a button that goes back to the automatic layout.
 * @param {HTMLElement} grid The element around the thumbnail grid: it gets the class `has-cols` and the property
 *   `--cols` while the person's choice is in use, and its width gives the automatic count.
 * @returns {{node: HTMLElement, range: HTMLInputElement, refresh: () => void}} `node`: the control; `range`: the slider;
 *   `refresh`: shows the columns in use now (call it when the grid's width changed; it also runs on a resize).
 */
export function columnsControl(grid) {
  const state = { manual: savedColumns() };
  const range = /** @type {HTMLInputElement} */ (el('input', { type: 'range', id: 'gallery-cols', min: String(COLUMNS.min), max: String(COLUMNS.max), step: '1', 'aria-label': t('gal.columns') }));
  const reset = el('button', { type: 'button', class: 'gf-auto', id: 'gallery-cols-auto', title: t('gal.columns_auto_help'), hidden: true }, t('gal.columns_auto'));
  const node = el('span', { class: 'gf-size' }, icon('grid', 16), el('span', { class: 'gf-size-label' }, t('gal.columns')), range, reset);
  const refresh = () => {
    const most = maxColumns(grid.getBoundingClientRect().width);
    const choice = most > COLUMNS.min;   // a grid that fits no more than the fewest has nothing to choose: the layout stays automatic
    const manual = choice ? state.manual : null;
    const shown = manual == null ? most : Math.min(manual, most);   // a wide choice made on a larger screen is kept, but not used here
    range.max = String(most);
    range.value = String(shown);
    range.setAttribute('aria-valuetext', String(shown));
    node.hidden = !choice;
    reset.hidden = manual == null;
    grid.classList.toggle('has-cols', manual != null);
    if (manual != null) grid.style.setProperty('--cols', String(shown)); else grid.style.removeProperty('--cols');
  };
  range.addEventListener('input', () => { state.manual = Number(range.value); remember(state.manual); refresh(); });
  reset.addEventListener('click', () => { state.manual = null; remember(null); refresh(); range.focus(); });
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(refresh).observe(grid);
  const onResize = () => {
    if (grid.isConnected) refresh(); else window.removeEventListener('resize', onResize);   // the gallery was left: nothing to redraw
  };
  window.addEventListener('resize', onResize);
  refresh();
  return { node, range, refresh };
}
