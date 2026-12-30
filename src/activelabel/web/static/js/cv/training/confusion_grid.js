// @ts-check
/* The grid of a confusion matrix (actual class in the rows, predicted class in the columns, each cell shaded by its
 * share of the row), as the Training detail and the evaluation of a model draw it. */
import { el } from '../../shell/dom.js';
import { num, t } from '../../shell/i18n.js';

/**
 * The table of a confusion matrix.
 * @param {string[]} names The name of each class, in the order of the matrix.
 * @param {number[][]} matrix The counts: `matrix[i][j]` is how many of class i were taken for class j.
 * @param {number[]} shown The classes (indexes) to draw as rows and columns, in order; the shares of a row still count
 *   every cell of the row.
 * @returns {HTMLElement} The scrollable table.
 */
export function confusionGrid(names, matrix, shown) {
  const rowSum = matrix.map((row) => row.reduce((a, b) => a + b, 0));
  const cell = (i, j) => {
    const v = (matrix[i] || [])[j] || 0;
    const share = rowSum[i] ? v / rowSum[i] : 0;
    return el('td', { class: `tr-cell${i === j ? ' diag' : ''}${v === 0 ? ' zero' : ''}`, style: v ? `--share:${Math.round(share * 55)}%` : null, title: `${names[i]} → ${names[j]}: ${v}` }, v ? num(v) : '·');
  };
  return el('div', { class: 'tr-table-wrap' }, el('table', { class: 'tr-table tr-confusion', 'aria-label': t('tr.confusion') },   // the heading above shows it once: no caption
    el('thead', null, el('tr', null, el('th', { scope: 'col', class: 'corner' }, t('tr.actual_vs_pred')), ...shown.map((j) => el('th', { scope: 'col', class: 'tr-conf-head', title: names[j] }, el('span', { class: 'tr-conf-name' }, names[j]))))),
    el('tbody', null, ...shown.map((i) => el('tr', null, el('th', { scope: 'row', title: names[i] }, names[i]), ...shown.map((j) => cell(i, j)))))));
}
