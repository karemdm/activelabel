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
 * @property {number|null} [unchecked] The annotated images whose labels nobody checked yet (Check labels, #4077);
 *   null or left out when the server did not say.
 */

/**
 * Where the links of the panel "Labels" lead (#4094).
 * @typedef {object} LabelWays
 * @property {(status: string[]) => void} showStatus Shows the images of these status values in the gallery (`yes`, `no`, `progress`).
 * @property {() => void} review Opens the review of the pre-annotations.
 * @property {() => void} [check] Opens the annotator on the labels to check (#4077).
 */

/**
 * One row of the panel: the name, the number and the link to the same images, as the card "Labels" of Continuous
 * Learning (components/labels-card.js); no link when the number is 0 (it would open an empty list).
 * @param {string} kind The row (`person`, `review`, `todo`, `check`).
 * @param {string} name What the number counts.
 * @param {number} count The number.
 * @param {{text: string, label: string, onClick: () => void}|null} link The link to these images.
 * @returns {HTMLElement} The row.
 */
function labelsRow(kind, name, count, link) {
  return el('div', { class: 'labels-row', 'data-kind': kind }, el('dt', null, name), el('dd', { class: 'labels-count' }, el('span', null, num(count))),
    el('dd', { class: 'labels-link' }, link && count > 0
      ? el('button', { type: 'button', class: 'link-btn', 'data-act': `labels-${kind}`, 'aria-label': link.label, onclick: link.onClick }, link.text) : null));
}

/**
 * The panel "Labels" (#3318): what a person labeled, what a model suggests and waits for review (never added
 * together), the images still to label and the annotated ones not checked yet (#4077), each with a link to them (#4094).
 * @param {LabelCounts} counts The numbers.
 * @param {LabelWays|null} [ways] Where the links lead; null leaves them out.
 * @returns {HTMLElement} The panel.
 */
export function labelsPanel(counts, ways = null) {
  const todo = counts.total == null ? null : Math.max(0, counts.total - counts.person - counts.review);
  const link = (key, onClick) => (ways ? { text: t(`ann.sum_link_${key}`), label: t(`ann.sum_link_${key}_named`), onClick } : null);
  return el('section', { class: 'sum-labels', id: 'ann-sum-labels', 'aria-labelledby': 'ann-sum-labels-title' },
    el('h4', { id: 'ann-sum-labels-title' }, t('ann.sum_labels')),
    el('dl', { class: 'labels-list' },
      labelsRow('person', t('ann.sum_by_person'), counts.person, link('person', () => ways?.showStatus(['yes']))),
      labelsRow('review', t('ann.sum_to_review'), counts.review, link('review', () => ways?.review())),
      todo == null ? null : labelsRow('todo', t('ann.sum_to_label'), todo, link('todo', () => ways?.showStatus(['no', 'progress']))),
      counts.unchecked == null ? null : labelsRow('check', t('ann.sum_not_checked'), counts.unchecked, link('check', () => ways?.check?.()))));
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
