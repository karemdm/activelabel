// @ts-check
/* The similarity map of the Curation step: embeddings of the images (a small network in the training environment),
 * a 2-D map where similar images sit together, and groups of similar images. The same map opens in the FiftyOne
 * App (Embeddings panel). */
import { api, jobFailure } from '../../shell/api.js';
import { fiftyoneError, sayFiftyoneMissing } from '../../shell/features.js';
import { el, fill, icon } from '../../shell/dom.js';
import { emptyState, errorState } from '../../shell/widgets.js';
import { num, t, tn, tr } from '../../shell/i18n.js';
import { confirmDialog, returnFocus } from '../../shell/dialogs.js';
import { dropTab, reserveTab } from '../../shell/newtab.js';
import { isActiveJob, poll } from '../../shell/poll.js';
import { toast, toastError } from '../../shell/toast.js';
import { ALL, NONE, drawnOf, drawnScope, scopeCluster, scopeGroup, scopeInfo } from './cluster_scope.js';
import { drawnInTask, taskParam } from './map_task.js';
import { NO_GROUP, mapCanvas } from './map_canvas.js';
import { GROUP_LIMIT, changeGroup, clusterList, drawnList, focusRow, loadDrawn, markRows } from './map_groups.js';
import { drawTool } from './map_draw.js';
import { foldList } from './map_fold.js';
import { summaryPanel } from './map_summary.js';
import { mapPicker } from './map_pick.js';
import { mapBar, modelLine } from './map_bar.js';
import { idsInScope, idsOfCluster, selectionBar } from './map_select.js';
import { loadStats, readOrder, rememberOrder } from './map_rank.js';
import { colourControl, legendBox, legendOf, marksOf, modesFor, paintOf, readClusters, readMode, rememberClusters, rememberMode } from './map_colour.js';
import { computeDialog, modelLabel, regroupDialog } from './map_dialogs.js';

/** The line that says where a computation is. */
export function statusText(state) {
  if (state.status === 'queued') return t('sim.queued');
  if (state.status === 'running') {
    if (state.phase === 'embedding' && state.total) return t('sim.embedding', { done: num(state.done || 0), total: num(state.total) });
    return tr(`sim.phase.${state.phase || 'environment'}`, t('sim.phase.environment'));
  }
  if (state.status === 'failed') return t('sim.failed', { error: failureText(state) });
  if (state.status === 'cancelled') return t('sim.cancelled');
  return '';
}

/** Why a computation failed, in the language of the interface (by the error code, else the text the server wrote). */
function failureText(state) {
  return state.error === 'interrupted' ? t('sim.interrupted') : jobFailure(state) || '';
}

/** The line that says where a regrouping is. */
export function clusterStatusText(state) {
  if (state.status === 'queued') return t('sim.cluster.queued');
  if (state.status === 'running') return t('sim.cluster.running');
  if (state.status === 'failed') return t('sim.cluster.failed', { error: failureText(state) });
  if (state.status === 'cancelled') return t('sim.cluster.cancelled');
  return '';
}

/** The model to use: the one picked, else the one of the map (to compute it again), else the default of the server. */
export function chosenModel(models, picked, state, fallback) {
  const known = (key) => !!key && (models || []).some((m) => m.key === key);
  if (known(picked)) return picked;
  return known(state && state.backbone) ? state.backbone : fallback;
}

/** The images of a map that have no group. */
export function noiseCount(points) {
  return ((points && points.group) || []).filter((g) => g === NO_GROUP).length;
}

/** The similarity block. `page` gives {projectId, ctx, jobStarted, onMap, tools, scope, onScope, onView, onOpen,
 *  actions}:
 *  `tools` is a bar the step puts above the map (the scope of the map, #1288), `scope()` the scope in use,
 *  `onScope(scope)` what a pick on the map does (#1289), `onView(scope)` what "View the N images" of the summary does
 *  and `onOpen(image)` what a click on its typical image does, `actions` the "Actions" menu of the summary (#1291);
 *  `onMap({ready, noise, model, version, total, clusters})` (`version`: when the map was made)
 *  tells the step whether a map exists, how many images have no group, which model made it, how many images the map
 *  has and its clusters (`{group, size}`). Returns {node, load, ready,
 *  points, compute}: `points()` gives the points of the map (`{ids, xy, group}`), for the compact map of the step
 *  (#865); `compute(button)` starts a map as its own button does (the class pairs offer it, #969). */
export function similarityBlock(page) {
  const fm = { page };
  fm.readFn = () => read(fm);
  fm.cancelFn = () => cancel(fm);
  fm.cancelRegroupFn = () => cancelRegroup(fm);
  fm.openAppFn = () => openApp(fm);
  fm.loadFn = () => load(fm);
  fm.hasMapFn = () => hasMap(fm);
  fm.mapPointsFn = () => mapPoints(fm);

  similarityBlockStage1(fm);
  return { node: fm.node, load: fm.loadFn, ready: fm.hasMapFn, points: fm.mapPointsFn, compute: (button) => start(fm, button), refresh: () => showMap(fm), drawing: () => fm.drawTool.active(), cancelDraw: () => fm.drawTool.cancel(), selected: () => !!liveSelection(fm), clearSelection: () => clearSelection(fm), selectIds: (ids) => selectIds(fm, ids) };
}

function similarityBlockStage1(fm) {
  fm.projectId = fm.page.projectId;
  fm.ctx = fm.page.ctx;
  fm.jobStarted = fm.page.jobStarted;
  fm.onMap = fm.page.onMap;
  fm.node = el('section', { class: 'sim', 'aria-label': t('sim.title') });
  fm.live = el('p', { class: 'sr-only', 'aria-live': 'polite' });
  fm.state = {}; // the state of the computation, without the points (#814)
  fm.map = null; // {version, points}: the points, read once per map and kept
  fm.cluster = {}; // the regrouping of the map (#614)
  fm.reqs = null; // what the map needs (#664): packages to install, devices, images
  fm.device = 'auto';
  fm.loaded = false; // the first read of the map is done
  fm.picked = null; // the embedding model the person chose (#627); null: the map's own, else the default
  fm.canvas = mapCanvas();
  fm.mode = readMode(fm.projectId, projectOf(fm).task);   // what colours the dots (#1403): cluster, annotated or class
  fm.clusters = readClusters(fm.projectId);   // the outline of the cluster picked is drawn
  fm.stats = new Map(); // how much of each cluster is annotated (#1404), read with the map
  fm.order = readOrder(fm.projectId); // how the list orders the clusters: by size, lowest coverage or most mixed
  fm.marks = null; // the annotated images and their classes, read once the map is coloured by them
  fm.painted = null; // the points with the colour of each dot, kept while nothing they depend on changes
  fm.legend = el('div', { class: 'map-legend-host' });
  fm.sel = null; // the images picked on the map (#1406): {ids, polygon, scope}; not saved, gone with Esc
  fm.selHost = el('div', { class: 'sim-selhost' });
  fm.selShown = null; // the selection the bar was built for
  fm.list = null; // the lists of the clusters and of the drawn groups (map_groups.js), drawn with the map
  fm.drawn = []; // the groups drawn on the map (#1290)
  fm.limit = GROUP_LIMIT; // the most groups a project has
  fm.summary = summaryPanel({ projectId: fm.projectId, task: () => taskOf(fm), onView: (scope) => fm.page.onView?.(scope), onOpen: (image) => fm.page.onOpen?.(image), actions: fm.page.actions, onCheck: fm.page.onCheck });
  fm.picker = mapPicker({
    canvas: fm.canvas, points: fm.mapPointsFn, info: () => infoOf(fm), scope: () => scopeOf(fm),
    onPick: (scope) => pick(fm, scope), draw: () => showMap(fm),
  });
  fm.drawTool = drawTool({
    points: fm.mapPointsFn, groups: () => fm.drawn, limit: () => fm.limit, onDraft: () => showMap(fm),
    onSave: (body) => saveGroup(fm, body), onSaveOutline: (group, polygon) => changeGroup(fm.projectId, group.id, { polygon }),
    onChanged: (id) => groupsChanged(fm, drawnScope(id)), onMode: (on) => { fm.list?.toggleAttribute('inert', on); showMap(fm); },
    onSelect: (ids, polygon) => select(fm, ids, polygon),
  });
  fm.picker.node.append(fm.drawTool.overlay, fm.legend);
  fm.canvas.addEventListener('keydown', (e) => {   // V, B and L pick the tools; D draws a group, as the spec of the map keys says
    if (fm.drawTool.toolKey(e)) return;
    if (e.key.toLowerCase() === 'd' && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); fm.drawTool.start(); }
  });
  fm.poller = poll(fm.readFn, { every: 2000, node: fm.node });
  draw(fm);
}

function model(fm) {
  return chosenModel(fm.reqs && fm.reqs.models, fm.picked, fm.state, fm.reqs && fm.reqs.default_model);
}
async function requirements(fm) {
  try {
    const query = fm.reqs ? `?model=${encodeURIComponent(model(fm))}` : '';   // the packages to install depend on the model
    fm.reqs = await api('GET', `/projects/${fm.projectId}/curation/similarity/requirements${query}`);
  } catch (err) {
    if (err.status !== 404) toastError(err);
  }
  return fm.reqs;
}
/** The query that tells the server which model is chosen (a map of another model is outdated), once one is picked. */
const pickedQuery = (fm, joiner) => (fm.picked ? `${joiner}model=${encodeURIComponent(fm.picked)}` : '');
/** The project of the page (empty while it is not read). */
const projectOf = (fm) => (fm.ctx && fm.ctx.project) || {};
/** The task whose map is shown (#1293; null: every image). */
const taskOf = (fm) => (fm.page.task ? fm.page.task() : null);
/** Reads the points when the map has some this page does not have yet (a new map or a regrouping), else keeps them. */
async function loadPoints(fm) {
  if (!(fm.state.points_count > 0) || (fm.map && fm.map.version === fm.state.points_version)) return;
  const full = (await api('GET', `/projects/${fm.projectId}/curation/similarity${pickedQuery(fm, '?')}${taskParam(taskOf(fm), fm.picked ? '&' : '?')}`)) || {};
  fm.map = { version: full.points_version, points: full.points || { ids: [], xy: [], group: [] } };
}
/** The state a POST answers with, without its points (they are read by `loadPoints`). */
function takeState(fm, answer) {
  const { points, ...rest } = answer || {};
  fm.state = rest;
}
function mapPoints(fm) {
  return (fm.map && fm.map.points) || { ids: [], xy: [], group: [] };
}
/** Reads which images are annotated and their classes, when the map is coloured by them (#1403). */
async function loadMarks(fm) {
  if (fm.mode === 'cluster') return;
  try {
    fm.marks = marksOf(await api('GET', `/projects/${fm.projectId}/curation/similarity/marks`));
  } catch (err) {
    if (err.status !== 404) toastError(err);
  }
}
/** The points the canvas draws: the map's own, with the colour of each dot when it is coloured by annotation or class. */
function paintedPoints(fm) {
  const points = mapPoints(fm);
  const project = projectOf(fm);
  const kept = fm.painted;
  if (kept && kept.points === points && kept.mode === fm.mode && kept.marks === fm.marks && kept.colors === project.class_colors) return kept.out;
  const { colour, quiet } = paintOf(fm.mode, points, fm.marks, project);
  fm.painted = { points, mode: fm.mode, marks: fm.marks, colors: project.class_colors, out: colour ? { ...points, colour } : points, quiet };
  return fm.painted.out;
}
/** Colours the map in another way (#1403): kept for the project, with the marks read when they are needed. */
async function colourBy(fm, mode) {
  fm.mode = mode;
  rememberMode(fm.projectId, mode);
  await loadMarks(fm);
  showMap(fm);
}
/** The sizes on the map, with the groups drawn on it. */
function infoOf(fm) {
  return { ...scopeInfo(fm.state), drawn: drawnInTask(fm.drawn, taskOf(fm), mapPoints(fm).ids) };
}
/** Reads the drawn groups (a toast says when some of their images left the project). */
async function readDrawn(fm) {
  const answer = await loadDrawn(fm.projectId);
  fm.drawn = answer.groups;
  fm.limit = answer.limit;
  if (answer.gone) toast(tn('groups.gone', answer.gone), 'info', 6000);
}
function scopeOf(fm) {
  return fm.page.scope ? fm.page.scope() : ALL;
}
/** Draws the map with the scope standing out (and the group under the pointer while nothing is picked); the images of
 *  a drawn group, or inside the outline being drawn, are marked on a faded map. */
function showMap(fm) {
  if (!hasMap(fm)) return;
  const group = drawnOf(scopeOf(fm), infoOf(fm));
  const picked = liveSelection(fm);
  const marked = fm.drawTool.draft() || (picked ? picked.ids : null) || (group ? new Set(group.ids || []) : null);
  const points = paintedPoints(fm);
  fm.canvas.show(points, marked, { scope: scopeGroup(scopeOf(fm)), hover: fm.picker.hover(), dim: !!marked, hull: fm.clusters, quiet: fm.painted.quiet });
  fill(fm.legend, legendBox(legendOf(fm.mode, fm.marks, projectOf(fm))));
  fm.drawTool.outline(fm.state.provisional ? [] : fm.drawn, group ? group.id : '');   // the outlines belong to the saved map's layout
  drawSelection(fm, picked);
  if (fm.list) markRows(fm.list, scopeOf(fm), fm.picker.hover());
  fm.summary.show(scopeOf(fm), infoOf(fm), String(fm.state.points_version || ''));
}
function hasMap(fm) {
  return mapPoints(fm).ids.length > 0;
}
/** A read that failed: the block shows what it has (no map) instead of waiting, and does not poll. */
function unread(fm) {
  fm.loaded = true;
  draw(fm);
  return false;
}
async function read(fm) {
  try {
    fm.cluster = (await api('GET', `/projects/${fm.projectId}/curation/similarity/clustering`)) || {};   // first: the groups it made are in the map read next
  } catch (err) {
    if (err.status !== 404) toastError(err);
    return unread(fm);
  }
  try {
    fm.state = (await api('GET', `/projects/${fm.projectId}/curation/similarity?points=0${pickedQuery(fm, '&')}${taskParam(taskOf(fm), '&')}`)) || {};   // while it runs: the state only
    const before = fm.map && fm.map.version;
    await loadPoints(fm);
    if (fm.map && fm.map.version !== before) fm.sel = null;   // a new map: the images picked are not on it
    await loadMarks(fm);
    if (!isActiveJob(fm.state) && !isActiveJob(fm.cluster)) fm.stats = hasMap(fm) && !fm.state.provisional ? await loadStats(fm.projectId, taskOf(fm)) : new Map();   // not on every poll of a running job
    if (fm.drawTool.active() && fm.map && fm.map.version !== before) fm.drawTool.cancel(t('groups.draft_dropped'));
    if (hasMap(fm)) await readDrawn(fm);
  } catch (err) {
    if (err.status !== 404) toastError(err);
    return unread(fm);
  }
  if (!fm.reqs) await requirements(fm);
  fm.loaded = true;
  draw(fm);
  return isActiveJob(fm.state) || isActiveJob(fm.cluster);
}
function load(fm) {
  return fm.poller.start();
}
async function regroup(fm, button) {
  const body = await regroupDialog({ images: mapPoints(fm).ids.length, current: fm.cluster });
  if (!body) { returnFocus(button); return; }
  try {
    fm.cluster = await api('POST', `/projects/${fm.projectId}/curation/similarity/clustering`, { json: body });
    toast(t('sim.regroup.started'), 'info', 4000);
    draw(fm);
    fm.poller.start(1000);
  } catch (err) {
    toastError(err);
    load(fm);   // a 409 means the state shown was old
  }
}
async function cancelRegroup(fm) {
  try {
    fm.cluster = await api('POST', `/projects/${fm.projectId}/curation/similarity/clustering/cancel`);
    load(fm);
  } catch (err) { toastError(err); }
}
/* the first map installs PyTorch in the training environment: confirm it like the training dialog does (#664) */
async function ready(fm) {
  const need = await requirements(fm);
  if (!need) return true;
  if (!need.install_needed) return true;
  return confirmDialog({
    title: t('sim.install_title'),
    text: t('tr.packages_note', { list: need.missing.join(', ') }),
    confirmLabel: t('sim.install_confirm'),
    danger: false,
  });
}
/** Asks what to compute with (the dialog), then computes. The grouping chosen under "Advanced" goes in the request:
 *  the job applies it and saves it with the map (#1505). */
async function start(fm, button) {
  button.disabled = true;
  try {
    const need = fm.reqs || (await requirements(fm));
    if (need && need.images < need.min_images) {
      toast(t('sim.too_few', { min: num(need.min_images), n: num(need.images) }), 'error', 6000);
      return;
    }
    const choice = await computeDialog({
      models: (need && need.models) || [], devices: need && need.devices, model: model(fm), device: fm.device, mapModel: fm.state.backbone,
      images: need ? need.images : 0, current: fm.cluster, onModel: (key) => { fm.picked = key; },
    });
    if (!choice) return;
    if (choice.model) fm.picked = choice.model;
    fm.device = choice.device;
    if (!(await ready(fm))) return;
    takeState(fm, await api('POST', `/projects/${fm.projectId}/curation/similarity`, { json: { device: fm.device, model: model(fm), grouping: choice.grouping } }));
    toast(t('sim.started'), 'info', 4000);
    draw(fm);
    fm.poller.start(1000);
  } catch (err) {
    toastError(err);
  } finally {
    button.disabled = false;
    returnFocus(button, fm.node.querySelector('#sim-recompute'), fm.node.querySelector('#sim-compute'));
  }
}
async function cancel(fm) {
  try {
    takeState(fm, await api('POST', `/projects/${fm.projectId}/curation/similarity/cancel`));
    load(fm);
  } catch (err) { toastError(err); }
}
async function openApp(fm) {
  if (sayFiftyoneMissing()) return;   // #675
  const tab = fm.ctx ? reserveTab(t('cur.fo_waiting')) : null;
  try {
    const job = await api('POST', `/projects/${fm.projectId}/fiftyone`, { json: {} });
    if (job && job.id && fm.ctx) fm.ctx.openWhenDone.set(job.id, tab); else dropTab(tab);
    toast(t('sim.fo_starting'), 'info', 6000);
    if (fm.jobStarted) await fm.jobStarted(job);
  } catch (err) { dropTab(tab); if (!fiftyoneError(err)) toastError(err); }
}
/** The lists of the clusters and of the drawn groups, drawn again with the map; showMap marks the scope on them. */
function groupList(fm) {
  const typical = new Map((fm.state.groups || []).map((g) => [g.group, g.typical]));
  const onPick = (scope) => pick(fm, scope);
  fm.list = el('div', { class: 'sim-lists', inert: fm.drawTool.active() }, fm.state.provisional ? null : clusterList({ projectId: fm.projectId, info: infoOf(fm), typical, stats: fm.stats, order: fm.order, onOrder: (order) => orderBy(fm, order), onPick }),
    drawnList({
      info: infoOf(fm), onPick, onNew: () => fm.drawTool.start(), blocked: fm.state.provisional ? 'sim-draw-reason' : '', limit: fm.limit, projectId: fm.projectId,
      onChanged: (id) => groupsChanged(fm, drawnScope(id)), onDeleted: (g) => groupDeleted(fm, g), onEdit: (g) => fm.drawTool.edit(g),
    }));
  return fm.list;
}
/** Orders the clusters in another way (#1404): kept for the project; the select keeps the focus. */
function orderBy(fm, order) {
  fm.order = order;
  rememberOrder(fm.projectId, order);
  draw(fm);
  /** @type {HTMLElement|null} */ (fm.list && fm.list.querySelector('#sim-order'))?.focus();
}
/** Saves a group drawn on the map and picks it. */
async function saveGroup(fm, body) {
  const group = await api('POST', `/projects/${fm.projectId}/curation/groups`, { json: body });
  await readDrawn(fm);
  draw(fm);   // the step learns of the new group before it is picked
  pick(fm, drawnScope(group.id));
  toast(t('groups.saved', { name: group.name }), 'success', 4000);
  return group;
}
/** Reads the groups again after one changed, and puts the focus back on its row. */
async function groupsChanged(fm, focus) {
  await readDrawn(fm);
  draw(fm);
  focusRow(fm.list, focus);
}
/** After a group is deleted: every image again when it was the scope, and the focus on "New group". */
async function groupDeleted(fm, group) {
  if (scopeOf(fm) === drawnScope(group.id)) pick(fm, ALL);
  await readDrawn(fm);
  draw(fm);
  /** @type {HTMLElement|null} */ (fm.list && fm.list.querySelector('.sim-new'))?.focus();
}
/** A pick of a scope (a click on a cluster of the map or on a row of the list): the step shows it, and a cluster
 *  becomes the selection (#1407), the same one a box or a lasso make; any other scope drops the selection. */
function pick(fm, scope) {
  const group = scopeCluster(scope) != null || scope === NONE ? scopeGroup(scope) : null;
  const ids = group == null ? [] : idsOfCluster(mapPoints(fm), group);
  fm.sel = ids.length ? { ids: new Set(ids), polygon: null, scope } : null;
  if (fm.page.onScope) fm.page.onScope(scope);
  showMap(fm);
}
/** The selection while it holds: one made by a click on a cluster ends when the scope is another. */
function liveSelection(fm) {
  if (fm.sel && fm.sel.scope != null && scopeOf(fm) !== fm.sel.scope) fm.sel = null;
  return fm.sel;
}
/** Keeps the images a box or a lasso picked that are in the scope (none: nothing is selected). */
function select(fm, all, polygon) {
  const drawn = drawnOf(scopeOf(fm), infoOf(fm));
  const ids = idsInScope(all, mapPoints(fm), { group: scopeGroup(scopeOf(fm)), drawn: drawn ? new Set(drawn.ids || []) : null });
  fm.sel = ids.length ? { ids: new Set(ids), polygon, scope: null } : null;
  if (!ids.length) toast(t('sel.empty'), 'info', 3000);
  showMap(fm);
}
/** Makes the images of a round (or any list) the selection, the ones the map has; the bar then counts them. Returns how many are on the map. */
function selectIds(fm, ids) {
  const onMap = new Set(mapPoints(fm).ids);
  const kept = ids.filter((id) => onMap.has(id));
  fm.sel = kept.length ? { ids: new Set(kept), polygon: null, scope: null } : null;
  showMap(fm);
  return kept.length;
}
/** Clears the selection (Esc, or the ✕ of the bar); one made by a cluster also leaves its scope. */
function clearSelection(fm) {
  if (fm.sel && fm.sel.scope != null) { pick(fm, ALL); return; }
  fm.sel = null;
  showMap(fm);
}
/** The bar of the selection under the map, built again only when the selection changes. */
function drawSelection(fm, picked) {
  if (fm.selShown === picked) return;
  fm.selShown = picked;
  if (!picked) { fill(fm.selHost); return; }
  const ids = [...picked.ids];
  const actions = fm.page.actions ? fm.page.actions({ scope: ALL, n: ids.length, name: t('sel.name'), label: t('sel.more'), icon: true, ids, after: () => clearSelection(fm) }) : null;
  const polygon = picked.polygon;
  fill(fm.selHost, selectionBar(ids.length, {
    clear: () => clearSelection(fm), view: () => fm.page.onSelection?.(ids), save: polygon ? () => fm.drawTool.saveAs(polygon, ids) : null,
    annotate: fm.page.onAnnotate ? () => fm.page.onAnnotate(ids) : undefined,
  }, actions));
}
/** The line under the bar while a map or a regrouping is being computed: where it is, and how to cancel it. */
function progressLine(fm, status) {
  const regrouping = isActiveJob(fm.cluster);
  return el('div', { class: 'sim-progress', id: 'sim-progress' },
    el('span', { class: 'muted' }, status),
    el('button', { type: 'button', class: 'btn small', onclick: regrouping ? fm.cancelRegroupFn : fm.cancelFn }, regrouping ? t('sim.regroup.cancel') : t('sim.cancel')));
}
/** What the panel shows without a map (#1398): a sentence and the one primary button, the progress of a computation,
 *  or why the last one failed; nothing but "Loading" before the first read. */
function emptyPanel(fm, status) {
  if (!fm.loaded) return el('p', { class: 'muted sim-loading' }, t('common.loading'));
  const few = fm.reqs && fm.reqs.images < fm.reqs.min_images;
  const compute = el('button', { type: 'button', class: 'btn primary', id: 'sim-compute', disabled: few, onclick: (e) => start(fm, e.currentTarget) }, t('sim.compute'));
  if (isActiveJob(fm.state) || isActiveJob(fm.cluster)) return el('div', { class: 'sim-empty' }, progressLine(fm, status));
  if (fm.state.status === 'failed') {
    return errorState(status, el('button', { type: 'button', class: 'btn', id: 'sim-retry', onclick: (e) => start(fm, e.currentTarget) }, t('sim.retry')),
      el('a', { class: 'btn', href: '/activity' }, t('sim.details')));
  }
  return el('div', { class: 'sim-empty' }, emptyState('grid', { text: status && fm.state.status === 'cancelled' ? status : t('sim.empty'), compact: true }, compute),
    few ? el('p', { class: 'hint' }, t('sim.too_few', { min: num(fm.reqs.min_images), n: num(fm.reqs.images) })) : null);
}
/** The bar of a finished map, with the model it was made with and the licence of its weights in the menu. */
function barOf(fm) {
  const models = (fm.reqs && fm.reqs.models) || [];
  const made = models.find((m) => m.key === fm.state.backbone);
  const few = !!fm.reqs && fm.reqs.images < fm.reqs.min_images;
  return mapBar({
    left: [fm.page.tools || null, colourControl({
      mode: fm.mode, modes: modesFor(projectOf(fm).task), clusters: fm.clusters, onMode: (mode) => colourBy(fm, mode),
      onClusters: (on) => { fm.clusters = on; rememberClusters(fm.projectId, on); showMap(fm); },
    })], busy: isActiveJob(fm.state) || isActiveJob(fm.cluster), few,
    model: fm.state.backbone ? modelLine(modelLabel(models, fm.state.backbone), fm.state.finished) : '',
    licence: made ? t('sim.model_licence', { licence: made.licence }) : '',
    on: { compute: (button) => start(fm, button), regroup: (button) => regroup(fm, button), openApp: fm.openAppFn },
  });
}
function draw(fm) {
  const active = isActiveJob(fm.state);
  const regrouping = isActiveJob(fm.cluster);
  const done = hasMap(fm);
  if (fm.onMap) fm.onMap({ ready: done, noise: done && !fm.state.provisional ? noiseCount(mapPoints(fm)) : 0, model: fm.state.backbone || '', version: fm.state.finished || '', total: mapPoints(fm).ids.length, clusters: done ? fm.state.groups || [] : [], drawn: done ? infoOf(fm).drawn : [] });   // sized in the task of the map, as the list is
  fm.drawTool.allow(!active && !regrouping && !fm.state.provisional, fm.state.provisional ? 'sim-draw-reason' : '');   // no drawing while the map is computed or provisional
  const status = statusText(fm.state) || clusterStatusText(fm.cluster);
  fm.live.textContent = status;
  const body = [];
  if (done) {
    groupList(fm);
    showMap(fm);
    body.push(barOf(fm), active || regrouping ? progressLine(fm, status) : null);
    if (fm.state.provisional) body.push(el('p', { class: 'sim-note', id: 'sim-provisional' }, icon('info'), t('sim.provisional')), el('p', { class: 'hint', id: 'sim-draw-reason' }, t('groups.draw_reason')));
    else if (fm.state.outdated) body.push(el('p', { class: 'sim-note' }, icon('info'), t('sim.outdated')));
    if (fm.state.fiftyone_error) body.push(el('p', { class: 'sim-note' }, icon('info'), t('sim.fo_failed', { error: fm.state.fiftyone_error })));
    body.push(fm.drawTool.bar, el('div', { class: 'sim-stage' }, el('div', { class: 'sim-mapcol' }, fm.picker.node, fm.selHost), foldList({ list: fm.list, title: t('sim.lists'), open: !!fm.foldOpen, onToggle: (open) => { fm.foldOpen = open; } }), fm.summary.node));
  } else body.push(emptyPanel(fm, status));
  fill(fm.node, ...body, active || regrouping ? el('p', { class: 'sr-only', id: 'sim-regroup-reason' }, t('sim.regroup.wait')) : null, fm.live);
}
