// @ts-check
/* A table sorted by one column (#866): a button in each sortable head and `aria-sort` on the sorted one, numbers
   on the right in tabular figures, a star on the best value of a column, and the secondary columns hidden on a
   phone. The rows are given; the caller keeps the sort and draws the table again when it changes. */
import { add, el, icon } from './dom.js';
import { LOCALE, t } from './i18n.js';

/**
 * @typedef {object} Column
 * @property {string} key Names the column in the sort.
 * @property {string|Node} label The head.
 * @property {(row: object) => (number|string|null|undefined)} [value] The value to sort by (empty values go last
 *   in both directions); a column without one does not sort.
 * @property {(row: object) => (Node|string|null)} [cell] What the cell shows (default: the value).
 * @property {boolean} [numeric] A number: on the right, in tabular figures, sorted from the largest first.
 * @property {boolean} [menu] The last column with the row's actions (a 44 px column, no head text).
 * @property {'max'|'min'} [best] Marks the largest (or smallest) value with a star, when two rows or more have one.
 * @property {boolean} [secondary] Hidden on a phone.
 */

/**
 * A moment as a table writes it: "13/12 14:05" (the year only when it is not the current one).
 * @param {string} iso The moment as the server writes it.
 * @param {Date} [now] The moment now.
 * @returns {{date: string, time: string, full: string}} The date, the time and the full text for the tooltip
 *   (all empty when the moment cannot be read).
 */
export function tableDate(iso, now = new Date()) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return { date: '', time: '', full: '' };
  const day = { day: '2-digit', month: '2-digit', ...(d.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) };
  return {
    date: d.toLocaleDateString(LOCALE, /** @type {Intl.DateTimeFormatOptions} */ (day)),
    time: d.toLocaleTimeString(LOCALE, { hour: '2-digit', minute: '2-digit', hour12: false }),
    full: d.toLocaleString(LOCALE, { dateStyle: 'full', timeStyle: 'short' }),
  };
}

/**
 * The cell of a date: "13/12 14:05" with the full date as the tooltip.
 * @param {string|null|undefined} iso The moment as the server writes it.
 * @returns {Node|string} The cell's content, a dash when there is no readable moment.
 */
export function dateCell(iso) {
  const { date, time, full } = tableDate(iso || '');
  return date ? el('span', { class: 'dt-date', title: full }, `${date} ${time}`) : '—';
}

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
      const c = typeof a.v === 'number' && typeof b.v === 'number'
        ? a.v - b.v
        : String(a.v).localeCompare(String(b.v), undefined, { numeric: true, sensitivity: 'base' });
      return c ? sign * c : a.i - b.i;
    })
    .map((x) => x.row);
}

/**
 * The best value of a column (largest or smallest), or null when fewer than two rows have a number.
 *
 * @param {object[]} rows The rows.
 * @param {Column} column A column with `best` and `value`.
 * @returns {number|null} The value to mark.
 */
export function bestOf(rows, column) {
  const values = /** @type {number[]} */ (rows.map((row) => column.value(row)).filter((v) => typeof v === 'number' && !Number.isNaN(v)));
  if (values.length < 2) return null;
  return column.best === 'min' ? Math.min(...values) : Math.max(...values);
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
 * @param {string} [o.caption] Says what the table holds (for screen readers).
 * @param {string} [o.className] More classes for the table.
 * @param {boolean} [o.presorted] The rows come sorted (by the server, a page at a time): `sort` only marks the head.
 * @returns {HTMLElement} The scrolling box with the table.
 */
export function dataTable({ columns, rows, sort = null, onSort = null, rowKey = null, rowClass = null, rowDetail = null, caption = '', className = '', presorted = false }) {
  const sorted = sort && !presorted ? sortRows(rows, columns.find((c) => c.key === sort.key) || null, sort.dir) : rows;
  const bests = new Map(columns.filter((c) => c.best && c.value).map((c) => [c.key, bestOf(rows, c)]));
  const kind = (c) => [c.numeric ? 'num' : '', c.secondary ? 'dt-secondary' : '', c.menu ? 'dt-menu' : ''].filter(Boolean).join(' ') || null;
  const head = el('tr', null, ...columns.map((c) => {
    const on = !!sort && sort.key === c.key;
    const th = el('th', { scope: 'col', class: kind(c), 'data-col': c.key, 'aria-sort': on ? sort.dir : null });
    if (!c.value || !onSort) return add(th, c.label);
    return add(th, el('button', { type: 'button', class: 'dt-sort', 'data-sort': c.key, 'data-dir': on ? sort.dir : null, onclick: () => onSort(nextSort(sort, c)) },
      c.label, on ? icon('chevron', 14) : null));
  }));
  const bodyRow = (row) => el('tr', { class: rowClass ? rowClass(row) || null : null, 'data-key': rowKey ? rowKey(row) : null },
    ...columns.map((c) => {
      const value = c.value ? c.value(row) : null;
      const shown = c.cell ? c.cell(row) : empty(value) ? '—' : String(value);
      const best = bests.get(c.key);
      const star = best != null && value === best ? el('span', { class: 'dt-best', title: t('dt.best'), 'aria-label': t('dt.best') }, '★') : null;
      return el('td', { class: kind(c), 'data-col': c.key }, shown, star);
    }));
  const body = sorted.flatMap((row) => {
    const detail = rowDetail ? rowDetail(row) : null;
    return detail ? [bodyRow(row), el('tr', { class: 'dt-detail', 'data-detail': rowKey ? rowKey(row) : null }, el('td', { colspan: String(columns.length) }, detail))] : [bodyRow(row)];
  });
  return el('div', { class: 'tr-table-wrap dt-wrap' },
    el('table', { class: `tr-table dt${className ? ` ${className}` : ''}` },
      caption ? el('caption', { class: 'sr-only' }, caption) : null,
      el('thead', null, head),
      el('tbody', null, ...body)));
}
