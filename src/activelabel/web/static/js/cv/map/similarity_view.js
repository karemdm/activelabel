// @ts-check
/* The similarity map of the Curation step: what is drawn on the canvas (the points with their colors, the scope and
 * the selection standing out) and how a pick on the map or on a list changes the selection. */
import { fill } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { toast } from '../../shell/toast.js';
import { ALL, NONE, drawnOf, scopeCluster, scopeGroup, scopeInfo, scopeName } from './cluster_scope.js';
import { drawnInTask } from './map_task.js';
import { markRows } from './map_groups.js';
import { idsInScope, idsOfCluster, selectionBar } from './map_select.js';
import { legendBox, legendOf, paintOf } from './map_colour.js';

/** @typedef {import('./similarity.js').SimilarityBlock} SimilarityBlock */

/**
 * The project of the page (empty while it is not read).
 * @param {SimilarityBlock} block The block.
 * @returns {Record<string, any>} The project, or an empty object.
 */
export const projectOf = (/** @type {SimilarityBlock} */ block) => (block.ctx && block.ctx.project) || {};
/**
 * The task whose map is shown (#1293; null: every image).
 * @param {SimilarityBlock} block The block.
 * @returns {number|null} The task, or null for every image.
 */
export const taskOf = (/** @type {SimilarityBlock} */ block) => (block.page.task ? block.page.task() : null);
/**
 * The points of the map the block has read (none before the first read).
 * @param {SimilarityBlock} block The block.
 * @returns {{ids: string[], xy: number[][], group: number[]}} The points.
 */
export function mapPoints(block) {
  return (block.map && block.map.points) || { ids: [], xy: [], group: [] };
}
/**
 * Whether the block has a map with points to draw.
 * @param {SimilarityBlock} block The block.
 * @returns {boolean} Whether it has.
 */
export function hasMap(block) {
  return mapPoints(block).ids.length > 0;
}
/**
 * The scope the step shows (every image when the step gives none).
 * @param {SimilarityBlock} block The block.
 * @returns {string} The scope.
 */
export function scopeOf(block) {
  return block.page.scope ? block.page.scope() : ALL;
}
/**
 * The sizes on the map, with the groups drawn on it.
 * @param {SimilarityBlock} block The block.
 * @returns {import('./cluster_scope.js').ScopeInfo} The sizes and the drawn groups.
 */
export function infoOf(block) {
  return { ...scopeInfo(block.state), drawn: drawnInTask(block.drawn, taskOf(block), mapPoints(block).ids) };
}
/**
 * The points the canvas draws: the map's own, with the color of each dot when it is colored by annotation or class.
 * @param {SimilarityBlock} block The block.
 * @returns {*} The points to draw (with `colour` when the dots are colored).
 */
function paintedPoints(block) {
  const points = mapPoints(block);
  const project = projectOf(block);
  const kept = block.painted;
  if (kept && kept.points === points && kept.mode === block.mode && kept.marks === block.marks && kept.colors === project.class_colors) return kept.out;
  const { colour, quiet } = paintOf(block.mode, points, block.marks, project);
  block.painted = { points, mode: block.mode, marks: block.marks, colors: project.class_colors, out: colour ? { ...points, colour } : points, quiet };
  return block.painted.out;
}
/** Draws the map with the scope standing out (and the group under the pointer while nothing is picked); the images of
 *  a drawn group, or inside the outline being drawn, are marked on a faded map.
 * @param {SimilarityBlock} block The block.
 */
export function showMap(block) {
  if (!hasMap(block)) return;
  const group = drawnOf(scopeOf(block), infoOf(block));
  const picked = liveSelection(block);
  const marked = block.drawTool.draft() || (picked ? picked.ids : null) || (group ? new Set(group.ids || []) : null);
  const points = paintedPoints(block);
  block.canvas.show(points, marked, { scope: scopeGroup(scopeOf(block)), hover: block.picker.hover(), dim: !!marked, hull: block.clusters, outlines: block.clusters, quiet: block.painted.quiet, view: block.view });
  fill(block.legend, legendBox(legendOf(block.mode, block.marks, projectOf(block))));
  block.drawTool.outline(block.state.provisional ? [] : block.drawn, group ? group.id : '');   // the outlines belong to the saved map's layout
  drawSelection(block, picked);
  if (block.list) markRows(block.list, scopeOf(block), block.picker.hover());
  block.summary.show(scopeOf(block), infoOf(block), String(block.state.points_version || ''), picked && picked.scope == null ? picked.ids : null);
}
/**
 * A pick of a scope (a click on a cluster of the map or on a row of the list): the step shows it, and its images
 * become the selection (#1407, #2998), the same one a box or a lasso make; every image drops the selection.
 * @param {SimilarityBlock} block The block.
 * @param {string} scope The scope picked.
 */
export function pick(block, scope) {
  block.sel = null;
  if (block.page.onScope) block.page.onScope(scope);
  showMap(block);
}
/**
 * The images of the map in a scope: a cluster, the images without one or a drawn group (none for every image).
 * @param {SimilarityBlock} block The block.
 * @param {string} scope The scope.
 * @returns {string[]} Their ids.
 */
export function scopeIds(block, scope) {
  const points = mapPoints(block);
  if (scopeCluster(scope) != null || scope === NONE) return idsOfCluster(points, /** @type {number} */ (scopeGroup(scope)));
  const drawn = drawnOf(scope, infoOf(block));
  if (!drawn) return [];
  const onMap = new Set(points.ids);
  return (drawn.ids || []).filter((id) => onMap.has(id));
}
/**
 * The selection while it holds: one made by a scope ends when the scope is another; with nothing picked by a box or
 * a lasso, the images of the scope in use are the selection (#2998), so its bar is the one place of their actions.
 * @param {SimilarityBlock} block The block.
 * @returns {{ids: Set<string>, polygon: *, scope: string|null}|null} The selection, or null when there is none.
 */
export function liveSelection(block) {
  const scope = scopeOf(block);
  if (block.sel && block.sel.scope != null && scope !== block.sel.scope) block.sel = null;
  if (!block.sel && scope !== ALL) {
    const ids = scopeIds(block, scope);
    block.sel = ids.length ? { ids: new Set(ids), polygon: null, scope } : null;
  }
  return block.sel;
}
/**
 * Keeps the images a box or a lasso picked that are in the scope (none: nothing is selected).
 * @param {SimilarityBlock} block The block.
 * @param {string[]} all The ids the box or the lasso picked.
 * @param {*} polygon The outline that picked them.
 */
export function select(block, all, polygon) {
  const drawn = drawnOf(scopeOf(block), infoOf(block));
  const ids = idsInScope(all, mapPoints(block), { group: scopeGroup(scopeOf(block)), drawn: drawn ? new Set(drawn.ids || []) : null });
  block.sel = ids.length ? { ids: new Set(ids), polygon, scope: null } : null;
  if (!ids.length) toast(t('sel.empty'), 'info', 3000);
  showMap(block);
}
/**
 * Makes the images of a round (or any list) the selection, the ones the map has; the bar then counts them.
 * @param {SimilarityBlock} block The block.
 * @param {string[]} ids The ids to select.
 * @returns {number} How many are on the map.
 */
export function selectIds(block, ids) {
  const onMap = new Set(mapPoints(block).ids);
  const kept = ids.filter((id) => onMap.has(id));
  block.sel = kept.length ? { ids: new Set(kept), polygon: null, scope: null } : null;
  showMap(block);
  return kept.length;
}
/** Clears the selection (Esc, or the ✕ of the bar); one made by a cluster also leaves its scope. @param {SimilarityBlock} block The block. */
export function clearSelection(block) {
  if (block.sel && block.sel.scope != null) { pick(block, ALL); return; }
  block.sel = null;
  showMap(block);
}
/**
 * The bar of the selection under the map, built again only when the selection changes.
 * @param {SimilarityBlock} block The block.
 * @param {{ids: Set<string>, polygon: *, scope: string|null}|null} picked The selection, or null for none.
 */
export function drawSelection(block, picked) {
  if (block.selShown === picked) return;
  block.selShown = picked;
  block.page.onMapSelection?.(picked ? picked.ids.size : 0, picked ? [...picked.ids] : []);
  if (!picked) { fill(block.selHost); return; }
  const ids = [...picked.ids];
  const scope = picked.scope;
  const actions = block.page.actions ? block.page.actions(scope == null
    ? { scope: ALL, n: ids.length, name: t('sel.name'), label: t('scopeact.button'), ids, after: () => clearSelection(block) }
    : { scope, n: ids.length, name: scopeName(scope, infoOf(block)), label: t('scopeact.button') }) : null;
  const polygon = picked.polygon;
  fill(block.selHost, selectionBar(ids.length, {
    clear: () => clearSelection(block),
    view: () => (scope == null ? block.page.onSelection?.(ids) : block.page.onView?.(scope)),
    save: polygon ? () => block.drawTool.saveAs(polygon, ids) : null,
    annotate: block.page.onAnnotate ? () => block.page.onAnnotate(ids) : undefined,
  }, actions));
}
