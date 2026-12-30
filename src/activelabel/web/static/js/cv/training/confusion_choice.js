// @ts-check
/* The Training detail, the confusion matrix of a run (#2304): the pairs of classes the model mixes up most, and, when
 * the matrix has more classes than fit, the choice of the classes drawn (the busiest ones first). */
import { confusionGrid } from './confusion_grid.js';
import { el, fill } from '../../shell/dom.js';
import { fullName } from '../../shell/explained.js';
import { num, t } from '../../shell/i18n.js';

/** The most classes the grid draws at once. */
export const GRID_LIMIT = 40;
/** The most pairs the "most confused" list names. */
export const PAIRS_LIMIT = 10;

/**
 * The pairs of classes the model mixes up most: the cells off the diagonal, the largest counts first.
 * @param {number[][]} matrix The counts: `matrix[i][j]` is how many of class i were taken for class j.
 * @param {string[]} names The name of each class, in the order of the matrix.
 * @param {number} [limit] The most pairs returned.
 * @returns {Array<{actual: string, predicted: string, count: number, share: number}>} The pairs; `share` is the part of
 *   the actual class taken for the predicted one (0 to 1).
 */
export function mostConfused(matrix, names, limit = PAIRS_LIMIT) {
  const pairs = [];
  matrix.forEach((row, i) => {
    const total = row.reduce((a, b) => a + b, 0);
    row.forEach((count, j) => {
      if (i !== j && count > 0) pairs.push({ actual: names[i], predicted: names[j], count, share: count / total });
    });
  });
  return pairs.sort((a, b) => b.count - a.count || b.share - a.share).slice(0, limit);
}

/**
 * The list of the pairs the model mixes up most, as "pug → siamese: 3 (25 % of pug)".
 * @param {number[][]} matrix The counts.
 * @param {string[]} names The name of each class.
 * @returns {HTMLElement|null} The list, or null when the model mixes up no class.
 */
export function confusedList(matrix, names) {
  const pairs = mostConfused(matrix, names);
  if (!pairs.length) return null;
  return el('div', { class: 'tr-confused', 'data-testid': 'tr-confused' },
    el('h5', null, t('tr.most_confused')),
    el('ol', { class: 'tr-confused-list' }, ...pairs.map((p) => el('li', null,
      el('span', { class: 'tr-confused-pair' }, `${p.actual} → ${p.predicted}`), ': ',
      t('tr.most_confused_item', { n: num(p.count), share: Math.round(p.share * 100), class: p.actual })))));
}

/**
 * The classes drawn first: those with the most images and predictions, at most `limit`, in the order of the matrix.
 * @param {number[][]} matrix The counts.
 * @param {number[]} keep The classes (indexes) with images or predictions.
 * @param {number} [limit] The most classes.
 * @returns {number[]} The classes drawn.
 */
export function busiestClasses(matrix, keep, limit = GRID_LIMIT) {
  const load = (i) => matrix[i].reduce((a, b) => a + b, 0) + matrix.reduce((a, row) => a + (row[i] || 0), 0);
  return [...keep].sort((a, b) => load(b) - load(a)).slice(0, limit).sort((a, b) => a - b);
}

/**
 * Draws the grid again with the classes ticked in the picker.
 * @param {HTMLElement} picker The picker (its checkboxes carry the index of each class).
 * @param {HTMLElement} box Where the grid and its count go.
 * @param {string[]} names The name of each class.
 * @param {number[][]} matrix The counts.
 * @returns {void}
 */
function drawChosen(picker, box, names, matrix) {
  const boxes = [...picker.querySelectorAll('input[type=checkbox]')].map((b) => /** @type {HTMLInputElement} */ (b));
  const chosen = boxes.filter((b) => b.checked).map((b) => Number(b.value));
  fill(box,
    el('p', { class: 'muted tr-note', role: 'status' }, t('tr.shown_of', { n: num(chosen.length), total: num(boxes.length) })),
    chosen.length ? confusionGrid(names, matrix, chosen) : el('p', { class: 'muted' }, t('tr.confusion_none_chosen')));
}

/**
 * The picker of the classes of the grid: a checkbox per class (the busiest ones ticked), and the grid it draws.
 * @param {string[]} names The name of each class.
 * @param {number[][]} matrix The counts.
 * @param {number[]} keep The classes (indexes) with images or predictions.
 * @returns {HTMLElement[]} The picker and the box of the grid.
 */
export function classPicker(names, matrix, keep) {
  const first = new Set(busiestClasses(matrix, keep));
  const box = el('div', { class: 'tr-confusion-box' });
  const picker = el('details', { class: 'tr-confusion-pick' },
    el('summary', null, t('tr.confusion_choose')),
    el('p', { class: 'muted tr-note' }, t('tr.confusion_choose_help', { limit: num(GRID_LIMIT) })),
    el('div', { class: 'tr-confusion-classes' }, ...keep.map((i) => fullName(el('label', { class: 'check' },
      el('input', { type: 'checkbox', value: String(i), checked: first.has(i) }), ' ', names[i]), names[i], null))));
  picker.addEventListener('change', () => drawChosen(picker, box, names, matrix));
  drawChosen(picker, box, names, matrix);
  return [picker, box];
}
