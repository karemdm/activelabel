// @ts-check
/* The Classes filter of the gallery, ready for hundreds of classes (#1679): sorted by the number of images (the most
 * used first), a search box over the names, the classes without images folded under one line, and the list shown in
 * pages with a "Show more" button. A class that is checked is always shown. */
import { el, fill } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';

/** How many classes show before "Show more", and how many each click adds. */
export const PAGE = 50;

/** From this many classes on, the search box shows. */
export const SEARCH_FROM = 8;

/**
 * The state of the list that outlives a redraw of the panel.
 * @returns {{query: string, shown: number, zeroOpen: boolean}} Nothing typed, the first page, the empty classes folded.
 */
export function freshClassUi() {
  return { query: '', shown: PAGE, zeroOpen: false };
}

/**
 * Sorts and splits the classes of the project.
 * @param {string[]} classes The classes in the order of the project.
 * @param {(name: string) => number|null} count The images of a class; null while the grid has not said.
 * @param {(name: string) => boolean} checked Whether the class is in use as a filter.
 * @param {string} query Part of a name (any case); empty for all.
 * @returns {{used: string[], empty: string[]}} The classes to list (most images first, the project's order breaks ties)
 *   and those without images (folded, unless checked or found by the search).
 */
export function splitClasses(classes, count, checked, query) {
  const needle = query.trim().toLowerCase();
  const order = new Map(classes.map((c, i) => [c, i]));
  const found = classes.filter((c) => !needle || c.toLowerCase().includes(needle));
  const byCount = (a, b) => ((count(b) ?? 0) - (count(a) ?? 0)) || ((order.get(a) ?? 0) - (order.get(b) ?? 0));
  const isEmpty = (c) => count(c) === 0 && !checked(c) && !needle;
  return { used: found.filter((c) => !isEmpty(c)).sort(byCount), empty: found.filter(isEmpty) };
}

/**
 * The body of the Classes group.
 * @param {{classes: string[], count: (name: string) => number|null, checked: (name: string) => boolean,
 *   row: (name: string, index: number) => HTMLElement, ui: ReturnType<typeof freshClassUi>}} o The classes, their counts,
 *   which are checked, the row of one class (given its place in the project's list) and the state of the list.
 * @returns {HTMLElement} The search box and the list.
 */
export function classFacet(o) {
  const list = el('div', { class: 'gf-classes' });
  const paint = () => {
    const { used, empty } = splitClasses(o.classes, o.count, o.checked, o.ui.query);
    const rows = used.slice(0, o.ui.shown).map((c) => o.row(c, o.classes.indexOf(c)));
    const more = used.length - rows.length;
    const folded = empty.length
      ? el('details', { class: 'gf-empty', open: o.ui.zeroOpen, ontoggle: (e) => { o.ui.zeroOpen = e.target.open; } },
        el('summary', null, tn('gal.classes_empty', empty.length, { n: num(empty.length) })),
        ...empty.map((c) => o.row(c, o.classes.indexOf(c))))
      : null;
    fill(list,
      ...rows,
      more > 0 ? el('button', { type: 'button', class: 'btn small gf-more', onclick: () => { o.ui.shown += PAGE; paint(); } }, tn('gal.classes_more', more, { n: num(more) })) : null,
      folded,
      !rows.length && !empty.length ? el('p', { class: 'muted gf-none' }, t('gal.classes_none', { name: o.ui.query })) : null);
  };
  const search = o.classes.length >= SEARCH_FROM
    ? el('input', {
      type: 'search', class: 'gf-search-input gf-class-search', id: 'gf-class-search', autocomplete: 'off', spellcheck: 'false',
      placeholder: t('gal.classes_search'), 'aria-label': t('gal.classes_search'), value: o.ui.query,
      oninput: (e) => { o.ui.query = e.target.value; o.ui.shown = PAGE; paint(); },
    })
    : null;
  paint();
  return el('div', { class: 'gf-class-facet' }, search, list);
}
