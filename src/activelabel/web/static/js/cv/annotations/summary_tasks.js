// @ts-check
/* The Summary of the Annotate step (#3318), as the Overview of the Continuous Learning: the panel "Labels" that says
 * where the labels come from (a person, a model to review) and what is left to label. The table of the tasks and jobs
 * is the block of annotate_tab.js (#4094). */
import { el } from '../../shell/dom.js';
import { num, t } from '../../shell/i18n.js';

/** The tasks the summary reads to count the images of the project's tasks (the panel "Labels"). */
export const SUMMARY_TASKS = 50;

/**
 * The numbers of the panel "Labels".
 * @typedef {object} LabelCounts
 * @property {number} person The images a person annotated (with objects or reviewed as empty).
 * @property {number} review The images with a pre-annotation of a model that waits for review.
 * @property {number|null} total The images of the project's tasks, or null when not every task was read.
 */

/**
 * One row of the panel: the name and the number (the review opens from the summary's one button, #3958).
 * @param {string} kind The row (`person`, `review`, `todo`).
 * @param {string} name What the number counts.
 * @param {number} count The number.
 * @returns {HTMLElement} The row.
 */
function labelsRow(kind, name, count) {
  return el('div', { class: 'labels-row', 'data-kind': kind }, el('dt', null, name), el('dd', null, el('span', null, num(count))));
}

/**
 * The panel "Labels" (#3318): what a person labeled, what a model suggests and waits for review (never added
 * together), and the images still to label.
 * @param {LabelCounts} counts The numbers.
 * @returns {HTMLElement} The panel.
 */
export function labelsPanel(counts) {
  const todo = counts.total == null ? null : Math.max(0, counts.total - counts.person - counts.review);
  return el('section', { class: 'sum-labels', id: 'ann-sum-labels', 'aria-labelledby': 'ann-sum-labels-title' },
    el('h4', { id: 'ann-sum-labels-title' }, t('ann.sum_labels')),
    el('dl', { class: 'labels-list' },
      labelsRow('person', t('ann.sum_by_person'), counts.person),
      labelsRow('review', t('ann.sum_to_review'), counts.review),
      todo == null ? null : labelsRow('todo', t('ann.sum_to_label'), todo)));
}

/**
 * The images of the tasks: the active ones of every task (the summary reads the first page only).
 * @param {{tasks: object[], total: number}} page The tasks the server answered.
 * @returns {number|null} The images, or null when the project has more tasks than the page.
 */
export function taskImages(page) {
  const tasks = page.tasks || [];
  if (page.total > tasks.length) return null;
  return tasks.reduce((sum, x) => sum + (x.active || 0), 0);
}
