// @ts-check
/* Picking a cluster on the similarity map (#1289): the dot under the pointer (a grid index of the dots drawn, built
 * once per map), its cluster standing out with a tip, a click that picks it, and the keys that do the same. The scope
 * itself is kept by the step (see cluster_scope.js); the map only reports what is picked. */
import { ALL, NONE, clusterScope, scopeChoices, scopeGroup, scopeName, scopeSize } from './cluster_scope.js';
import { NO_GROUP, mapPoint, mapSample } from './map_canvas.js';
import { el } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';

/** How far from a dot the pointer still picks it (CSS pixels). */
export const PICK_RADIUS = 12;
/** The side of a cell of the index, on the map (0..1). */
const CELL = 1 / 32;

/**
 * @typedef {{xy: number[][], group: number[], cells: Map<string, number[]>}} PointIndex
 *   The dots drawn, their groups and, per cell of the grid, the dots in it.
 */

/**
 * The index of the dots a map draws (its sample above MAP_DRAWN): each dot in the cell of the grid it falls in.
 * @param {{xy?: number[][], group?: number[]}|null} points The points of the map.
 * @returns {PointIndex} The index.
 */
export function pointIndex(points) {
  const { xy, group } = mapSample(points);
  const cells = new Map();
  xy.forEach(([x, y], i) => {
    const key = `${Math.floor(x / CELL)},${Math.floor(y / CELL)}`;
    if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push(i);
  });
  return { xy, group, cells };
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
 * The box of the map that picks: the canvas, made focusable, with the tip of the dot under the pointer.
 * @param {{canvas: HTMLCanvasElement, points: () => *, info: () => import('./cluster_scope.js').ScopeInfo,
 *   scope: () => string, onPick: (scope: string) => void, draw: (hover: number|null) => void}} o The canvas of the
 *   map, the points it shows, the sizes on the map, the scope in use, what a pick does and what draws the map with
 *   a group standing out.
 * @returns {{node: HTMLElement, hover: () => number|null}} The box and the group standing out now.
 */
export function mapPicker(o) {
  const fm = { o, hover: /** @type {number|null} */ (null), shown: null, index: /** @type {PointIndex|null} */ (null) };
  fm.tip = el('div', { class: 'sim-tip', hidden: true });
  fm.live = el('p', { class: 'sr-only', 'aria-live': 'polite' });
  fm.keys = el('p', { class: 'sr-only', id: 'sim-map-keys' }, t('sim.map_keys'));
  fm.node = el('div', { class: 'sim-map sim-mapbox is-pick' }, o.canvas, fm.tip, fm.keys, fm.live);
  o.canvas.setAttribute('tabindex', '0');
  o.canvas.setAttribute('aria-describedby', 'sim-map-keys');
  o.canvas.addEventListener('pointermove', (e) => { if (e.pointerType !== 'touch') pointAt(fm, e); });
  o.canvas.addEventListener('pointerleave', () => { fm.tip.hidden = true; setHover(fm, null); });
  o.canvas.addEventListener('click', (e) => o.onPick(pickedScope(groupAt(fm, e), o.scope())));
  o.canvas.addEventListener('keydown', (e) => onKey(fm, e));
  o.canvas.addEventListener('blur', () => setHover(fm, null));
  return { node: fm.node, hover: () => fm.hover };
}

/** The index of the points shown, built again only when the map changes. */
function indexOf(fm) {
  const points = fm.o.points();
  if (points !== fm.shown) { fm.shown = points; fm.index = pointIndex(points); }
  return /** @type {PointIndex} */ (fm.index);
}

/** The group of the dot under a pointer event (null: no dot close enough). */
function groupAt(fm, e) {
  const size = fm.o.canvas.clientWidth;
  if (!size) return null;
  const index = indexOf(fm);
  const k = nearestPoint(index, mapPoint([e.offsetX, e.offsetY], size), PICK_RADIUS / size);
  return k < 0 ? null : index.group[k] ?? 0;
}

function pointAt(fm, e) {
  const group = groupAt(fm, e);
  fm.tip.hidden = group == null;
  if (group != null) {
    fm.tip.textContent = groupTip(group, fm.o.info());
    fm.tip.style.left = `${e.offsetX}px`;
    fm.tip.style.top = `${e.offsetY}px`;
  }
  setHover(fm, group);
}

function setHover(fm, group) {
  fm.o.canvas.style.cursor = group == null ? '' : 'pointer';
  if (group === fm.hover) return;
  fm.hover = group;
  fm.o.draw(group);
}

function onKey(fm, e) {
  const steps = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
  if (e.key in steps) {
    const group = steppedGroup(fm.o.info(), fm.hover, steps[e.key]);
    setHover(fm, group);
    fm.live.textContent = group == null ? '' : groupTip(group, fm.o.info(), true);
  } else if ((e.key === 'Enter' || e.key === ' ') && fm.hover != null) {
    fm.o.onPick(fm.hover === NO_GROUP ? NONE : clusterScope(fm.hover));
  } else if (e.key === 'Escape') {
    fm.o.onPick(ALL);
  } else {
    return;
  }
  e.preventDefault();
}
