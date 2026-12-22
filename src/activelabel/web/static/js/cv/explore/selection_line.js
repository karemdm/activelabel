// @ts-check
/* The scope and selection line above the grid of the Curation step (#1293): it names what the grid shows (the task
 * and the cluster or drawn group of the map) and how many images are selected and where they came from (picked on
 * the grid, every image of the filter, the images the analysis suggests, or the ones kept when the task changed,
 * with how many left the selection then), and the images picked on the map with the Box or the Lasso (#1739). It also
 * holds the two ways to select many images at once. */
import { ALL, scopeName } from '../map/cluster_scope.js';
import { api } from '../../shell/api.js';
import { el } from '../../shell/dom.js';
import { t, tn } from '../../shell/i18n.js';
import { onLanguage } from '../../shell/language.js';
import { toast, toastError } from '../../shell/toast.js';

/** Where a selection came from: picked on the grid, every image of the filter, the analysis, a change of task. */
export const SOURCES = ['grid', 'all', 'suggested', 'task'];

/**
 * The name of what the grid shows.
 * @param {string} task The name of the task ('' for every task).
 * @param {string} scope The scope of the map.
 * @param {import('../map/cluster_scope.js').ScopeInfo|null} info The sizes on the map (a drawn group is named there).
 * @param {string} [within] What else keeps the grid, as the border of two classes (#1740); '' for nothing.
 * @returns {string} "Task 2 · Cluster 1", "Cluster 1", "Task 2", "Border cat × lynx" or "every image".
 */
export function scopeLabel(task, scope, info, within = '') {
  const parts = [task, scope === ALL ? '' : scopeName(scope, info), within].filter(Boolean);
  return parts.length ? parts.join(' · ') : t('sel.everything');
}

/**
 * The text of the line.
 * @param {{scope: string, n: number, source: string, dropped: number, onMap?: number}} o What the grid shows, the
 *   images selected, where they came from, how many left the selection at the last change of task and how many are
 *   picked on the map (#1739).
 * @returns {string} The line.
 */
export function lineText(o) {
  const head = t('sel.scope', { scope: o.scope });
  const onMap = o.onMap ? tn('sel.on_map', o.onMap) : '';
  const chosen = o.n ? tn(`sel.from.${o.source}`, o.n) : onMap ? '' : t('sel.none');
  const left = o.source === 'task' && o.dropped ? ` ${tn('maptask.dropped', o.dropped)}` : '';
  return [head, `${chosen}${left}`, onMap].filter(Boolean).join(' ');
}

/**
 * The line.
 * @param {{scope: () => string}} o What the grid shows now (see {@link scopeLabel}).
 * @returns {{node: HTMLElement, from: (source: string, dropped?: number) => void, selected: (n: number) => void,
 *   map: (n: number) => void, draw: () => void}} The line: `from` says where the next selection comes from (else it
 *   was picked on the grid), `selected` draws it with the images selected now, `map` with the images picked on the
 *   map now, and `draw` again when what the grid shows changed (a search or a cluster, #1741).
 */
export function selectionLine(o) {
  const sl = { o, next: '', dropped: 0, source: 'grid', n: 0, onMap: 0, node: el('p', { class: 'muted sel-line', role: 'status', 'aria-live': 'polite' }) };
  const draw = () => { sl.node.textContent = lineText({ scope: o.scope(), n: sl.n, source: sl.source, dropped: sl.dropped, onMap: sl.onMap }); };
  onLanguage(sl.node, draw);   // the line joins several texts and the name of the scope: drawn again, not swapped
  return {
    node: sl.node,
    from: (source, dropped = 0) => { sl.next = source; sl.dropped = dropped; },
    selected: (n) => {
      if (sl.next) { sl.source = sl.next; sl.next = ''; } else if (sl.source !== 'grid') { sl.source = 'grid'; sl.dropped = 0; }
      sl.n = n;
      draw();
    },
    map: (n) => { sl.onMap = n; draw(); },
    draw,
  };
}

/**
 * Selects every image of the filter of the grid.
 * @param {{allIds: () => Promise<string[]|null>, setSelected: (ids: string[]) => void}} grid The grid.
 * @param {{from: (source: string) => void}} line The selection line.
 */
export async function selectAll(grid, line) {
  try {
    const ids = await grid.allIds();
    if (ids) { line.from('all'); grid.setSelected(ids); }   // null: the filter changed meanwhile, its selection is dropped
  } catch (err) { toastError(err); }
}

/**
 * The ids of the images the analysis suggests excluding, each once, from the answer by kind.
 * @param {{kinds?: Record<string, string[]>}|null} data The answer of the suggestions.
 * @returns {string[]} The ids.
 */
export function suggestedIds(data) {
  return [...new Set(Object.values((data && data.kinds) || {}).flat())];
}

/**
 * Selects the images the analysis suggests excluding.
 * @param {number} projectId The project.
 * @param {{setSelected: (ids: string[]) => void}} grid The grid.
 * @param {{from: (source: string) => void}} line The selection line.
 */
export async function selectSuggested(projectId, grid, line) {
  try {
    const ids = suggestedIds(await api('GET', `/projects/${projectId}/curation/suggested`));
    line.from('suggested');
    grid.setSelected(ids);
    toast(ids.length ? tn('cur.suggested_n', ids.length) : t('cur.suggested_none'), 'info', 4000);
  } catch (err) { toastError(err); }
}
