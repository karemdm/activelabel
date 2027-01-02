// @ts-check
/* The scope and selection line above the grid of the Curation step (#1293): it names what the grid shows (the task
 * and the cluster or drawn group of the map) and how many images are selected and where they came from (picked on
 * the grid, every image of the filter, the images the analysis suggests, or the ones kept when the task changed,
 * with how many left the selection then), and the images picked on the map with the Box or the Lasso (#1739). It also
 * holds the ways to select many images at once. */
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
 * What a selection holds, as in the Continuous Learning (#3977): the images annotated, not annotated and waiting for the
 * review of a pre-annotation, then how many classes they have; the parts at zero are left out.
 * @param {{size?: number, annotated?: number, preannotated?: number, mix?: {classes?: object[], others?: {count?: number}}}|null} s
 *   The summary of the selection, as `/curation/selection/summary` answers it (`annotated` is a fraction).
 * @returns {string} "4 annotated, 6 not annotated, 1 pre-annotated; 2 classes", or '' with no image.
 */
export function partsText(s) {
  const size = (s && s.size) || 0;
  if (!s || !size) return '';
  const done = Math.round((s.annotated || 0) * size);
  const pre = s.preannotated || 0;
  const none = Math.max(0, size - done - pre);
  const parts = [
    done ? tn('sel.part_annotated', done) : '',
    none ? tn('sel.part_unannotated', none) : '',
    pre ? tn('sel.part_pre', pre) : '',
  ].filter(Boolean).join(', ');
  const classes = s.mix ? (s.mix.classes || []).length + ((s.mix.others && s.mix.others.count) || 0) : 0;
  return classes ? `${parts}; ${tn('sel.part_classes', classes)}` : parts;
}

/**
 * The text of the line.
 * @param {{scope: string, n: number, source: string, dropped: number, onMap?: number, shown?: {name: string, n: number}|null,
 *   parts?: string}} o What the grid shows, the images selected, where they came from, how many left the selection at
 *   the last change of task and how many are picked on the map (#1739); the grid ticks win over the map, as in the
 *   actions (#3975). `shown` is the tile the grid shows with its images and `parts` what the selection holds (#3977).
 * @returns {string} The line.
 */
export function lineText(o) {
  const shown = o.shown && o.shown.name ? o.shown : null;
  const picked = o.n || o.onMap;
  /* nothing ticked: the tile the grid shows is the selection offered, as in the Continuous Learning; with images
     ticked the tile joins the scope ("every image" gives way to it) and the selection is the images ticked (#3977) */
  const scope = shown && picked ? [o.scope === t('sel.everything') ? '' : o.scope, shown.name].filter(Boolean).join(' · ') : o.scope;
  const head = t('sel.scope', { scope });
  const onMap = o.onMap ? tn('sel.on_map', o.onMap) : '';
  const nothing = shown ? tn('sel.shown', shown.n, { name: shown.name }) : t('sel.none');
  const chosen = o.n ? tn(`sel.from.${o.source}`, o.n) : onMap ? '' : nothing;
  const left = o.source === 'task' && o.dropped ? ` ${tn('maptask.dropped', o.dropped)}` : '';
  const parts = picked && o.parts ? `${o.parts}.` : '';
  return [head, `${chosen}${left}`, o.n ? '' : onMap, parts].filter(Boolean).join(' ');
}

/**
 * The line.
 * @param {{scope: () => string, shown?: () => ({name: string, n: number}|null)}} o What the grid shows now (see
 *   {@link scopeLabel}) and the tile it shows with its images (none: no tile).
 * @returns {{node: HTMLElement, from: (source: string, dropped?: number) => void, selected: (n: number) => void,
 *   map: (n: number) => void, parts: (text: string) => void, draw: () => void}} The line: `from` says where the next
 *   selection comes from (else it was picked on the grid), `selected` draws it with the images selected now, `map` with
 *   the images picked on the map now, `parts` with what the selection holds (#3977), and `draw` again when what the
 *   grid shows changed (a search or a cluster, #1741).
 */
export function selectionLine(o) {
  const sl = { o, next: '', dropped: 0, source: 'grid', n: 0, onMap: 0, parts: '', node: el('p', { class: 'muted sel-line', role: 'status', 'aria-live': 'polite' }) };
  const draw = () => { sl.node.textContent = lineText({ scope: o.scope(), n: sl.n, source: sl.source, dropped: sl.dropped, onMap: sl.onMap, shown: o.shown ? o.shown() : null, parts: sl.parts }); };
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
    parts: (text) => { sl.parts = text; draw(); },
    draw,
  };
}

/**
 * Reads what a selection holds and writes it on the line (#3977); an answer that comes after the selection changed
 * again is dropped. `onData` takes the summary read (null while there is none), for the counts of the buttons (#4574).
 * @param {{projectId: number, line: {parts: (text: string) => void}, last?: string, onData?: (data: object|null) => void}} o
 *   The project, the line, the key of the selection read last (kept here) and what takes the summary.
 * @param {string[]} ids The images of the selection.
 * @param {number|null} task The task whose images count (none: every image).
 * @returns {Promise<void>}
 */
export async function readParts(o, ids, task) {
  const key = `${task ?? ''}|${ids.join(',')}`;
  if (key === o.last) return;
  o.last = key;
  o.line.parts('');   // the counts of the selection before are gone
  if (o.onData) o.onData(null);
  if (!ids.length) return;
  try {
    const data = await api('POST', `/projects/${o.projectId}/curation/selection/summary`, { json: { ids, task } });
    if (o.last === key) { o.line.parts(partsText(data)); if (o.onData) o.onData(data); }
  } catch { if (o.last === key) o.last = ''; }   // the line keeps the counts it has: the composition is extra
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
 * @param {string} [query] What the grid shows, as the query of the request ("?task=2&issue=blurry", #4115): only
 *   the suggestions among those images are selected; empty for every image.
 */
export async function selectSuggested(projectId, grid, line, query = '') {
  try {
    const ids = suggestedIds(await api('GET', `/projects/${projectId}/curation/suggested${query}`));
    line.from('suggested');
    grid.setSelected(ids);
    toast(ids.length ? tn('cur.suggested_n', ids.length) : t('cur.suggested_none'), 'info', 4000);
  } catch (err) { toastError(err); }
}
