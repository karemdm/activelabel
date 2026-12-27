// @ts-check
/* The transient selection of the similarity map (#1406, #1407): the images picked with a box, a lasso or a click on
 * a cluster. It is not saved; it stands out on the map, a bar under the map counts it and offers
 * what to do with it, and Esc clears it. Saving it as a group of the map is optional. */
import { el, icon } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';

/** The tools of the map, in the order of the segmented control, with their key and icon (as in Continuous Learning,
 *  #2251); `draws` marks the ones that pick images, which wait while the map is computed. */
export const TOOLS = [
  { id: 'move', key: 'v', label: 'groups.select', icon: 'pointer' },
  { id: 'box', key: 'b', label: 'sel.box', help: 'sel.box_hint', icon: 'box', draws: true },
  { id: 'lasso', key: 'l', label: 'groups.draw', help: 'groups.draw_keys', icon: 'polygon', draws: true },
  { id: 'pan', key: 'h', label: 'sel.pan', help: 'sel.pan_hint', icon: 'hand' },
];

/** A box smaller than this (CSS pixels) is a click, not a selection. */
export const MIN_BOX_PX = 4;

/**
 * The tool a key picks.
 * @param {string} key The key of the event.
 * @returns {string|null} `move`, `box`, `lasso` or `pan`; null for any other key.
 */
export function toolOfKey(key) {
  return TOOLS.find((tool) => tool.key === key.toLowerCase())?.id ?? null;
}

/**
 * The corners of the box between two points of the map.
 * @param {number[]} a One corner, `[x, y]`.
 * @param {number[]} b The opposite corner.
 * @returns {number[][]} The four corners, as an outline.
 */
export function boxPolygon(a, b) {
  const [x0, x1] = [Math.min(a[0], b[0]), Math.max(a[0], b[0])];
  const [y0, y1] = [Math.min(a[1], b[1]), Math.max(a[1], b[1])];
  return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
}

/**
 * The images of the map inside a box (every point, not the sample drawn).
 * @param {{ids?: string[], xy?: number[][]}|null} points The points of the map.
 * @param {number[][]} box The corners from `boxPolygon`.
 * @returns {string[]} Their ids, in the order of the map.
 */
export function idsInBox(points, box) {
  const [[x0, y0], , [x1, y1]] = box;
  const xy = (points && points.xy) || [];
  return ((points && points.ids) || []).filter((_, i) => {
    const p = xy[i];
    return !!p && p[0] >= x0 && p[0] <= x1 && p[1] >= y0 && p[1] <= y1;
  });
}

/**
 * The images of the map of a cluster (or of those left without one).
 * @param {{ids?: string[], group?: number[]}|null} points The points of the map.
 * @param {number} group The cluster, -1 for the images without one.
 * @returns {string[]} Their ids.
 */
export function idsOfCluster(points, group) {
  const groups = (points && points.group) || [];
  return ((points && points.ids) || []).filter((_, i) => groups[i] === group);
}

/**
 * The ids a box or a lasso picked that belong to the scope on the map (the faded dots are out of reach).
 * @param {string[]} ids The ids picked.
 * @param {{ids?: string[], group?: number[]}|null} points The points of the map.
 * @param {{group: number|null, drawn: Set<string>|null}} scope The cluster of the scope (-1: without one; null: any)
 *   and the ids of the drawn group of the scope (null: not a drawn group).
 * @returns {string[]} The ids inside the scope, in the same order.
 */
export function idsInScope(ids, points, scope) {
  if (scope.drawn) return ids.filter((id) => /** @type {Set<string>} */ (scope.drawn).has(id));
  if (scope.group == null) return ids;
  const inGroup = new Set(idsOfCluster(points, scope.group));
  return ids.filter((id) => inGroup.has(id));
}

/**
 * The segmented control of the tools: Select, Box, Lasso and Pan (keys V, B, L, H).
 * @param {(tool: string) => void} onTool What picking a tool does.
 * @returns {{node: HTMLElement, press: (tool: string) => void, disable: (off: boolean) => void}} The control; `press`
 *   marks the tool in use; `disable` turns Box and Lasso off (while the map is computed).
 */
export function toolSwitch(onTool) {
  const buttons = new Map(TOOLS.map((tool) => [tool.id, el('button', {
    type: 'button', class: 'tab', id: `sim-tool-${tool.id}`, 'aria-pressed': 'false', 'aria-keyshortcuts': tool.key.toUpperCase(),
    'aria-label': t(tool.label),
    /* an icon with its name, its key and what it does on hover: the one bar of the map fits one row (#2247, #2251) */
    title: [`${t(tool.label)} (${tool.key.toUpperCase()})`, tool.help ? t(tool.help) : ''].filter(Boolean).join(' · '),
    onclick: () => onTool(tool.id),
  }, icon(tool.icon, 16))]));
  const node = el('div', { class: 'tabs sim-tools-switch', role: 'group', 'aria-label': t('groups.mode') }, ...buttons.values());
  const press = (tool) => {
    for (const [id, button] of buttons) { button.setAttribute('aria-pressed', String(id === tool)); button.classList.toggle('active', id === tool); }
  };
  press('move');
  return {
    node, press,
    disable: (off) => { for (const tool of TOOLS) if (tool.draws) /** @type {HTMLButtonElement} */ (buttons.get(tool.id)).disabled = off; },
  };
}

/**
 * The keys of a tool, beside its counter in the bar (#2247): an info mark with the text as a tooltip and for screen
 * readers (the overlay names it with aria-describedby), so the bar keeps one line and nothing below it moves.
 * @param {string} text The keys and what they do.
 * @returns {HTMLElement} The mark.
 */
export function keysHint(text) {
  return el('span', { class: 'sim-keys', id: 'sim-draw-keys', title: text, tabindex: '0' }, icon('info', 16), el('span', { class: 'sr-only' }, text));
}

/**
 * The bar under the map while something is selected: `✕ N selected · View images (N) · Save as group · Actions ·
 * Annotate N`, the one place of the actions on a cluster, a drawn group or the images picked (#2998).
 * @param {number} n The images selected.
 * @param {{clear: () => void, view: () => void, save: (() => void)|null, annotate?: () => void}} on What the buttons do (`save` is null when
 *   the selection has no outline to keep: a click on a cluster; `annotate` is the primary one, absent: no button).
 * @param {HTMLElement|null} actions The menu of the actions on the images (tag, exclude, check labels).
 * @returns {HTMLElement} The bar.
 */
export function selectionBar(n, on, actions) {
  return el('div', { class: 'sim-selbar', id: 'sim-selbar', role: 'region', 'aria-label': t('sel.bar') },
    el('button', { type: 'button', class: 'icon-btn small', id: 'sim-sel-clear', 'aria-label': t('sel.clear'), title: t('sel.clear_key'), onclick: on.clear }, icon('close', 16)),
    el('span', { class: 'sim-sel-count', id: 'sim-sel-count', role: 'status' }, tn('sel.count', n, { n: num(n) })),
    el('button', { type: 'button', class: 'btn small', id: 'sim-sel-view', onclick: on.view }, tn('sel.view', n, { n: num(n) })),
    on.save ? el('button', { type: 'button', class: 'btn small', id: 'sim-sel-save', onclick: on.save }, t('sel.save')) : null,
    actions,
    on.annotate ? el('button', { type: 'button', class: 'btn small primary', id: 'sim-sel-annotate', onclick: on.annotate }, tn('sel.annotate', n, { n: num(n) })) : null);
}
