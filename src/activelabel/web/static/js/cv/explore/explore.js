// @ts-check
/* The map part of Curation (#3973, before #1397's Explore step): what the image embeddings show. The similarity map with
 * its clusters and its side column, the text search, the groups of similar images and the uniqueness.
 * It has no grid of its own: a cluster, a drawn group, a search, the neighbors of an image or the border of two classes
 * become what the one grid of Curation shows (`query`), and Curation tells it when a check takes their place. */
import { borderChip, borderText, classPairsBlock } from './class_pairs.js';
import { ALL, NONE, clusterScope, drawnScope, scopeCluster, scopeDrawn, scopeExists, scopeGone, scopeName, scopeRow } from '../map/cluster_scope.js';
import { exploreScopeFromSearch, exploreScopeToUrl } from './explore_address.js';
import { excludeScope, scopeActions } from '../map/map_actions.js';
import { annotateImages } from '../annotations/annotate_selection.js';
import { placeOf } from '../annotator/annotator_queue.js';
import { openMapGallery, scopeImageIds } from '../map/map_gallery.js';
import { gridScope } from '../map/map_task.js';
import { scopeLabel } from './selection_line.js';
import { similarBandBlock } from '../map/similar_band.js';
import { similarityBlock } from '../map/similarity.js';
import { filterText, textSearchBlock } from './text_search.js';
import { uniquenessBlock } from './uniqueness.js';
import { videoClipsBlock } from './video_clips.js';
import { openLightbox } from '../images/lightbox.js';
import { el, fill } from '../../shell/dom.js';
import { scrollToNode } from '../../shell/motion.js';
import { num, t, tn } from '../../shell/i18n.js';
import { onLanguage } from '../../shell/language.js';
import { toast, toastError } from '../../shell/toast.js';
import { can } from '../../shell/capabilities.js';

/** The image-text model the text search offers to compute the map with when the map cannot read text (#1741). */
const TEXT_MODEL = 'clip_vit_b32';

/** The images of a selection drawn on the map the grid shows at once: the list of images takes this many ids. */
export const PICKED_MAX = 500;

/**
 * The query of the grid for what the map part shows: the neighbors of an image, the border of a pair of classes or a
 * group of similar images first, then a text search, then the images selected on the map (#3975: one selection, the
 * map's is the grid's), then a cluster or a drawn group; always within the task.
 * @param {{similar: {id?: string, pair?: {a: string, b: string, border: string[]}, group?: string[], leak?: boolean}|null, textFilter: object|null,
 *   scope: string, task: number|null, picked?: string[]}} o What the map part shows now (`picked`: the images selected
 *   on the map with the Box, the Lasso or a round, outside a cluster).
 * @returns {object|null} The query of the grid (see grid.js), or null when the map part shows nothing of its own.
 */
export function exploreQuery(o) {
  const within = gridScope(o.scope, o.task);
  const emptyText = t('cur.no_match');
  if (o.similar) return { status: 'active', ...within, ...(o.similar.pair ? { ids: o.similar.pair.border } : o.similar.group ? { ids: o.similar.group } : { similar: o.similar.id }), emptyText };
  if (o.textFilter) return { ...o.textFilter, ...within, emptyText };
  if (o.scope === ALL && o.picked && o.picked.length) return { status: 'active', ...within, ids: o.picked.slice(0, PICKED_MAX), emptyText };
  if (o.scope !== ALL) return { status: 'active', ...within, emptyText };
  return null;
}

/**
 * What Curation gives the map part: the one grid and what follows a change.
 * @typedef {object} ExploreHost
 * @property {() => any} grid The grid of the screen (images/grid.js).
 * @property {() => number|null} task The task the screen is limited to (null: every image).
 * @property {() => string} taskName The name of that task ('' for every task).
 * @property {() => void} source The map part changed what the grid shows (a cluster, a search, similar images).
 * @property {(n: number) => void} mapPicked How many images are selected on the map now.
 * @property {(id: string, n: number|null) => void} count The count of a tile of the map part (`similar`).
 * @property {() => Promise<void>} after The images changed (excluded, tagged): the screen reads them again.
 * @property {(scope: string, name: string, task: number|null) => void} checkLabels Opens the label check on a scope.
 */

/**
 * What the project page gives the steps.
 * @typedef {object} ExplorePage
 * @property {Record<string, any>} ctx The context the steps share.
 * @property {number} projectId The project.
 * @property {() => void} renderStepper Draws the step bar again.
 * @property {() => void} refreshProject Reads the project again.
 * @property {(job: {id?: string}) => Promise<void>|void} jobStarted Tells the page a job started.
 * @property {(tab: string, keep?: boolean) => void} showTab Opens another step.
 */

/**
 * What the map part keeps: the page's fields, its blocks, the map it read and what it gives the grid.
 * @typedef {object} ExploreState
 * @property {ExplorePage} page What the project page gives the steps.
 * @property {ExploreHost} host What Curation gives the map part.
 * @property {Record<string, any>} ctx The context the steps share.
 * @property {number} projectId The project.
 * @property {HTMLElement} node The map.
 * @property {{id?: string, name?: string, pair?: {a: string, b: string, border: string[]}, group?: string[], leak?: boolean}|null} similar The neighbors of an image, the border of two classes or a group of similar images.
 * @property {Record<string, any>|null} textFilter A text search or the images of one zero-shot class.
 * @property {string} mapKey The map and its model: the text search and the class pairs depend on them.
 * @property {string} scope The cluster or drawn group the grid shows.
 * @property {number|null} task The task whose map and images are shown (null: every image).
 * @property {import('../map/cluster_scope.js').ScopeInfo} mapInfo What the map says of its clusters.
 * @property {Promise<void>|null} mapPromise The reading of the map, once asked.
 * @property {boolean} mapDone Whether the map was read.
 * @property {string} [mapMade] The map and its version at the last reading (undefined before the first).
 * @property {(() => void)[]} listeners What to tell when the map changes.
 * @property {string[]} picked The images selected on the map: the one selection of the screen (#3975).
 * @property {HTMLElement} similarBox The line that says which image the neighbors are of.
 * @property {HTMLElement} sideSlot The place above the lists beside the map where Curation puts its selection line (#4114).
 * @property {HTMLElement} filterLine The lines above the grid: the neighbors and the search.
 * @property {import('../map/map_actions.js').ActionsEnv} actionsEnv What the actions on a scope need.
 * @property {ReturnType<typeof scopeActions>} scopeActions The Actions menu of a selection, without Exclude: the bar has it (#3974).
 * @property {ReturnType<typeof scopeRow>} mapScope The scope picker in the bar of the map.
 * @property {ReturnType<typeof uniquenessBlock>} uniq The uniqueness block.
 * @property {ReturnType<typeof similarBandBlock>} similarBand The block of similar images.
 * @property {ReturnType<typeof videoClipsBlock>} videoClips The video block.
 * @property {ReturnType<typeof textSearchBlock>} txt The text search block.
 * @property {ReturnType<typeof similarityBlock>} sim The similarity map block.
 * @property {ReturnType<typeof classPairsBlock>} pairs The class pairs block.
 * @property {{node: HTMLElement, mounted: boolean, [fn: string]: any}} panel What Curation calls.
 */

/**
 * The map part of Curation.
 * @param {ExplorePage} page What the project page gives the steps.
 * @param {ExploreHost} host What Curation gives the map part.
 * @returns {{node: HTMLElement, mounted: boolean, [fn: string]: any}} The part: its `node` (the map), `pairsNode`
 *   (the pairs of classes, after the grid), `sideSlot` (the place of the selection line beside the map), `searchNode`,
 *   `filterLine`, `similarNode`, `uniqNodes`, `escapeMap`, `mounted`, `mount`, `refresh`, `query`, `uniqQuery`,
 *   `clearSource`, `sourceText`, `gridLoaded`, `setTask`, `showBand`, and what the other steps use of the map:
 *   `loadMap(force)`, `mapRead()`, `mapReady()`, `mapBusy()`, `mapStatus()`, `points()`, `mapInfo()`,
 *   `compute(button)`, `onMap(fn)`, `showSimilar(image)`, `showPicks(ids)` and `showGroup(ids, leak)`.
 */
export function explorePanel(page, host) {
  /** @type {Partial<ExploreState>} */
  const init = {
    page, host, ctx: page.ctx, projectId: page.projectId,
    similar: null, // {id, name}: the neighbors of an image (#613); {pair}: the border of two classes (#969)
    textFilter: null, // a text search or the images of one zero-shot class (#624)
    mapKey: '', // the map and its model: the text search and the class pairs depend on them
    scope: exploreScopeFromSearch(window.location.search), // the cluster or drawn group the grid shows (#1288), see cluster_scope.js; a reload keeps it in the address (#2440)
    task: host.task(), // the task of the screen (#1293; null: every image)
    mapInfo: { total: 0, clusters: [], noise: 0 },
    mapPromise: null,
    mapDone: false,
    listeners: [],
    picked: [], // the images selected on the map, the one selection of the screen (#3975)
    similarBox: el('div', { class: 'similar-line', hidden: true, 'aria-live': 'polite' }),
    sideSlot: el('div', { class: 'sim-sel' }), // the place of the selection line in the side column of the map (#4114)
  };
  const state = /** @type {ExploreState} */ (init);
  buildBlocks(state);
  buildMapBlock(state);
  buildPanel(state);
  return state.panel;
}

/**
 * Makes the blocks of the part around the map: the scope picker, the text search, the uniqueness and the others.
 * @param {ExploreState} state The part.
 */
function buildBlocks(state) {
  state.actionsEnv = { projectId: state.projectId, task: () => state.task, onDone: () => state.host.after(), onCheck: (scope, name) => state.host.checkLabels(scope, name, state.task) };
  state.scopeActions = scopeActions(state.actionsEnv, false);
  state.mapScope = scopeRow({ id: 'sim-scope', bar: true, onChange: (scope) => setScope(state, scope) }); // the scope, in the bar of the map
  state.uniq = uniquenessBlock({ projectId: state.projectId, compute: (button) => state.sim.compute(button), onChange: () => { state.host.grid().reload(); state.videoClips.load(); } });
  state.similarBand = similarBandBlock({
    projectId: state.projectId, deferred: true, compute: (button) => state.sim.compute(button), show: (ids) => showGroup(state, ids), changed: () => state.host.after(),
    onCount: (n) => state.host.count('similar', n),
    onOpen: (items, i) => openLightbox(state.projectId, items, i, { similar: state.sim.ready() ? (img) => showSimilar(state, img) : null, changed: () => state.host.after() }),
  });
  state.videoClips = videoClipsBlock({
    projectId: state.projectId, ctx: state.ctx, jobStarted: state.page.jobStarted, onChange: () => state.host.after(),
    openImages: (ids, text) => { state.ctx.panels.images.showIds(ids, null, text); state.page.showTab('images', true); },
  });
  state.txt = textSearchBlock({
    ...state.page, changed: () => state.host.after(),
    recompute: async (button) => { await state.sim.compute(button, TEXT_MODEL); state.txt.load(); },   // the block reads again: it shows the map being made, not the old message
    isOpen: () => false,   // a search of before stays in its block: the screen opens on its checks (#3973)
    onFilter: (q) => {
      state.textFilter = q;
      if (q) { state.similar = null; drawSimilar(state); }
      state.host.source();
    },
  });
}

/**
 * Makes the similarity map and the pairs of classes it mixes up.
 * @param {ExploreState} state The part.
 */
function buildMapBlock(state) {
  state.sim = similarityBlock({
    ...state.page,
    tools: el('div', { class: 'sim-bar' }, state.mapScope.node), task: () => state.task, sideSlot: state.sideSlot,
    onCheck: (scope, name) => state.host.checkLabels(scope, name, state.task),
    scope: () => state.scope,
    onScope: (scope) => setScope(state, scope),
    onMapSelection: (n, ids) => takePicks(state, ids || []),
    onGallery: (scope) => openGallery(state, scope),
    onOpen: (image) => openLightbox(state.projectId, [image], 0),
    onMap: (info) => takeMap(state, info),
  });
  state.pairs = classPairsBlock({ projectId: state.projectId, busy: () => state.sim.busy(), onPair: (pair) => showSimilar(state, { pair }) });
}

/**
 * Fills the part's nodes and makes the part Curation calls.
 * @param {ExploreState} state The part.
 */
function buildPanel(state) {
  state.node = el('div', { class: 'cur-map', id: 'cur-map' }, state.sim.node);   // the pairs of classes go after the grid (#4114)
  state.filterLine = el('div', { class: 'cur-filter-lines' }, state.similarBox, state.txt.filterLine);
  onLanguage(state.filterLine, () => drawSimilar(state));   // the line names the image and the count
  state.panel = {
    node: state.node,
    pairsNode: state.pairs.node,
    sideSlot: state.sideSlot,
    searchNode: state.txt.node,
    filterLine: state.filterLine,
    similarNode: state.similarBand.node,
    uniqNodes: [state.uniq.node, state.uniq.controls, state.videoClips.node],
    escapeMap: state.sim,
    mounted: false,
    mount: () => Promise.allSettled([loadMap(state), state.uniq.load(), state.videoClips.load(), state.txt.load(), loadPairs(state), reloadBand(state)]),
    refresh: () => { loadMap(state, true); state.uniq.load(); state.videoClips.load(); state.txt.load(); loadPairs(state); reloadBand(state); },
    query: () => exploreQuery({ similar: state.similar, textFilter: state.textFilter, scope: state.scope, task: state.task, picked: state.picked }),
    picked: () => (state.similar || state.textFilter ? [] : state.picked.slice()),   // the selection the grid shows, if it shows it
    dropPicks: () => { if (state.scope === ALL && state.picked.length) state.sim.clearSelection(); },
    clearPicks: () => state.sim.clearSelection(),   // the × of the bar, as Esc on the map (a cluster leaves its scope)
    actionsMenu: (ids, fromMap, open) => state.scopeActions({ ...actionScope(state, ids, fromMap), label: t('scopeact.button'), open }),
    excludeScope: () => excludeMapScope(state),
    mapScope: () => (state.scope === ALL || state.similar || state.textFilter ? '' : scopeName(state.scope, state.mapInfo)),   // the cluster or drawn group "Exclude" can name (#3977)
    view: (ids, fromMap) => (fromMap && state.scope !== ALL ? openGallery(state, state.scope) : showGallery(state, ids, t('sel.gallery_title'), {})),
    annotate: (ids) => annotateSelection(state, ids),
    uniqQuery: () => state.uniq.query(),
    clearSource: () => clearSource(state),
    sourceText: () => scopeLabel(state.host.taskName(), state.scope, state.mapInfo, gridFilterText(state)),
    gridLoaded: (total) => state.txt.shown(total),
    setTask: (task) => { state.task = task; if (state.panel.mounted) state.sim.load(); },
    showBand: () => state.similarBand.show(),
    loadMap: (force = false) => loadMap(state, force),
    mapRead: () => state.mapDone,
    mapReady: () => state.sim.ready(),
    mapBusy: () => state.sim.busy(),
    mapStatus: () => state.sim.status(),
    points: () => state.sim.points(),
    mapInfo: () => state.mapInfo,
    mapVersion: () => state.mapMade || '',   // changes when the map is computed again (#4574)
    compute: (button) => state.sim.compute(button),
    onMap: (fn) => { state.listeners.push(fn); },
    showSimilar: (img) => showSimilar(state, img),
    showPicks: (ids) => showPicks(state, ids),
    showGroup: (ids, leak) => showGroup(state, ids, leak),   // Select group of the Leaks tile (#4117)
  };
}

/**
 * What else keeps the grid besides the task and the scope, for the scope line: the border of two classes (#1740), a
 * text search or a zero-shot class (#1741).
 * @param {ExploreState} state The part.
 * @returns {string} The text ('' when nothing else keeps it).
 */
function gridFilterText(state) {
  if (state.similar && state.similar.pair) return t('cpair.border_scope', { a: state.similar.pair.a, b: state.similar.pair.b });
  if (!state.similar && !state.textFilter && state.scope === ALL && state.picked.length) return t('sel.name');
  return state.similar ? '' : filterText(state.textFilter);
}

/**
 * The selection of the map changed (a cluster, the Box, the Lasso, a round): it is the selection of the screen, so a
 * selection drawn outside a cluster fills the grid (#3975), and the actions of the grid count it.
 * @param {ExploreState} state The part.
 * @param {string[]} ids The images selected on the map (none: the selection was cleared).
 */
function takePicks(state, ids) {
  const had = state.picked.length > 0;
  state.picked = ids;
  state.host.mapPicked(ids.length);
  if (state.scope === ALL && (had || ids.length)) state.host.source();   // a cluster sends its scope itself
}

/**
 * A check of Curation took the grid: the cluster, the search and the similar images are let go, so the grid shows one
 * thing (#3973), and the selection of the map with them (one selection, #3975).
 * @param {ExploreState} state The part.
 * @returns {boolean} Whether the part showed something of its own.
 */
function clearSource(state) {
  const had = state.scope !== ALL || !!state.similar || !!state.textFilter || state.picked.length > 0;
  state.similar = null;
  state.textFilter = null;
  state.txt.clear();
  drawSimilar(state);
  if (state.picked.length && state.scope === ALL) { state.picked = []; state.sim.clearSelection(); }   // one selection: the check replaces it (#3975)
  if (state.scope !== ALL) { state.scope = ALL; exploreScopeToUrl(ALL); drawScopes(state); state.sim.refresh(); }
  return had;
}

/**
 * Reads the map once (another step may ask first: Annotations shows its preview), or again with `force`.
 * @param {ExploreState} state The part.
 * @param {boolean} [force] Read it again even when it was read.
 * @returns {Promise<void>} Settles when the map was read.
 */
function loadMap(state, force = false) {
  if (state.mapPromise && !force) return state.mapPromise;
  state.mapPromise = state.sim.load().finally(() => { state.mapDone = true; drawBand(state); tell(state); });
  return state.mapPromise;
}
/** Tells the other parts that the map changed (or was read). @param {ExploreState} state The part. */
function tell(state) { state.listeners.forEach((fn) => fn()); }
/**
 * The pairs of classes the map mixes up (#969): classification projects only.
 * @param {ExploreState} state The part.
 * @returns {Promise<void>|undefined} The reading, or undefined when the project has no pairs.
 */
function loadPairs(state) {
  if (!state.pairs) return undefined;   // the map block reports its first state while the part is built
  const classified = can(state.ctx.project, 'single_class');
  state.pairs.node.hidden = !classified;
  return classified ? state.pairs.load() : undefined;
}
/* the groups of similar images (#1738) read themselves again: images went or the map changed */
/** @param {ExploreState} state The part. */
function reloadBand(state) {
  drawBand(state);
  state.similarBand.reload();
}
/* the groups of similar images: in the panel of their tile; they need the map's embeddings */
/** @param {ExploreState} state The part. */
function drawBand(state) {
  state.similarBand.set(state.mapDone ? state.sim.ready() : null);   // null: still loading (#1358)
}
/**
 * "Show in the grid" of a group of similar images (#1738): the grid keeps the group's images, selected.
 * @param {ExploreState} state The part.
 * @param {string[]} ids The images of the group.
 * @param {boolean} [leak] True for a group of the Leaks tile (the line says so, #4266); else a group of similar images.
 * @returns {Promise<void>}
 */
async function showGroup(state, ids, leak = false) {
  state.similar = leak ? { group: ids, leak: true } : { group: ids };
  state.textFilter = null;
  state.txt.clear();
  drawSimilar(state);
  const grid = state.host.grid();
  state.host.source();
  await grid.reload();
  grid.setSelected(ids);
  scrollToNode(grid.node);
}
/** A new state of the map: the uniqueness, the text search and the class pairs follow it; a scope it no longer has
 *  goes back to every image (a cluster with a toast); the sidebar shows whether a map exists.
 * @param {ExploreState} state The part.
 * @param {object} info What the map says of itself.
 * @param {boolean} [info.loaded] Whether the map was read once (before, the sidebar keeps what the project page read).
 * @param {boolean} info.ready Whether a map exists.
 * @param {number} info.noise How many images no cluster holds.
 * @param {string|null} info.model The model that made the map.
 * @param {*} info.version What identifies the map (changes when it is computed again).
 * @param {number} info.total How many images the map has.
 * @param {*[]} info.clusters The clusters of the map.
 * @param {*} info.drawn The groups drawn by the person.
 * @returns {void}
 */
function takeMap(state, { loaded = true, ready, noise, model, version, total, clusters, drawn }) {
  if (state.uniq) state.uniq.setMap(ready);
  if (`${ready}|${model || ''}` !== state.mapKey) {
    state.mapKey = `${ready}|${model || ''}`;
    if (state.mapDone && state.panel && state.panel.mounted) { state.txt.load(); loadPairs(state); }   // a part not mounted reads them when it mounts
  }
  const made = `${ready}|${version || ''}`;
  if (state.mapMade !== undefined && made !== state.mapMade) reloadBand(state);   // a map was (re)computed: its groups of similar images are new (#1541)
  const renewed = String(state.mapMade).startsWith('true|') && made !== state.mapMade;   // a map shown before was computed again
  state.mapMade = made;
  state.mapInfo = { total, clusters, noise, drawn };
  if (ready && !scopeExists(state.scope, state.mapInfo)) {
    if (state.scope !== NONE) toast(scopeGone(state.scope, renewed), 'info', 5000);   // says what is missing, and "new map" only after one (#4577)
    state.scope = ALL;
    exploreScopeToUrl(ALL);
    if (state.panel) state.host.source();   // the block reports its first map while the part is built
  }
  const shown = { ready: !!ready, clusters: (clusters || []).length };
  if (loaded && (state.ctx.map?.ready !== shown.ready || state.ctx.map?.clusters !== shown.clusters)) { state.ctx.map = shown; state.page.renderStepper(); }   // not before the first read: "No map" would replace the map the page read (#3071)
  queueMicrotask(() => { drawScopes(state); drawBand(state); tell(state); });   // the block calls this while it is built, before `sim` exists
}
/** Draws the scope in the bar of the map. @param {ExploreState} state The part. */
function drawScopes(state) {
  state.mapScope.draw(state.mapInfo, state.scope);
  state.sim.refresh();
}
/**
 * Shows the images of one scope of the map (#1288): they become what the grid shows.
 * @param {ExploreState} state The part.
 * @param {string} scope The cluster or drawn group, or every image.
 * @returns {void}
 */
function setScope(state, scope) {
  state.scope = scope;
  if (scope !== ALL) { state.similar = null; state.textFilter = null; state.txt.clear(); drawSimilar(state); }   // one thing in the grid at a time
  exploreScopeToUrl(scope);
  drawScopes(state);
  state.host.source();
}
/**
 * What the actions of the bar take (#3974): the cluster or the drawn group selected on the map, by its scope (the
 * server reads its images); else the images. Save as group names the outline drawn with the Box or the Lasso, and
 * keeps a cluster, a finding or a search as a group at once (#3989).
 * @param {ExploreState} state The part.
 * @param {string[]} ids The images of the selection.
 * @param {boolean} fromMap Whether they are the selection of the map (no image ticked in the grid).
 * @returns {{scope: string, n: number, name: string, ids?: string[], save?: () => void, saveCheck?: () => void,
 *   head?: () => string}} The scope of the actions.
 */
function actionScope(state, ids, fromMap) {
  const saveIds = () => state.sim.saveIds(ids);
  if (fromMap && state.scope !== ALL) return { scope: state.scope, n: ids.length, name: scopeName(state.scope, state.mapInfo), save: scopeDrawn(state.scope) ? undefined : saveIds };
  const head = fromMap ? undefined : () => tn('scopeact.head_sel', ids.length, { n: num(ids.length) });   // ticked on the grid: not the map's (#4115)
  const saveCheck = async () => {   // one click: kept as a group, then its labels checked (#3962)
    const group = await state.sim.saveIds(ids);
    if (group) state.host.checkLabels(drawnScope(group.id), group.name, state.task);
  };
  return { scope: ALL, n: ids.length, name: t('sel.name'), ids, head, saveCheck, save: fromMap && state.sim.canSave() ? () => state.sim.saveSelection() : saveIds };
}
/**
 * Exclude on the selection of the map when it is a cluster or a drawn group (#1742): the server excludes the scope
 * and writes its name as the reason.
 * @param {ExploreState} state The part.
 * @returns {Promise<boolean>} Whether the selection was such a scope (false: the step excludes the images itself).
 */
async function excludeMapScope(state) {
  if (state.scope === ALL || state.similar || state.textFilter) return false;
  await excludeScope(state.actionsEnv, { ...actionScope(state, state.picked, true), label: '' });
  return true;
}
/**
 * The gallery over the map (#1408): the images of a scope, all marked; `[` and `]` go to the previous and next cluster.
 * @param {ExploreState} state The part.
 * @param {string} scope The cluster or drawn group.
 * @returns {Promise<void>}
 */
async function openGallery(state, scope) {
  try {
    const ids = await scopeImageIds(state.projectId, scope, state.task);
    showGallery(state, ids, scopeName(scope, state.mapInfo), {
      step: (direction) => nextCluster(state, scope, direction).then((next) => { if (next) scope = next.scope; return next; }),
    });
  } catch (err) { toastError(err); }
}
/**
 * Opens the gallery of the screen on `ids`; `extra` adds what only a cluster has (the arrows to the next one).
 * @param {ExploreState} state The part.
 * @param {string[]} ids The images to show.
 * @param {string} title The title of the gallery.
 * @param {object} extra More options for the gallery (the `step` function of a cluster).
 * @returns {void}
 */
function showGallery(state, ids, title, extra) {
  openMapGallery({
    projectId: state.projectId, ids, title,
    onChange: () => state.host.after(), onAnnotate: (marked) => annotateSelection(state, marked),
    bulk: can(state.ctx.project, 'single_class') ? { project: () => state.ctx.project, changed: () => state.host.after() } : null,
    ...extra,
  });
}
/**
 * "Annotate N" (#1410): the images become a round and the annotator opens on it (the rounds, when the type has none).
 * @param {ExploreState} state The part.
 * @param {string[]} ids The images to annotate.
 * @returns {Promise<number|null>} The number of the round; null when it could not be created.
 */
function annotateSelection(state, ids) {
  return annotateImages({
    projectId: state.projectId, ids, task: state.ctx.project && state.ctx.project.task, from: placeOf(window.location.hash), back: window.location.search,   // Back returns here (#3425)
    openRounds: () => { if (state.ctx.subtabs.annotations) state.ctx.subtabs.annotations.select('rounds'); state.page.showTab('annotations', true); },
  });
}
/**
 * The images of the cluster after (+1) or before (-1) the one shown, round again; null when the scope is not a cluster.
 * @param {ExploreState} state The part.
 * @param {string} scope The scope now shown.
 * @param {number} direction 1 for the next cluster, -1 for the previous one.
 * @returns {Promise<{scope: string, title: string, ids: string[]}|null>} The cluster, or null.
 */
async function nextCluster(state, scope, direction) {
  const list = state.mapInfo.clusters.map((c) => clusterScope(c.group));
  const at = scopeCluster(scope) == null ? -1 : list.indexOf(scope);
  if (at < 0) return null;
  const next = list[(at + direction + list.length) % list.length];
  return { scope: next, title: scopeName(next, state.mapInfo), ids: await scopeImageIds(state.projectId, next, state.task) };
}
/** "Show similar" (#613): the grid keeps this image and the ones closest to it on the map; with `{pair}` it keeps
 *  the border images of a pair of classes, the most similar first (#969), over every image: the scope picked before
 *  is cleared, or it would hide them (#1740).
 * @param {ExploreState} state The part.
 * @param {{id?: string, name?: string, pair?: *}} img The image to look like, or `{pair}` for the border of a pair.
 * @returns {void}
 */
function showSimilar(state, img) {
  state.similar = img.pair ? { pair: img.pair } : { id: img.id, name: img.name };
  if (state.scope !== ALL) { state.scope = ALL; exploreScopeToUrl(ALL); drawScopes(state); }
  state.textFilter = null;
  state.txt.clear();
  drawSimilar(state);
  if (state.ctx.tab !== 'curation' && state.page.showTab) state.page.showTab('curation');
  state.host.source();
}
/** "View on the map" of a round (#1409): the images of the round become the selection of the map (the bar counts
 *  them); the ones the map does not have are left out.
 * @param {ExploreState} state The part.
 * @param {string[]} ids The images of the round.
 * @returns {Promise<void>}
 */
async function showPicks(state, ids) {
  state.page.showTab('curation', true);
  await loadMap(state);
  if (!state.sim.selectIds(ids)) toast(t('sel.round_none'), 'info', 5000);
  else scrollToNode(state.node);
}
/** What the line above the grid says of the images it keeps.
 * @param {{name?: string, pair?: any, group?: string[], leak?: boolean}} similar What the grid keeps.
 * @returns {string} The text. */
function similarText(similar) {
  if (similar.pair) return borderText(similar.pair);
  if (similar.group) return tn(similar.leak ? 'similar.leak_group_shown' : 'similar.group_shown', similar.group.length, { n: num(similar.group.length) });
  return t('cur.similar_to', { name: similar.name });
}
/** @param {ExploreState} state The part. */
function drawSimilar(state) {
  state.similarBox.hidden = !state.similar;
  const clear = () => { state.similar = null; drawSimilar(state); state.host.source(); };
  if (state.similar && state.similar.pair) { fill(state.similarBox, borderChip(state.similar.pair, clear), el('span', { class: 'muted' }, similarText(state.similar))); return; }
  fill(state.similarBox, state.similar
    ? [el('span', null, similarText(state.similar)),
      el('button', { type: 'button', class: 'btn small', onclick: clear }, t('cur.similar_clear'))]
    : []);
}
