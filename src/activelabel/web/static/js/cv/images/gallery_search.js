// @ts-check
/* The file name search of the gallery (#1396): one box at the top of the filters column and the same box in the bar
 * of the narrow layouts. Typing waits a moment before the gallery reloads; Enter does not wait and Escape clears. */
import { el, icon } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';

/** How long the search waits after the last key before it asks the server (ms). */
export const SEARCH_DELAY = 300;

/**
 * The name search: two boxes that show the same text (the CSS shows the one that fits the layout).
 * @param {{value: () => string, apply: (text: string) => void, delay?: number}} o The text in use, and what runs when
 *   the text to search for changes (the gallery reloads).
 * @returns {{panel: HTMLElement, bar: HTMLElement, sync: () => void}} The two boxes, and `sync` to show the text in use.
 */
export function nameSearch(o) {
  const delay = o.delay ?? SEARCH_DELAY;
  const inputs = [];
  let timer = 0;
  const flush = (text) => { clearTimeout(timer); if (text.trim() !== o.value()) o.apply(text.trim()); };
  const make = (id, cls) => {
    const input = el('input', { type: 'search', id, class: 'gf-search-input', autocomplete: 'off', spellcheck: 'false', placeholder: t('gal.search_placeholder'), 'aria-label': t('gal.search') });
    inputs.push(input);
    input.addEventListener('input', () => {
      inputs.forEach((other) => { if (other !== input) other.value = input.value; });
      clearTimeout(timer);
      timer = setTimeout(() => flush(input.value), delay);
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); flush(input.value); }
      if (e.key === 'Escape' && input.value) { e.preventDefault(); e.stopPropagation(); inputs.forEach((x) => { x.value = ''; }); flush(''); }
    });
    return el('div', { class: `gf-search ${cls}`, role: 'search' }, icon('search', 14), input);
  };
  const panel = make('gf-search-panel', 'gf-search-panel');
  const bar = make('gf-search-bar', 'gf-search-bar');
  const sync = () => { inputs.forEach((x) => { if (x.value.trim() !== o.value()) x.value = o.value(); }); };
  return { panel, bar, sync };
}
