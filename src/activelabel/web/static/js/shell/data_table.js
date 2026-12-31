// @ts-check
/* A table sorted by one column (#866): a button in each sortable head and `aria-sort` on the sorted one, numbers
   on the right in tabular figures, a star on the cell of the row the caller names best, and the secondary columns hidden on a
   phone. The rows are given; the caller keeps the sort and draws the table again when it changes. */
import { add, el, icon } from './dom.js';
import { explained } from './explained.js';
import { fmtDateTime, fmtMomentFull, t } from './i18n.js';

/**
 * @typedef {object} Column
 * @property {string} key Names the column in the sort.
 * @property {string|Node} label The head.
 * @property {(row: object) => (number|string|null|undefined)} [value] The value to sort by (empty values go last
 *   in both directions); a column without one does not sort.
 * @property {(row: object) => (Node|string|null)} [cell] What the cell shows (default: the value).
 * @property {boolean} [numeric] A number: on the right, in tabular figures, sorted from the largest first.
 * @property {boolean} [menu] The last column with the row's actions (a 44 px column, no head text).
 * @property {(row: object) => boolean} [last] A row whose value does not rank (measured on too few images): after the
 *   others in both directions, before the empty ones.
 * @property {(row: object) => boolean} [starred] Marks the cell of the row the caller names best with a star.
 * @property {boolean} [secondary] Hidden on a phone.
 */

/**
 * @typedef {object} SubRow A row under another that keeps the columns of the table.
 * @property {string} key Written on the row (`data-sub`).
 * @property {string} [className] More classes for the row.
 * @property {Record<string, Node|string|null>} [cells] What each column shows, by the key of the column (the others stay empty).
 * @property {Node} [full] One box over all the columns, instead of `cells`.
 */

/**
 * The cell of a date: the date and time as `fmtDateTime` writes them everywhere, with the full moment as the tooltip.
 * @param {string|null|undefined} iso The moment as the server writes it.
 * @returns {Node|string} The cell's content, a dash when there is no readable moment.
 */
export function dateCell(iso) {
  const text = fmtDateTime(iso || '');
  return text ? explained(el('span', { class: 'dt-date' }, text), fmtMomentFull(iso || ''), false) : '—';
}

/**
 * Whether a cell value counts as empty (null, an empty text or NaN), which sorts last.
 * @param {any} v The value.
 * @returns {boolean} True when it is empty.
 */
const empty = (v) => v == null || v === '' || (typeof v === 'number' && Number.isNaN(v));

/**
 * The rows sorted by a column; equal and empty values keep their order, and empty values go last.
 *
 * @param {object[]} rows The rows.
 * @param {Column|null} column The column to sort by.
 * @param {'ascending'|'descending'} dir The direction.
 * @returns {object[]} A sorted copy.
 */
export function sortRows(rows, column, dir) {
  if (!column || !column.value) return [...rows];
  const sign = dir === 'descending' ? -1 : 1;
  return rows
    .map((row, i) => ({ row, i, v: column.value(row) }))
    .sort((a, b) => {
      const ae = empty(a.v);
      const be = empty(b.v);
      if (ae || be) return ae === be ? a.i - b.i : ae ? 1 : -1;
      const al = !!(column.last && column.last(a.row));   // a value that does not rank goes after the others (#4102)
      const bl = !!(column.last && column.last(b.row));
      if (al !== bl) return al ? 1 : -1;
      const c = typeof a.v === 'number' && typeof b.v === 'number'
        ? a.v - b.v
        : String(a.v).localeCompare(String(b.v), undefined, { numeric: true, sensitivity: 'base' });
      return c ? sign * c : a.i - b.i;
    })
    .map((x) => x.row);
}

/**
 * The direction a click on a head gives: the other one on the sorted column, else largest first for numbers.
 * @param {{key: string, dir: 'ascending'|'descending'}|null} sort The current sort.
 * @param {Column} column The head that was clicked.
 * @returns {{key: string, dir: 'ascending'|'descending'}} The new sort.
 */
export function nextSort(sort, column) {
  if (sort && sort.key === column.key) return { key: column.key, dir: sort.dir === 'ascending' ? 'descending' : 'ascending' };
  return { key: column.key, dir: column.numeric ? 'descending' : 'ascending' };
}

/** The head button just used to sort: the table is drawn again (maybe after a server answer), and its new button of the same column gets the keyboard back. */
let sortFocus = null;

/**
 * Gives the focus to the new sort button of the column that was just sorted, when the redraw left it on the page body.
 * @param {HTMLElement} button The new button.
 * @param {string} key Its column.
 * @param {string} className The class of its table (it tells two tables apart).
 */
function keepSortFocus(button, key, className) {
  const wanted = sortFocus;
  if (!wanted || wanted.key !== key || wanted.className !== className || Date.now() - wanted.at > 5000) return;
  /* a step may draw its table more than once for one click: each new button tries, the one on the page wins */
  setTimeout(() => {
    if (!button.isConnected || sortFocus !== wanted || (document.activeElement && document.activeElement !== document.body)) return;
    sortFocus = null;
    button.focus();
  }, 0);
}

/**
 * Draws the table.
 *
 * @param {object} o
 * @param {Column[]} o.columns The columns.
 * @param {object[]} o.rows The rows, in their own order.
 * @param {{key: string, dir: 'ascending'|'descending'}|null} [o.sort] The sorted column.
 * @param {(sort: {key: string, dir: 'ascending'|'descending'}) => void} [o.onSort] Called with the new sort when a head is clicked.
 * @param {(row: object) => string} [o.rowKey] A key written on each row (`data-key`).
 * @param {(row: object) => string} [o.rowClass] A class for a row.
 * @param {(row: object) => (Node|null)} [o.rowDetail] A box under a row, over all the columns (a row unfolded to show
 *   its parts); null for a row without one.
 * @param {(row: object) => (SubRow[]|null)} [o.subRows] Rows under a row that reuse the columns of the table (the jobs of a
 *   task, so their numbers sit under the same heads); null for a row without any.
 * @param {string} [o.caption] Says what the table holds (for screen readers).
 * @param {string} [o.className] More classes for the table.
 * @param {boolean} [o.presorted] The rows come sorted (by the server, a page at a time): `sort` only marks the head.
 * @returns {HTMLElement} The scrolling box with the table.
 */
export function dataTable({ columns, rows, sort = null, onSort = null, rowKey = null, rowClass = null, rowDetail = null, subRows = null, caption = '', className = '', presorted = false }) {
  const sorted = sort && !presorted ? sortRows(rows, columns.find((c) => c.key === sort.key) || null, sort.dir) : rows;
  const kind = (c) => [c.numeric ? 'num' : '', c.secondary ? 'dt-secondary' : '', c.menu ? 'dt-menu' : ''].filter(Boolean).join(' ') || null;
  const head = el('tr', null, ...columns.map((c) => {
    const on = !!sort && sort.key === c.key;
    const th = el('th', { scope: 'col', class: kind(c), 'data-col': c.key, 'aria-sort': on ? sort.dir : null });
    if (!c.value || !onSort) return add(th, c.label);
    const button = el('button', { type: 'button', class: 'dt-sort', 'data-sort': c.key, 'data-dir': on ? sort.dir : null,
      onclick: () => { sortFocus = { key: c.key, className, at: Date.now() }; onSort(nextSort(sort, c)); } },
    c.label, on ? icon('chevron', 14) : null);
    keepSortFocus(button, c.key, className);
    return add(th, button);
  }));
  const bodyRow = (row) => el('tr', { class: rowClass ? rowClass(row) || null : null, 'data-key': rowKey ? rowKey(row) : null },
    ...columns.map((c) => {
      const value = c.value ? c.value(row) : null;
      const shown = c.cell ? c.cell(row) : empty(value) ? '—' : String(value);
      const star = c.starred && c.starred(row) ? el('span', { class: 'dt-best', title: t('dt.best'), 'aria-label': t('dt.best') }, '★') : null;
      return el('td', { class: kind(c), 'data-col': c.key }, shown, star);
    }));
  const subRow = (sub) => el('tr', { class: `dt-sub${sub.className ? ` ${sub.className}` : ''}`, 'data-sub': sub.key },
    ...(sub.full ? [el('td', { colspan: String(columns.length) }, sub.full)]
      : columns.map((c) => el('td', { class: kind(c), 'data-col': c.key }, (sub.cells || {})[c.key] ?? null))));
  const body = sorted.flatMap((row) => {
    const detail = rowDetail ? rowDetail(row) : null;
    const subs = subRows ? subRows(row) || [] : [];
    return [bodyRow(row),
      ...(detail ? [el('tr', { class: 'dt-detail', 'data-detail': rowKey ? rowKey(row) : null }, el('td', { colspan: String(columns.length) }, detail))] : []),
      ...subs.map(subRow)];
  });
  return el('div', { class: 'tr-table-wrap dt-wrap' },
    el('table', { class: `tr-table dt${className ? ` ${className}` : ''}` },
      caption ? el('caption', { class: 'sr-only' }, caption) : null,
      el('thead', null, head),
      el('tbody', null, ...body)));
}
