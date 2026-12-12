// @ts-check
/* The compact similarity map beside the problems of the Curation step (#865, #1290): what stands out on it. The
 * images of the chosen problem are marked; with a drawn group as the scope, only its images among them (the gallery
 * combines both), or every image of the group without a problem, on a faded map. A group without an outline on this
 * map has its images ringed, as on the full map. */
import { drawnOf, scopeGroup } from './cluster_scope.js';
import { markedPoints } from './map_canvas.js';
import { t, tn } from '../shell/i18n.js';

/**
 * What the compact map shows.
 * @param {{ids?: string[], xy?: number[][]}|null} points The points of the map.
 * @param {string} scope The scope of the step.
 * @param {import('./cluster_scope.js').ScopeInfo} info The sizes on the map, with the drawn groups.
 * @param {Set<string>|null} problem The images of the chosen problem (null or empty: none).
 * @returns {{marked: Set<string>|null, look: {scope?: number|null, dim?: boolean, ring?: Set<string>|null},
 *   count: number, legend: string}} The images marked, the look of the map (see drawMap), how many marked images
 *   are on it and the legend under it.
 */
export function sideView(points, scope, info, problem) {
  const group = drawnOf(scope, info);
  if (problem && !problem.size) problem = null;
  if (!group) {
    const count = markedPoints(points, problem).length;
    return { marked: problem, look: { scope: scopeGroup(scope) }, count, legend: count ? tn('cur.side_map_marked', count) : t('cur.side_map_legend') };
  }
  const ids = new Set(group.ids || []);
  const stale = group.status !== 'ok';
  const marked = problem ? new Set([...problem].filter((id) => ids.has(id))) : stale ? null : ids;
  const count = markedPoints(points, marked).length;
  return {
    marked, look: { dim: true, ring: stale ? ids : null }, count,
    legend: problem ? tn('cur.side_map_marked', count) : t('cur.side_map_group', { name: group.name }),
  };
}
