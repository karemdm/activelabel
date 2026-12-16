// @ts-check
/* The order of the list of clusters beside the similarity map and how much of each is annotated (#1404): "Order by"
 * size or lowest coverage (the clusters where labels are missing first), the bar and percentage on each row and the
 * "No annotation" badge of a cluster without a reviewed label. The order is kept for each project. */
import { api } from '../shell/api.js';
import { el } from '../shell/dom.js';
import { num, t, tn } from '../shell/i18n.js';
import { taskParam } from './map_task.js';

/** The ways to order the clusters; `size` is the one nobody chose for. */
export const ORDERS = ['size', 'coverage'];

const ORDER_KEY = 'al-map-order:';

/**
 * @typedef {{group: number, size: number, labelled: number, annotated: number}} ClusterStat
 *   A cluster of the map: its images, how many have a reviewed label and that over its images (0 to 1).
 */

/**
 * The way the project orders its clusters, as it was left.
 * @param {number} projectId The project.
 * @param {Storage} [storage] Where it is kept (default: localStorage).
 * @returns {string} The order (`size` when nothing usable is kept).
 */
export function readOrder(projectId, storage = undefined) {
  try {
    const saved = (storage || localStorage).getItem(ORDER_KEY + projectId) || '';
    return ORDERS.includes(saved) ? saved : 'size';
  } catch (err) {
    return 'size';
  }
}

/**
 * Keeps the way a project orders its clusters.
 * @param {number} projectId The project.
 * @param {string} order The order.
 * @param {Storage} [storage] Where it is kept (default: localStorage).
 */
export function rememberOrder(projectId, order, storage = undefined) {
  try { (storage || localStorage).setItem(ORDER_KEY + projectId, order); } catch (err) { /* not remembered */ }
}

/**
 * Reads how much of each cluster is annotated; the server works it out from the stored labels.
 * @param {number} projectId The project.
 * @param {number|null} task The task whose map is shown (null: every image).
 * @returns {Promise<Map<number, ClusterStat>>} The clusters by number (empty when they cannot be read).
 */
export async function loadStats(projectId, task) {
  try {
    const answer = await api('GET', `/projects/${projectId}/curation/similarity/clusters${taskParam(task, '?')}`);
    return new Map(((answer && answer.clusters) || []).map((/** @type {ClusterStat} */ c) => [c.group, c]));
  } catch (err) {
    return new Map();   // an older server: the list has no coverage
  }
}

/**
 * The rows of the list in the order picked. The images without a cluster stay last; a cluster without images too.
 * @template {{value: string, count: number, kind: string}} C
 * @param {C[]} choices The rows, with their kind (`cluster` or `none`) and size.
 * @param {Map<number, ClusterStat>} stats How much of each cluster is annotated.
 * @param {string} order `size` (the largest first) or `coverage` (the lowest first, then the largest).
 * @returns {C[]} The rows, ordered (a new list).
 */
export function rankChoices(choices, stats, order) {
  const number = (/** @type {C} */ c) => Number(c.value.split(':')[1]);
  const share = (/** @type {C} */ c) => stats.get(number(c))?.annotated ?? 0;
  const rank = (/** @type {C} */ c) => (c.kind === 'none' ? 2 : c.count === 0 ? 1 : 0);
  return choices.map((c, k) => ({ c, k })).sort((a, b) => {
    if (rank(a.c) !== rank(b.c)) return rank(a.c) - rank(b.c);
    if (order === 'coverage' && stats.size && share(a.c) !== share(b.c)) return share(a.c) - share(b.c);
    return b.c.count - a.c.count || a.k - b.k;
  }).map((x) => x.c);
}

/**
 * The "Order by" select of the list.
 * @param {{order: string, onOrder: (order: string) => void}} o The order in use and what runs when another is picked.
 * @returns {HTMLElement} The field.
 */
export function orderControl(o) {
  const select = el('select', { id: 'sim-order', class: 'sim-order-select', onchange: (e) => o.onOrder(e.currentTarget.value) },
    ...ORDERS.map((k) => el('option', { value: k, selected: k === o.order }, t(`sim.order.${k}`))));
  return el('label', { class: 'sim-order', for: 'sim-order' }, el('span', { class: 'sr-only' }, t('sim.order_by')), select);
}

/**
 * What a row shows of its coverage: the badge of a cluster without annotation, a bar and the percentage.
 * @param {ClusterStat|undefined} stat The cluster (none: nothing is shown).
 * @returns {(HTMLElement|null)[]} The badge and the meter.
 */
export function coverageCells(stat) {
  if (!stat || !stat.size) return [null, null];
  const text = `${num(Math.round(stat.annotated * 100))}%`;
  const label = tn('sim.cov_of', stat.size, { done: num(stat.labelled) });
  const badge = stat.labelled === 0 ? el('span', { class: 'badge sim-row-none' }, t('sim.cov_none')) : null;
  const meter = el('span', { class: 'sim-cov', title: label },
    el('span', { class: 'sim-cov-bar', 'aria-hidden': 'true' }, el('span', { class: 'sim-cov-fill', style: `width:${Math.round(stat.annotated * 100)}%` })),
    el('span', { class: 'sim-cov-pct' }, text), el('span', { class: 'sr-only' }, label));
  return [badge, meter];
}
