// @ts-check
/* The page buttons of a list read a page at a time (#1701): previous, the first, the last and the pages around the
 * current one, and next; with "1–50 of 198" before them. */
import { el } from './dom.js';
import { num, t } from './i18n.js';

/**
 * The pages a pager shows: the first, the last and the ones around the current one, with null where pages are left out.
 * @param {number} page The current page (0-based).
 * @param {number} pages How many pages there are.
 * @returns {(number|null)[]} The pages in order; null stands for a gap ("…").
 */
export function shownPages(page, pages) {
  const keep = [...new Set([0, pages - 1, page - 1, page, page + 1])].filter((p) => p >= 0 && p < pages).sort((a, b) => a - b);
  const out = [];
  keep.forEach((p, i) => {
    if (i > 0 && p - keep[i - 1] === 2) out.push(p - 1);   // a gap of one page shows that page, not "…"
    else if (i > 0 && p - keep[i - 1] > 2) out.push(null);
    out.push(p);
  });
  return out;
}

/**
 * The pager.
 * @param {object} o
 * @param {number} o.page The current page (0-based).
 * @param {number} o.size Items per page.
 * @param {number} o.total Items in all.
 * @param {(page: number) => void} o.onGo Called with the page asked for.
 * @param {string} [o.id] The id of the pager.
 * @param {number[]} [o.sizes] The page sizes to choose from (#3688); with `onSize` the pager ends with the "per page"
 *   select, once the list is longer than the smallest size.
 * @param {(size: number) => void} [o.onSize] Called with the size chosen.
 * @returns {HTMLElement|null} The pager; null while everything fits in one page and there is no "per page" select to
 *   show (a single page has nothing to turn, as in Continuous Learning, #3772).
 */
export function pager({ page, size, total, onGo, id = undefined, sizes = undefined, onSize = undefined }) {
  const pages = Math.max(1, Math.ceil(total / size));
  const sized = Boolean(sizes && onSize && total > sizes[0]);
  if (pages === 1 && !sized) return null;
  const from = total ? page * size + 1 : 0;
  const to = Math.min(total, (page + 1) * size);
  const button = (label, p, aria = null, disabled = false) => el('button', {
    type: 'button', class: `btn small${p === page && !aria ? ' current' : ''}`, disabled,
    'aria-current': p === page && !aria ? 'page' : null, 'aria-label': aria, onclick: () => onGo(p),
  }, label);
  return el('nav', { class: 'pager', id: id || null, 'aria-label': t('grid.pages') },
    el('span', { class: 'pager-range muted', 'aria-live': 'polite' }, t('grid.range', { from: num(from), to: num(to), total: num(total) })),
    pages > 1
      ? el('span', { class: 'pager-pages' },
        button('‹', page - 1, t('grid.prev'), page === 0),
        ...shownPages(page, pages).map((p) => (p == null ? el('span', { class: 'muted' }, '…') : button(num(p + 1), p))),
        button('›', page + 1, t('grid.next'), page >= pages - 1))
      : null,
    sized && sizes && onSize ? sizeSelect(sizes, size, onSize) : null);
}

/**
 * The "per page" select of a pager.
 * @param {number[]} sizes The sizes to choose from.
 * @param {number} size The size now.
 * @param {(size: number) => void} onSize Called with the size chosen.
 * @returns {HTMLElement} The label with the select.
 */
function sizeSelect(sizes, size, onSize) {
  return el('label', { class: 'pager-size' }, t('grid.per_page'),
    el('select', { 'aria-label': t('grid.per_page'), onchange: (e) => onSize(Number(e.target.value)) },
      ...sizes.map((n) => el('option', { value: String(n), selected: n === size }, num(n)))));
}
