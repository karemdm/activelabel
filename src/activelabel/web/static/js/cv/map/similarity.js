// @ts-check
/* The similarity map of the Curation step: embeddings of the images (a small network in the training environment),
 * a 2-D map where similar images sit together, and groups of similar images. The same map opens in the FiftyOne
 * App (Embeddings panel). */
import { api, jobFailure, publishFailure } from '../../shell/api.js';
import { fiftyoneError, sayFiftyoneMissing } from '../../shell/features.js';
import { el, fill, icon } from '../../shell/dom.js';
import { resumeButton as sharedResume } from '../../shell/resume_button.js';
import { durationText } from '../../shell/duration.js';
import { emptyState, errorState, progressBar } from '../../shell/widgets.js';
import { num, t, tn, tr } from '../../shell/i18n.js';
import { onLanguage } from '../../shell/language.js';
import { confirmDialog, returnFocus } from '../../shell/dialogs.js';
import { dropTab, reserveTab } from '../../shell/newtab.js';
import { isActiveJob, poll } from '../../shell/poll.js';
import { toast, toastError } from '../../shell/toast.js';
import { ALL, activeGrouping, drawnScope, scopeDrawn } from './cluster_scope.js';
import { taskParam } from './map_task.js';
import { NO_GROUP, mapCanvas } from './map_canvas.js';
import { GROUP_LIMIT, changeGroup, clusterList, clusterPageOf, drawnList, focusAfterDelete, focusRow, loadDrawn } from './map_groups.js';
import { drawTool, freeColour, suggestedName } from './map_draw.js';
import { foldList } from './map_fold.js';
import { summaryPanel } from './map_summary.js';
import { mapPicker } from './map_pick.js';
import { HOME } from './map_view.js';
import { mapZoom } from './map_zoom.js';
import { groupingLine, mapBar, modelLine } from './map_bar.js';
import { loadStats, readOrder, rememberOrder } from './map_rank.js';
import { colourControl, isClustersKey, marksOf, modesFor, readClusters, readMode, rememberClusters, rememberMode } from './map_colour.js';
import { clearSelection, hasMap, infoOf, mapPoints, pick, projectOf, scopeOf, saveSelection, select, selectIds, showMap, liveSelection, taskOf } from './similarity_view.js';
import { computeDialog, modelLabel, regroupDialog } from './map_dialogs.js';
import { cancelById } from '../../shell/job_cancel.js';
import { queuedText } from '../../shell/queued.js';

/** How often (ms) and how many times "Send to FiftyOne again" asks whether its job ended (about two minutes). */
const RESEND_EVERY = 1500;
const RESEND_WAIT = 80;

/**
 * What the Curation step gives the block.
 * @typedef {object} SimilarityPage
 * @property {number} projectId The project.
 * @property {Record<string, any>} [ctx] The context the steps share.
 * @property {(job: {id?: string}) => Promise<void>|void} [jobStarted] Tells the step a job started.
 * @property {(info: {loaded: boolean, ready: *, noise: *, model: *, version: *, total: *, clusters: *, drawn: *}) => void} [onMap] Tells the step whether a map exists and what it holds (`loaded`: the map was read once).
 * @property {HTMLElement} [tools] A bar the step puts above the map.
 * @property {HTMLElement} [sideSlot] What the step puts above the lists beside the map (its selection line, #4114).
 * @property {() => number|null} [task] The task whose map is shown (null: every image).
 * @property {() => string} [scope] The scope in use.
 * @property {(scope: string) => void} [onScope] What a pick on the map does.
 * @property {(image: Record<string, any>) => void} [onOpen] What a click on the typical image does.
 * @property {(scope: string, name: string) => void} [onCheck] Checks the labels of a scope.
 * @property {(scope: string) => void} [onGallery] Shows the images of a drawn group ("View images" of its menu, #3989).
 * @property {(n: number, ids: string[]) => void} [onMapSelection] Says how many images are selected on the map and which (#1739):
 *   the page draws the actions on them (#3975).
 */

/**
 * What the block keeps: the page's fields, its nodes, what it read of the map and what is picked on it.
 * @typedef {object} SimilarityBlock
 * @property {SimilarityPage} page What the step gives the block.
 * @property {number} projectId The project.
 * @property {Record<string, any>|undefined} ctx The context the steps share.
 * @property {SimilarityPage['jobStarted']} jobStarted Tells the step a job started.
 * @property {SimilarityPage['onMap']} onMap Tells the step what the map holds.
 * @property {HTMLElement} node The block's section.
 * @property {HTMLElement} live The line that says where the computation is (it is the live region, so the text is in the page once).
 * @property {Record<string, any>} state The state of the computation, without the points.
 * @property {{version: *, points: {ids: string[], xy: number[][], group: number[], colour?: *}}|null} map The points, read once per map and kept.
 * @property {Record<string, any>} cluster The regrouping of the map.
 * @property {Record<string, any>|null} reqs What the map needs: packages to install, devices, images.
 * @property {string} device The device chosen for the computation.
 * @property {boolean} loaded Whether the first read of the map is done.
 * @property {string|null} picked The embedding model the person chose (null: the map's own, else the default).
 * @property {ReturnType<typeof mapCanvas>} canvas The canvas of the map.
 * @property {import('./map_view.js').MapView} view The zoom and the pan of the map (#2251).
 * @property {ReturnType<typeof mapZoom>} zoom The zoom and the pan controls.
 * @property {string} mode What colors the dots: cluster, annotated or class.
 * @property {boolean} clusters Whether the clusters are shown: their outlines, numbers, list and pick (#3988).
 * @property {Map<number, import('./map_rank.js').ClusterStat>} stats How much of each cluster is annotated.
 * @property {string} order How the list orders the clusters.
 * @property {number} clusterPage The page of the list of clusters shown (#1740).
 * @property {ReturnType<typeof marksOf>|null} marks The annotated images and their classes.
 * @property {{points: *, mode: string, marks: *, colors: *, out: *, quiet: *}|null} painted The points with the color of each dot, kept while nothing they depend on changes.
 * @property {HTMLElement} legend Where the color legend is drawn.
 * @property {{ids: Set<string>, polygon: *, scope: string|null}|null} sel The images picked on the map.
 * @property {{ids: Set<string>, polygon: *, scope: string|null}|null} selShown The selection the bar was built for.
 * @property {HTMLElement|null} list The lists of the clusters and of the drawn groups.
 * @property {import('./cluster_scope.js').DrawnInfo[]} drawn The groups drawn on the map.
 * @property {number} limit The most groups a project has.
 * @property {boolean} foldOpen Whether the fold with the lists is open.
 * @property {ReturnType<typeof summaryPanel>} summary The summary of the scope.
 * @property {ReturnType<typeof mapPicker>} picker The picking on the canvas.
 * @property {ReturnType<typeof drawTool>} drawTool The tool that draws groups.
 * @property {ReturnType<typeof poll>} poller Reads the state while a job runs.
 * @property {HTMLElement|null} queuedToast The "Map queued" message while it is on screen: it goes when the map starts or the step changes.
 * @property {() => Promise<boolean>} readFn Reads the state.
 * @property {() => Promise<void>} cancelFn Cancels the computation.
 * @property {() => Promise<void>} cancelRegroupFn Cancels the regrouping.
 * @property {() => Promise<void>} openAppFn Opens the map in FiftyOne.
 * @property {() => *} loadFn Starts reading the state.
 * @property {() => boolean} hasMapFn Whether a map exists.
 * @property {() => {ids: string[], xy: number[][], group: number[]}} mapPointsFn The points of the map.
 */

/**
 * The seconds a map still needs to read the images, from the pace since the first image was read (the start of the
 * environment and the download of the weights do not count: they made the estimate several times too long, #3698);
 * null before the first image is read.
 * @param {{started?: string, read_started?: string, done?: number, total?: number}} state The state of the map.
 * @returns {number|null} The seconds left.
 */
export function secondsLeft(state) {
  const elapsed = (Date.now() - Date.parse(state.read_started || state.started || '')) / 1000;
  if (!state.done || !state.total || !Number.isFinite(elapsed) || elapsed <= 0) return null;
  return (elapsed * (state.total - state.done)) / state.done;
}

/** Bytes of the weights downloaded before their percentage shows (less: the worker is still starting). */
const WEIGHTS_SHOWN_FROM = 100_000;

/**
 * The line that says where a computation is.
 * @param {Record<string, any>} state The state of the computation (`status`, `phase`, `done`, `total`, `started`, `error`).
 * @returns {string} The line, empty when there is nothing to say.
 */
export function statusText(state) {
  if (state.status === 'queued') return `${queuedText(state)}: ${t('sim.queued_why')}`;   // what holds it, not only "Queued" (#3990)
  if (state.status === 'running') {
    if (state.phase === 'embedding' && state.total) {
      const left = secondsLeft(state);
      const line = t('sim.embedding', { done: num(state.done || 0), total: num(state.total) });
      return left == null || (state.done || 0) >= state.total ? line : `${line} · ${t('sim.left', { time: durationText(left) })}`;   // all read: nothing left to wait for
    }
    // the bytes of the download so far, against the size the model is known to have (#3229); under 1 MB the worker is still
    // starting (it loads its libraries before it downloads anything), so no "0%" stays on screen for a minute
    if (state.phase === 'weights' && state.total && (state.done || 0) >= WEIGHTS_SHOWN_FROM) {
      if ((state.done || 0) >= state.total) return t('sim.phase.loading');   // downloaded: the network loads before the first image is read
      const pct = Math.min(99, Math.floor(((state.done || 0) / state.total) * 100));
      return t('sim.weights_pct', { pct: num(pct), done: num(Math.round((state.done || 0) / 1e6)), total: num(Math.round(state.total / 1e6)) });
    }
    return tr(`sim.phase.${state.phase || 'environment'}`, t('sim.phase.environment'));
  }
  if (state.status === 'failed' && state.error === 'interrupted' && state.left) return t('sim.interrupted_kept');   // it can go on (#3437)
  if (state.status === 'failed') return t('sim.failed', { error: failureText(state) });
  if (state.status === 'cancelled') return t(state.left ? 'sim.cancelled_kept' : 'sim.cancelled');
  return '';
}

/**
 * The bar of a computation that runs (#3990): filled to the images read (or the bytes of the weights downloaded), and
 * moving without a count in the steps that have none (the environment, the layout of the map, the regrouping).
 * @param {Record<string, any>} state The state of the computation (`status`, `phase`, `done`, `total`).
 * @param {string} label The accessible name of the bar (the line that says where it is).
 * @returns {HTMLElement|null} The bar, null while it waits in the queue or after it ended.
 */
export function progressOf(state, label) {
  if (state.status !== 'running') return null;
  const done = state.done || 0;
  const counted = !!state.total && (state.phase === 'embedding' || (state.phase === 'weights' && done >= WEIGHTS_SHOWN_FROM && done < state.total));
  return el('div', { class: `act-progress sim-job-bar${counted ? '' : ' indeterminate'}`, id: 'sim-job-bar' }, progressBar(counted ? done : 0, counted ? state.total : 0, label));
}

/**
 * Why a computation failed, in the language of the interface (by the error code, else the text the server wrote).
 * @param {Record<string, any>} state The state of the computation (`error`).
 * @returns {string} The text.
 */
function failureText(state) {
  return state.error === 'interrupted' ? t('sim.interrupted') : jobFailure(state) || '';
}

/**
 * The line that says where a regrouping is.
 * @param {Record<string, any>} state The state of the regrouping (`status`, `error`).
 * @returns {string} The line, empty when there is nothing to say.
 */
export function clusterStatusText(state) {
  if (state.status === 'queued') return queuedText(state);
  if (state.status === 'running') return t('sim.cluster.running');
  if (state.status === 'failed') return t('sim.cluster.failed', { error: failureText(state) });
  if (state.status === 'cancelled') return t('sim.cluster.cancelled');
  return '';
}

/**
 * The model to use: the one picked, else the one of the map (to compute it again), else the default of the server.
 * @param {{key: string}[]|null|undefined} models The networks offered.
 * @param {string|null|undefined} picked The key the person picked.
 * @param {Record<string, any>|null|undefined} state The state of the map (`backbone`: the model it was made with).
 * @param {string|undefined} fallback The default model of the server.
 * @returns {string|undefined} The key of the model.
 */
export function chosenModel(models, picked, state, fallback) {
  const known = (key) => !!key && (models || []).some((m) => m.key === key);
  if (known(picked)) return picked;
  return known(state && state.backbone) ? state.backbone : fallback;
}

/**
 * The images of a map that have no group.
 * @param {{group?: number[]}|null|undefined} points The points of the map.
 * @returns {number} How many images have no group.
 */
export function noiseCount(points) {
  return ((points && points.group) || []).filter((g) => g === NO_GROUP).length;
}

/**
 * The similarity block. `page` gives {projectId, ctx, jobStarted, onMap, tools, scope, onScope, onView, onOpen,
 * actions}:
 * `tools` is a bar the step puts above the map (the scope of the map, #1288), `scope()` the scope in use,
 * `onScope(scope)` what a pick on the map does (#1289), `onView(scope)` what "View images (N)" of the selection bar
 * does for a scope and `onOpen(image)` what a click on the typical image of the summary does, `actions` the "Actions"
 * menu of the selection bar (#1291, #2998);
 * `onMap({ready, noise, model, version, total, clusters})` (`version`: when the map was made)
 * tells the step whether a map exists, how many images have no group, which model made it, how many images the map
 * has and its clusters (`{group, size}`). Returns {node, load, ready,
 * points, compute}: `points()` gives the points of the map (`{ids, xy, group}`), for the compact map of the step
 * (#865); `compute(button)` starts a map as its own button does (the class pairs offer it, #969), with the model `wanted` preselected when given (#1741).
 * @param {SimilarityPage} page What the Curation step gives the block.
 * @returns {{node: HTMLElement, load: () => *, ready: () => boolean, points: () => {ids: string[], xy: number[][], group: number[]}, compute: (button: HTMLElement, wanted?: string) => Promise<void>, refresh: () => void, busy: () => boolean, status: () => string, drawing: () => boolean, cancelDraw: () => void, selected: () => boolean, clearSelection: () => void, selectIds: (ids: string[]) => number, canSave: () => boolean, saveSelection: () => boolean, saveIds: (ids: string[]) => Promise<Record<string, any>|null>}} The block's section and its operations.
 */
export function similarityBlock(page) {
  const project = (page.ctx && page.ctx.project) || {};
  const block = /** @type {SimilarityBlock} */ ({
    page, projectId: page.projectId, ctx: page.ctx, jobStarted: page.jobStarted, onMap: page.onMap,
    node: el('section', { class: 'sim', 'aria-label': t('sim.title') }),
    live: el('span', { class: 'muted', role: 'status', 'aria-live': 'polite' }),
    state: {}, // the state of the computation, without the points (#814)
    map: null, // {version, points}: the points, read once per map and kept
    cluster: {}, // the regrouping of the map (#614)
    reqs: null, // what the map needs (#664): packages to install, devices, images
    device: 'auto',
    loaded: false, // the first read of the map is done
    picked: null, // the embedding model the person chose (#627); null: the map's own, else the default
    canvas: mapCanvas(),
    view: HOME, // the zoom and the pan of the map (#2251): the whole map again with each new map
    mode: readMode(page.projectId, project),   // what colors the dots (#1403): cluster, annotated or class
    clusters: readClusters(page.projectId),   // the clusters are shown (#3988): outlines, numbers, list and pick
    stats: new Map(), // how much of each cluster is annotated (#1404), read with the map
    order: readOrder(page.projectId), // how the list orders the clusters: by size, lowest coverage or most mixed
    clusterPage: 0, // the page of the list of clusters shown
    marks: null, // the annotated images and their classes, read once the map is colored by them
    painted: null, // the points with the color of each dot, kept while nothing they depend on changes
    legend: el('div', { class: 'map-legend-host' }),
    sel: null, // the images picked on the map (#1406): {ids, polygon, scope}; not saved, gone with Esc
    selShown: null, // the selection the bar was built for
    list: null, // the lists of the clusters and of the drawn groups (map_groups.js), drawn with the map
    drawn: [], // the groups drawn on the map (#1290)
    limit: GROUP_LIMIT, // the most groups a project has
    foldOpen: false,
    queuedToast: null,
    readFn: () => read(block), cancelFn: () => cancel(block), cancelRegroupFn: () => cancelRegroup(block), openAppFn: () => openApp(block),
    loadFn: () => load(block), hasMapFn: () => hasMap(block), mapPointsFn: () => mapPoints(block),
  });
  mountBlock(block);
  return { node: block.node, load: block.loadFn, ready: block.hasMapFn, points: block.mapPointsFn, compute: (button, wanted) => start(block, button, wanted), refresh: () => showMap(block), busy: () => isActiveJob(block.state) || isActiveJob(block.cluster), status: () => statusText(block.state) || clusterStatusText(block.cluster), drawing: () => block.drawTool.active(), cancelDraw: () => block.drawTool.cancel(), selected: () => !!liveSelection(block), clearSelection: () => clearSelection(block), selectIds: (ids) => selectIds(block, ids), canSave: () => !!liveSelection(block)?.polygon, saveSelection: () => saveSelection(block), saveIds: (ids) => saveIds(block, ids) };
}

/**
 * Makes the summary, the picker and the drawing tool of the map, starts the poller and draws the block.
 * @param {SimilarityBlock} block The block.
 */
function mountBlock(block) {
  block.summary = summaryPanel({ projectId: block.projectId, task: () => taskOf(block), onOpen: (image) => block.page.onOpen?.(image), onCheck: block.page.onCheck, clusters: () => block.clusters });
  block.picker = mapPicker({
    canvas: block.canvas, points: block.mapPointsFn, info: () => infoOf(block), scope: () => scopeOf(block),
    onPick: (scope) => { followRow(block, scope); pick(block, scope); }, draw: () => showMap(block),
    view: () => block.view, canPick: () => block.zoom.canPick(),
    clusters: () => block.clusters, onPoint: (id) => select(block, [id], null),   // hidden clusters: a click picks the image of its dot
  });
  block.drawTool = drawTool({
    points: block.mapPointsFn, groups: () => block.drawn, limit: () => block.limit, onDraft: () => showMap(block),
    onSave: (body) => saveGroup(block, body), onSaveOutline: (group, polygon) => changeGroup(block.projectId, group.id, { polygon }),
    onChanged: (id) => groupsChanged(block, drawnScope(id)), onMode: (on) => { block.list?.toggleAttribute('inert', on); showMap(block); },
    onSelect: (ids, polygon) => select(block, ids, polygon),
    view: () => block.view, onPan: (on) => block.picker.node.classList.toggle('is-pan', on),
  });
  block.zoom = mapZoom({
    box: block.picker.node, canvas: block.canvas, view: () => block.view, panning: () => block.drawTool.panning(),
    setView: (view) => { block.view = view; showMap(block); block.drawTool.repaint(); },
  });
  /* the tools are on the bar of the map; what a tool says while it works sits under the map, never on it: the
     clicks that draw must reach the map (#3344), and the map stays where it is when a tool starts (#3641) */
  block.picker.node.append(block.drawTool.overlay, block.legend);   // the zoom sits under the map: no point lies under a control
  block.canvas.addEventListener('keydown', (e) => { if (!block.drawTool.toolKey(e)) clustersKey(block, e); });   // V, B and L pick the tools (the Lasso draws, #1739); C shows or hides the clusters
  block.poller = poll(block.readFn, { every: 2000, node: block.node });
  draw(block);
  onLanguage(block.node, () => draw(block));   // the bar joins the model, the date and the grouping: drawn again in the new language
}

/**
 * Shows or hides the clusters (#3988, as Continuous Learning's `toggleClusters`): kept for the project. Hidden, the
 * map loses their outlines, numbers and list, the select of the scope and "Color by: Cluster"; a cluster in use is
 * let go and a click picks the image of its dot. The drawn groups stay as they are.
 * @param {SimilarityBlock} block The block.
 * @param {boolean} on Whether they are shown.
 * @returns {Promise<void>} Settles when the map is drawn again.
 */
async function showClusters(block, on) {
  const focused = document.activeElement;   // the switch or the map: drawn again, it keeps the focus
  block.clusters = on;
  rememberClusters(block.projectId, on);
  if (!on && scopeOf(block) !== ALL && !scopeDrawn(scopeOf(block))) pick(block, ALL);
  if (!modesFor(projectOf(block), on).includes(block.mode)) await colourBy(block, modesFor(projectOf(block), on)[0]);
  draw(block);
  if (focused === block.canvas) block.canvas.focus();
  else if (focused && focused.id === 'sim-show-clusters') /** @type {HTMLElement|null} */ (block.node.querySelector('#sim-show-clusters'))?.focus();
}
/**
 * C on the map shows or hides the clusters (not while a map is computed or a drawing is under way).
 * @param {SimilarityBlock} block The block.
 * @param {KeyboardEvent} e The key.
 */
function clustersKey(block, e) {
  if (!isClustersKey(e) || block.drawTool.active() || !hasMap(block)) return;
  e.preventDefault();
  showClusters(block, !block.clusters);
}
/**
 * @param {SimilarityBlock} block The block.
 * @returns {string|undefined} The key of the model to use.
 */
function model(block) {
  return chosenModel(block.reqs && block.reqs.models, block.picked, block.state, block.reqs && block.reqs.default_model);
}
/**
 * Reads what the map needs (the packages to install, the devices, the images), once.
 * @param {SimilarityBlock} block The block.
 * @returns {Promise<Record<string, any>|null>} What the map needs, or null when it could not be read.
 */
async function requirements(block) {
  try {
    const query = block.reqs ? `?model=${encodeURIComponent(model(block))}` : '';   // the packages to install depend on the model
    block.reqs = await api('GET', `/projects/${block.projectId}/curation/similarity/requirements${query}`);
  } catch (err) {
    if (err.status !== 404) toastError(err);
  }
  return block.reqs;
}
/**
 * The query that tells the server which model is chosen (a map of another model is outdated), once one is picked.
 * @param {SimilarityBlock} block The block.
 * @param {string} joiner `?` or `&`, to join it to the rest of the address.
 * @returns {string} The query (empty without a model picked).
 */
const pickedQuery = (block, joiner) => (block.picked ? `${joiner}model=${encodeURIComponent(block.picked)}` : '');
/**
 * Reads the points when the map has some this page does not have yet (a new map or a regrouping), else keeps them.
 * @param {SimilarityBlock} block The block.
 * @returns {Promise<void>} Settles when the points are in `block.map`.
 */
async function loadPoints(block) {
  if (!(block.state.points_count > 0) || (block.map && block.map.version === block.state.points_version)) return;
  const full = (await api('GET', `/projects/${block.projectId}/curation/similarity${pickedQuery(block, '?')}${taskParam(taskOf(block), block.picked ? '&' : '?')}`)) || {};
  block.map = { version: full.points_version, points: full.points || { ids: [], xy: [], group: [] } };
}
/**
 * The state a POST answers with, without its points (they are read by `loadPoints`).
 * @param {SimilarityBlock} block The block.
 * @param {Record<string, any>|null|undefined} answer The answer of the server.
 */
function takeState(block, answer) {
  const { points, ...rest } = answer || {};
  block.state = rest;
}
/**
 * Reads which images are annotated and their classes, when the map is colored by them (#1403), a number per point (#1743).
 * @param {SimilarityBlock} block The block.
 * @returns {Promise<void>} Settles when the marks were read.
 */
async function loadMarks(block) {
  if (block.mode === 'cluster') return;
  try {
    const answer = await api('GET', `/projects/${block.projectId}/curation/similarity/marks${pickedQuery(block, '?')}${taskParam(taskOf(block), block.picked ? '&' : '?')}`);
    const map = block.map;   // the codes follow the points of one version: another one is read again at the next read
    block.marks = map && answer && answer.points_version === map.version ? marksOf(answer, map.points.ids || []) : null;
  } catch (err) {
    if (err.status !== 404) toastError(err);
  }
}
/**
 * Colors the map in another way (#1403): kept for the project, with the marks read when they are needed.
 * @param {SimilarityBlock} block The block.
 * @param {string} mode What colors the dots: `cluster`, `annotated` or `class`.
 * @returns {Promise<void>} Settles when the map is drawn.
 */
async function colourBy(block, mode) {
  block.mode = mode;
  rememberMode(block.projectId, mode);
  await loadMarks(block);
  showMap(block);
}
/**
 * Reads the drawn groups.
 * @param {SimilarityBlock} block The block.
 * @returns {Promise<void>} Settles when `block.drawn` is up to date.
 */
async function readDrawn(block) {
  const answer = await loadDrawn(block.projectId);
  block.drawn = answer.groups;
  block.limit = answer.limit;
}
/**
 * A read that failed: the block shows what it has (no map) instead of waiting, and does not poll.
 * @param {SimilarityBlock} block The block.
 * @returns {false} Always false: the poller stops.
 */
function unread(block) {
  block.loaded = true;
  draw(block);
  return false;
}
/**
 * Reads the grouping and the state of the map. The first read asks for both at once (nothing is running yet that one
 * could finish between them); a poll reads the grouping first, so the groups it made are in the map read next.
 * @param {SimilarityBlock} block The block.
 * @returns {Promise<void>} Settles when `block.cluster` and `block.state` are up to date.
 */
async function readStates(block) {
  const clustering = () => api('GET', `/projects/${block.projectId}/curation/similarity/clustering`);
  const state = () => api('GET', `/projects/${block.projectId}/curation/similarity?points=0${pickedQuery(block, '&')}${taskParam(taskOf(block), '&')}`);   // while it runs: the state only
  if (!block.loaded) {
    const [cluster, current] = await Promise.all([clustering(), state()]);
    block.cluster = cluster || {};
    block.state = current || {};
    return;
  }
  block.cluster = (await clustering()) || {};
  block.state = (await state()) || {};
}
/**
 * Reads what hangs on the points of the map: the marks, the stats of the clusters and the drawn groups, at once
 * (they do not depend on each other; they used to be read one after the other, #2440).
 * @param {SimilarityBlock} block The block.
 * @param {boolean} changed Whether the points are new.
 * @param {boolean} polling Whether a job is running (the stats of the clusters are then read only for a new map).
 * @returns {Promise<void>} Settles when everything was read.
 */
async function readAround(block, changed, polling) {
  const reads = [];
  if (!polling || changed || !block.marks) reads.push(loadMarks(block));
  if (!polling || changed) reads.push(Promise.resolve(hasMap(block) && !block.state.provisional ? loadStats(block.projectId, taskOf(block)) : new Map()).then((stats) => { block.stats = stats; }));
  if (block.drawTool.active() && block.map && changed) block.drawTool.cancel(t('groups.draft_dropped'));
  if (hasMap(block) && (!polling || changed || !block.drawn)) reads.push(readDrawn(block));
  await Promise.all(reads);
}
/**
 * Reads the state of the map and what hangs on it, and draws the block.
 * @param {SimilarityBlock} block The block.
 * @returns {Promise<boolean>} True while a job is queued or running (the poller goes on).
 */
async function read(block) {
  const asking = block.reqs ? null : requirements(block);   // the packages to install do not wait for the map
  try {
    await readStates(block);
  } catch (err) {
    if (err.status !== 404) toastError(err);
    return unread(block);
  }
  try {
    const before = block.map && block.map.version;
    await loadPoints(block);
    const changed = !block.map || block.map.version !== before;
    if (block.map && changed) { block.sel = null; block.view = HOME; }   // a new map: the images picked are not on it, and it is seen whole
    const polling = isActiveJob(block.state) || isActiveJob(block.cluster);   // a poll of a running job reads only what changed (#1743)
    await readAround(block, changed, polling);
  } catch (err) {
    if (err.status !== 404) toastError(err);
    return unread(block);
  }
  await asking;
  block.loaded = true;
  if (block.state.status !== 'queued') dropQueued(block);
  draw(block);
  return isActiveJob(block.state) || isActiveJob(block.cluster);
}
/**
 * Starts reading the state of the map.
 * @param {SimilarityBlock} block The block.
 * @returns {Promise<void>} Settles when the first read ends.
 */
function load(block) {
  return block.poller.start();
}
/**
 * Tells the person that a computation is already going, instead of asking for another (#1629).
 * @param {SimilarityBlock} block The block.
 * @param {HTMLElement} button The button pressed, which gets the focus back.
 * @returns {boolean} True when a map or a regrouping is queued or running (nothing must be started).
 */
function alreadyRunning(block, button) {
  const regrouping = isActiveJob(block.cluster);
  if (!regrouping && !isActiveJob(block.state)) return false;
  toast(t(regrouping ? 'sim.busy_regroup' : 'sim.busy_map'), 'info', 5000);
  returnFocus(button);
  return true;
}
/**
 * Tells that a 409 of the server says a computation is already going (the state shown was old).
 * @param {*} err The failure.
 * @returns {boolean} Whether the failure was that.
 */
function runningError(err) {
  if (err.status !== 409 || !['similarity_running', 'clustering_running'].includes(err.code)) return false;
  toast(t(err.code === 'clustering_running' ? 'sim.busy_regroup' : 'sim.busy_map'), 'info', 5000);
  return true;
}
/**
 * Asks how to group the map again, then starts the regrouping.
 * @param {SimilarityBlock} block The block.
 * @param {HTMLElement} button The button pressed, which gets the focus back.
 * @returns {Promise<void>} Settles when the regrouping was asked for, or the person gave up.
 */
async function regroup(block, button) {
  if (alreadyRunning(block, button)) return;
  const body = await regroupDialog({ images: mapPoints(block).ids.length, current: activeGrouping(block.state), clusters: infoOf(block).clusters.length });
  if (!body) { returnFocus(button); return; }
  try {
    block.cluster = await api('POST', `/projects/${block.projectId}/curation/similarity/clustering`, { json: body });
    toast(t('sim.regroup.started'), 'info', 4000);
    draw(block);
    block.poller.start(1000);
  } catch (err) {
    if (!runningError(err)) toastError(err);
    load(block);   // a 409 means the state shown was old
  }
}
/** @param {SimilarityBlock} block The block. */
async function cancelRegroup(block) {
  try {
    await cancelById(block.cluster && block.cluster.job);
    load(block);
  } catch (err) { toastError(err); }
}
/* the first map installs PyTorch in the training environment: confirm it like the training dialog does (#664) */
/**
 * Makes sure the packages the map needs are there, asking before installing them (#664).
 * @param {SimilarityBlock} block The block.
 * @returns {Promise<boolean>} Whether to go on with the computation.
 */
async function ready(block) {
  const need = await requirements(block);
  if (!need) return true;
  if (!need.install_needed) return true;
  return confirmDialog({
    title: t('sim.install_title', { list: need.missing.join(', ') }),
    text: t('tr.packages_note', { list: need.missing.join(', ') }),
    confirmLabel: t('sim.install_confirm'),
    danger: false,
  });
}
/**
 * Asks what to compute with (the dialog), then computes. The grouping chosen under "Advanced" goes in the request:
 * the job applies it and saves it with the map (#1505).
 * @param {SimilarityBlock} block The block.
 * @param {HTMLElement & {disabled?: boolean}} button The button pressed (disabled meanwhile, and given the focus back).
 * @param {string|null} [wanted] The model the dialog opens on (the text search asks for an image-text one).
 * @returns {Promise<void>} Settles when the computation was asked for, or the person gave up.
 */
async function start(block, button, wanted = null) {
  if (alreadyRunning(block, button)) return;
  /* a model tried in the dialog stays chosen only when a map is asked of it: kept after Cancel, a map of another model
     reads as outdated (#3343) */
  const before = block.picked;
  let asked = false;
  if (wanted) block.picked = wanted;
  button.disabled = true;
  let note = saying(button);
  try {
    const need = block.reqs || (await requirements(block));
    if (need && need.images < need.min_images) {
      toast(t('sim.too_few', { min: num(need.min_images), n: num(need.images) }), 'error', 6000);
      return;
    }
    note.remove();   // the dialog is the answer now
    const choice = await computeDialog({
      models: (need && need.models) || [], devices: need && need.devices, model: model(block), device: block.device, mapModel: block.state.backbone,
      images: need ? need.images : 0, current: block.cluster, onModel: (key) => { block.picked = key; },
    });
    if (!choice) return;
    note = saying(button);
    if (choice.model) block.picked = choice.model;
    block.device = choice.device;
    if (!(await ready(block))) return;
    takeState(block, await api('POST', `/projects/${block.projectId}/curation/similarity`, { json: { device: block.device, model: model(block), grouping: choice.grouping } }));
    asked = true;
    showQueued(block);
    draw(block);
    block.poller.start(1000);
  } catch (err) {
    if (runningError(err)) { block.picked = before; load(block); } else toastError(err);
  } finally {
    if (!asked) block.picked = before;
    note.remove();
    button.disabled = false;
    returnFocus(button, block.node.querySelector('#sim-recompute'), block.node.querySelector('#sim-compute'));
  }
}
/**
 * Goes on with a stopped computation of the map, with the model it was asked with: only the images it did not embed
 * are read (#3437).
 * @param {SimilarityBlock} block The block.
 * @param {HTMLElement & {disabled?: boolean}} button The button pressed (disabled meanwhile).
 * @returns {Promise<void>} Settles when it was asked for.
 */
async function resumeMap(block, button) {
  if (alreadyRunning(block, button)) return;
  button.disabled = true;
  try {
    takeState(block, await api('POST', `/projects/${block.projectId}/curation/similarity/resume`));
    showQueued(block);
    draw(block);
    block.poller.start(1000);
  } catch (err) {
    if (runningError(err)) load(block); else toastError(err);
  } finally { button.disabled = false; }
}
/**
 * The "Retomar (N restantes)" button of a stopped computation that kept embeddings (#3437).
 * @param {SimilarityBlock} block The block.
 * @returns {HTMLElement|null} The button; null when there is nothing to go on with.
 */
export function resumeButton(block) {
  const n = block.state.left;
  if (!n || isActiveJob(block.state)) return null;
  return sharedResume(tn('sim.resume', n, { n: num(n) }), { id: 'sim-resume', title: t('sim.resume_reason'), onclick: (e) => resumeMap(block, e.currentTarget) });
}
/**
 * Says "Starting…" beside the button at once, for the seconds the server takes to answer (#3229).
 * @param {HTMLElement} button The button pressed.
 * @returns {HTMLElement} The note (call `remove()` when the answer is there).
 */
function saying(button) {
  const note = el('span', { class: 'muted sim-starting', role: 'status' }, t('sim.starting'));
  button.after(note);
  return note;
}
/**
 * Says the map is queued, until it is not (it runs, or ends) or the person goes to another step: the message must not
 * stay over a map that is already running or over a step that has nothing to do with it.
 * @param {SimilarityBlock} block The block.
 */
function showQueued(block) {
  dropQueued(block);
  block.queuedToast = toast(t('sim.started'), 'info', 4000);
  window.addEventListener('hashchange', () => dropQueued(block), { once: true });
}
/** @param {SimilarityBlock} block The block. */
function dropQueued(block) {
  if (block.queuedToast) block.queuedToast.remove();
  block.queuedToast = null;
}
/** @param {SimilarityBlock} block The block. */
async function cancel(block) {
  try {
    await cancelById(block.state && block.state.job);
    load(block);
  } catch (err) { toastError(err); }
}
/** @param {SimilarityBlock} block The block. */
async function openApp(block) {
  if (sayFiftyoneMissing()) return;   // #675
  const tab = block.ctx ? reserveTab(t('cur.fo_waiting')) : null;
  try {
    const job = await api('POST', `/projects/${block.projectId}/fiftyone`, { json: {} });
    if (job && job.id && block.ctx) block.ctx.openWhenDone.set(job.id, tab); else dropTab(tab);
    toast(t('sim.fo_starting'), 'info', 6000);
    if (block.jobStarted) await block.jobStarted(job);
  } catch (err) { dropTab(tab); if (!fiftyoneError(err)) toastError(err); }
}
/**
 * Why the map is not in FiftyOne, with the button that sends it again (#3453): the map stays as it is.
 * @param {SimilarityBlock} block The block.
 * @returns {HTMLElement} The note.
 */
function foNote(block) {
  const retry = /** @type {HTMLButtonElement} */ (el('button', { type: 'button', class: 'btn small', id: 'sim-fo-retry', onclick: () => resend(block, retry) }, t('sim.fo_retry')));
  return el('p', { class: 'sim-note', id: 'sim-fo-failed' }, icon('info'), el('span', { class: 'sim-fo-text' }, publishFailure('sim', foError(block))), retry);
}
/**
 * Why the map, or its last regrouping, did not reach FiftyOne: a regrouping FiftyOne did not take left the App with
 * the old groups and said nothing (#3453).
 * @param {SimilarityBlock} block The block.
 * @returns {string} The `fiftyone_error`, empty when FiftyOne has the map as it is shown.
 */
function foError(block) {
  const regrouped = block.cluster && block.cluster.status === 'done' ? block.cluster.fiftyone_error : '';
  return block.state.fiftyone_error || regrouped || '';
}
/**
 * Sends the saved map to FiftyOne again and reads the map once the job ended (its note then goes or stays).
 * @param {SimilarityBlock} block The block.
 * @param {HTMLButtonElement} button The button pressed (busy meanwhile).
 */
async function resend(block, button) {
  if (sayFiftyoneMissing()) return;
  button.disabled = true;
  button.textContent = t('sim.phase.fiftyone');
  try {
    const job = await api('POST', `/projects/${block.projectId}/curation/similarity/fiftyone`);
    if (block.jobStarted) await block.jobStarted(job);
    for (let wait = 0; wait < RESEND_WAIT && job && job.id; wait += 1) {
      await new Promise((done) => { setTimeout(done, RESEND_EVERY); });
      if (!isActiveJob(await api('GET', `/jobs/${job.id}`))) break;
    }
  } catch (err) { if (!fiftyoneError(err)) toastError(err); }
  load(block);
}
/**
 * The lists of the clusters and of the drawn groups, drawn again with the map; showMap marks the scope on them.
 * @param {SimilarityBlock} block The block.
 * @returns {HTMLElement} The lists.
 */
function groupList(block) {
  const typical = new Map((block.state.groups || []).map((g) => [g.group, g.typical]));
  const onPick = (scope) => pick(block, scope);
  block.list = el('div', { class: 'sim-lists', inert: block.drawTool.active() || isActiveJob(block.cluster), 'aria-busy': isActiveJob(block.cluster) ? 'true' : null }, block.state.provisional || !block.clusters ? null : clusterList({ ...listOf(block), typical, onOrder: (order) => orderBy(block, order), onPick, page: block.clusterPage, onPage: (p) => { block.clusterPage = p; draw(block); } }),
    drawnList({
      info: infoOf(block), onPick, projectId: block.projectId, task: () => taskOf(block),
      onChanged: (id) => groupsChanged(block, drawnScope(id)), onDeleted: (g) => groupDeleted(block, g), onEdit: (g) => block.drawTool.edit(g),
      onView: block.page.onGallery ? (g) => block.page.onGallery?.(drawnScope(g.id)) : undefined,
    }));
  return block.list;
}
/**
 * What the list of clusters orders by.
 * @param {SimilarityBlock} block The block.
 * @returns {import('./map_groups.js').ClusterListOptions} The options of the list (without the page and what the list does).
 */
const listOf = (block) => ({ projectId: block.projectId, info: infoOf(block), typical: new Map(), stats: block.stats, order: block.order, onOrder: () => {}, onPick: () => {} });
/**
 * Turns the list of clusters to the page of a cluster picked on the map (#1740).
 * @param {SimilarityBlock} block The block.
 * @param {string} scope The scope picked.
 */
function followRow(block, scope) {
  const page = clusterPageOf(listOf(block), scope);
  if (page == null || page === block.clusterPage) return;
  block.clusterPage = page;
  draw(block);
}
/**
 * Orders the clusters in another way (#1404): kept for the project; the select keeps the focus.
 * @param {SimilarityBlock} block The block.
 * @param {string} order The order: by size, lowest coverage or most mixed.
 */
function orderBy(block, order) {
  block.order = order;
  block.clusterPage = 0;
  rememberOrder(block.projectId, order);
  draw(block);
  /** @type {HTMLElement|null} */ (block.list && block.list.querySelector('#sim-order'))?.focus();
}
/**
 * Saves a group drawn on the map and picks it.
 * @param {SimilarityBlock} block The block.
 * @param {Record<string, any>} body The group to save (name, polygon...).
 * @returns {Promise<Record<string, any>>} The group the server made.
 */
async function saveGroup(block, body) {
  const group = await api('POST', `/projects/${block.projectId}/curation/groups`, { json: body });
  await readDrawn(block);
  draw(block);   // the step learns of the new group before it is picked
  pick(block, drawnScope(group.id));
  toast(t('groups.saved', { name: group.name }), 'success', 4000);
  return group;
}
/**
 * Saves images as a group at once, without drawing (#3989, as Continuous Learning's `saveSelection`): a cluster, a
 * finding or a search. It takes the next free name and color; the server draws its outline around its images.
 * @param {SimilarityBlock} block The block.
 * @param {string[]} ids The images.
 * @returns {Promise<Record<string, any>|null>} The group saved and picked (`id`, `name`), null when it was not.
 */
async function saveIds(block, ids) {
  if (!hasMap(block) || !canDraw(block.state, block.cluster)) { toast(t('groups.draw_reason'), 'info', 4000); return null; }
  if (block.drawn.length >= block.limit) { toast(t('error.group_limit', { max: num(block.limit) }), 'error', 6000); return null; }
  try {
    return await saveGroup(block, { name: suggestedName(block.drawn), color_index: freeColour(block.drawn), ids });
  } catch (err) { toastError(err); return null; }
}
/**
 * Reads the groups again after one changed, and puts the focus back on its row.
 * @param {SimilarityBlock} block The block.
 * @param {string} focus The scope of the group whose row takes the focus.
 * @returns {Promise<void>} Settles when the groups are drawn again.
 */
async function groupsChanged(block, focus) {
  await readDrawn(block);
  draw(block);
  focusRow(block.list, focus);
}
/**
 * After a group is deleted: every image again when it was the scope, and the focus on the next row of the lists.
 * @param {SimilarityBlock} block The block.
 * @param {Record<string, any>} group The group deleted (`id`).
 * @returns {Promise<void>} Settles when the groups are drawn again.
 */
async function groupDeleted(block, group) {
  if (scopeOf(block) === drawnScope(group.id)) pick(block, ALL);
  await readDrawn(block);
  draw(block);
  focusAfterDelete(block.list);
}
/**
 * The line under the bar while a map or a regrouping is being computed: where it is, and how to cancel it.
 * @param {SimilarityBlock} block The block.
 * @returns {HTMLElement} The line.
 */
function progressLine(block) {
  const regrouping = isActiveJob(block.cluster);
  const job = regrouping ? block.cluster : block.state;
  return el('div', { class: 'sim-progress', id: 'sim-progress' },
    block.live, progressOf(job, block.live.textContent || ''),
    el('button', { type: 'button', class: 'btn small', onclick: regrouping ? block.cancelRegroupFn : block.cancelFn }, regrouping ? t('sim.regroup.cancel') : t('sim.cancel')));
}
/**
 * What the panel shows without a map (#1398): a sentence and its button (a plain one: the primary of the screen is the
 * action of Curation, #3973), the progress of a computation, or why the last one failed; nothing but "Loading" before
 * the first read.
 * @param {SimilarityBlock} block The block.
 * @param {string} status Where the last computation is, or why it ended.
 * @returns {HTMLElement} The panel.
 */
function emptyPanel(block, status) {
  if (!block.loaded) return el('p', { class: 'muted sim-loading' }, t('common.loading'));
  const few = block.reqs && block.reqs.images < block.reqs.min_images;
  const resume = resumeButton(block);   // a stopped computation that kept embeddings goes on first (#3437)
  const compute = el('button', { type: 'button', class: 'btn', id: 'sim-compute', disabled: few, onclick: (e) => start(block, e.currentTarget) }, t('sim.compute'));
  if (isActiveJob(block.state) || isActiveJob(block.cluster)) return el('div', { class: 'sim-empty' }, progressLine(block));
  if (block.state.status === 'failed' && !resume) {
    return errorState(status, el('button', { type: 'button', class: 'btn', id: 'sim-retry', onclick: (e) => start(block, e.currentTarget) }, t('sim.retry')),
      el('a', { class: 'btn', href: '/activity' }, t('sim.details')));
  }
  const empty = emptyState('grid', { title: t('sim.empty_title'), level: 3, text: status && (block.state.status === 'cancelled' || resume) ? status : t('sim.empty') }, resume, compute);
  empty.append(el('p', { class: 'muted sim-empty-note' }, t('sim.empty_note')));   // the license comes before any download, the images stay here (#2251)
  return el('div', { class: 'sim-empty' }, empty,
    few ? el('p', { class: 'hint' }, t('sim.too_few', { min: num(block.reqs.min_images), n: num(block.reqs.images) })) : null);
}
/**
 * The bar of a finished map, with the model it was made with and the license of its weights in "Map options" (#3987).
 * @param {SimilarityBlock} block The block.
 * @returns {HTMLElement} The bar.
 */
function barOf(block) {
  const models = (block.reqs && block.reqs.models) || [];
  const made = models.find((m) => m.key === block.state.backbone);
  const few = !!block.reqs && block.reqs.images < block.reqs.min_images;
  return mapBar({
    left: [block.drawTool.tools, block.clusters ? block.page.tools || null : null, colourControl({   // the select of the scope lists the clusters
      mode: block.mode, modes: modesFor(projectOf(block), block.clusters), clusters: block.clusters, onMode: (mode) => colourBy(block, mode),
      onClusters: (on) => showClusters(block, on),
    })], busy: isActiveJob(block.state) || isActiveJob(block.cluster), few, fresh: isFresh(block.state),
    wait: t(isActiveJob(block.cluster) ? 'sim.busy_regroup' : 'sim.busy_map'),
    fewReason: few ? t('sim.too_few', { min: num(block.reqs.min_images), n: num(block.reqs.images) }) : '',
    model: block.state.backbone ? modelLine(modelLabel(models, block.state.backbone), block.state.finished) : '',
    grouping: block.state.provisional ? '' : groupingLine(activeGrouping(block.state), infoOf(block).clusters.length),
    licence: made ? t('sim.model_licence', { licence: made.licence }) : '',
    on: { compute: (button) => start(block, button), regroup: (button) => regroup(block, button), openApp: block.openAppFn },
  });
}
/**
 * Whether the map shown is the one a new computation would make (#3987): finished, whole, from the active images and
 * with the model asked for now.
 * @param {Record<string, any>} state The state of the map (`status`, `outdated`, `provisional`, `left`).
 * @returns {boolean} True when the map is up to date.
 */
export function isFresh(state) {
  return state.status === 'done' && !state.outdated && !state.provisional && !(state.left > 0);
}
/**
 * Whether groups can be drawn: not while a map is computed or regrouped, nor on a provisional layout. The new map is saved before
 * FiftyOne gets it, so it is drawn on while it is published (#3399).
 * @param {Record<string, any>} state The state of the map (`status`, `phase`, `provisional`).
 * @param {Record<string, any>} [cluster] The state of the regrouping.
 * @returns {boolean} True when drawing is allowed.
 */
export function canDraw(state, cluster) {
  const computing = isActiveJob(state) && state.phase !== 'fiftyone';
  return !computing && !isActiveJob(cluster) && !state.provisional;
}
/** @param {SimilarityBlock} block The block. */
function draw(block) {
  const active = isActiveJob(block.state);
  const regrouping = isActiveJob(block.cluster);
  const done = hasMap(block);
  if (block.onMap) block.onMap({ loaded: block.loaded, ready: done, noise: done && !block.state.provisional ? noiseCount(mapPoints(block)) : 0, model: block.state.backbone || '', version: block.state.finished || '', total: mapPoints(block).ids.length, clusters: done ? infoOf(block).clusters : [], drawn: done ? infoOf(block).drawn : [] });   // sized in the task of the map, as the list is
  block.drawTool.allow(canDraw(block.state, block.cluster), block.state.provisional ? 'sim-draw-reason' : '');   // no drawing while the map is computed or provisional
  const status = statusText(block.state) || clusterStatusText(block.cluster);
  block.live.textContent = status;
  const body = [];
  if (done) {
    groupList(block);
    showMap(block);
    body.push(barOf(block), active || regrouping ? progressLine(block) : null);
    const resumable = !active && !!block.state.left;   // its note is the one notice: no outdated or provisional note under it (#3969)
    if (block.state.provisional) body.push(resumable ? null : el('p', { class: 'sim-note', id: 'sim-provisional' }, icon('info'), t('sim.provisional')), el('p', { class: resumable ? 'sr-only' : 'hint', id: 'sim-draw-reason' }, t('groups.draw_reason')));
    else if (block.state.outdated && !resumable) body.push(el('p', { class: 'sim-note' }, icon('info'), t('sim.outdated')));
    if (resumable) body.push(el('p', { class: 'sim-note sim-resume-note', id: 'sim-resume-note' }, icon('info'), el('span', { class: 'ts-why' }, statusText(block.state)), resumeButton(block)));   // a recomputation cut short (#3437)
    if (foError(block)) body.push(foNote(block));
    body.push(el('div', { class: 'sim-stage' }, el('div', { class: 'sim-mapcol' }, block.picker.node, block.zoom.node, block.drawTool.bar, block.clusters ? null : el('p', { class: 'muted sim-clusters-note', id: 'sim-clusters-hidden' }, t('sim.clusters_hidden'))), foldList({ list: block.list, head: block.page.sideSlot || null, title: t('sim.lists'), open: !!block.foldOpen, onToggle: (open) => { block.foldOpen = open; } }), block.summary.node));
  } else body.push(emptyPanel(block, status));
  fill(block.node, ...body, active || regrouping ? el('p', { class: 'sr-only', id: 'sim-regroup-reason' }, t('sim.regroup.wait')) : null);
}
