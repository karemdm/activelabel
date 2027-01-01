// @ts-check
/**
 * The menu Order of the review of the pre-annotated images (#4075, as the review of Continuous Learning,
 * components/review/review-filter.js): the import order or "Uncertain first", the images with a suggestion the model
 * hesitates about first, then Don't know, then Likely (the server orders the whole queue, page by page). Uncertain
 * first is the order a review opens in, as in Continuous Learning; a choice kept per project and type wins over it, the "?" beside it explains each order in words, and the queue of the labels accepted
 * in a batch, which has no scores, hides it.
 * @module cv/annotator/review_order
 */
import { el, fill, icon } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { createPopover } from '../../shell/popover.js';
import { readItem, writeItem } from '../../shell/storage.js';

/** The orders of the menu, the import order first. */
export const REVIEW_ORDERS = ['default', 'uncertain'];
/** The order a review opens in until another is chosen for the project and type: Uncertain first, as in Continuous Learning. */
export const REVIEW_ORDER_START = 'uncertain';

/** The text of each order in the menu and in its explanation. @type {Record<string, string>} */
const TEXTS = { default: 'annotator.order_default', uncertain: 'review.order_uncertain' };
/** The explanation of each order. @type {Record<string, string>} */
const HELPS = { default: 'annotator.order_help_default', uncertain: 'review.order_help_uncertain' };
/** What a screen reader hears once the order changed. @type {Record<string, string>} */
const ANNOUNCED = { default: 'annotator.order_announce_default', uncertain: 'review.order_announce_uncertain' };

/**
 * Where the order chosen is kept: one per project and type, as Continuous Learning.
 * @param {number|string} projectId The project.
 * @param {string} task The type of the project.
 * @returns {string} The key in the storage of the browser.
 */
export const reviewOrderKey = (projectId, task) => `review.order.${projectId}.${task}`;

/**
 * The order kept for a project and type, else Uncertain first.
 * @param {number|string} projectId The project.
 * @param {string} task The type of the project.
 * @returns {string} `default` or `uncertain`.
 */
export function readReviewOrder(projectId, task) {
  const kept = readItem(reviewOrderKey(projectId, task));
  return kept && REVIEW_ORDERS.includes(kept) ? kept : REVIEW_ORDER_START;
}

/**
 * Builds the menu Order with its "?".
 * @param {{projectId: number, task: string, order: string, hidden?: boolean, onChange: (order: string) => Promise<boolean>|boolean|void}} o
 *   The project, its type, the order the queue was read in, whether it starts hidden, and what to do once another
 *   order is chosen (the page reads the queue again in that order; false when it could not: the menu goes back to the
 *   order shown and the choice is not kept).
 * @returns {{element: HTMLElement, show: (on: boolean) => void}} The menu, and how the page shows or hides it.
 */
export function createReviewOrder(o) {
  const select = /** @type {HTMLSelectElement} */ (el('select', { class: 'input small annot-order-select', id: 'review-order' }));
  const info = el('button', { type: 'button', class: 'icon-btn small annot-order-info', 'aria-controls': 'review-order-help', 'aria-label': t('annotator.order_info'), title: t('annotator.order_info') }, icon('help', 16));
  const help = el('div', { class: 'menu annot-order-help', id: 'review-order-help', hidden: true });
  const live = el('div', { class: 'sr-only', role: 'status', 'aria-live': 'polite' });
  const box = el('div', { class: 'menu-wrap annot-order-more' }, info, help);
  const element = el('div', { class: 'annot-order review-order', hidden: Boolean(o.hidden) }, el('label', { for: 'review-order' }, t('annotator.order_label')), select, box, live);
  const popover = createPopover({ wrapper: box, button: info, panel: help, onOpen: () => fill(help, ...REVIEW_ORDERS.map((order) => el('p', {}, t(HELPS[order])))) });
  select.append(...REVIEW_ORDERS.map((order) => el('option', { value: order, title: t(HELPS[order]) }, t(TEXTS[order]))));
  select.value = REVIEW_ORDERS.includes(o.order) ? o.order : REVIEW_ORDER_START;
  let shown = select.value;
  select.addEventListener('change', async () => {
    const order = REVIEW_ORDERS.includes(select.value) ? select.value : REVIEW_ORDER_START;
    if ((await o.onChange(order)) === false) { select.value = shown; return; }   // the queue was not read again: nothing changed
    shown = order;
    writeItem(reviewOrderKey(o.projectId, o.task), order);
    live.textContent = t(ANNOUNCED[order]);
  });
  return { element, show: (on) => { element.hidden = !on; if (!on) popover.close(false); } };
}
