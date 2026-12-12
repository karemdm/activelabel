// @ts-check
/* The canvas of the similarity map (#865, #902): one dot per image, coloured by its cluster, drawn sharp on dense
 * screens and again when the box or the theme changes. */
import { el } from '../shell/dom.js';
import { num, tn } from '../shell/i18n.js';

export const GROUP_COLOURS = 8;   // --group-1..8 in tokens.css; more groups reuse the colours
export const NO_GROUP = -1;       // the images HDBSCAN leaves without a group (noise)
export const MAP_DRAWN = 20000;   // most dots the map draws; a bigger map draws an even sample of its images (#902)

/** The colour token of a group (numbered from 0); the images without a group have a neutral one. */
export function groupColour(group) {
  if (group === NO_GROUP) return 'var(--group-none)';
  return `var(--group-${(group % GROUP_COLOURS) + 1})`;
}

const MAP_SIZE = 400;   // the map is laid out on a square of this side (CSS pixels); the canvas scales it
const MAP_PAD = 8;

/** The radius of a dot (CSS pixels at MAP_SIZE): large for a few images, small when they are many. */
export function dotRadius(count) {
  if (count <= 2000) return 4;
  if (count <= 20000) return 2;
  return 1;
}

/**
 * The position of a point of the map on the canvas of `size` pixels (y grows upwards on the map).
 * @param {number[]} point The point, `[x, y]` in 0..1.
 * @param {number} size The canvas side in pixels.
 * @returns {number[]} The pixel position `[x, y]`.
 */
export function mapPosition([x, y], size) {
  const pad = MAP_PAD * size / MAP_SIZE;
  return [pad + x * (size - 2 * pad), size - pad - y * (size - 2 * pad)];
}

/** The colour a group token has now, in the theme shown (a canvas does not understand `var(--x)`). */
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
 * @param {{xy?: number[][], group?: number[]}|null} points The points of the map.
 * @param {number} [most] The most dots drawn.
 * @returns {{xy: number[][], group: number[]}} The dots to draw, with their groups.
 */
export function mapSample(points, most = MAP_DRAWN) {
  const xy = (points && points.xy) || [];
  const group = (points && points.group) || [];
  if (xy.length <= most) return { xy, group };
  const picked = Array.from({ length: most }, (_, i) => Math.floor((i * xy.length) / most));
  return { xy: picked.map((i) => xy[i]), group: picked.map((i) => group[i]) };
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

/** Whether two sets of marked ids hold the same ids (a missing set is an empty one). */
const sameMarks = (a, b) => (a ? a.size : 0) === (b ? b.size : 0) && (!a || [...a].every((id) => b.has(id)));

/** Draws the map on `canvas`: one dot per image (a sample above MAP_DRAWN, see mapSample), coloured by group, drawn
 *  group by group (one colour change each), then the `marked` images on top, larger and dark with a light ring.
 *  The canvas takes the size of its box, so it stays sharp on dense screens; nothing is drawn without a 2-D context. */
export function drawMap(canvas, points, marked = null) {
  const { xy, group: groups } = mapSample(points);
  const ratio = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
  const side = Math.max(1, Math.round((canvas.clientWidth || MAP_SIZE) * ratio));
  if (canvas.width !== side) canvas.width = side;
  if (canvas.height !== side) canvas.height = side;
  const ctx = canvas.getContext && canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, side, side);
  const byColour = new Map();
  xy.forEach((point, i) => {
    const token = groupColour(groups[i] ?? 0);
    if (!byColour.has(token)) byColour.set(token, []);
    byColour.get(token).push(point);
  });
  const r = dotRadius(((points && points.xy) || []).length) * side / MAP_SIZE;   // the size of the whole map, sampled or not
  ctx.globalAlpha = 0.85;
  for (const [token, dots] of byColour) {
    ctx.fillStyle = resolvedColour(token, canvas);
    if (r <= 1.5) {   // tiny dots: squares are as good as circles and far cheaper
      for (const dot of dots) { const [x, y] = mapPosition(dot, side); ctx.fillRect(x - r, y - r, 2 * r, 2 * r); }
    } else {
      ctx.beginPath();
      for (const dot of dots) { const [x, y] = mapPosition(dot, side); ctx.moveTo(x + r, y); ctx.arc(x, y, r, 0, 2 * Math.PI); }
      ctx.fill();
    }
  }
  const picked = markedPoints(points, marked);
  if (!picked.length) return;
  const big = Math.max(r * 1.6, (3 * side) / MAP_SIZE);
  ctx.globalAlpha = 1;
  ctx.fillStyle = resolvedColour('var(--text-primary)', canvas);
  ctx.strokeStyle = resolvedColour('var(--bg-surface)', canvas);
  ctx.lineWidth = Math.max(1, side / MAP_SIZE);
  ctx.beginPath();
  for (const dot of picked) { const [x, y] = mapPosition(dot, side); ctx.moveTo(x + big, y); ctx.arc(x, y, big, 0, 2 * Math.PI); }
  ctx.fill();
  ctx.stroke();
}

/** The canvas of the map. `canvas.show(points, marked)` draws a map, with the `marked` ids on top; the canvas
 *  redraws itself when its box changes size or the theme changes. Built once per block: its observers are
 *  registered once, however often the block redraws. */
export function mapCanvas() {
  const canvas = el('canvas', { class: 'sim-canvas', role: 'img' });
  let shown = null;
  let marks = null;
  const redraw = () => { if (canvas.isConnected && shown) drawMap(canvas, shown, marks); };
  canvas.show = (points, marked = null) => {
    const same = points === shown && sameMarks(marked, marks);
    shown = points;
    marks = marked;
    const total = ((points && points.xy) || []).length;
    canvas.setAttribute('aria-label', total > MAP_DRAWN
      ? tn('sim.map_label_sample', total, { shown: num(MAP_DRAWN) })
      : tn('sim.map_label', total));
    if (!same) queueMicrotask(redraw);   // after the canvas is in the page, so it has its size
  };
  if (typeof ResizeObserver === 'function') new ResizeObserver(redraw).observe(canvas);
  if (typeof MutationObserver === 'function') new MutationObserver(redraw).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  if (typeof window !== 'undefined' && window.matchMedia) window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', redraw);
  return canvas;
}
