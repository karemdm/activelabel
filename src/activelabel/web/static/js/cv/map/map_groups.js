// @ts-check
/* The lists beside the similarity map: the clusters (#1289), one button per cluster, then the images without one,
 * a page at a time (#1740), and the groups drawn on the map (#1290); each row picks its scope, as the map does. One
 * Tab stop per list; the arrow keys move between its rows. */
import { ALL, NONE, clusterScope, drawnScope, scopeChoices, scopeGroup, scopeSwatch } from './cluster_scope.js';
import { GROUP_COLOURS, NO_GROUP, groupColour } from './map_canvas.js';
import { NAME_MAX, nameProblem } from './map_draw.js';
import { nameLimitNote } from '../../shell/name_limit.js';
import { columnHead, coverageCells, coverageVaries, orderControl, ordersOf, rankChoices, topCell } from './map_rank.js';
import { api } from '../../shell/api.js';
import { menuButton, once } from '../../shell/dialogs.js';
import { askTag } from './map_actions.js';
import { pager } from '../../shell/pager.js';
import { el, icon } from '../../shell/dom.js';
import { fullName } from '../../shell/explained.js';
import { num, t, tn } from '../../shell/i18n.js';
import { closeToast, toast, toastError } from '../../shell/toast.js';

/** How long the toast of a deleted group offers Undo (ms), as Continuous Learning's `UNDO_MS`. */
export const UNDO_MS = 8000;

/** Past this many groups, a field filters them by name. */
export const FILTER_FROM = 8;
/** The most groups a project has (the server says its own). */
export const GROUP_LIMIT = 50;
/** The rows of clusters on one page of the list (HDBSCAN can make many clusters, #1740). */
export const CLUSTER_PAGE = 20;

/**
 * @typedef {{projectId: number, info: import('./cluster_scope.js').ScopeInfo, typical: Map<number, string>,
 *   stats: Map<number, import('./map_rank.js').ClusterStat>, order: string, onOrder: (order: string) => void,
 *   onPick: (scope: string) => void, page?: number, onPage?: (page: number) => void}} ClusterListOptions The project,
 *   the sizes on the map, the typical image of each cluster, how much of each is annotated, the order of the rows (and
 *   what picks another), what a row does (the scope it picks; the scope already picked gives every image again), and
 *   the page shown (0-based; past the last one, the last) with what the pager does.
 */

/**
 * The rows of the list, in the order picked.
 * @param {ClusterListOptions} o The sizes on the map, how much of each cluster is annotated and the order.
 * @returns {{value: string, label: string, count: number, kind: string}[]} The rows.
 */
function clusterChoices(o) {
  return rankChoices(scopeChoices(o.info).filter((c) => c.kind === 'cluster' || c.kind === 'none'), o.stats, o.order);
}

/**
 * The page of the list a scope is on.
 * @param {ClusterListOptions} o The sizes on the map, how much of each cluster is annotated and the order.
 * @param {string} scope The scope.
 * @returns {number|null} The page (0-based), or null when the scope has no row.
 */
export function clusterPageOf(o, scope) {
  const at = clusterChoices(o).findIndex((c) => c.value === scope);
  return at < 0 ? null : Math.floor(at / CLUSTER_PAGE);
}

/**
 * The panel of the clusters: its title and one row per cluster (with the thumbnail of its typical image and its
 * dominant class), then the images without one, CLUSTER_PAGE rows at a time.
 * @param {ClusterListOptions} o What the list shows and does.
 * @returns {HTMLElement} The panel (draw its state with markRows).
 */
export function clusterList(o) {
  const choices = clusterChoices(o);
  const last = Math.max(0, Math.ceil(choices.length / CLUSTER_PAGE) - 1);
  const page = Math.min(Math.max(0, o.page || 0), last);
  const shown = choices.slice(page * CLUSTER_PAGE, (page + 1) * CLUSTER_PAGE);
  const coverage = coverageVaries(o.stats);
  const list = el('ul', { class: 'sim-rows', 'aria-label': t('scope.clusters'), onkeydown: moveFocus },
    shown.length ? columnHead(o.stats, coverage) : null,
    ...shown.map((c) => el('li', { class: `sim-row${c.count === 0 ? ' is-zero' : ''}`, 'data-scope': c.value },
      el('button', {
        type: 'button', class: 'sim-row-main tip-row', 'aria-pressed': 'false', tabindex: '-1',
        'aria-label': `${c.label}, ${tn('sim.images_n', c.count)}`,
        onclick: (e) => o.onPick(e.currentTarget.getAttribute('aria-pressed') === 'true' ? ALL : c.value),
      },
      scopeSwatch(c.value) || slot(),
      thumb(o, c.value) || slot(),
      fullName(el('span', { class: 'sim-row-name' }, c.label), c.label, null),
      topCell(statOf(o, c.value)) || slot(),
      (coverage ? coverageCells(statOf(o, c.value)).find(Boolean) : null) || slot(),
      el('span', { class: 'sim-row-count' }, num(c.count))))));
  const pages = choices.length > CLUSTER_PAGE && o.onPage ? pager({ page, size: CLUSTER_PAGE, total: choices.length, onGo: o.onPage, id: 'sim-cluster-pager' }) : null;
  return el('section', { class: 'sim-panel sim-clusters' },
    el('div', { class: 'sim-panel-head' }, el('h2', null, t('scope.clusters')),
      el('span', { class: 'count' }, num(choices.filter((c) => c.kind === 'cluster').length)),   // the clusters, as the summary counts them
      o.stats.size ? orderControl({ order: o.order, orders: ordersOf(o.stats), onOrder: o.onOrder }) : null),
    el('div', { class: 'sim-panel-body' }, noClusterNote(o.info), list, pages));
}

/**
 * What to do when "Clusters of any size" left every image without a cluster: a smaller size or a number of clusters.
 * @param {import('./cluster_scope.js').ScopeInfo|null|undefined} info The sizes on the map.
 * @returns {HTMLElement|null} The note, or null while some cluster has images or another grouping is in use.
 */
export function noClusterNote(info) {
  if (!info || info.clusters.length || !info.noise || !info.grouping || info.grouping.method !== 'hdbscan') return null;
  return el('p', { class: 'sim-note sim-rows-note', role: 'status' }, icon('info', 14),
    el('span', null, t('sim.regroup.none_found', { min: num(Number(info.grouping.min_size) || 0) })));
}

/** How much of a cluster is annotated and how mixed it is (the images without a cluster have the number -1). */
function statOf(o, scope) {
  return o.stats.get(scope === NONE ? NO_GROUP : /** @type {number} */ (scopeGroup(scope)));
}

/** An empty cell: a row without a swatch, thumbnail, class or coverage keeps its columns aligned with the others. */
function slot() {
  return el('span', { class: 'sim-slot', 'aria-hidden': 'true' });
}

/** The thumbnail of the typical image of a cluster (decorative: the row says the cluster). */
function thumb(o, scope) {
  const id = scope === NONE ? null : o.typical.get(/** @type {number} */ (scopeGroup(scope)));
  return id ? el('img', { class: 'sim-row-thumb', src: `/api/projects/${o.projectId}/images/${id}/thumb`, alt: '', loading: 'lazy', width: '28', height: '28' }) : null;
}

/**
 * The groups drawn on the map of a project, without the images that left it.
 * @param {number} projectId The project.
 * @param {boolean} [strict] Whether a failed read throws instead of giving no groups.
 * @returns {Promise<{groups: import('./cluster_scope.js').DrawnInfo[], limit: number}>} The groups and the most
 *   groups a project has (no groups when they cannot be read and `strict` is off).
 */
export async function loadDrawn(projectId, strict = false) {
  try {
    const answer = await api('GET', `/projects/${projectId}/curation/groups`);
    return { groups: (answer && answer.groups) || [], limit: (answer && answer.limit) || GROUP_LIMIT };
  } catch (err) {
    if (strict) throw err;   // the gallery keeps its filter when the read fails (#4380)
    return { groups: [], limit: GROUP_LIMIT };   // an older server, or the project went away: the map works without groups
  }
}

/**
 * @typedef {{info: import('./cluster_scope.js').ScopeInfo, onPick: (scope: string) => void,
 *   projectId: number, onChanged: (id: string) => void,
 *   onDeleted: (group: import('./cluster_scope.js').DrawnInfo) => void,
 *   onEdit: (group: import('./cluster_scope.js').DrawnInfo) => void,
 *   onView?: (group: import('./cluster_scope.js').DrawnInfo) => void, task?: () => number|null}} GroupListOptions
 *   The sizes on the map (with the groups), what a row does (as in clusterList), the project, what follows a group
 *   changed (renamed, colored, kept by its images or brought back by Undo) or deleted, what "Edit outline" and
 *   "Redraw" do, what "View images" does (#3989) and the task whose images "Create tag" tags (#1293).
 */

/**
 * The panel of the drawn groups: a square in the color of each, its name, its images and its state; a field filters
 * them by name past FILTER_FROM groups; without groups, the panel says how to make one (the Lasso, then "Save as group", #1739).
 * Each row has a menu (view its images; rename, also with F2; edit the outline, or draw it again when it is of an older
 * map; change the color; tag its images; delete, with Undo in the toast, #3989).
 * @param {GroupListOptions} o What the list shows and does.
 * @returns {HTMLElement} The panel (draw its state with markRows).
 */
export function drawnList(o) {
  const groups = o.info.drawn || [];
  const head = el('div', { class: 'sim-panel-head' }, el('h2', null, t('groups.title')), el('span', { class: 'count' }, num(groups.length)));
  if (!groups.length) {
    return el('section', { class: 'sim-panel sim-drawn' }, head,
      el('div', { class: 'sim-panel-body' }, el('p', { class: 'muted sim-empty' }, t('groups.empty')), el('p', { class: 'hint' }, t('groups.empty_hint'))));
  }
  const list = el('ul', { class: 'sim-rows', 'aria-label': t('groups.title'), onkeydown: moveFocus }, ...groups.map((g) => drawnRow(o, g)));
  const filter = groups.length > FILTER_FROM
    ? el('input', { type: 'search', class: 'sim-filter', 'aria-label': t('groups.filter'), placeholder: t('groups.filter'), oninput: (e) => filterRows(list, e.currentTarget.value) })
    : null;
  return el('section', { class: 'sim-panel sim-drawn' }, head, el('div', { class: 'sim-panel-body' }, filter, list));
}

/** One row of the drawn groups. */
function drawnRow(o, g) {
  const value = drawnScope(g.id);
  const li = el('li', { class: 'sim-row', 'data-scope': value });
  li.append(el('button', {
    type: 'button', class: 'sim-row-main tip-row', 'aria-pressed': 'false', tabindex: '-1',
    'aria-label': `${g.name}, ${tn('sim.images_n', g.size)}`,
    onclick: (e) => o.onPick(e.currentTarget.getAttribute('aria-pressed') === 'true' ? ALL : value),
    onkeydown: (e) => { if (e.key === 'F2') { e.preventDefault(); startRename(o, g, li); } },
  },
  scopeSwatch(value, o.info),
  fullName(el('span', { class: 'sim-row-name', translate: 'no' }, g.name), g.name, null),
  el('span', { class: 'sim-row-count' }, num(g.size))),
  menuButton('more', t('groups.actions', { name: g.name }), () => groupActions(o, g, li), 'sim-row-menu'));
  return li;
}

/** The actions of the menu of a group, in the order of the menu of a region of Continuous Learning (#3989). */
function groupActions(o, g, li) {
  return [
    o.onView ? { label: t('groups.view'), onclick: () => o.onView?.(g) } : null,
    { label: t('groups.rename'), onclick: () => startRename(o, g, li) },
    { label: t('groups.edit_outline'), onclick: () => o.onEdit(g) },
    { label: t('groups.change_colour'), onclick: () => showColours(o, g, li) },
    { label: t('groups.tag'), onclick: () => askTag({ projectId: o.projectId, task: o.task }, { scope: drawnScope(g.id), n: g.size, name: g.name, label: '' }) },
    { label: t('groups.delete'), onclick: () => removeGroup(o, g) },
  ].filter(Boolean);
}

/**
 * Changes a group on the server.
 * @param {number} projectId The project.
 * @param {string} id The group.
 * @param {object} fields The fields to change (`name`, `color_index` or `polygon`).
 * @returns {Promise<*>} The group changed.
 */
export function changeGroup(projectId, id, fields) {
  return api('PATCH', `/projects/${projectId}/curation/groups/${encodeURIComponent(id)}`, { json: fields });
}

/** Renames a group in its row: Enter saves, Esc (or leaving the field) cancels; a name refused is said under it. */
function startRename(o, g, li) {
  const main = /** @type {HTMLElement} */ (li.querySelector('.sim-row-main'));
  const errorId = `grp-rename-${g.id}`;
  const input = el('input', { type: 'text', class: 'sim-rename', value: g.name, maxlength: String(NAME_MAX), autocomplete: 'off', 'aria-label': t('groups.rename_label', { name: g.name }), 'aria-describedby': errorId });
  const error = el('span', { class: 'sim-rename-error', id: errorId, role: 'alert', hidden: true });
  const box = el('div', { class: 'sim-rename-box' }, scopeSwatch(drawnScope(g.id), o.info), input, nameLimitNote(input, NAME_MAX), error);
  const state = { busy: false };
  const stop = () => { if (box.isConnected) { box.replaceWith(main); main.focus(); } };
  const fail = (text) => { error.textContent = text; error.hidden = false; input.setAttribute('aria-invalid', 'true'); };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); stop(); }
    if (e.key === 'Enter') { e.preventDefault(); saveName(o, g, input.value, { state, fail, stop }); }
  });
  input.addEventListener('input', () => { error.hidden = true; input.removeAttribute('aria-invalid'); });
  input.addEventListener('blur', () => { if (!state.busy) stop(); });
  main.replaceWith(box);
  input.focus();
  input.select();
}

/** Saves a new name (refused here as the server would refuse it). */
async function saveName(o, g, value, { state, fail, stop }) {
  const problem = nameProblem(value, o.info.drawn || [], g.id);
  if (problem) { fail(problem); return; }
  if (value.trim() === g.name) { stop(); return; }
  state.busy = true;
  try {
    await changeGroup(o.projectId, g.id, { name: value.trim() });
    o.onChanged(g.id);
  } catch (err) {
    state.busy = false;
    if (err.code === 'group_name_taken') fail(t('error.group_name_taken')); else toastError(err);
  }
}

/** The eight colors under the row of a group: a click recolors it, Esc closes them. */
function showColours(o, g, li) {
  li.querySelector('.sim-row-colours')?.remove();
  const close = () => { box.remove(); /** @type {HTMLElement} */ (li.querySelector('.sim-row-menu')).focus(); };
  const box = el('div', {
    class: 'sim-row-colours', role: 'group', 'aria-label': t('groups.change_colour'),
    onkeydown: (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } },
  }, ...Array.from({ length: GROUP_COLOURS }, (_, c) => el('button', {
    type: 'button', class: 'sim-colour-btn', style: `--c:${groupColour(c)}`, 'aria-pressed': String(c === g.color_index),
    'aria-label': t('groups.colour_n', { n: String(c + 1) }), onclick: () => recolour(o, g, c),
  })));
  li.append(box);
  /** @type {HTMLElement} */ (box.querySelector('[aria-pressed="true"]') || box.firstElementChild).focus();
}

/**
 * Gives a group another color and tells the page; a failure shows as a toast.
 * @param {any} o The options of the list.
 * @param {any} g The group.
 * @param {number} colour The index of the color.
 * @returns {Promise<void>} Resolves when done.
 */
async function recolour(o, g, colour) {
  try {
    await changeGroup(o.projectId, g.id, { color_index: colour });
    o.onChanged(g.id);
  } catch (err) { toastError(err); }
}

/**
 * Deletes a group at once, with Undo in the toast for UNDO_MS (#3989, as Continuous Learning's `removeRegion`): the
 * images never change, so there is nothing to confirm. One deleted already counts as deleted.
 * @param {GroupListOptions} o The options of the list.
 * @param {import('./cluster_scope.js').DrawnInfo} g The group.
 * @returns {Promise<void>} Settles when the group is gone.
 */
async function removeGroup(o, g) {
  try {
    await api('DELETE', `/projects/${o.projectId}/curation/groups/${encodeURIComponent(g.id)}`);
  } catch (err) {
    if (err.status !== 404) { toastError(err); return; }
  }
  const undo = el('button', { type: 'button', class: 'btn small', 'data-act': 'undo-delete-group', onclick: once((button) => undoDelete(o, g, button)) }, t('bulk.undo'));
  toast(el('span', null, t('groups.deleted', { name: g.name }), ' ', undo), 'success', UNDO_MS);
  o.onDeleted(g);
}

/**
 * Brings a deleted group back: the same name, color, outline and images.
 * @param {GroupListOptions} o The options of the list.
 * @param {import('./cluster_scope.js').DrawnInfo} g The group deleted.
 * @param {HTMLElement} button The Undo of its toast (the toast closes).
 * @returns {Promise<void>} Settles when the group is back.
 */
async function undoDelete(o, g, button) {
  closeToast(button);
  try {
    const back = await api('POST', `/projects/${o.projectId}/curation/groups`, { json: { name: g.name, color_index: g.color_index, polygon: g.polygon || [], ids: g.ids || [] } });
    toast(t('groups.restored', { name: g.name }), 'success', 4000);
    o.onChanged(back.id);
  } catch (err) { toastError(err); }
}

/**
 * Puts the focus on the row of a scope (after the list is drawn again).
 * @param {HTMLElement|null} panel The panel of the lists.
 * @param {string} scope The scope of the row.
 */
export function focusRow(panel, scope) {
  const row = panel && [...panel.querySelectorAll('.sim-row')].find((r) => r.getAttribute('data-scope') === scope);
  if (row) /** @type {HTMLElement} */ (row.querySelector('.sim-row-main')).focus();
}

/**
 * Puts the focus on a row after a group is deleted: the first drawn group left, else the first cluster.
 * @param {HTMLElement|null} panel The panel of the lists, drawn again.
 * @returns {HTMLElement|null} The row button that took the focus, if any.
 */
export function focusAfterDelete(panel) {
  const next = panel && /** @type {HTMLElement|null} */ (panel.querySelector('.sim-drawn .sim-row-main') || panel.querySelector('.sim-row-main'));
  if (next) next.focus();
  return next;
}

/** Hides the rows whose name does not have the text typed (case is not looked at). */
function filterRows(list, text) {
  const wanted = text.trim().toLocaleLowerCase();
  for (const row of list.querySelectorAll('.sim-row')) {
    row.hidden = Boolean(wanted) && !row.querySelector('.sim-row-name').textContent.toLocaleLowerCase().includes(wanted);
  }
}

/**
 * Marks the scope picked and the group under the pointer of the map on the rows (without drawing them again, so the
 * focus stays). In each list, the picked row, else the first, is the Tab stop.
 * @param {HTMLElement} panel The panel of clusterList or drawnList, or an element holding both.
 * @param {string} scope The scope in use.
 * @param {number|null} hover The group under the pointer (-1: without a group; null: none).
 */
export function markRows(panel, scope, hover) {
  const hovered = hover == null ? '' : hover === -1 ? NONE : clusterScope(hover);
  for (const list of panel.querySelectorAll('.sim-rows')) markList(list, scope, hovered);
}

/** markRows on one list. */
function markList(list, scope, hovered) {
  const rows = [...list.querySelectorAll('.sim-row')];
  const stop = rows.find((r) => r.getAttribute('data-scope') === scope) || rows[0];
  for (const row of rows) {
    const value = row.getAttribute('data-scope');
    const button = /** @type {HTMLElement} */ (row.querySelector('.sim-row-main'));
    row.classList.toggle('is-selected', value === scope);
    row.classList.toggle('is-hover', value === hovered);
    if (!button) continue;   // a row being renamed has a field instead
    button.setAttribute('aria-pressed', String(value === scope));
    button.setAttribute('tabindex', row === stop ? '0' : '-1');
  }
}

/** The arrow keys move the focus between the rows shown (and the Tab stop with it); Home and End go to the ends. */
function moveFocus(e) {
  const buttons = /** @type {HTMLElement[]} */ ([.../** @type {HTMLElement} */ (e.currentTarget).querySelectorAll('.sim-row:not([hidden]) .sim-row-main')]);
  const at = buttons.indexOf(/** @type {HTMLElement} */ (document.activeElement));
  const next = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: buttons.length - 1 }[e.key];
  if (next == null || at < 0 || !buttons[next]) return;
  e.preventDefault();
  buttons[at].setAttribute('tabindex', '-1');
  buttons[next].setAttribute('tabindex', '0');
  buttons[next].focus();
}
