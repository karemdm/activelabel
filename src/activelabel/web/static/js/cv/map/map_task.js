// @ts-check
/* The map of one task (#1293): the similarity map keeps its coordinates and clusters, and shows only the points of
 * the images of the task chosen; the grid of the Curation step, the sizes of the scopes and the actions on a scope
 * count only those images. The task is picked in the bar of the map, beside the scope; when it changes, the
 * selection of the grid keeps only the images of the new task and says how many left it. */
import { scopeQuery } from './cluster_scope.js';
import { taskPicker as pagedTaskPicker, tasksById } from '../../shell/task_picker.js';
import { api } from '../../shell/api.js';
import { el, fill } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { toastError } from '../../shell/toast.js';

/** The query that reads no task, only how many there are. */
const COUNT_ONLY = 'jobs=false&remote_state=false&limit=1';

/**
 * @typedef {{id: number, name: string, images: number}} TaskInfo A task of the project, as the server lists it.
 */

/**
 * The query part of a task, for the requests of the map.
 * @param {number|null} task The task, or null for every image.
 * @param {string} joiner `?` or `&`.
 * @returns {string} `task=N` after the joiner, or nothing.
 */
export function taskParam(task, joiner) {
  return task == null ? '' : `${joiner}task=${task}`;
}

/**
 * The filter of the grid for a scope of the map of a task.
 * @param {string} scope The scope.
 * @param {number|null} task The task, or null for every image.
 * @returns {{group: number|null, drawn: string|null, task?: number}} `group=`/`drawn=` and, for a task, `task=`.
 */
export function gridScope(scope, task) {
  return task == null ? scopeQuery(scope) : { ...scopeQuery(scope), task };
}

/**
 * The groups drawn on the map, each with the size it has in the task (the images of the task the map shows).
 * @param {import('./cluster_scope.js').DrawnInfo[]} drawn The groups, with the ids of their images.
 * @param {number|null} task The task, or null for every image.
 * @param {string[]} shown The ids of the points on the map of the task.
 * @returns {import('./cluster_scope.js').DrawnInfo[]} The groups; with no task, the same.
 */
export function drawnInTask(drawn, task, shown) {
  if (task == null) return drawn;
  const here = new Set(shown);
  return drawn.map((g) => ({ ...g, size: (g.ids || []).filter((id) => here.has(id)).length }));
}

/**
 * What the selection keeps when the task changes.
 * @param {Iterable<string>} selected The ids selected.
 * @param {Set<string>|null} inTask The images of the new task, or null for every image.
 * @returns {{kept: string[], dropped: number}} The ids kept and how many left the selection.
 */
export function keepInTask(selected, inTask) {
  const before = [...selected];
  const kept = inTask ? before.filter((id) => inTask.has(id)) : before;
  return { kept, dropped: before.length - kept.length };
}

/**
 * The images of a task.
 * @param {number} projectId The project.
 * @param {number} task The task.
 * @returns {Promise<Set<string>>} Their ids.
 */
async function taskIds(projectId, task) {
  const data = await api('GET', `/projects/${projectId}/images?status=all&task=${task}&ids_only=true&limit=1`);
  return new Set(data.ids || []);
}

/**
 * The task picker of the bar of the map: a search and a page of tasks at a time (shell/item_picker.js); hidden while the
 * project has a single task.
 * @param {{projectId: number, task: () => number|null, onChange: (task: number|null) => void}} o The project, the
 *   task in use and what runs when another is picked.
 * @returns {{node: HTMLElement, load: () => Promise<void>, draw: () => void, name: () => string}} The picker: `load`
 *   reads how many tasks there are (and the name of the one in use), `draw` shows the task in use and `name` gives its
 *   name ('' for every task).
 */
export function taskPicker(o) {
  const tp = { o, total: 0, names: /** @type {Map<number, string>} */ (new Map()), node: el('div', { class: 'sim-task', hidden: true }) };
  tp.picker = pagedTaskPicker({ projectId: o.projectId, id: 'sim-task', allText: t('maptask.all'),
    onPick: (task) => { if (task) tp.names.set(task.id, task.name); o.onChange(task ? task.id : null); } });
  fill(tp.node, tp.picker.node);
  return { node: tp.node, load: () => loadTasks(tp), draw: () => drawPicker(tp), name: () => tp.names.get(tp.o.task()) || '' };
}

/** Reads how many tasks the project has and the name of the task in use, then draws the picker. */
async function loadTasks(tp) {
  try { tp.total = Number((await api('GET', `/projects/${tp.o.projectId}/tasks?${COUNT_ONLY}`)).total) || 0; } catch (err) { tp.total = 0; }
  const use = tp.o.task();
  if (use != null && !tp.names.has(use)) {
    try { const [found] = await tasksById(tp.o.projectId, [use]); if (found) tp.names.set(use, found.name); } catch (err) { /* the picker shows the name once it is picked again */ }
  }
  drawPicker(tp);
}

/**
 * Shows the picker of the task (hidden with fewer than two tasks and none in use) with the one in use.
 * @param {any} tp The state of the picker.
 */
function drawPicker(tp) {
  const use = tp.o.task();
  tp.node.hidden = tp.total < 2 && use == null;
  tp.picker.setValue(use == null ? null : { name: tp.names.get(use) || `#${use}` });
}

/**
 * Shows another task: the map and the grid are read again, then the selection keeps only the images of the task.
 * @param {{projectId: number, grid: {selected: Set<string>, setSelected: (ids: string[]) => void},
 *   setTask: (task: number|null) => void, reload: () => Promise<void>, onKept?: (dropped: number) => void}} env The
 *   project, the grid, what keeps the task, what reads the map and the grid again and what learns, just before the
 *   selection is set again, how many images left it (the selection line says so).
 * @param {number|null} task The task, or null for every image.
 * @returns {Promise<number>} How many images left the selection.
 */
export async function changeTask(env, task) {
  let inTask = null;
  try { inTask = task == null ? null : await taskIds(env.projectId, task); } catch (err) { toastError(err); return 0; }
  const { kept, dropped } = keepInTask(env.grid.selected, inTask);
  env.setTask(task);
  await env.reload();
  if (env.onKept) env.onKept(dropped);
  env.grid.setSelected(kept);
  return dropped;
}
