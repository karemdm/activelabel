// @ts-check
/* The columns of the Images gallery (#1395): by default as many as fit (a thumbnail of about 112 px, which is around
 * 8 columns on a 1600 px screen); the slider picks 4 to 12 by hand, and that choice is kept in the browser until the
 * person goes back to the automatic one. */
import { el, icon } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';

/** The fewest and the most columns the slider offers. */
export const COLUMNS = { min: 4, max: 12 };

/** The narrowest thumbnail of the automatic layout, in pixels, and the gap between thumbnails (the grid's `--space-3`). */
export const AUTO_TILE = 112;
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
 * The columns the person chose.
 * @returns {number|null} The saved number (4 to 12), or null when the layout is automatic or nothing can be read.
 */
export function savedColumns() {
  try {
    const n = Number(localStorage.getItem(PREF_KEY));
    return Number.isInteger(n) && n >= COLUMNS.min && n <= COLUMNS.max ? n : null;
  } catch (err) {
    return null;   // no storage: always automatic
  }
}

function remember(n) {
  try {
    if (n == null) localStorage.removeItem(PREF_KEY); else localStorage.setItem(PREF_KEY, String(n));
  } catch (err) { /* not remembered */ }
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
    const shown = state.manual ?? autoColumns(grid.getBoundingClientRect().width);
    range.value = String(shown);
    range.setAttribute('aria-valuetext', String(shown));
    reset.hidden = state.manual == null;
    grid.classList.toggle('has-cols', state.manual != null);
    if (state.manual != null) grid.style.setProperty('--cols', String(state.manual)); else grid.style.removeProperty('--cols');
  };
  range.addEventListener('input', () => { state.manual = Number(range.value); remember(state.manual); refresh(); });
  reset.addEventListener('click', () => { state.manual = null; remember(null); refresh(); range.focus(); });
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => { if (state.manual == null) refresh(); }).observe(grid);
  window.addEventListener('resize', () => { if (state.manual == null) refresh(); });
  refresh();
  return { node, range, refresh };
}
