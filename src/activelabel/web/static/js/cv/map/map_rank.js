// @ts-check
/* The order of the list of clusters beside the similarity map, how much of each is annotated (#1404) and how mixed its
 * classes are (#1412): "Order by" size, lowest coverage (the clusters where labels are missing first) or most mixed
 * (the ones whose labels disagree most), the bar and percentage on each row, the "No annotation" badge of a cluster
 * without a reviewed label and the mix icon of a cluster with mixed classes. The order is kept for each project. */
import { api } from '../../shell/api.js';
import { el, icon } from '../../shell/dom.js';
import { nf1, num, t, tn } from '../../shell/i18n.js';
import { taskParam } from './map_task.js';

/** The ways to order the clusters; `size` is the one nobody chose for. */
export const ORDERS = ['size', 'coverage', 'mixed'];
/** From this many bits of entropy a cluster counts as mixed (0.5: about 80% of one class and 20% of another). */
export const MIXED_FROM = 0.5;

const ORDER_KEY = 'al-map-order:';

/**
 * @typedef {{group: number, size: number, labelled: number, annotated: number, bits: number|null}} ClusterStat
 *   A cluster of the map: its images, how many have a reviewed label, that over its images (0 to 1) and the entropy of
 *   its classes in bits (null without a class).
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
 * The orders a list can offer: "Most mixed" only when some cluster has classes to mix.
 * @param {Map<number, ClusterStat>} stats How much of each cluster is annotated and mixed.
 * @returns {string[]} The orders.
 */
export function ordersOf(stats) {
  const mixed = [...stats.values()].some((c) => c.bits != null);
  return ORDERS.filter((k) => k !== 'mixed' || mixed);
}

/**
 * The rows of the list in the order picked. The images without a cluster stay last; a cluster without images too.
 * @template {{value: string, count: number, kind: string}} C
 * @param {C[]} choices The rows, with their kind (`cluster` or `none`) and size.
 * @param {Map<number, ClusterStat>} stats How much of each cluster is annotated.
 * @param {string} order `size` (the largest first), `coverage` (the lowest first) or `mixed` (the highest entropy first,
 *   the clusters without a class last); a tie goes to the largest.
 * @returns {C[]} The rows, ordered (a new list).
 */
export function rankChoices(choices, stats, order) {
  const number = (/** @type {C} */ c) => Number(c.value.split(':')[1]);
  const share = (/** @type {C} */ c) => stats.get(number(c))?.annotated ?? 0;
  const mixture = (/** @type {C} */ c) => stats.get(number(c))?.bits ?? -1;
  const rank = (/** @type {C} */ c) => (c.kind === 'none' ? 2 : c.count === 0 ? 1 : 0);
  return choices.map((c, k) => ({ c, k })).sort((a, b) => {
    if (rank(a.c) !== rank(b.c)) return rank(a.c) - rank(b.c);
    if (order === 'coverage' && stats.size && share(a.c) !== share(b.c)) return share(a.c) - share(b.c);
    if (order === 'mixed' && mixture(a.c) !== mixture(b.c)) return mixture(b.c) - mixture(a.c);
    return b.c.count - a.c.count || a.k - b.k;
  }).map((x) => x.c);
}

/**
 * The "Order by" select of the list.
 * @param {{order: string, orders: string[], onOrder: (order: string) => void}} o The order in use, the ones to offer and
 *   what runs when another is picked.
 * @returns {HTMLElement} The field.
 */
export function orderControl(o) {
  const select = el('select', { id: 'sim-order', class: 'sim-order-select', onchange: (e) => o.onOrder(e.currentTarget.value) },
    ...o.orders.map((k) => el('option', { value: k, selected: k === o.order }, t(`sim.order.${k}`))));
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

/**
 * The entropy of the classes in words, "1 bit" in the singular.
 * @param {number} bits The entropy.
 * @returns {string} The text.
 */
function mixText(bits) {
  const shown = nf1.format(bits);
  return tn('sim.mix_bits', Number(shown.replace(',', '.')), { bits: shown });
}

/**
 * The icon of a cluster whose classes are mixed, with the entropy in its tooltip.
 * @param {ClusterStat|undefined} stat The cluster (none: nothing is shown).
 * @returns {HTMLElement|null} The icon, or null for a cluster that is not mixed.
 */
export function mixCell(stat) {
  if (!stat || stat.bits == null || stat.bits < MIXED_FROM) return null;
  const text = mixText(stat.bits);
  return el('span', { class: 'sim-mix', title: text }, icon('mix', 14), el('span', { class: 'sr-only' }, text));
}

/**
 * The note of a mixed cluster with the way to check its labels.
 * @param {number|null|undefined} bits The entropy of its classes (the summary of the server).
 * @param {(() => void)|null} onCheck What "Check labels" does for the scope (none: no button).
 * @returns {HTMLElement|null} The note, or null for a cluster that is not mixed.
 */
export function mixNote(bits, onCheck) {
  if (bits == null || bits < MIXED_FROM) return null;
  return el('p', { class: 'sim-mix-note' }, icon('mix', 14), el('span', null, mixText(bits)),
    onCheck ? el('button', { type: 'button', class: 'btn small', onclick: onCheck }, t('scopeact.check')) : null);
}
