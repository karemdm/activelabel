// @ts-check
/* Step 2, Explore (#1397): what the image embeddings show before any label. Four tabs: the similarity map with its
 * clusters (the one place the map is drawn in full; other steps show a preview of it), the text search, the
 * similar images and the uniqueness. One grid under the tabs shows the images of the map's scope, of a search, of
 * an image's neighbours or of a border between two classes, sorted or filtered by uniqueness. */
import { borderText, classPairsBlock } from './class_pairs.js';
import { ALL, NONE, clusterScope, scopeCluster, scopeExists, scopeName, scopeRow } from '../map/cluster_scope.js';
import { clearOnEscape } from '../curation/clear_key.js';
import { imageGrid } from '../images/grid.js';
import { openLightbox } from '../images/lightbox.js';
import { scopeActions } from '../map/map_actions.js';
import { annotateImages } from '../annotations/annotate_selection.js';
import { openMapGallery, scopeImageIds } from '../map/map_gallery.js';
import { changeTask, gridScope, taskPicker } from '../map/map_task.js';
import { scopeLabel, selectAll, selectionLine } from './selection_line.js';
import { similarBandBlock } from '../map/similar_band.js';
import { similarityBlock } from '../map/similarity.js';
import { textSearchBlock } from './text_search.js';
import { uniquenessBlock } from './uniqueness.js';
import { videoClipsBlock } from './video_clips.js';
import { api } from '../../shell/api.js';
import { once } from '../../shell/dialogs.js';
import { el, fill, redraw } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';
import { toast, toastError } from '../../shell/toast.js';

/** The tabs of the step, in order (they are also the addresses #explore/map …). */
export const EXPLORE_TABS = ['map', 'search', 'similar', 'uniqueness'];

/**
 * The query of the grid of the step: the neighbours of an image or the border of a pair of classes first, then a
 * text search, else the uniqueness sort and filter; always within the scope of the map and its task.
 * @param {{similar: {id?: string, pair?: {border: string[]}}|null, textFilter: object|null, uniqueness: object,
 *   scope: string, task: number|null}} o What the step shows now.
 * @returns {object} The query of the grid (see grid.js).
 */
export function exploreQuery(o) {
  const within = gridScope(o.scope, o.task);
  const emptyText = t('cur.no_match');
  if (o.similar) return { status: 'active', ...within, ...(o.similar.pair ? { ids: o.similar.pair.border } : { similar: o.similar.id }), emptyText };
  if (o.textFilter) return { ...o.textFilter, ...within, emptyText };
  return { ...o.uniqueness, ...within, status: 'active', emptyText };
}

/**
 * The Explore step.
 * @param {object} page What the project page gives each step (`ctx`, `projectId`, `renderStepper`, `tabsView`,
 *   `showTab`, `refreshProject`, `jobStarted`...).
 * @returns {object} The panel: its `node`, `mounted`, `mount`, `refresh`, and what the other steps use of the map:
 *   `loadMap(force)`, `mapRead()`, `mapReady()`, `points()`, `mapInfo()`, `compute(button)`, `onMap(fn)` and
 *   `showSimilar(image)`.
 */
export function explorePanel(page) {
  const fm = { page };
  stage1(fm);
  stage2(fm);
  return fm.panel;
}

function stage1(fm) {
  fm.ctx = fm.page.ctx;
  fm.projectId = fm.page.projectId;
  fm.node = el('section', { class: 'panel', id: 'panel-explore', hidden: true, 'aria-labelledby': 'h-explore' });
  fm.similar = null; // {id, name}: the neighbours of an image (#613); {pair}: the border of two classes (#969)
  fm.textFilter = null; // a text search or the images of one zero-shot class (#624)
  fm.mapKey = ''; // the map and its model: the text search and the class pairs depend on them
  fm.scope = ALL; // the cluster or drawn group the grid shows (#1288), see cluster_scope.js
  fm.task = null; // the task whose map and images are shown (#1293; null: every image), see map_task.js
  fm.mapInfo = { total: 0, clusters: [], noise: 0 };
  fm.mapPromise = null;
  fm.mapDone = false;
  fm.listeners = [];
  fm.summary = null;
  fm.filterTotal = 0;
  fm.selLine = selectionLine({ scope: () => scopeLabel(fm.taskPicker.name(), fm.scope, fm.mapInfo) });
  fm.toolbar = el('div', { class: 'toolbar' });
  fm.similarBox = el('div', { class: 'similar-line', hidden: true, 'aria-live': 'polite' });
  fm.scopeActions = scopeActions({ projectId: fm.projectId, task: () => fm.task, onDone: () => after(fm), onCheck: (scope, name) => checkLabels(fm, scope, name) });
  fm.scopeRow = scopeRow({ id: 'cur-scope', onChange: (scope) => setScope(fm, scope), actions: fm.scopeActions });
  fm.mapScope = scopeRow({ id: 'sim-scope', bar: true, onChange: (scope) => setScope(fm, scope) }); // the same scope, in the bar of the map
  fm.taskPicker = taskPicker({ projectId: fm.projectId, task: () => fm.task, onChange: (task) => changeTask({ projectId: fm.projectId, grid: fm.grid, setTask: (k) => { fm.task = k; fm.taskPicker.draw(); }, reload: () => { fm.sim.load(); return fm.grid.reload(); }, onKept: (n) => fm.selLine.from('task', n) }, task) });
  fm.uniq = uniquenessBlock({ projectId: fm.projectId, onChange: () => { fm.grid.reload(); fm.videoClips.load(); } });
  fm.similarBand = similarBandBlock({ projectId: fm.projectId, compute: (button) => fm.sim.compute(button), onOpen: (items, i) => openLightbox(fm.projectId, items, i, { similar: fm.sim.ready() ? (img) => showSimilar(fm, img, 'similar') : null, changed: () => after(fm) }) });
  fm.videoClips = videoClipsBlock({
    projectId: fm.projectId, ctx: fm.ctx, jobStarted: fm.page.jobStarted, onChange: () => after(fm),
    openImages: (ids, text) => { fm.ctx.panels.images.showIds(ids, null, text); fm.page.showTab('images', true); },
  });
  fm.txt = textSearchBlock({
    ...fm.page,
    onFilter: (q) => {
      fm.textFilter = q;
      if (q) { fm.similar = null; drawSimilar(fm); }
      fm.grid.reload();
    },
  });
  fm.sim = similarityBlock({
    ...fm.page,
    tools: el('div', { class: 'sim-bar' }, fm.taskPicker.node, fm.mapScope.node), task: () => fm.task,
    actions: fm.scopeActions,
    onCheck: (scope, name) => checkLabels(fm, scope, name),
    scope: () => fm.scope,
    onScope: (scope) => setScope(fm, scope),
    onSelection: (ids) => openSelection(fm, ids),
    onView: (scope) => openGallery(fm, scope),
    onAnnotate: (ids) => annotateSelection(fm, ids),
    onOpen: (image) => openLightbox(fm.projectId, [image], 0),
    onMap: (info) => takeMap(fm, info),
  });
  fm.pairs = classPairsBlock({ projectId: fm.projectId, compute: (button) => fm.sim.compute(button), onPair: (pair) => showSimilar(fm, { pair }, 'map') });
}

function stage2(fm) {
  fm.grid = imageGrid({
    projectId: fm.projectId,
    selectable: true,
    query: () => exploreQuery({ similar: fm.similar, textFilter: fm.textFilter, uniqueness: fm.uniq.query(), scope: fm.scope, task: fm.task }),
    onSelect: (sel) => { fm.selLine.selected(sel.size); drawToolbar(fm); },
    onLoad: (total) => { fm.filterTotal = total; fm.scopeRow.shown(total); drawToolbar(fm); },
    onOpen: (items, i, where) => openLightbox(fm.projectId, items, i, { ...where, similar: fm.sim.ready() ? (img) => showSimilar(fm, img, 'similar') : null, changed: () => after(fm) }),
    targets: () => (fm.ctx.project && fm.ctx.project.task === 'regression' ? fm.ctx.project.classes : null),
    onValue: () => fm.page.refreshProject(),
  });
  clearOnEscape({ node: fm.node, grid: fm.grid, map: fm.sim });   // Esc: the drawing first, then the selection (#1334)
  fm.sections = fm.page.tabsView('explore', t('explore.sections'), [
    { id: 'map', label: t('explore.tab.map'), nodes: [fm.sim.node, fm.pairs.node] },
    { id: 'search', label: t('explore.tab.search'), nodes: [fm.txt.node] },
    { id: 'similar', label: t('explore.tab.similar'), nodes: [fm.similarBand.node] },
    { id: 'uniqueness', label: t('explore.tab.uniqueness'), nodes: [fm.uniq.node, fm.videoClips.node] },
  ], 'map');
  fill(fm.node,
    el('h2', { id: 'h-explore' }, t('step.explore')),
    fm.sections.node,
    el('div', { class: 'exp-browse' }, fm.similarBox, fm.txt.filterLine, fm.uniq.controls, fm.scopeRow.node, fm.toolbar, fm.selLine.node, fm.grid.node));
  fm.panel = {
    node: fm.node,
    mounted: false,
    mount: () => Promise.allSettled([loadMap(fm), fm.taskPicker.load(), fm.uniq.load(), fm.videoClips.load(), fm.txt.load(), loadPairs(fm), loadSummary(fm), fm.grid.reload()]), // a skeleton shows meanwhile (#1103)
    refresh: () => { loadMap(fm, true); fm.taskPicker.load(); fm.uniq.load(); fm.videoClips.load(); fm.txt.load(); loadPairs(fm); loadSummary(fm); fm.grid.reload(); },
    loadMap: (force = false) => loadMap(fm, force),
    mapRead: () => fm.mapDone,
    mapReady: () => fm.sim.ready(),
    points: () => fm.sim.points(),
    mapInfo: () => fm.mapInfo,
    compute: (button) => fm.sim.compute(button),
    onMap: (fn) => { fm.listeners.push(fn); },
    showSimilar: (img) => showSimilar(fm, img, 'similar'),
    showPicks: (ids) => showPicks(fm, ids),
  };
}

/** Reads the map once (another step may ask first: Curation shows its preview), or again with `force`. */
function loadMap(fm, force = false) {
  if (fm.mapPromise && !force) return fm.mapPromise;
  fm.mapPromise = fm.sim.load().finally(() => { fm.mapDone = true; drawBand(fm); tell(fm); });
  return fm.mapPromise;
}
/** Tells the other steps that the map changed (or was read). */
function tell(fm) { fm.listeners.forEach((fn) => fn()); }
/** The pairs of classes the map mixes up (#969): classification projects only. */
function loadPairs(fm) {
  if (!fm.pairs) return undefined;   // the map block reports its first state while the step is built
  const classified = !!(fm.ctx.project && fm.ctx.project.task === 'classification');
  fm.pairs.node.hidden = !classified;
  return classified ? fm.pairs.load() : undefined;
}
/* the groups of similar images (#1324) come with the curation summary */
async function loadSummary(fm) {
  try { fm.summary = await api('GET', `/projects/${fm.projectId}/curation`); } catch { fm.summary = null; }
  fm.summaryRead = true;
  drawBand(fm);
}
/* the band of similar images: review only, in its own tab; it needs the map's embeddings */
function drawBand(fm) {
  const similar = fm.summary && fm.summary.similar;
  fm.similarBand.set(similar, fm.summaryRead && fm.mapDone ? fm.sim.ready() : null);   // null: still loading (#1358)
  if (fm.sections) fm.sections.setCount('similar', similar && similar.groups ? similar.groups.length : null);
}
/** A new state of the map: the uniqueness, the text search and the class pairs follow it; a scope it no longer has
 *  goes back to every image (a cluster with a toast); the sidebar shows whether a map exists. */
function takeMap(fm, { ready, noise, model, version, total, clusters, drawn }) {
  if (fm.uniq) fm.uniq.setMap(ready);
  if (`${ready}|${model || ''}` !== fm.mapKey) { fm.mapKey = `${ready}|${model || ''}`; fm.txt.load(); loadPairs(fm); }
  const made = `${ready}|${version || ''}`;
  if (fm.summaryRead && fm.mapMade !== undefined && made !== fm.mapMade) loadSummary(fm);   // a map was (re)computed: its groups of similar images are new (#1541)
  fm.mapMade = made;
  fm.mapInfo = { total, clusters, noise, drawn };
  if (!scopeExists(fm.scope, fm.mapInfo)) {
    if (fm.scope !== NONE) toast(t('scope.gone'), 'info', 5000);
    fm.scope = ALL;
    if (fm.grid) fm.grid.reload();   // the block reports its first map while the step is built, before the grid
  }
  const shown = { ready: !!ready, clusters: (clusters || []).length };
  if (fm.ctx.map?.ready !== shown.ready || fm.ctx.map?.clusters !== shown.clusters) { fm.ctx.map = shown; fm.page.renderStepper(); }
  queueMicrotask(() => { drawScopes(fm); drawBand(fm); tell(fm); });   // the block calls this while it is built, before `sim` exists
}
/** Draws the scope in both of its places: the line above the grid and the bar of the map. */
function drawScopes(fm) {
  fm.scopeRow.draw(fm.mapInfo, fm.scope);
  fm.mapScope.draw(fm.mapInfo, fm.scope);
  fm.sim.refresh();
}
/** Shows the images of one scope of the map (#1288). */
function setScope(fm, scope) {
  fm.scope = scope;
  drawScopes(fm);
  fm.grid.reload();
}
/** The gallery over the map (#1408): the images of a scope, all marked; `[` and `]` go to the previous and next cluster. */
async function openGallery(fm, scope) {
  try {
    const ids = await scopeImageIds(fm.projectId, scope, fm.task);
    showGallery(fm, ids, scopeName(scope, fm.mapInfo), {
      step: (direction) => nextCluster(fm, scope, direction).then((next) => { if (next) scope = next.scope; return next; }),
    });
  } catch (err) { toastError(err); }
}
/** "View images" of the selection on the map (#1529): the same gallery over the map, with the images picked all marked;
 *  Esc closes it and the map keeps the selection. */
function openSelection(fm, ids) {
  showGallery(fm, ids, t('sel.gallery_title'), {});
}
/** Opens the gallery of the step on `ids`; `extra` adds what only a cluster has (the arrows to the next one). */
function showGallery(fm, ids, title, extra) {
  openMapGallery({
    projectId: fm.projectId, ids, title,
    host: fm.node.parentElement, below: fm.sections.node.querySelector('.step-tabs'),
    onChange: () => after(fm), onAnnotate: (marked) => annotateSelection(fm, marked),
    bulk: fm.ctx.project && fm.ctx.project.task === 'classification' ? { project: () => fm.ctx.project, changed: () => after(fm) } : null,
    ...extra,
  });
}
/** "Annotate N" (#1410): the images become a round and the annotator opens on it (the rounds, when the type has none). */
function annotateSelection(fm, ids) {
  return annotateImages({
    projectId: fm.projectId, ids, task: fm.ctx.project && fm.ctx.project.task,
    openRounds: () => { if (fm.ctx.subtabs.annotations) fm.ctx.subtabs.annotations.select('rounds'); fm.page.showTab('annotations', true); },
  });
}
/** The images of the cluster after (+1) or before (-1) the one shown, round again; null when the scope is not a cluster. */
async function nextCluster(fm, scope, direction) {
  const list = fm.mapInfo.clusters.map((c) => clusterScope(c.group));
  const at = scopeCluster(scope) == null ? -1 : list.indexOf(scope);
  if (at < 0) return null;
  const next = list[(at + direction + list.length) % list.length];
  return { scope: next, title: scopeName(next, fm.mapInfo), ids: await scopeImageIds(fm.projectId, next, fm.task) };
}
/** "Show similar" (#613): the grid keeps this image and the ones closest to it on the map; with `{pair}` it keeps
 *  the border images of a pair of classes, the most similar first (#969). `tab` is the tab to show. */
function showSimilar(fm, img, tab) {
  fm.similar = img.pair ? { pair: img.pair } : { id: img.id, name: img.name };
  fm.textFilter = null;
  fm.txt.clear();
  drawSimilar(fm);
  fm.sections.select(tab);
  if (fm.ctx.tab !== 'explore' && fm.page.showTab) fm.page.showTab('explore');
  fm.grid.reload();
}
/** "View on the map" of a round (#1409): the Map tab opens with the images of the round as the selection (the bar counts
 *  them); the ones the map does not have are left out. */
async function showPicks(fm, ids) {
  fm.sections.select('map');
  fm.page.showTab('explore', true);
  await loadMap(fm);
  if (!fm.sim.selectIds(ids)) toast(t('sel.round_none'), 'info', 5000);
}
function drawSimilar(fm) {
  fm.similarBox.hidden = !fm.similar;
  fill(fm.similarBox, fm.similar
    ? [el('span', null, fm.similar.pair ? borderText(fm.similar.pair) : t('cur.similar_to', { name: fm.similar.name })),
      el('button', { type: 'button', class: 'btn small', onclick: () => { fm.similar = null; drawSimilar(fm); fm.grid.reload(); } }, t('cur.similar_clear'))]
    : []);
}
/* "Check labels" on a scope (#1291): the check is a part of Curation, which opens on it */
function checkLabels(fm, scope, name) {
  const curation = fm.ctx.panels && fm.ctx.panels.curation;
  if (!curation) return;
  if (fm.ctx.subtabs && fm.ctx.subtabs.curation) fm.ctx.subtabs.curation.select('labelcheck');
  fm.page.showTab('curation');
  curation.checkScope(scope, name, fm.task);
}
function drawToolbar(fm) {
  const n = fm.grid.selected.size;
  redraw(fm.toolbar,
    el('button', { type: 'button', class: 'btn', 'data-act': 'all', disabled: !fm.filterTotal, title: t('cur.select_all'), onclick: () => selectAll(fm.grid, fm.selLine) }, t('cur.select_all_n', { n: num(fm.filterTotal) })),
    n ? el('button', { type: 'button', class: 'btn', 'data-act': 'clear', onclick: () => fm.grid.setSelected([]) }, t('cur.clear')) : null,
    n ? el('button', { type: 'button', class: 'btn primary', 'data-act': 'exclude', onclick: once(() => exclude(fm)) }, t('cur.exclude')) : null);
}
/* the images changed (excluded, tagged, a value set): the project, this grid and the Curation step follow */
async function after(fm) {
  await fm.page.refreshProject();
  fm.grid.reload();
  loadMap(fm, true);   // the map: its clusters' coverage, the images it still has, and whether it is outdated
  loadSummary(fm);   // the groups of similar images lose the images that went
  const curation = fm.ctx.panels && fm.ctx.panels.curation;
  if (curation && curation.mounted) curation.refresh();
}
async function exclude(fm) {
  const ids = [...fm.grid.selected];
  try {
    const r = await api('POST', `/projects/${fm.projectId}/images/exclude`, { json: { ids, reason: 'manual' } });
    toast(tn('cur.excluded_n', (r && r.changed) ?? ids.length), 'success', 5000);
    await after(fm);
  } catch (err) { toastError(err); }
}
