// @ts-check
/* Picking a cluster on the similarity map (#1289): the dot under the pointer (a grid index of the dots drawn, built
 * once per map), its cluster standing out with a tip, a click that picks it, and the keys that do the same. The scope
 * itself is kept by the step (see cluster_scope.js); the map only reports what is picked. */
import { ALL, NONE, clusterScope, scopeChoices, scopeGroup, scopeName, scopeSize } from './cluster_scope.js';
import { NO_GROUP, mapPoint, mapSample } from './map_canvas.js';
import { HOME } from './map_view.js';
import { el } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';

/** How far from a dot the pointer still picks it (CSS pixels). */
export const PICK_RADIUS = 12;
/** The side of a cell of the index, on the map (0..1). */
const CELL = 1 / 32;

/**
 * @typedef {{xy: number[][], group: number[], ids?: string[], cells: Map<string, number[]>}} PointIndex
 *   The dots drawn, their groups, their images (when the map names them) and, per cell of the grid, the dots in it.
 */

/**
 * The index of the dots a map draws (its sample above MAP_DRAWN): each dot in the cell of the grid it falls in.
 * @param {{xy?: number[][], group?: number[]}|null} points The points of the map.
 * @returns {PointIndex} The index.
 */
export function pointIndex(points) {
  const { xy, group, ids } = mapSample(points);
  const cells = new Map();
  xy.forEach(([x, y], i) => {
    const key = `${Math.floor(x / CELL)},${Math.floor(y / CELL)}`;
    if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push(i);
  });
  return ids ? { xy, group, ids, cells } : { xy, group, cells };
}

/**
 * The dot nearest to a point of the map, within a radius.
 * @param {PointIndex} index The index of the dots.
 * @param {number[]} point The point, `[x, y]` on the map.
 * @param {number} radius The radius, on the map.
 * @returns {number} The dot (its place in the index), or -1 when none is that close.
 */
export function nearestPoint(index, [x, y], radius) {
  const reach = Math.ceil(radius / CELL);
  const [cx, cy] = [Math.floor(x / CELL), Math.floor(y / CELL)];
  let best = -1;
  let bestDist = radius * radius;
  for (let i = cx - reach; i <= cx + reach; i += 1) {
    for (let j = cy - reach; j <= cy + reach; j += 1) {
      for (const k of index.cells.get(`${i},${j}`) || []) {
        const d = (index.xy[k][0] - x) ** 2 + (index.xy[k][1] - y) ** 2;
        if (d <= bestDist) { best = k; bestDist = d; }
      }
    }
  }
  return best;
}

/**
 * The scope a click on a group picks: the group, or every image again when it is the scope already or nothing is
 * under the click.
 * @param {number|null} group The group under the click (-1: without a group; null: no dot).
 * @param {string} current The scope in use.
 * @returns {string} The new scope.
 */
export function pickedScope(group, current) {
  if (group == null) return ALL;
  const target = group === NO_GROUP ? NONE : clusterScope(group);
  return target === current ? ALL : target;
}

/**
 * The group the arrow keys move to: the next (or previous) cluster, then the images without one, round again.
 * @param {import('./cluster_scope.js').ScopeInfo} info The sizes on the map.
 * @param {number|null} from The group standing out now (null: none).
 * @param {number} step 1 forward, -1 back.
 * @returns {number|null} The group, or null when the map has none.
 */
export function steppedGroup(info, from, step) {
  const groups = scopeChoices(info).filter((c) => c.value !== ALL).map((c) => scopeGroup(c.value));
  if (!groups.length) return null;
  const at = groups.indexOf(from);
  if (at < 0) return step > 0 ? groups[0] : groups[groups.length - 1];
  return groups[(at + step + groups.length) % groups.length];
}

/**
 * The tip of a group: its name and size, and how to pick it (a click, or Enter while the keys move over the map).
 * @param {number} group The group (-1: without a group).
 * @param {import('./cluster_scope.js').ScopeInfo} info The sizes on the map.
 * @param {boolean} [keys] The tip is for the keyboard: says Enter, not a click.
 * @returns {string} The tip.
 */
export function groupTip(group, info, keys = false) {
  const scope = group === NO_GROUP ? NONE : clusterScope(group);
  const n = scopeSize(scope, info);
  return tn(keys ? 'sim.tip_keys' : 'sim.tip', n, { name: scopeName(scope), n: num(n) });
}

/**
 * What the picking box is given.
 * @typedef {{canvas: HTMLCanvasElement, points: () => *, info: () => import('./cluster_scope.js').ScopeInfo,
 *   scope: () => string, onPick: (scope: string) => void, draw: (hover: number|null) => void,
 *   view?: () => import('./map_view.js').MapView, canPick?: () => boolean, clusters?: () => boolean,
 *   onPoint?: (id: string) => void}} MapPickerOptions (`view`: the zoom and the pan of the map, #2251; `canPick`: false
 *   when a click only ends a pan; `clusters`: false while the clusters are hidden, when a click picks the image of its
 *   dot with `onPoint` and no cluster stands out, #3988)
 */

/**
 * What the picking box keeps between events.
 * @typedef {object} MapPickState
 * @property {MapPickerOptions} o What the box was given.
 * @property {number|null} hover The group standing out.
 * @property {any} shown The points the index was built for.
 * @property {PointIndex|null} index The index of the dots.
 * @property {HTMLElement} tip The tip of the dot under the pointer.
 * @property {HTMLElement} live The line read aloud when the keys move.
 * @property {HTMLElement} keys The help for the keys (not shown).
 * @property {HTMLElement} node The box.
 */

/**
 * The box of the map that picks: the canvas, made focusable, with the tip of the dot under the pointer.
 * @param {MapPickerOptions} o The canvas of the
 *   map, the points it shows, the sizes on the map, the scope in use, what a pick does and what draws the map with
 *   a group standing out.
 * @returns {{node: HTMLElement, hover: () => number|null}} The box and the group standing out now.
 */
export function mapPicker(o) {
  const tip = el('div', { class: 'sim-tip', hidden: true });
  const live = el('p', { class: 'sr-only', 'aria-live': 'polite' });
  const keys = el('p', { class: 'sr-only', id: 'sim-map-keys' }, t('sim.map_keys'));
  /** @type {MapPickState} */
  const state = { o, hover: null, shown: null, index: null, tip, live, keys, node: el('div', { class: 'sim-map sim-mapbox is-pick' }, o.canvas, tip, keys, live) };
  o.canvas.setAttribute('tabindex', '0');
  o.canvas.setAttribute('aria-describedby', 'sim-map-keys');
  o.canvas.addEventListener('pointermove', (e) => { if (e.pointerType !== 'touch') pointAt(state, e); });
  o.canvas.addEventListener('pointerleave', () => { state.tip.hidden = true; setHover(state, null); });
  o.canvas.addEventListener('click', (e) => { if (!o.canPick || o.canPick()) clickAt(state, e); });
  o.canvas.addEventListener('keydown', (e) => onKey(state, e));
  o.canvas.addEventListener('blur', () => setHover(state, null));
  return { node: state.node, hover: () => state.hover };
}

/**
 * The index of the points shown, built again only when the map changes.
 * @param {MapPickState} state
 * @returns {PointIndex} The index of the dots now shown.
 */
function indexOf(state) {
  const points = state.o.points();
  if (points !== state.shown) { state.shown = points; state.index = pointIndex(points); }
  return /** @type {PointIndex} */ (state.index);
}

/**
 * The dot under a pointer event.
 * @param {MapPickState} state
 * @param {MouseEvent} e The pointer event over the canvas.
 * @returns {{index: PointIndex, k: number}|null} The index and the dot in it, or null when no dot is close enough.
 */
function dotAt(state, e) {
  const size = state.o.canvas.clientWidth;
  if (!size) return null;
  const index = indexOf(state);
  const view = state.o.view ? state.o.view() : HOME;
  const k = nearestPoint(index, mapPoint([e.offsetX, e.offsetY], size, view), PICK_RADIUS / (size * view.zoom));
  return k < 0 ? null : { index, k };
}

/**
 * The group of the dot under a pointer event (null: no dot close enough).
 * @param {MapPickState} state
 * @param {MouseEvent} e The pointer event over the canvas.
 * @returns {number|null} The group, or null when no dot is close enough.
 */
function groupAt(state, e) {
  const dot = dotAt(state, e);
  return dot ? dot.index.group[dot.k] ?? 0 : null;
}

/**
 * Whether the clusters are shown (they are unless the picker was told otherwise).
 * @param {MapPickState} state
 * @returns {boolean} True while the clusters are shown.
 */
function clustersOn(state) {
  return !state.o.clusters || state.o.clusters();
}

/**
 * The image of the dot under a pointer event (null: no dot close enough, or a map that does not name its images).
 * @param {MapPickState} state
 * @param {MouseEvent} e The pointer event over the canvas.
 * @returns {string|null} The id of the image.
 */
function imageAt(state, e) {
  const dot = dotAt(state, e);
  return dot && dot.index.ids ? dot.index.ids[dot.k] ?? null : null;
}

/**
 * A click on the map: it picks the cluster of the dot, or, while the clusters are hidden, the image of the dot
 * (as Continuous Learning's `clickAt`, #3988).
 * @param {MapPickState} state
 * @param {MouseEvent} e The click.
 */
function clickAt(state, e) {
  if (clustersOn(state)) { state.o.onPick(pickedScope(groupAt(state, e), state.o.scope())); return; }
  const id = imageAt(state, e);
  if (id != null && state.o.onPoint) state.o.onPoint(id);
}

/**
 * Shows the tip of the dot under the pointer and makes its group stand out.
 * @param {MapPickState} state
 * @param {MouseEvent} e The pointer event over the canvas.
 */
function pointAt(state, e) {
  if (!clustersOn(state)) { state.tip.hidden = true; setHover(state, null); return; }
  const group = groupAt(state, e);
  state.tip.hidden = group == null;
  if (group != null) {
    state.tip.textContent = groupTip(group, state.o.info());
    state.tip.style.left = `${e.offsetX}px`;
    state.tip.style.top = `${e.offsetY}px`;
  }
  setHover(state, group);
}

/**
 * Makes a group stand out (or none), and draws the map again when it changed.
 * @param {MapPickState} state
 * @param {number|null} group The group (-1: without a group), or null for none.
 */
function setHover(state, group) {
  state.o.canvas.style.cursor = group == null ? '' : 'pointer';
  if (group === state.hover) return;
  state.hover = group;
  state.o.draw(group);
}

/**
 * The keys of the map: the arrows move over the groups, Enter or space picks the one standing out, Escape picks every image.
 * @param {MapPickState} state
 * @param {KeyboardEvent} e The key event.
 */
function onKey(state, e) {
  const steps = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
  if (e.key in steps && !e.shiftKey && clustersOn(state)) {   // Shift + an arrow pans the zoomed map (map_zoom.js)
    const group = steppedGroup(state.o.info(), state.hover, steps[e.key]);
    setHover(state, group);
    state.live.textContent = group == null ? '' : groupTip(group, state.o.info(), true);
  } else if ((e.key === 'Enter' || e.key === ' ') && state.hover != null) {
    state.o.onPick(state.hover === NO_GROUP ? NONE : clusterScope(state.hover));
  } else if (e.key === 'Escape') {
    state.o.onPick(ALL);
  } else {
    return;
  }
  e.preventDefault();
}
