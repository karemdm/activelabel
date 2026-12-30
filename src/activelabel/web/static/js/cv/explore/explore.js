// @ts-check
/* Step 2, Explore (#1397): what the image embeddings show before any label. Four tabs: the similarity map with its
 * clusters (the one place the map is drawn in full; other steps show a preview of it), the text search, the
 * similar images and the uniqueness. One grid under the tabs shows the images of the map's scope, of a search, of
 * an image's neighbors or of a border between two classes, sorted or filtered by uniqueness. */
import { borderChip, borderText, classPairsBlock } from './class_pairs.js';
import { ALL, NONE, clusterScope, scopeCluster, scopeExists, scopeName, scopeRow } from '../map/cluster_scope.js';
import { clearOnEscape } from '../curation/clear_key.js';
import { excludeIds } from '../images/bulk_exclude.js';
import { imageGrid } from '../images/grid.js';
import { openLightbox } from '../images/lightbox.js';
import { exploreScopeFromSearch, exploreScopeToUrl } from './explore_address.js';
import { scopeActions } from '../map/map_actions.js';
import { annotateImages } from '../annotations/annotate_selection.js';
import { placeOf } from '../annotator/annotator_queue.js';
import { openMapGallery, scopeImageIds } from '../map/map_gallery.js';
import { changeTask, gridScope, taskPicker } from '../map/map_task.js';
import { scopeLabel, selectionLine } from './selection_line.js';
import { selectToggle } from '../../shell/select_toggle.js';
import { similarBandBlock } from '../map/similar_band.js';
import { similarityBlock } from '../map/similarity.js';
import { filterText, textSearchBlock } from './text_search.js';
import { uniquenessBlock } from './uniqueness.js';
import { videoClipsBlock } from './video_clips.js';
import { once } from '../../shell/dialogs.js';
import { el, fill, redraw } from '../../shell/dom.js';
import { scrollToNode } from '../../shell/motion.js';
import { num, t, tn } from '../../shell/i18n.js';
import { onLanguage } from '../../shell/language.js';
import { toast, toastError } from '../../shell/toast.js';
import { can, targetsOf } from '../../shell/capabilities.js';

/** The image-text model the text search offers to compute the map with when the map cannot read text (#1741). */
const TEXT_MODEL = 'clip_vit_b32';

/**
 * The query of the grid of the step: the neighbors of an image or the border of a pair of classes first, then a
 * text search, else the uniqueness sort and filter; always within the scope of the map and its task.
 * @param {{similar: {id?: string, pair?: {a: string, b: string, border: string[]}, group?: string[]}|null, textFilter: object|null, uniqueness: object,
 *   scope: string, task: number|null}} o What the step shows now.
 * @returns {object} The query of the grid (see grid.js).
 */
export function exploreQuery(o) {
  const within = gridScope(o.scope, o.task);
  const emptyText = t('cur.no_match');
  if (o.similar) return { status: 'active', ...within, ...(o.similar.pair ? { ids: o.similar.pair.border } : o.similar.group ? { ids: o.similar.group } : { similar: o.similar.id }), emptyText };
  if (o.textFilter) return { ...o.textFilter, ...within, emptyText };
  return { ...o.uniqueness, ...within, status: 'active', emptyText };
}

/**
 * @typedef {object} Tabs The tabs of a step.
 * @property {HTMLElement} node The tab bar and its panels.
 * @property {(id: string, count: number|null) => void} setCount Shows a count on a tab.
 * @property {() => string|null} current The open tab.
 * @property {(id: string, focus?: boolean, address?: boolean) => void} select Opens a tab; `address` writes it to the address too.
 */

/**
 * What the project page gives the step.
 * @typedef {object} ExplorePage
 * @property {Record<string, any>} ctx The context the steps share.
 * @property {number} projectId The project.
 * @property {() => void} renderStepper Draws the step bar again.
 * @property {() => void} refreshProject Reads the project again.
 * @property {(job: {id?: string}) => Promise<void>|void} jobStarted Tells the page a job started.
 * @property {(tab: string, keep?: boolean) => void} showTab Opens another step.
 * @property {(id: string, label: string, tabs: {id: string, label: string, nodes: HTMLElement[], onShow?: () => void}[], first: string) => Tabs} tabsView Makes a step's tabs.
 */

/**
 * What the step keeps: the page's fields, its blocks, the map it read and what the grid shows.
 * @typedef {object} ExploreState
 * @property {ExplorePage} page What the project page gives the step.
 * @property {Record<string, any>} ctx The context the steps share.
 * @property {number} projectId The project.
 * @property {HTMLElement} node The step's section.
 * @property {{id?: string, name?: string, pair?: {a: string, b: string, border: string[]}, group?: string[]}|null} similar The neighbors of an image, the border of two classes or a group of similar images.
 * @property {Record<string, any>|null} textFilter A text search or the images of one zero-shot class.
 * @property {string} mapKey The map and its model: the text search and the class pairs depend on them.
 * @property {string} scope The cluster or drawn group the grid shows.
 * @property {number|null} task The task whose map and images are shown (null: every image).
 * @property {import('../map/cluster_scope.js').ScopeInfo} mapInfo What the map says of its clusters.
 * @property {Promise<void>|null} mapPromise The reading of the map, once asked.
 * @property {boolean} mapDone Whether the map was read.
 * @property {string} [mapMade] The map and its version at the last reading (undefined before the first).
 * @property {(() => void)[]} listeners What to tell when the map changes.
 * @property {number} filterTotal The images of the filter now shown.
 * @property {number} mapPicked The images picked on the map now; the button at the top counts and clears them (#3761).
 * @property {HTMLElement} selTop The row at the top with the Select all / Clear selection button.
 * @property {HTMLElement} toolbar The toolbar over the grid.
 * @property {HTMLElement} similarBox The line that says which image the neighbors are of.
 * @property {ReturnType<typeof selectionLine>} selLine The selection line.
 * @property {ReturnType<typeof scopeActions>} scopeActions The actions of a scope.
 * @property {ReturnType<typeof scopeRow>} scopeRow The scope picker above the grid.
 * @property {ReturnType<typeof scopeRow>} mapScope The scope picker in the bar of the map.
 * @property {ReturnType<typeof taskPicker>} taskPicker The task picker.
 * @property {ReturnType<typeof uniquenessBlock>} uniq The uniqueness block.
 * @property {ReturnType<typeof similarBandBlock>} similarBand The block of similar images.
 * @property {ReturnType<typeof videoClipsBlock>} videoClips The video block.
 * @property {ReturnType<typeof textSearchBlock>} txt The text search block.
 * @property {ReturnType<typeof similarityBlock>} sim The similarity map block.
 * @property {ReturnType<typeof classPairsBlock>} pairs The class pairs block.
 * @property {HTMLElement} [browse] The box of the grid and its lines under the tabs.
 * @property {ReturnType<typeof imageGrid>} grid The grid of images.
 * @property {Tabs} sections The tabs.
 * @property {{node: HTMLElement, mounted: boolean, [fn: string]: any}} panel What the page calls.
 */

/**
 * The Explore step.
 * @param {ExplorePage} page What the project page gives the step.
 * @returns {object} The panel: its `node`, `mounted`, `mount`, `refresh`, and what the other steps use of the map:
 *   `loadMap(force)`, `mapRead()`, `mapReady()`, `mapBusy()`, `mapStatus()`, `points()`, `mapInfo()`, `compute(button)`, `onMap(fn)` and
 *   `showSimilar(image)`.
 */
export function explorePanel(page) {
  /** @type {Partial<ExploreState>} */
  const init = {
    page, ctx: page.ctx, projectId: page.projectId,
    node: el('section', { class: 'panel', id: 'panel-explore', hidden: true, 'aria-labelledby': 'h-explore' }),
    similar: null, // {id, name}: the neighbors of an image (#613); {pair}: the border of two classes (#969)
    textFilter: null, // a text search or the images of one zero-shot class (#624)
    mapKey: '', // the map and its model: the text search and the class pairs depend on them
    scope: exploreScopeFromSearch(window.location.search), // the cluster or drawn group the grid shows (#1288), see cluster_scope.js; a reload keeps it in the address (#2440)
    task: null, // the task whose map and images are shown (#1293; null: every image), see map_task.js
    mapInfo: { total: 0, clusters: [], noise: 0 },
    mapPromise: null,
    mapDone: false,
    listeners: [],
    filterTotal: 0,
    mapPicked: 0,   // the images picked on the map with the Box or the Lasso (#1739)
    selTop: el('div', { class: 'sel-top' }),   // the Select all / Clear selection button, above the map (#3687)
    toolbar: el('div', { class: 'toolbar' }),
    similarBox: el('div', { class: 'similar-line', hidden: true, 'aria-live': 'polite' }),
  };
  const state = /** @type {ExploreState} */ (init);
  buildBlocks(state);
  buildPanel(state);
  return state.panel;
}

/**
 * Makes the blocks of the step: the scope and task pickers, the map, the text search, the uniqueness and the others.
 * @param {ExploreState} state The step.
 */
function buildBlocks(state) {
  state.selLine = selectionLine({ scope: () => scopeLabel(state.taskPicker.name(), state.scope, state.mapInfo, gridFilterText(state)) });
  state.scopeActions = scopeActions({ projectId: state.projectId, task: () => state.task, onDone: () => after(state), onCheck: (scope, name) => checkLabels(state, scope, name) });
  state.scopeRow = scopeRow({ id: 'cur-scope', onChange: (scope) => setScope(state, scope) });
  state.mapScope = scopeRow({ id: 'sim-scope', bar: true, onChange: (scope) => setScope(state, scope) }); // the same scope, in the bar of the map
  state.taskPicker = taskPicker({ projectId: state.projectId, task: () => state.task, onChange: (task) => changeTask({ projectId: state.projectId, grid: state.grid, setTask: (k) => { state.task = k; state.taskPicker.draw(); }, reload: () => { state.sim.load(); return state.grid.reload(); }, onKept: (n) => state.selLine.from('task', n) }, task) });
  state.uniq = uniquenessBlock({ projectId: state.projectId, compute: (button) => state.sim.compute(button), onChange: () => { state.grid.reload(); state.videoClips.load(); } });
  state.similarBand = similarBandBlock({
    projectId: state.projectId, deferred: true, compute: (button) => state.sim.compute(button), show: (ids) => showGroup(state, ids), changed: () => after(state),
    onCount: (n) => { if (state.sections) state.sections.setCount('similar', n); },
    onOpen: (items, i) => openLightbox(state.projectId, items, i, { similar: state.sim.ready() ? (img) => showSimilar(state, img, 'similar') : null, changed: () => after(state) }),
  });
  state.videoClips = videoClipsBlock({
    projectId: state.projectId, ctx: state.ctx, jobStarted: state.page.jobStarted, onChange: () => after(state),
    openImages: (ids, text) => { state.ctx.panels.images.showIds(ids, null, text); state.page.showTab('images', true); },
  });
  state.txt = textSearchBlock({
    ...state.page, changed: () => after(state),
    recompute: async (button) => { await state.sim.compute(button, TEXT_MODEL); state.txt.load(); },   // the block reads again: it shows the map being made, not the old message
    isOpen: () => !!state.sections && state.sections.current() === 'search',   // its last result goes to the grid only there (#3642)
    onFilter: (q) => {
      state.textFilter = q;
      if (q) { state.similar = null; drawSimilar(state); }
      syncBrowse(state);
      state.grid.reload();
    },
  });
  state.sim = similarityBlock({
    ...state.page,
    tools: el('div', { class: 'sim-bar' }, state.taskPicker.node, state.mapScope.node), task: () => state.task,
    actions: state.scopeActions,
    onCheck: (scope, name) => checkLabels(state, scope, name),
    scope: () => state.scope,
    onScope: (scope) => setScope(state, scope),
    onSelection: (ids) => openSelection(state, ids),
    onMapSelection: (n) => { state.mapPicked = n; state.selLine.map(n); if (state.grid) { drawToolbar(state); syncBrowse(state); } },
    onView: (scope) => openGallery(state, scope),
    onAnnotate: (ids) => annotateSelection(state, ids),
    onOpen: (image) => openLightbox(state.projectId, [image], 0),
    onMap: (info) => takeMap(state, info),
  });
  state.pairs = classPairsBlock({ projectId: state.projectId, busy: () => state.sim.busy(), onPair: (pair) => showSimilar(state, { pair }, 'map') });
}

/**
 * Makes the grid and the tabs, fills the step's section and makes the panel the page calls.
 * @param {ExploreState} state The step.
 */
function buildPanel(state) {
  state.grid = imageGrid({
    projectId: state.projectId,
    selectable: true,
    query: () => exploreQuery({ similar: state.similar, textFilter: state.textFilter, uniqueness: state.uniq.query(), scope: state.scope, task: state.task }),
    onSelect: (sel) => { state.selLine.selected(sel.size); drawToolbar(state); },
    onLoad: (total) => { state.filterTotal = total; state.scopeRow.shown(total); state.txt.shown(total); state.selLine.draw(); drawToolbar(state); },
    onOpen: (items, i, where) => openLightbox(state.projectId, items, i, { ...where, similar: state.sim.ready() ? (img) => showSimilar(state, img, 'similar') : null, changed: () => after(state) }),
    targets: () => targetsOf(state.ctx.project),
    cardInfo: () => ({ classes: state.ctx.project ? state.ctx.project.classes : [], class_colors: state.ctx.project ? state.ctx.project.class_colors : {}, single: can(state.ctx.project, 'single_class') }),
    onValue: () => state.page.refreshProject(),
    quiet: () => (state.ctx.project && state.ctx.project.notes_everywhere) || [],   // said once, not on each card (#2292)
  });
  clearOnEscape({ node: state.node, grid: state.grid, map: state.sim });   // Esc: the drawing first, then the selection (#1334)
  state.sections = state.page.tabsView('explore', t('explore.sections'), [
    { id: 'map', label: t('explore.tab.map'), nodes: [state.sim.node, state.pairs.node], onShow: () => { state.scopeRow.picker(false); syncBrowse(state); } },   // the bar of the map has the select (#1741)
    { id: 'search', label: t('explore.tab.search'), nodes: [state.txt.node], onShow: () => { state.scopeRow.picker(true); state.txt.showLast(); syncBrowse(state); } },
    { id: 'similar', label: t('explore.tab.similar'), nodes: [state.similarBand.node], onShow: () => { state.similarBand.show(); state.scopeRow.picker(true); syncBrowse(state); } },   // its thumbnails only once open
    { id: 'uniqueness', label: t('explore.tab.uniqueness'), nodes: [state.uniq.node, state.uniq.controls, state.videoClips.node], onShow: () => { state.scopeRow.picker(true); syncBrowse(state); } },   // the sorting and filter by uniqueness only here (#1741)
  ], 'map');
  fill(state.node,
    el('span', { id: 'h-explore', class: 'sr-only' }, t('step.explore')),
    state.selTop,
    state.sections.node,
    state.browse = el('div', { class: 'exp-browse' }, state.similarBox, state.txt.filterLine, state.scopeRow.node, state.toolbar, state.selLine.node, state.grid.node));
  syncBrowse(state);   // the tabs showed their first one before the grid existed: a page opened on Search hides it now (#3210)
  onLanguage(state.node, () => { drawToolbar(state); drawSimilar(state); });   // the names on the buttons depend on the language and on the count
  state.panel = {
    node: state.node,
    mounted: false,
    mount: () => Promise.allSettled([loadMap(state), state.taskPicker.load(), state.uniq.load(), state.videoClips.load(), state.txt.load(), loadPairs(state), reloadBand(state), state.grid.reload()]), // a skeleton shows meanwhile (#1103)
    refresh: () => { loadMap(state, true); state.taskPicker.load(); state.uniq.load(); state.videoClips.load(); state.txt.load(); loadPairs(state); reloadBand(state); state.grid.reload(); },
    loadMap: (force = false) => loadMap(state, force),
    mapRead: () => state.mapDone,
    mapReady: () => state.sim.ready(),
    mapBusy: () => state.sim.busy(),
    mapStatus: () => state.sim.status(),
    points: () => state.sim.points(),
    mapInfo: () => state.mapInfo,
    compute: (button) => state.sim.compute(button),
    onMap: (fn) => { state.listeners.push(fn); },
    showSimilar: (img) => showSimilar(state, img, 'similar'),
    showPicks: (ids) => showPicks(state, ids),
  };
}

/**
 * What else keeps the grid besides the task and the scope, for the scope line: the border of two classes (#1740), a
 * text search or a zero-shot class (#1741).
 * @param {ExploreState} state The step.
 * @returns {string} The text ('' when nothing else keeps it).
 */
function gridFilterText(state) {
  if (state.similar && state.similar.pair) return t('cpair.border_scope', { a: state.similar.pair.a, b: state.similar.pair.b });
  return state.similar ? '' : filterText(state.textFilter);
}

/**
 * Reads the map once (another step may ask first: Curation shows its preview), or again with `force`.
 * @param {ExploreState} state The step.
 * @param {boolean} [force] Read it again even when it was read.
 * @returns {Promise<void>} Settles when the map was read.
 */
function loadMap(state, force = false) {
  if (state.mapPromise && !force) return state.mapPromise;
  state.mapPromise = state.sim.load().finally(() => { state.mapDone = true; drawBand(state); tell(state); });
  return state.mapPromise;
}
/** Tells the other steps that the map changed (or was read). @param {ExploreState} state The step. */
function tell(state) { state.listeners.forEach((fn) => fn()); }
/** The pairs of classes the map mixes up (#969): classification projects only. @param {ExploreState} state The step. */
function loadPairs(state) {
  if (!state.pairs) return undefined;   // the map block reports its first state while the step is built
  const classified = can(state.ctx.project, 'single_class');
  state.pairs.node.hidden = !classified;
  return classified ? state.pairs.load() : undefined;
}
/* the groups of similar images (#1738) read themselves again: images went or the map changed */
/** @param {ExploreState} state The step. */
function reloadBand(state) {
  drawBand(state);
  state.similarBand.reload();
}
/* the groups of similar images: in their own tab; they need the map's embeddings */
/** @param {ExploreState} state The step. */
function drawBand(state) {
  state.similarBand.set(state.mapDone ? state.sim.ready() : null);   // null: still loading (#1358)
}
/* "Show in the grid" of a group of similar images (#1738): the grid keeps the group's images, selected */
/** @param {ExploreState} state The step. @param {string[]} ids The images of the group. */
async function showGroup(state, ids) {
  state.similar = { group: ids };
  state.textFilter = null;
  state.txt.clear();
  drawSimilar(state);
  await state.grid.reload();
  state.grid.setSelected(ids);
  scrollToNode(state.grid.node);
}
/** A new state of the map: the uniqueness, the text search and the class pairs follow it; a scope it no longer has
 *  goes back to every image (a cluster with a toast); the sidebar shows whether a map exists.
 * @param {ExploreState} state The step.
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
    if (state.mapDone && state.panel && state.panel.mounted) { state.txt.load(); loadPairs(state); }   // an unopened step reads them when it opens, and one being mounted already does, so not for the map it is still reading
  }
  const made = `${ready}|${version || ''}`;
  if (state.mapMade !== undefined && made !== state.mapMade) reloadBand(state);   // a map was (re)computed: its groups of similar images are new (#1541)
  state.mapMade = made;
  state.mapInfo = { total, clusters, noise, drawn };
  if (ready && !scopeExists(state.scope, state.mapInfo)) {
    if (state.scope !== NONE) toast(t('scope.gone'), 'info', 5000);
    state.scope = ALL;
    exploreScopeToUrl(ALL);
    if (state.grid) state.grid.reload();   // the block reports its first map while the step is built, before the grid
  }
  const shown = { ready: !!ready, clusters: (clusters || []).length };
  if (loaded && (state.ctx.map?.ready !== shown.ready || state.ctx.map?.clusters !== shown.clusters)) { state.ctx.map = shown; state.page.renderStepper(); }   // not before the first read: "No map" would replace the map the page read (#3071)
  queueMicrotask(() => { drawScopes(state); drawBand(state); tell(state); syncBrowse(state); });   // the block calls this while it is built, before `sim` exists
}
/** Draws the scope in both of its places: the line above the grid and the bar of the map. @param {ExploreState} state The step. */
function drawScopes(state) {
  state.scopeRow.draw(state.mapInfo, state.scope);
  state.mapScope.draw(state.mapInfo, state.scope);
  state.sim.refresh();
}
/**
 * Shows the images of one scope of the map (#1288).
 * @param {ExploreState} state The step.
 * @param {string} scope The cluster or drawn group, or every image.
 * @returns {void}
 */
function setScope(state, scope) {
  state.scope = scope;
  exploreScopeToUrl(scope);
  drawScopes(state);
  state.grid.reload();
}
/**
 * The gallery over the map (#1408): the images of a scope, all marked; `[` and `]` go to the previous and next cluster.
 * @param {ExploreState} state The step.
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
/** "View images" of the selection on the map (#1529): the same gallery over the map, with the images picked all marked;
 *  Esc closes it and the map keeps the selection.
 * @param {ExploreState} state The step.
 * @param {string[]} ids The images picked.
 * @returns {void}
 */
function openSelection(state, ids) {
  showGallery(state, ids, t('sel.gallery_title'), {});
}
/**
 * Opens the gallery of the step on `ids`; `extra` adds what only a cluster has (the arrows to the next one).
 * @param {ExploreState} state The step.
 * @param {string[]} ids The images to show.
 * @param {string} title The title of the gallery.
 * @param {object} extra More options for the gallery (the `step` function of a cluster).
 * @returns {void}
 */
function showGallery(state, ids, title, extra) {
  openMapGallery({
    projectId: state.projectId, ids, title,
    host: state.node.parentElement, below: state.sections.node.querySelector('.step-tabs'),
    onChange: () => after(state), onAnnotate: (marked) => annotateSelection(state, marked),
    bulk: can(state.ctx.project, 'single_class') ? { project: () => state.ctx.project, changed: () => after(state) } : null,
    ...extra,
  });
}
/**
 * "Annotate N" (#1410): the images become a round and the annotator opens on it (the rounds, when the type has none).
 * @param {ExploreState} state The step.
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
 * @param {ExploreState} state The step.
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
 *  is cleared, or it would hide them (#1740). `tab` is the tab to show.
 * @param {ExploreState} state The step.
 * @param {{id?: string, name?: string, pair?: *}} img The image to look like, or `{pair}` for the border of a pair.
 * @param {string} tab The tab to show.
 * @returns {void}
 */
function showSimilar(state, img, tab) {
  state.similar = img.pair ? { pair: img.pair } : { id: img.id, name: img.name };
  if (img.pair && state.scope !== ALL) { state.scope = ALL; drawScopes(state); }
  state.textFilter = null;
  state.txt.clear();
  drawSimilar(state);
  state.sections.select(tab, false, true);
  if (state.ctx.tab !== 'explore' && state.page.showTab) state.page.showTab('explore');
  state.grid.reload();
}
/** "View on the map" of a round (#1409): the Map tab opens with the images of the round as the selection (the bar counts
 *  them); the ones the map does not have are left out.
 * @param {ExploreState} state The step.
 * @param {string[]} ids The images of the round.
 * @returns {Promise<void>}
 */
async function showPicks(state, ids) {
  state.sections.select('map', false, true);
  state.page.showTab('explore', true);
  await loadMap(state);
  if (!state.sim.selectIds(ids)) toast(t('sel.round_none'), 'info', 5000);
}
/** What the line above the grid says of the images it keeps.
 * @param {{name?: string, pair?: any, group?: string[]}} similar What the grid keeps.
 * @returns {string} The text. */
function similarText(similar) {
  if (similar.pair) return borderText(similar.pair);
  if (similar.group) return tn('similar.group_shown', similar.group.length, { n: num(similar.group.length) });
  return t('cur.similar_to', { name: similar.name });
}
/** The grid under the tabs: Search and Similar are forms until they have something to show, so the grid waits for
 *  a search or a chosen image instead of repeating the whole project under an empty form (#2088). The Map tab of a
 *  project with no map is its one way on, "Compute the map", as in the Continuous Learning (#3651).
 *  @param {ExploreState} state The step. */
function syncBrowse(state) {
  if (!state.browse || !state.sections) return;
  const tab = state.sections.current();
  const noMap = tab === 'map' && !!state.ctx.map && !state.ctx.map.ready;   // unknown until the map is read: the grid stays
  state.browse.hidden = noMap || (tab === 'search' && !state.textFilter) || (tab === 'similar' && !state.similar);
  if (state.browse.hidden && state.grid && state.grid.selected.size) state.grid.setSelected([]);   // images nobody sees are not selected (#3760)
  state.selTop.hidden = (state.browse.hidden && !state.mapPicked) || (tab === 'map' && !state.ctx.map);   // the button follows what it selects: the grid, or the images picked on the map (#3760, #3761)
}
/** @param {ExploreState} state The step. */
function drawSimilar(state) {
  state.similarBox.hidden = !state.similar;
  syncBrowse(state);
  const clear = () => { state.similar = null; drawSimilar(state); state.grid.reload(); };
  if (state.similar && state.similar.pair) { fill(state.similarBox, borderChip(state.similar.pair, clear), el('span', { class: 'muted' }, similarText(state.similar))); return; }
  fill(state.similarBox, state.similar
    ? [el('span', null, similarText(state.similar)),
      el('button', { type: 'button', class: 'btn small', onclick: clear }, t('cur.similar_clear'))]
    : []);
}
/* "Check labels" on a scope (#1291): the check is a part of Curation, which opens on it */
/**
 * Opens the label check of Curation on the images of a scope. Curation may still be a stand-in whose module has not
 * arrived (nobody opened it in this session): it is waited for, so the tab and `checkScope` exist (#3636).
 * @param {ExploreState} state The step.
 * @param {string} scope The scope to check.
 * @param {string} name The name of the scope.
 * @returns {Promise<void>}
 */
export async function checkLabels(state, scope, name) {
  const stand = state.ctx.panels && state.ctx.panels.curation;
  if (!stand) return;
  if (stand.ready) await stand.ready().catch(() => null);   // a failed load was said
  const curation = state.ctx.panels.curation;
  if (!curation.checkScope) return;
  if (state.ctx.subtabs && state.ctx.subtabs.curation) state.ctx.subtabs.curation.select('labelcheck');
  state.page.showTab('curation');
  curation.checkScope(scope, name, state.task);
}
/**
 * The button of the top while images are picked on the map: one selection, so it counts and clears those (#3761).
 * @param {ExploreState} state The step.
 * @returns {HTMLButtonElement} The "Clear selection (n)" button.
 */
function mapSelectionToggle(state) {
  return /** @type {HTMLButtonElement} */ (el('button', { type: 'button', class: 'btn', 'data-act': 'clear', 'aria-pressed': 'true', onclick: () => { state.sim.clearSelection(); state.grid.setSelected([]); } }, t('gal.clear_n', { n: num(state.mapPicked) })));
}
/** @param {ExploreState} state The step. */
function drawToolbar(state) {
  const n = state.grid.selected.size;
  redraw(state.selTop, state.mapPicked ? mapSelectionToggle(state) : selectToggle(state.grid, state.selLine, state.filterTotal));   // Select all, or Clear selection with one (#3569), above the map (#3687)
  redraw(state.toolbar,
    el('button', { type: 'button', class: n ? 'btn primary' : 'btn', 'data-act': 'exclude', disabled: !n, onclick: once(() => exclude(state)) }, t('cur.exclude')));
}
/* the images changed (excluded, tagged, a value set): the project, this grid and the Curation step follow */
/** @param {ExploreState} state The step. */
async function after(state) {
  await state.page.refreshProject();
  state.grid.reload();
  loadMap(state, true);   // the map: its clusters' coverage, the images it still has, and whether it is outdated
  reloadBand(state);   // the groups of similar images lose the images that went
  const curation = state.ctx.panels && state.ctx.panels.curation;
  if (curation && curation.mounted) curation.refresh();
}
/** @param {ExploreState} state The step. */
async function exclude(state) {
  await excludeIds({ projectId: state.projectId, ids: [...state.grid.selected], reason: 'manual', done: () => after(state) });
}
