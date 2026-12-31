// @ts-check
/* The numbers of a chart by epoch as a table (#4103): "View as a table" under each chart of a run and of the
   comparison shows the epoch and the value of each series, for whoever does not read the chart. Ported from the CL
   (components/learning-curve.js tableToggle, nameToggle and flipTable; run-chart.js drawCurves). */
import { el } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';

/** The tables shown, by the key their chart gave: a run drawn again while it trains keeps them open. */
const shown = new Set();
let tables = 0;

/**
 * The rows of the table of a chart: one per epoch with a value, the value of each series at that epoch.
 *
 * @param {{name: string, points: number[][]}[]} series The series, each with `[epoch, value]` points.
 * @returns {{epoch: number, values: (number|null)[]}[]} The rows, in the order of the epochs.
 */
export function tableRows(series) {
  const finite = series.map((s) => new Map(s.points.filter(([, y]) => Number.isFinite(y)).map(([x, y]) => [x, y])));
  const epochs = [...new Set(finite.flatMap((m) => [...m.keys()]))].sort((a, b) => a - b);
  return epochs.map((epoch) => ({ epoch, values: finite.map((m) => (m.has(epoch) ? /** @type {number} */ (m.get(epoch)) : null)) }));
}

/**
 * The table of the numbers of a chart, in a frame that scrolls.
 *
 * @param {string} title The title of the chart, the caption of the table.
 * @param {{name: string, points: number[][]}[]} series The series.
 * @param {(v: number) => string} label Writes a value as the chart does.
 * @returns {HTMLElement} The frame with the table.
 */
export function seriesTable(title, series, label) {
  return el('div', { class: 'tr-table-wrap tr-chart-table' },
    el('table', { class: 'tr-table' },
      el('caption', { class: 'sr-only' }, title),
      el('thead', null, el('tr', null, el('th', { scope: 'col' }, t('tr.chart_epoch')), ...series.map((s) => el('th', { scope: 'col', class: 'num' }, s.name)))),
      el('tbody', null, ...tableRows(series).map((row) => el('tr', null,
        el('th', { scope: 'row' }, String(row.epoch)),
        ...row.values.map((v) => el('td', { class: 'num' }, v == null ? '—' : label(v))))))));
}

/**
 * Names the button by what it does now and the chart it belongs to.
 *
 * @param {HTMLButtonElement} toggle The button.
 * @param {boolean} open Whether the table is shown.
 * @param {string} title The title of the chart.
 */
function nameToggle(toggle, open, title) {
  const text = t(open ? 'tr.chart_hide_table' : 'tr.chart_table');
  toggle.textContent = text;
  toggle.setAttribute('aria-expanded', String(open));
  toggle.setAttribute('aria-label', `${text}: ${title}`);
}

/**
 * Shows or hides the table and says so on the button.
 *
 * @param {HTMLElement} table The frame of the table.
 * @param {HTMLButtonElement} toggle The button.
 * @param {string} title The title of the chart.
 * @param {string} key The key the open table is kept by; '' keeps nothing.
 */
function flipTable(table, toggle, title, key) {
  table.hidden = !table.hidden;
  if (key) { if (table.hidden) shown.delete(key); else shown.add(key); }
  nameToggle(toggle, !table.hidden, title);
}

/**
 * The button that shows and hides the table of a chart, "View as a table" / "Hide the table".
 *
 * @param {HTMLElement} table The frame of the table; it gets an id for `aria-controls` when it has none.
 * @param {string} title The title of the chart, at the end of the name of the button.
 * @param {string} [key] Keeps the table open when the chart is drawn again; '' for none.
 * @returns {HTMLButtonElement} The button.
 */
export function tableToggle(table, title, key = '') {
  tables += 1;
  table.id ||= `tr-chart-table-${tables}`;
  table.hidden = !(key && shown.has(key));
  const toggle = /** @type {HTMLButtonElement} */ (el('button', { type: 'button', class: 'btn small tr-chart-table-toggle', 'aria-controls': table.id }));
  nameToggle(toggle, !table.hidden, title);
  toggle.addEventListener('click', () => flipTable(table, toggle, title, key));
  return toggle;
}
