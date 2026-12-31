// @ts-check
/* The canvas of the similarity map (#865, #902): one dot per image, colored by its cluster (or by what the points
 * carry in `colour`, #1403: annotated or not, class), drawn sharp on dense screens and again when the box or the
 * theme changes. */
import { el } from '../../shell/dom.js';
import { num, tn } from '../../shell/i18n.js';
import { HOME, fromView, sameView, toView } from './map_view.js';

export const GROUP_COLOURS = 8;   // the colors a drawn group may take (--group-1..8 in tokens.css)
export const CLUSTER_COLOURS = 12;   // --group-1..12: the clusters of the map; more clusters reuse the colors (#1739)
export const NO_GROUP = -1;       // the images HDBSCAN leaves without a group (noise)
export const MAP_DRAWN = 20000;   // most dots the map draws; a bigger map draws an even sample of its images (#902)

/**
 * The color token of a group (numbered from 0); the images without a group have a neutral one.
 * @param {number} group The group.
 * @returns {string} The CSS color (a `var(--group-n)`).
 */
export function groupColour(group) {
  if (group === NO_GROUP) return 'var(--group-none)';
  return `var(--group-${(group % CLUSTER_COLOURS) + 1})`;
}

const MAP_SIZE = 400;   // the map is laid out on a square of this side (CSS pixels); the canvas scales it
const MAP_PAD = 24;   // the map opens fitted to its dots with a margin: no dot or number on the edge (#3986)
const MAP_PAD_BOTTOM = 34;   // more room at the foot: the zoom buttons float there and must not cover a dot (#2251)

/**
 * The radius of a dot (CSS pixels at MAP_SIZE): large for a few images, small when they are many.
 * @param {number} count The images of the map.
 * @returns {number} The radius.
 */
export function dotRadius(count) {
  if (count <= 2000) return 4;
  if (count <= 20000) return 2;
  return 1;
}

/**
 * The position of a point of the map on the canvas of `size` pixels (y grows upwards on the map), in the view
 * zoomed and panned (#2251).
 * @param {number[]} point The point, `[x, y]` in 0..1.
 * @param {number} size The canvas side in pixels.
 * @param {import('./map_view.js').MapView} [view] The zoom and the pan (the whole map by default).
 * @returns {number[]} The pixel position `[x, y]`.
 */
export function mapPosition([x, y], size, view = HOME) {
  const [pad, foot] = [MAP_PAD, MAP_PAD_BOTTOM].map((n) => n * size / MAP_SIZE);
  const at = [pad + x * (size - 2 * pad), size - foot - y * (size - pad - foot)];
  if (view.zoom === 1) return at;   // the whole map: a zoom of 1 is never panned
  return toView([at[0] / size, at[1] / size], view).map((f) => f * size);
}

/**
 * The point of the map under a pixel of the canvas of `size` pixels (the inverse of mapPosition).
 * @param {number[]} pixel The pixel, `[x, y]`.
 * @param {number} size The canvas side in pixels.
 * @param {import('./map_view.js').MapView} [view] The zoom and the pan (the whole map by default).
 * @returns {number[]} The point, `[x, y]` (0..1 inside the map).
 */
export function mapPoint([px, py], size, view = HOME) {
  const [pad, foot] = [MAP_PAD, MAP_PAD_BOTTOM].map((n) => n * size / MAP_SIZE);
  const [sx, sy] = view.zoom === 1 ? [px, py] : fromView([px / size, py / size], view).map((f) => f * size);
  return [(sx - pad) / (size - 2 * pad), (size - foot - sy) / (size - pad - foot)];
}

/**
 * The color a group token has now, in the theme shown (a canvas does not understand `var(--x)`).
 * @param {string} token The CSS color or `var(--x)`.
 * @param {HTMLCanvasElement} canvas The canvas (its page gives the color).
 * @returns {string} The color as the browser computes it.
 */
function resolvedColour(token, canvas) {
  const probe = canvas.ownerDocument.createElement('span');
  probe.style.color = token;
  canvas.after(probe);
  const colour = canvas.ownerDocument.defaultView.getComputedStyle(probe).color;
  probe.remove();
  return colour;
}

/**
 * The dots the map draws: all of them up to `most`, else every k-th image in the order of the map (an even
 * sample, so each group keeps about its share and the drawing stays quick with tens of thousands of images).
 * @param {{xy?: number[][], group?: number[], colour?: string[], ids?: string[]}|null} points The points of the map
 *   (`colour`: the color token of each dot, when it is not the one of its group; `ids`: the image of each, kept with
 *   the sample when given, so a click names the image of its dot, #3988).
 * @param {number} [most] The most dots drawn.
 * @returns {{xy: number[][], group: number[], colour?: string[], ids?: string[]}} The dots to draw, with their groups
 *   (and colors and images).
 */
export function mapSample(points, most = MAP_DRAWN) {
  const xy = (points && points.xy) || [];
  const group = (points && points.group) || [];
  const colour = points && points.colour;
  const ids = points && points.ids;
  const extra = (pickOf) => ({ ...(colour ? { colour: pickOf(colour) } : {}), ...(ids ? { ids: pickOf(ids) } : {}) });
  if (xy.length <= most) return { xy, group, ...extra((list) => list) };
  const picked = Array.from({ length: most }, (_, i) => Math.floor((i * xy.length) / most));
  return { xy: picked.map((i) => xy[i]), group: picked.map((i) => group[i]), ...extra((list) => picked.map((i) => list[i])) };
}

/**
 * The places of the marked images on the map (#865): the images of the filter chosen in the Curation step.
 * @param {{ids?: string[], xy?: number[][]}|null} points The points of the map.
 * @param {Set<string>|null} marked The ids to mark.
 * @returns {number[][]} The points of the marked images that are on the map.
 */
export function markedPoints(points, marked) {
  if (!marked || !marked.size) return [];
  const xy = (points && points.xy) || [];
  return ((points && points.ids) || []).flatMap((id, i) => (marked.has(id) && xy[i] ? [xy[i]] : []));
}

/**
 * The marked images by color, each in the color the map gives its dot (its cluster, or what the points carry in
 * `colour`): a picked cluster keeps its color instead of turning dark (#1739).
 * @param {{ids?: string[], xy?: number[][], group?: number[], colour?: string[]}|null} points The points of the map.
 * @param {Set<string>|null} marked The ids marked.
 * @returns {{token: string, dots: number[][]}[]} The dots of each color.
 */
export function markedByColour(points, marked) {
  if (!marked || !marked.size || !points) return [];
  const xy = points.xy || [];
  const groups = points.group || [];
  /** @type {Map<string, number[][]>} */
  const buckets = new Map();
  (points.ids || []).forEach((id, i) => {
    if (!marked.has(id) || !xy[i]) return;
    const token = (points.colour && points.colour[i]) || groupColour(groups[i] ?? 0);
    buckets.set(token, [...(buckets.get(token) || []), xy[i]]);
  });
  return [...buckets].map(([token, dots]) => ({ token, dots }));
}

/**
 * Whether two sets of marked ids hold the same ids (a missing set is an empty one).
 * @param {Set<string>|null|undefined} a The first set.
 * @param {Set<string>|null|undefined} b The second set.
 * @returns {boolean} Whether they hold the same ids.
 */
const sameMarks = (a, b) => (a ? a.size : 0) === (b ? b.size : 0) && (!a || [...a].every((id) => b.has(id)));

/**
 * How opaque the dots of a group are: the scope chosen stands out (the rest fades), else the group under the pointer;
 * every dot fades while marked images stand out instead (a drawn group or an outline being drawn, #1290).
 * @param {number} group The group of the dots.
 * @param {{scope?: number|null, hover?: number|null, dim?: boolean, ring?: Set<string>|null}} look The group of the
 *   scope (-1: without a group; null: every image), the group under the pointer or the keyboard (null: none), whether
 *   every dot fades and the images ringed (see drawMap).
 * @returns {number} The alpha of the dots.
 */
export function groupAlpha(group, look) {
  if (look.dim) return 0.3;
  if (look.scope != null) return group === look.scope ? 0.95 : 0.16;
  if (look.hover != null) return group === look.hover ? 1 : 0.5;
  return 0.85;
}

/**
 * The turn from o to a to b: positive when it turns left.
 * @param {number[]} o The first point, `[x, y]`.
 * @param {number[]} a The second point.
 * @param {number[]} b The third point.
 * @returns {number} The cross product.
 */
function cross(o, a, b) {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

/**
 * One half of a convex hull: the points that keep turning left, in the order given.
 * @param {number[][]} points The points, `[x, y]`, in order.
 * @returns {number[][]} The points of the half hull.
 */
function halfHull(points) {
  const hull = [];
  for (const p of points) {
    while (hull.length >= 2 && cross(hull[hull.length - 2], hull[hull.length - 1], p) <= 0) hull.pop();
    hull.push(p);
  }
  return hull;
}

/**
 * The convex hull of some points (monotone chain), in the order of its corners.
 * @param {number[][]} points The points, `[x, y]`.
 * @returns {number[][]} The corners; fewer than 3 corners give no hull (an empty list).
 */
export function convexHull(points) {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const hull = [...halfHull(sorted).slice(0, -1), ...halfHull([...sorted].reverse()).slice(0, -1)];
  return hull.length >= 3 ? hull : [];
}

/**
 * The dots of the map by group and by color: `{group, token, dots}` each, the color token being the group's own
 * unless the points carry one.
 * @param {number[][]} xy The dots, `[x, y]` each.
 * @param {number[]} groups The group of each dot.
 * @param {string[]|undefined} colours The color token of each dot, when it is not the one of its group.
 * @returns {{group: number, token: string, dots: number[][]}[]} The buckets.
 */
function bucketed(xy, groups, colours) {
  const buckets = new Map();
  xy.forEach((point, i) => {
    const group = groups[i] ?? 0;
    const token = (colours && colours[i]) || groupColour(group);
    const key = `${group}|${token}`;
    if (!buckets.has(key)) buckets.set(key, { group, token, dots: [] });
    buckets.get(key).dots.push(point);
  });
  return [...buckets.values()];
}

/**
 * Draws the dashed outline of the dots of the scope (a cluster with fewer than 3 dots has none).
 * @param {CanvasRenderingContext2D} ctx The context of the canvas.
 * @param {HTMLCanvasElement} canvas The canvas.
 * @param {number[][]} dots The dots of the cluster, in map units.
 * @param {number} group The group of the cluster.
 * @param {number} side The canvas side in pixels.
 * @param {import('./map_view.js').MapView} view The zoom and the pan.
 */
function drawHull(ctx, canvas, dots, group, side, view) {
  const hull = convexHull(dots);
  if (!hull.length) return;
  ctx.globalAlpha = 1;
  ctx.strokeStyle = resolvedColour(groupColour(group), canvas);
  ctx.lineWidth = Math.max(1.5, (2 * side) / MAP_SIZE);
  ctx.setLineDash([(6 * side) / MAP_SIZE, (4 * side) / MAP_SIZE]);
  ctx.beginPath();
  hull.forEach((dot, i) => { const [x, y] = mapPosition(dot, side, view); if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y); });
  ctx.closePath();
  ctx.stroke();
  ctx.setLineDash([]);
}

/**
 * The dots of each cluster of the map (not the images without one), the largest cluster first.
 * @param {{group: number, dots: number[][]}[]} buckets The buckets of the map.
 * @returns {[number, number[][]][]} The group and its dots, for each cluster.
 */
function clusterDots(buckets) {
  /** @type {Map<number, number[][]>} */
  const byGroup = new Map();
  for (const { group, dots } of buckets) {
    if (group === NO_GROUP) continue;
    byGroup.set(group, [...(byGroup.get(group) || []), ...dots]);
  }
  return [...byGroup].sort((a, b) => b[1].length - a[1].length || a[0] - b[0]);
}

/**
 * Draws a thin outline, lightly filled, around each cluster of 3 dots or more, under the dots (#2251: the shape and
 * the size of each cluster read on the map, as in Continuous Learning); with a scope, the other outlines fade.
 * @param {CanvasRenderingContext2D} ctx The context of the canvas.
 * @param {HTMLCanvasElement} canvas The canvas.
 * @param {[number, number[][]][]} clusters The group and the dots of each cluster.
 * @param {number} side The canvas side in pixels.
 * @param {{scope?: number|null, view?: import('./map_view.js').MapView}} look What stands out and the zoom (see drawMap).
 */
function drawOutlines(ctx, canvas, clusters, side, look) {
  ctx.lineWidth = Math.max(1, side / MAP_SIZE);
  for (const [group, dots] of clusters) {
    const hull = convexHull(dots);
    if (!hull.length) continue;
    const colour = resolvedColour(groupColour(group), canvas);
    const view = look.view || HOME;
    ctx.beginPath();
    hull.forEach((dot, i) => { const [x, y] = mapPosition(dot, side, view); if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y); });
    ctx.closePath();
    ctx.globalAlpha = 0.08;
    ctx.fillStyle = colour;
    ctx.fill();
    ctx.globalAlpha = look.scope == null || look.scope === group ? 0.6 : 0.2;
    ctx.strokeStyle = colour;
    ctx.stroke();
  }
}

/** The space between a small cluster and the plate of its number, in map units (#3197). */
const PLATE_GAP = 6;
/** The room kept between a plate and the edge of the canvas (CSS pixels at MAP_SIZE, #3986). */
const PLATE_EDGE = 6;

/**
 * Where the number of a cluster goes, kept inside the canvas: the middle of its dots when the cluster is much larger
 * than the plate; else beside its dots (right, or left at the edge), so the opaque plate never hides a small
 * cluster, as Continuous Learning places it (#3197).
 * @param {number[][]} dots The dots of the cluster (map units).
 * @param {number} side The canvas side in pixels.
 * @param {number} half Half the width of the plate, in pixels.
 * @param {import('./map_view.js').MapView} [view] The zoom and the pan.
 * @param {number} [line] The height of the plate, in pixels.
 * @returns {number[]} The pixel position `[x, y]` of the middle of the plate.
 */
export function numberSpot(dots, side, half, view = HOME, line = 0) {
  const box = { left: Infinity, right: -Infinity, top: Infinity, bottom: -Infinity, x: 0, y: 0 };
  for (const dot of dots) {
    const [px, py] = mapPosition(dot, side, view);
    box.left = Math.min(box.left, px); box.right = Math.max(box.right, px);
    box.top = Math.min(box.top, py); box.bottom = Math.max(box.bottom, py);
    box.x += px / dots.length; box.y += py / dots.length;
  }
  let x = box.x;
  if (box.right - box.left < 4 * half || box.bottom - box.top < 2 * line) {
    const gap = PLATE_GAP * side / MAP_SIZE;
    x = box.right + gap + 2 * half <= side ? box.right + gap + half : box.left - gap - half;
  }
  const edge = PLATE_EDGE * side / MAP_SIZE;
  const high = (line || 2 * half) / 2;
  return [Math.min(side - half - edge, Math.max(half + edge, x)), Math.min(side - high - edge, Math.max(high + edge, box.y))];
}

/**
 * Moves the plate of a cluster number down a line at a time while it would cover a plate already drawn, so two
 * clusters that sit close both show their number, as Continuous Learning does (map-render.js, `freePlate`, #3986).
 * @param {{x: number, y: number, half: number}[]} placed The plates drawn so far; the new one is added.
 * @param {number[]} spot The middle wanted, `[x, y]` in pixels.
 * @param {number} half Half the width of the plate.
 * @param {number} line The height of the plate.
 * @returns {number[]} The middle to use.
 */
export function freePlate(placed, spot, half, line) {
  const free = { x: spot[0], y: spot[1], half };
  const covers = (p) => Math.abs(p.x - free.x) < p.half + half + 2 && Math.abs(p.y - free.y) < line + 2;
  for (let tries = 0; tries <= placed.length && placed.some(covers); tries += 1) free.y += line + 2;
  placed.push(free);
  return [free.x, free.y];
}

/**
 * Draws the number of each cluster ("3" for Cluster 3) on a plate above the dots, the largest clusters first; a
 * number that would cover one already drawn moves down a line (`freePlate`).
 * @param {CanvasRenderingContext2D} ctx The context of the canvas.
 * @param {HTMLCanvasElement} canvas The canvas.
 * @param {[number, number[][]][]} clusters The group and the dots of each cluster.
 * @param {number} side The canvas side in pixels.
 * @param {import('./map_view.js').MapView} view The zoom and the pan.
 */
function drawNumbers(ctx, canvas, clusters, side, view) {
  const unit = side / MAP_SIZE;
  const line = 14 * unit;
  ctx.globalAlpha = 1;
  ctx.font = `600 ${Math.round(11 * unit)}px sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineWidth = Math.max(1, unit);
  const surface = resolvedColour('var(--bg-surface)', canvas);
  const text = resolvedColour('var(--text-primary)', canvas);
  const placed = [];
  for (const [group, dots] of clusters) {
    const label = String(group + 1);
    const measured = ctx.measureText(label);
    const half = ((measured && measured.width) || label.length * 7 * unit) / 2 + 4 * unit;
    const [x, y] = freePlate(placed, numberSpot(dots, side, half, view, line), half, line);
    ctx.fillStyle = surface;
    ctx.strokeStyle = resolvedColour(groupColour(group), canvas);
    ctx.beginPath();
    ctx.rect(x - half, y - line / 2, 2 * half, line);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = text;
    ctx.fillText(label, x, y + unit);
  }
}

/**
 * Draws the map on `canvas`: one dot per image (a sample above MAP_DRAWN, see mapSample), colored by group, drawn
 * group by group (one color change each, the group that stands out last), the dashed outline of the cluster of the
 * scope, then the `marked` images on top, larger, in their own color with a dark ring, and a ring in the color of a warning
 * around the images of `look.ring` (a drawn group whose outline is of an older map, #1290). `look` says what stands
 * out (see groupAlpha), whether the outline of the cluster of the scope is drawn (`hull`, on unless false), whether
 * every cluster has its outline and its number (`outlines`, #2251) and the color token of the dots that fade into
 * the background (`quiet`, #1403), and the zoom and the pan (`view`, #2251). The canvas takes the size of its box, so
 * it stays sharp on dense screens; nothing is drawn without a 2-D context.
 * @param {HTMLCanvasElement} canvas The canvas.
 * @param {{ids?: string[], xy?: number[][], group?: number[], colour?: string[]}|null} points The points of the map.
 * @param {Set<string>|null} [marked] The ids to mark.
 * @param {{scope?: number|null, hover?: number|null, dim?: boolean, ring?: Set<string>|null, hull?: boolean, outlines?: boolean, quiet?: string|null, view?: import('./map_view.js').MapView}} [look] What stands out and the zoom.
 */
export function drawMap(canvas, points, marked = null, look = {}) {
  const { xy, group: groups, colour: colours } = mapSample(points);
  const ratio = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
  const side = Math.max(1, Math.round((canvas.clientWidth || MAP_SIZE) * ratio));
  if (canvas.width !== side) canvas.width = side;
  if (canvas.height !== side) canvas.height = side;
  const ctx = canvas.getContext && canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, side, side);
  const view = look.view || HOME;
  const at = (dot) => mapPosition(dot, side, view);
  const buckets = bucketed(xy, groups, colours);
  const alphaOf = (b) => groupAlpha(b.group, look) * (b.token === look.quiet ? 0.4 : 1);
  const r = dotRadius(((points && points.xy) || []).length) * side / MAP_SIZE;   // the size of the whole map, sampled or not
  const clusters = look.outlines ? clusterDots(buckets) : [];
  if (clusters.length) drawOutlines(ctx, canvas, clusters, side, look);
  for (const { group, token, dots } of buckets.sort((a, b) => alphaOf(a) - alphaOf(b))) {
    ctx.globalAlpha = alphaOf({ group, token });
    ctx.fillStyle = resolvedColour(token, canvas);
    if (r <= 1.5) {   // tiny dots: squares are as good as circles and far cheaper
      for (const dot of dots) { const [x, y] = at(dot); ctx.fillRect(x - r, y - r, 2 * r, 2 * r); }
    } else {
      ctx.beginPath();
      for (const dot of dots) { const [x, y] = at(dot); ctx.moveTo(x + r, y); ctx.arc(x, y, r, 0, 2 * Math.PI); }
      ctx.fill();
    }
  }
  if (look.hull !== false && look.scope != null && look.scope !== NO_GROUP) {
    drawHull(ctx, canvas, buckets.filter((b) => b.group === look.scope).flatMap((b) => b.dots), look.scope, side, view);
  }
  if (clusters.length) drawNumbers(ctx, canvas, clusters, side, view);
  const big = Math.max(r * 1.6, (3 * side) / MAP_SIZE);
  ctx.globalAlpha = 1;
  ctx.lineWidth = Math.max(1, side / MAP_SIZE);
  ctx.strokeStyle = resolvedColour('var(--text-primary)', canvas);
  for (const { token, dots } of markedByColour(points, marked)) {
    ctx.fillStyle = resolvedColour(token, canvas);
    ctx.beginPath();
    for (const dot of dots) { const [x, y] = at(dot); ctx.moveTo(x + big, y); ctx.arc(x, y, big, 0, 2 * Math.PI); }
    ctx.fill();
    ctx.stroke();
  }
  const ringed = markedPoints(points, look.ring || null);
  if (!ringed.length) return;
  const around = big * 1.6;
  ctx.lineWidth = Math.max(1.5, (2 * side) / MAP_SIZE);
  ctx.strokeStyle = resolvedColour('var(--warning)', canvas);
  ctx.beginPath();
  for (const dot of ringed) { const [x, y] = at(dot); ctx.moveTo(x + around, y); ctx.arc(x, y, around, 0, 2 * Math.PI); }
  ctx.stroke();
}

/**
 * Whether two looks of the map are the same (see groupAlpha).
 * @param {{scope?: number|null, hover?: number|null, dim?: boolean, ring?: Set<string>|null, hull?: boolean, outlines?: boolean, quiet?: string|null, view?: import('./map_view.js').MapView}} a The first look.
 * @param {{scope?: number|null, hover?: number|null, dim?: boolean, ring?: Set<string>|null, hull?: boolean, outlines?: boolean, quiet?: string|null, view?: import('./map_view.js').MapView}} b The second look.
 * @returns {boolean} Whether they are the same.
 */
const sameLook = (a, b) => (a.scope ?? null) === (b.scope ?? null) && (a.hover ?? null) === (b.hover ?? null) && !a.dim === !b.dim
  && (a.hull !== false) === (b.hull !== false) && !a.outlines === !b.outlines && (a.quiet ?? null) === (b.quiet ?? null) && sameMarks(a.ring || null, b.ring || null)
  && sameView(a.view || HOME, b.view || HOME);

/** The redraws of the map canvases in the page, called when the theme changes; a canvas out of the page leaves
 *  the set at the next change, and comes back with its next `show` (#1743). */
const themed = new Set();
let themeHooked = false;

/** Redraws the canvases in the page with the new theme, and forgets the ones no longer in it. */
function redrawThemed() {
  for (const entry of [...themed]) {
    if (entry.canvas.isConnected) entry.redraw();
    else themed.delete(entry);
  }
}

/** Follows the theme once for every canvas (not an observer per canvas, which kept each one alive). */
function hookTheme() {
  if (themeHooked) return;
  themeHooked = true;
  if (typeof MutationObserver === 'function') new MutationObserver(redrawThemed).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  if (typeof window !== 'undefined' && window.matchMedia) window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', redrawThemed);
}

/**
 * The canvas of the map. `canvas.show(points, marked, look)` draws a map, with the `marked` ids on top and `look`
 * saying what stands out (see groupAlpha); the canvas
 * redraws itself when its box changes size or the theme changes. Built once per block.
 * @returns {HTMLCanvasElement & {show: (points: *, marked?: Set<string>|null, look?: object) => void}} The canvas, with its `show` method.
 */
export function mapCanvas() {
  const canvas = el('canvas', { class: 'sim-canvas', role: 'application' });
  let shown = null;
  let marks = null;
  let seen = {};
  const redraw = () => { if (canvas.isConnected && shown) drawMap(canvas, shown, marks, seen); };
  const entry = { canvas, redraw };
  canvas.show = (points, marked = null, look = {}) => {
    const back = !themed.has(entry);   // out of the page at a theme change: drawn again with the theme now
    themed.add(entry);
    const same = !back && points === shown && sameMarks(marked, marks) && sameLook(look, seen);
    shown = points;
    marks = marked;
    seen = look;
    const total = ((points && points.xy) || []).length;
    canvas.setAttribute('aria-label', total > MAP_DRAWN
      ? tn('sim.map_label_sample', total, { shown: num(MAP_DRAWN) })
      : tn('sim.map_label', total));
    if (!same) queueMicrotask(redraw);   // after the canvas is in the page, so it has its size
  };
  if (typeof ResizeObserver === 'function') new ResizeObserver(redraw).observe(canvas);
  hookTheme();
  return canvas;
}
