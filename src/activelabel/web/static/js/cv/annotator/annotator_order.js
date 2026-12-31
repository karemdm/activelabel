// @ts-check
/**
 * The menu Order of the annotate screen (#4075, as Continuous Learning components/review/review-order.js): under "Not
 * annotated" the import order or "Most useful first", the images of the newest round of the Rounds tab first, each
 * tile with a mark that says in words why it is useful (never a number). The choice is kept per project and type; the
 * "?" beside it explains each order and, while no round has images to annotate, says when the order is ready.
 * @module cv/annotator/annotator_order
 */
import { api } from '../../shell/api.js';
import { el, fill, icon } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { createPopover } from '../../shell/popover.js';
import { readItem, writeItem } from '../../shell/storage.js';

/** The orders of the menu, the usual one first. */
export const ORDERS = ['default', 'useful'];

/** The icon of each reason of the mark on a tile, as Continuous Learning. @type {Record<string, string>} */
export const REASON_ICONS = { unsure: 'warning', looks_new: 'help', variety: 'layers' };

/** The chip whose images the menu orders ("Not annotated"). */
const ORDERED_FILTER = 'todo';

/**
 * Where the order chosen is kept: one per project and type, as Continuous Learning.
 * @param {number|string} projectId The project.
 * @param {string} task The type of the project.
 * @returns {string} The key in the storage of the browser.
 */
export const orderKey = (projectId, task) => `annotator.order.${projectId}.${task}`;

/**
 * The order kept for a project and type.
 * @param {number|string} projectId The project.
 * @param {string} task The type of the project.
 * @returns {string} `default` or `useful`.
 */
export function readOrder(projectId, task) {
  const kept = readItem(orderKey(projectId, task));
  return kept && ORDERS.includes(kept) ? kept : 'default';
}

/**
 * The places of the queue in the order asked: the images ranked first, in their rank, then the others in import order.
 * @param {number[]} rows The places kept by the chip, in import order.
 * @param {{id: string}[]} items The queue.
 * @param {Map<string, number>} rank The rank of each image of the round (0 first).
 * @returns {number[]} The places, the same array when nothing is ranked.
 */
export function orderedRows(rows, items, rank) {
  if (!rank.size) return rows;
  const rankOf = (/** @type {number} */ at) => rank.get(items[at]?.id) ?? -1;
  const first = rows.filter((at) => rankOf(at) >= 0).sort((x, y) => rankOf(x) - rankOf(y));
  return first.length ? [...first, ...rows.filter((at) => rankOf(at) < 0)] : rows;
}

/**
 * The menu Order, its "?" and its explanation.
 * @typedef {{element: HTMLElement, select: HTMLSelectElement, info: HTMLElement, help: HTMLElement, live: HTMLElement,
 *   popover: {close: (refocus?: boolean) => void}, order: string, filter: string, ready: boolean|null,
 *   rank: Map<string, number>, reasons: Map<string, string>, cache: {from: number[]|null, rows: number[]},
 *   o: OrderOptions}} OrderMenu
 * @typedef {{projectId: number, task: string, onChange: (user: boolean) => void}} OrderOptions
 */

/**
 * Builds the menu Order; with "Most useful first" kept it reads the order at once.
 * @param {OrderOptions} o The project, its type and what to do once the order changes (`user`: chosen in the menu, not
 *   read at the opening).
 * @returns {{element: HTMLElement, apply: (rows: number[], items: {id: string}[], filter: string) => number[],
 *   reasonOf: (item: {id: string}) => string|null, show: (filter: string) => void}} The menu and what the queue asks it.
 */
export function createOrderMenu(o) {
  const select = /** @type {HTMLSelectElement} */ (el('select', { class: 'input small annot-order-select', id: 'annot-order' }));
  const info = el('button', { type: 'button', class: 'icon-btn small annot-order-info', 'aria-controls': 'annot-order-help', 'aria-label': t('annotator.order_info'), title: t('annotator.order_info') }, icon('help', 16));
  const help = el('div', { class: 'menu annot-order-help', id: 'annot-order-help', hidden: true });
  const live = el('div', { class: 'sr-only', role: 'status', 'aria-live': 'polite' });   // its own region, apart from the one of the chips
  const box = el('div', { class: 'menu-wrap annot-order-more' }, info, help);
  const element = el('div', { class: 'annot-order', hidden: true }, el('label', { for: 'annot-order' }, t('annotator.order_label')), select, box, live);
  /** @type {OrderMenu} */
  const menu = { element, select, info, help, live, popover: { close: () => {} }, order: readOrder(o.projectId, o.task), filter: '', ready: null, rank: new Map(), reasons: new Map(), cache: { from: null, rows: [] }, o };
  menu.popover = createPopover({ wrapper: box, button: info, panel: help, onOpen: () => drawHelp(menu) });
  select.append(...ORDERS.map((order) => el('option', { value: order, title: t(`annotator.order_help_${order}`) }, t(`annotator.order_${order}`))));
  select.value = menu.order;
  select.addEventListener('change', () => choose(menu, select.value));
  if (menu.order === 'useful') void readUseful(menu, false);
  return {
    element,
    apply: (rows, items, filter) => applyOrder(menu, rows, items, filter),
    reasonOf: (item) => (active(menu) ? menu.reasons.get(item.id) ?? null : null),
    show: (filter) => { menu.filter = filter; element.hidden = filter !== ORDERED_FILTER; if (element.hidden) menu.popover.close(false); },
  };
}

/**
 * Whether the order of the round is on: "Most useful first" chosen, under "Not annotated", with the round read.
 * @param {OrderMenu} menu The menu.
 * @returns {boolean} True when the tiles carry their reason.
 */
const active = (menu) => menu.order === 'useful' && menu.filter === ORDERED_FILTER && menu.rank.size > 0;

/**
 * The places of the chip in the order chosen (the last answer is kept while the chip's places stay the same array).
 * @param {OrderMenu} menu The menu.
 * @param {number[]} rows The places kept by the chip, in import order.
 * @param {{id: string}[]} items The queue.
 * @param {string} filter The chip pressed.
 * @returns {number[]} The places.
 */
function applyOrder(menu, rows, items, filter) {
  menu.filter = filter;
  if (!active(menu)) return rows;
  if (menu.cache.from !== rows) menu.cache = { from: rows, rows: orderedRows(rows, items, menu.rank) };
  return menu.cache.rows;
}

/**
 * An order chosen in the menu: kept, said to a screen reader, and the list redrawn (the round read again).
 * @param {OrderMenu} menu The menu.
 * @param {string} order The order chosen.
 * @returns {Promise<void>}
 */
async function choose(menu, order) {
  menu.order = ORDERS.includes(order) ? order : 'default';
  writeItem(orderKey(menu.o.projectId, menu.o.task), menu.order);
  menu.live.textContent = t(`annotator.order_announce_${menu.order}`);
  if (menu.order === 'useful') await readUseful(menu, true);
  else { markInfo(menu); menu.o.onChange(true); }
}

/**
 * Reads the order of the newest round (`GET /active-learning/useful`); without a round, or with all its images
 * annotated, the order is not ready and the list keeps the import order.
 * @param {OrderMenu} menu The menu.
 * @param {boolean} user Chosen in the menu now (not read at the opening).
 * @returns {Promise<void>}
 */
async function readUseful(menu, user) {
  try {
    const answer = await api('GET', `/projects/${menu.o.projectId}/active-learning/useful`);
    const items = /** @type {{id: string, reason: string}[]} */ (answer.items ?? []);
    menu.rank = new Map(items.map((x, k) => [x.id, k]));
    menu.reasons = new Map(items.map((x) => [x.id, x.reason]));
    menu.ready = items.length > 0;
  } catch {
    menu.rank = new Map();
    menu.reasons = new Map();
    menu.ready = false;
  }
  menu.cache = { from: null, rows: [] };
  markInfo(menu);
  menu.o.onChange(user);
}

/**
 * Marks the "?" while "Most useful first" is chosen and not ready: its explanation has a word on it.
 * @param {OrderMenu} menu The menu.
 */
function markInfo(menu) {
  menu.info.classList.toggle('is-marked', menu.order === 'useful' && menu.ready === false);
}

/**
 * Fills the explanation: one sentence per order, in words, and when the order is not ready, when it will be.
 * @param {OrderMenu} menu The menu.
 */
function drawHelp(menu) {
  const lines = ORDERS.map((order) => el('p', {}, t(`annotator.order_help_${order}`)));
  if (menu.order === 'useful' && menu.ready === false) lines.push(el('p', { class: 'annot-order-wait' }, t('annotator.order_not_ready')));
  fill(menu.help, ...lines);
}
