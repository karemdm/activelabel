// @ts-check
/* The scope of the similarity map (#1288): every image, one cluster of the map, the images the map left without a
 * cluster, or a group drawn on the map (#1290). One scope at a time; it filters the grid with `group=` (or `drawn=`)
 * and combines with the other filters. A scope is a string: `all`, `none`, `cluster:N` (N numbered from 0, as the
 * server numbers the clusters) or `group:ID` (the id of a drawn group). */
import { NO_GROUP, groupColour } from './map_canvas.js';
import { el, fill, icon } from '../../shell/dom.js';
import { num, t } from '../../shell/i18n.js';
import { onLanguage } from '../../shell/language.js';

/** Every image of the map. */
export const ALL = 'all';
/** The images the map left without a cluster. */
export const NONE = 'none';

/**
 * @typedef {{id: string, name: string, color_index: number, size: number, status: string, ids?: string[],
 *   polygon?: number[][]}} DrawnInfo
 *   A group on the map: its id, name, color (0 to 7), number of images, state (always `ok`) and, as the server
 *   lists it, the ids of its images and the corners of its outline on the map now.
 * @typedef {{method: string, groups?: number, min_size?: number}} Grouping
 *   How the clusters of the map were made: `auto`, `kmeans` (with `groups`) or `hdbscan` (with `min_size`).
 * @typedef {{total: number, clusters: {group: number, size: number}[], noise: number, drawn?: DrawnInfo[],
 *   grouping?: Grouping}} ScopeInfo
 *   The sizes on the map: every image, each cluster, the images without a cluster, the groups drawn on it and the
 *   grouping that made the clusters.
 */

/** The name of the images without a cluster on the map read last (see `scopeInfo`), for a caller without its sizes. */
let noiseKey = 'scope.none';

/**
 * The scope of one drawn group.
 * @param {string} id The id of the group.
 * @returns {string} The scope.
 */
export function drawnScope(id) {
  return `group:${id}`;
}

/**
 * The drawn group of a scope.
 * @param {string} scope The scope.
 * @returns {string|null} The id of the group, or null when the scope is not a drawn group.
 */
export function scopeDrawn(scope) {
  const found = /^group:(.+)$/.exec(scope || '');
  return found ? found[1] : null;
}

/**
 * The drawn group of a scope, as the map knows it.
 * @param {string} scope The scope.
 * @param {ScopeInfo|null|undefined} info The sizes on the map.
 * @returns {DrawnInfo|null} The group, or null.
 */
export function drawnOf(scope, info) {
  const id = scopeDrawn(scope);
  return (id && info && (info.drawn || []).find((g) => g.id === id)) || null;
}

/**
 * The filter of the grid for a scope.
 * @param {string} scope The scope.
 * @returns {{group: number|null, drawn: string|null}} `group=` for a cluster or the images without one, `drawn=` for
 *   a drawn group.
 */
export function scopeQuery(scope) {
  return { group: scopeGroup(scope), drawn: scopeDrawn(scope) };
}

/**
 * The scope of one cluster.
 * @param {number} n The cluster, numbered from 0.
 * @returns {string} The scope.
 */
export function clusterScope(n) {
  return `cluster:${n}`;
}

/**
 * The cluster of a scope.
 * @param {string} scope The scope.
 * @returns {number|null} The cluster, numbered from 0, or null when the scope is not a cluster.
 */
export function scopeCluster(scope) {
  const found = /^cluster:(\d+)$/.exec(scope || '');
  return found ? Number(found[1]) : null;
}

/**
 * The value of `group=` in the query of the grid.
 * @param {string} scope The scope.
 * @returns {number|null} The cluster, -1 for the images without a cluster, or null for every image.
 */
export function scopeGroup(scope) {
  return scope === NONE ? NO_GROUP : scopeCluster(scope);
}

/**
 * The grouping that made the clusters of a map: the one the server keeps with the map, else (an older map) a
 * finished regrouping, else the automatic one (#1739).
 * @param {{grouping?: Grouping, clustering?: {status?: string, method?: string, groups?: number, min_size?: number}}|null} state
 *   The state of the similarity map.
 * @returns {Grouping} The grouping.
 */
export function activeGrouping(state) {
  if (state && state.grouping && state.grouping.method) return state.grouping;
  const c = state && state.clustering;
  return c && c.status === 'done' && c.method ? { method: c.method, groups: c.groups, min_size: c.min_size } : { method: 'auto' };
}

/**
 * The name of the images a grouping leaves without a cluster: HDBSCAN finds images in no cluster, the others mark
 * the least dense ones as atypical (#1739).
 * @param {Grouping|undefined} grouping The grouping.
 * @returns {string} The key of the name.
 */
function noiseKeyOf(grouping) {
  return grouping && grouping.method === 'hdbscan' ? 'scope.no_cluster' : 'scope.none';
}

/**
 * The sizes on the map, from the state of the similarity map (each image is in one cluster or in none); a cluster
 * without images is left out.
 * @param {{points_count?: number, provisional?: boolean, groups?: {group: number, size: number}[], grouping?: Grouping,
 *   clustering?: Record<string, any>}|null} state The state, with or without its points (a provisional map has no
 *   clusters, so none of its images is "without one").
 * @returns {ScopeInfo} The sizes.
 */
export function scopeInfo(state) {
  const clusters = ((state && state.groups) || []).filter((c) => c.size > 0).map((c) => ({ group: c.group, size: c.size }));   // an emptied cluster leaves the lists (#1737)
  const total = (state && state.points_count) || 0;
  const noise = state && state.provisional ? 0 : Math.max(0, total - clusters.reduce((sum, c) => sum + c.size, 0));
  const grouping = activeGrouping(state);
  noiseKey = noiseKeyOf(grouping);   // the name callers without the sizes use
  return { total, clusters, noise, grouping };
}

/**
 * Whether a scope is still on the map (a new map may have fewer clusters, or no image without one).
 * @param {string} scope The scope.
 * @param {ScopeInfo} info The sizes on the map.
 * @returns {boolean} Whether it can stay.
 */
export function scopeExists(scope, info) {
  if (scope === ALL) return true;
  if (scope === NONE) return info.noise > 0;
  if (scopeDrawn(scope)) return drawnOf(scope, info) != null;
  const n = scopeCluster(scope);
  return n != null && info.clusters.some((c) => c.group === n);
}

/**
 * What a toast says of a scope the map does not have (#4577): a drawn group, or a cluster of a map just computed again
 * or of the map as it is (an address naming a cluster it never had).
 * @param {string} scope The scope.
 * @param {boolean} renewed Whether the map was computed again since it was last read.
 * @returns {string} The text.
 */
export function scopeGone(scope, renewed) {
  if (scopeDrawn(scope)) return t('scope.group_gone');
  return t(renewed ? 'scope.gone' : 'scope.cluster_gone');
}

/**
 * The name of a scope as the person reads it.
 * @param {string} scope The scope.
 * @param {ScopeInfo|null} [info] The sizes on the map (a drawn group is named there).
 * @returns {string} "Cluster 3", "Atypical" (or "No cluster" with HDBSCAN), "All" or the name of a drawn group.
 */
export function scopeName(scope, info = null) {
  if (scope === NONE) return t(info && info.grouping ? noiseKeyOf(info.grouping) : noiseKey);
  if (scopeDrawn(scope)) return drawnOf(scope, info)?.name ?? t('scope.group_unknown');
  const n = scopeCluster(scope);
  return n == null ? t('scope.all') : t('scope.cluster', { n: n + 1 });
}

/**
 * The images of a scope on the map.
 * @param {string} scope The scope.
 * @param {ScopeInfo} info The sizes on the map.
 * @returns {number} The number of images.
 */
export function scopeSize(scope, info) {
  if (scope === ALL) return info.total;
  if (scope === NONE) return info.noise;
  if (scopeDrawn(scope)) return drawnOf(scope, info)?.size ?? 0;
  const found = info.clusters.find((c) => c.group === scopeCluster(scope));
  return found ? found.size : 0;
}

/**
 * The scopes a person can pick, in the order of the list: every image, the clusters, the images without a cluster
 * (only when there are some), then the drawn groups.
 * @param {ScopeInfo} info The sizes on the map.
 * @returns {{value: string, label: string, count: number, kind: string}[]} The scopes, with their sizes.
 */
export function scopeChoices(info) {
  const choice = (value, kind) => ({ value, label: scopeName(value, info), count: scopeSize(value, info), kind });
  return [
    choice(ALL, 'all'),
    ...info.clusters.map((c) => choice(clusterScope(c.group), 'cluster')),
    ...(info.noise > 0 ? [choice(NONE, 'none')] : []),
    ...(info.drawn || []).map((g) => choice(drawnScope(g.id), 'drawn')),
  ];
}

/**
 * The swatch of a scope: the color of its cluster, a hollow dot for the images without a cluster, a square outlined
 * in its color for a drawn group (the shape tells the two apart, not only the color).
 * @param {string} scope The scope.
 * @param {ScopeInfo|null} [info] The sizes on the map (the color of a drawn group is there).
 * @returns {HTMLElement|null} The swatch, or null for every image.
 */
export function scopeSwatch(scope, info = null) {
  if (scope === ALL) return null;
  if (scope === NONE) return el('span', { class: 'sim-swatch is-hollow', 'aria-hidden': 'true' });
  if (scopeDrawn(scope)) return el('span', { class: 'sim-swatch is-square', style: `--c:${groupColour(drawnOf(scope, info)?.color_index ?? 0)}`, 'aria-hidden': 'true' });
  return el('span', { class: 'sim-swatch', style: `background:${groupColour(scopeCluster(scope) ?? 0)}`, 'aria-hidden': 'true' });
}

/**
 * The select of the scope: every image, the clusters (an option group) and the images without a cluster.
 * @param {{id: string, info: ScopeInfo, scope: string, onChange: (scope: string) => void}} o Its id, the sizes on the
 *   map, the scope in use and what runs when another is picked.
 * @returns {HTMLSelectElement} The select.
 */
export function scopeSelect(o) {
  const option = (c) => el('option', { value: c.value, selected: c.value === o.scope }, `${c.label} (${num(c.count)})`);
  const choices = scopeChoices(o.info);
  const clusters = choices.filter((c) => c.kind === 'cluster');
  const drawn = choices.filter((c) => c.kind === 'drawn');
  return /** @type {HTMLSelectElement} */ (el('select', { id: o.id, onchange: (e) => o.onChange(e.target.value) },
    ...choices.filter((c) => c.kind === 'all').map(option),
    clusters.length ? el('optgroup', { label: t('scope.clusters') }, ...clusters.map(option)) : null,
    ...choices.filter((c) => c.kind === 'none').map(option),
    drawn.length ? el('optgroup', { label: t('groups.title') }, ...drawn.map(option)) : null));
}

/**
 * The chip of the scope in use, with its × (also Delete or Backspace on the ×).
 * @param {string} scope The scope (not every image).
 * @param {() => void} onRemove What the × does.
 * @param {ScopeInfo|null} [info] The sizes on the map (a drawn group is named there).
 * @returns {HTMLElement} The chip.
 */
export function scopeChip(scope, onRemove, info = null) {
  const name = scopeDrawn(scope) ? t('scope.chip_group', { name: scopeName(scope, info) }) : scopeName(scope);
  const remove = (e) => { if (e.type === 'click' || e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); onRemove(); } };
  return el('span', { class: 'chip filter-chip', 'data-scope': scope }, scopeSwatch(scope, info), name,
    el('button', { type: 'button', class: 'chip-x', 'aria-label': t('gal.remove', { name }), title: t('gal.remove', { name }), onclick: remove, onkeydown: remove }, icon('close', 14)));
}

/**
 * What the scope line is given.
 * @typedef {{id: string, onChange: (scope: string) => void, bar?: boolean}} ScopeRowOptions
 */

/**
 * What the scope line keeps between drawings.
 * @typedef {object} ScopeRowState
 * @property {ScopeRowOptions} o What the line was given.
 * @property {ScopeInfo} info The sizes on the map.
 * @property {string} scope The scope in use.
 * @property {number|null} n The images the grid shows now.
 * @property {boolean} picker Whether the line shows its select (the Map tab has the one of its bar, #1741).
 * @property {HTMLElement} status The line that says how many images the grid shows.
 * @property {HTMLElement} node The scope line.
 */

/**
 * The scope line of the Curation step: the select, the chip of the scope in use and how many images the grid shows;
 * as the `bar` of the map, the select only. Hidden without a map.
 * @param {ScopeRowOptions} o The id of the select, what runs when the scope changes (the step keeps the scope and
 *   draws the line again) and whether it is the bar of the map. The actions on the scope are in the bar of the
 *   selection under the map (#2998).
 * @returns {{node: HTMLElement, draw: (info: ScopeInfo, scope: string) => void, shown: (n: number|null) => void,
 *   picker: (on: boolean) => void}} The line: `draw` with the sizes on the map and the scope in use, `shown` with the
 *   images the grid has now, `picker` shows or hides its select (without it, the line shows only a scope in use).
 */
export function scopeRow(o) {
  /** @type {ScopeRowState} */
  const state = {
    o, info: { total: 0, clusters: [], noise: 0 }, scope: ALL, n: null, picker: true,
    status: el('span', { class: 'scope-total', role: 'status' }),
    node: el('div', { class: o.bar ? 'sim-tools' : 'cur-scope', hidden: true }),
  };
  onLanguage(state.node, () => drawRow(state));   // the names of the scopes and the count joined to them are built from the language
  return {
    node: state.node,
    draw: (info, scope) => { state.info = info; state.scope = scope; drawRow(state); },
    shown: (n) => { state.n = n; drawTotal(state); },
    picker: (on) => { if (state.picker !== on) { state.picker = on; drawRow(state); } },
  };
}

/** @param {ScopeRowState} state */
function drawRow(state) {
  const had = document.activeElement && state.node.contains(document.activeElement);
  state.node.hidden = state.info.total === 0 || (!state.picker && state.scope === ALL);
  const select = state.picker ? scopeSelect({ id: state.o.id, info: state.info, scope: state.scope, onChange: state.o.onChange }) : null;
  fill(state.node,
    select ? el('label', { class: 'sim-scope', for: state.o.id }, t('scope.label'), select) : null,
    state.scope === ALL || state.o.bar ? null : scopeChip(state.scope, () => { state.o.onChange(ALL); focusSelect(state); }, state.info),
    state.o.bar ? null : state.status);
  drawTotal(state);
  if (had) focusSelect(state);
}

/** @param {ScopeRowState} state */
function drawTotal(state) {
  state.status.textContent = state.scope === ALL || state.n == null ? '' : t('scope.total', { n: num(state.n), total: num(state.info.total) });
}

/** @param {ScopeRowState} state */
function focusSelect(state) {
  const select = state.node.querySelector('select');
  if (select) select.focus();
}
