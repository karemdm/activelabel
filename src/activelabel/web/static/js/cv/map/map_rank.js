// @ts-check
/* The order of the list of clusters beside the similarity map, how much of each is annotated (#1404) and how mixed its
 * classes are (#1412): "Order by" size, lowest coverage (the clusters where labels are missing first) or most mixed
 * (the ones whose labels disagree most), the dominant class and its share on each row (#1740), and the bar and
 * percentage of coverage with the "No annotation" badge only while the clusters differ in it (the same value on every
 * row says nothing). The order is kept for each project. */
import { api } from '../../shell/api.js';
import { el, icon } from '../../shell/dom.js';
import { fullName } from '../../shell/explained.js';
import { num, t, tn } from '../../shell/i18n.js';
import { readItem, writeItem } from '../../shell/storage.js';
import { taskParam } from './map_task.js';

/** The ways to order the clusters; `size` is the one nobody chose for. */
export const ORDERS = ['size', 'coverage', 'mixed'];
/** From this many bits of entropy a cluster counts as mixed (0.5: about 89% of one class and 11% of another). */
export const MIXED_FROM = 0.5;

const ORDER_KEY = 'al-map-order:';

/**
 * @typedef {{group: number, size: number, labelled: number, annotated: number, bits: number|null,
 *   top?: {name: string, share: number}|null}} ClusterStat A cluster of the map: its images, how many have a reviewed
 *   label, that over its images (0 to 1), the entropy of its classes in bits (null without a class) and its dominant
 *   class with its share of the classes counted (null without a class, #1740).
 */

/**
 * The way the project orders its clusters, as it was left.
 * @param {number} projectId The project.
 * @param {Storage} [storage] Where it is kept (default: localStorage).
 * @returns {string} The order (`size` when nothing usable is kept).
 */
export function readOrder(projectId, storage = undefined) {
  const saved = readItem(ORDER_KEY + projectId, '', storage);
  return ORDERS.includes(saved) ? saved : 'size';
}

/**
 * Keeps the way a project orders its clusters.
 * @param {number} projectId The project.
 * @param {string} order The order.
 * @param {Storage} [storage] Where it is kept (default: localStorage).
 */
export function rememberOrder(projectId, order, storage = undefined) {
  writeItem(ORDER_KEY + projectId, order, storage);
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
 * Whether the rows show their coverage: only while the clusters differ in it (#1740).
 * @param {Map<number, ClusterStat>} stats How much of each cluster is annotated.
 * @returns {boolean} Whether two clusters with images have a different share annotated.
 */
export function coverageVaries(stats) {
  const shares = new Set([...stats.values()].filter((c) => c.size).map((c) => Math.round(c.annotated * 100)));
  return shares.size > 1;
}

/**
 * What a row shows of its classes: the dominant one and, only when the cluster is mixed, its share (#1740),
 * as "carnation 92%". A pure cluster shows the name alone: its 100% would sit next to the coverage percentage
 * and read as a second, unlabelled one (#3153); the title keeps the share.
 * @param {ClusterStat|undefined} stat The cluster (none, or a cluster without a class: nothing is shown).
 * @returns {HTMLElement|null} The cell.
 */
export function topCell(stat) {
  const top = stat && stat.top;
  if (!top) return null;
  const percent = Math.round(top.share * 100);
  const share = `${num(percent)}%`;
  const mixed = stat.bits != null && stat.bits >= MIXED_FROM;
  return el('span', { class: `sim-row-top${mixed ? ' is-mixed' : ''}`, title: t('sim.top_of', { name: top.name, share }) },
    fullName(el('span', { class: 'sim-row-top-name' }, top.name), top.name, null), el('span', { class: 'sim-row-top-pct' }, percent < 100 ? share : ''));
}

/**
 * What a row shows of its coverage: the badge of a cluster without annotation, or a bar and the percentage
 * (both would say the same, and the row would no longer fit a narrow column).
 * @param {ClusterStat|undefined} stat The cluster (none: nothing is shown).
 * @returns {(HTMLElement|null)[]} The badge and the meter, one of them null.
 */
export function coverageCells(stat) {
  if (!stat || !stat.size) return [null, null];
  const text = `${num(Math.round(stat.annotated * 100))}%`;
  const label = tn('sim.cov_of', stat.size, { done: num(stat.labelled) });
  if (stat.labelled === 0) return [el('span', { class: 'badge sim-row-none', title: label }, t('sim.cov_none')), null];
  const meter = el('span', { class: 'sim-cov', title: label },
    el('span', { class: 'sim-cov-bar', 'aria-hidden': 'true' }, el('span', { class: 'sim-cov-fill', style: `width:${Math.round(stat.annotated * 100)}%` })),
    el('span', { class: 'sim-cov-pct' }, text), el('span', { class: 'sr-only' }, label));
  return [null, meter];
}

/**
 * The line over the rows that names their columns, so two percentages side by side are not read as one (#3768):
 * the dominant class (with its share), the images annotated and the images of the cluster. A column nothing is
 * shown in has no name.
 * @param {Map<number, ClusterStat>} stats How much of each cluster is annotated, and its classes.
 * @param {boolean} coverage Whether the rows show their coverage (see coverageVaries).
 * @returns {HTMLElement} The head, hidden from the screen readers (each row says all of this in its own label).
 */
export function columnHead(stats, coverage) {
  const withClass = [...stats.values()].some((c) => c.top);
  const cell = (text, place) => el('span', { class: `sim-rows-head-${place}` }, text);
  return el('li', { class: 'sim-rows-head', 'aria-hidden': 'true' },
    cell(withClass ? t('sim.col_top') : '', 'top'), cell(coverage ? t('sim.col_annotated') : '', 'cov'), cell(t('sim.col_images'), 'count'));
}

/**
 * The note of a mixed cluster with the way to check its labels.
 * @param {number|null|undefined} bits The entropy of its classes (the summary of the server).
 * @param {(() => void)|null} onCheck What "Check labels" does for the scope (none: no button).
 * @returns {HTMLElement|null} The note, or null for a cluster that is not mixed.
 */
export function mixNote(bits, onCheck) {
  if (bits == null || bits < MIXED_FROM) return null;
  return el('p', { class: 'sim-mix-note' }, icon('mix', 14), el('span', null, t('sim.mixed')),
    onCheck ? el('button', { type: 'button', class: 'btn small', onclick: onCheck }, t('scopeact.check')) : null);
}
