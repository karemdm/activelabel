// @ts-check
/* The full-screen annotator of a classification, detection, segmentation or keypoints project (#1419, #1423, #1425, #1426), at
 * /projects/{id}/annotate?task=&job=: the queue on the left, the image on the layered canvas (zoom and pan), the
 * classes on the right. In classification a number key (or a click on a class) gives the image its class, saved at
 * once through PUT .../labels with the revision read (cv/annotator/annotator_session.js), and by default goes on to the next
 * image. In detection the boxes are edited on the canvas (cv/annotator/shapes/shape_editor.js: select, move, resize, nudge, delete) and a class
 * picked goes to the selected box; each change is saved the same way. In keypoints the poses are edited on the canvas
 * the same way (cv/annotator/shapes/point_editor.js: select and move a point, hide it, place the missing points in order); in segmentation the polygons are edited on the canvas
 * (cv/annotator/shapes/polygon_editor.js: move a polygon or a vertex, add and delete vertices, draw a new polygon or a hole),
 * with Segment by click (sam_tool.js) and the Brush and Eraser (brush_tool.js), whose options head the side panel. Boxes,
 * points and vertices can also be placed from the keyboard (key_draw.js). The progress comes from the labels of the
 * queue every time. The side panel has the tabs Classes, Shapes (the shapes of the image, for the types with shapes)
 * and Info, with a divider to make it wider; F enters full screen and 0 fits the image (#1661). Nothing is sent to CVAT here; the top bar only says how
 * many images changed here are not sent yet. main.js starts it on the page templates/annotate.html. */
import { MEDIUM_QUERY, SMALL_QUERY } from '../shell/breakpoints.js';
import { api } from '../shell/api.js';
import { setPageTitle } from '../shell/language.js';
import { openModal } from '../shell/dialogs.js';
import { el, fill, icon } from '../shell/dom.js';
import { emptyState } from '../shell/widgets.js';
import { createHotkeys, digitBindings } from '../shell/hotkeys.js';
import { num, t, tn } from '../shell/i18n.js';
import { loadFeatures } from '../shell/features.js';
import { readItem, writeItem } from '../shell/storage.js';
import { anchorToasts, toast, toastError } from '../shell/toast.js';
import { createClassPicker, readRecent, rememberClass } from '../cv/annotator/class_picker.js';
import { addClass, watchNoClass } from '../cv/annotator/class_create.js';
import { createLabelCanvas } from '../cv/annotator/label_canvas.js';
import { endBindings, followPhone, followWidth, historyBindings, queueOpenAtStart, setQueueOpen, stepBindings, viewBindings, zoomBindings } from '../cv/annotator/annotator_layout.js';
import { mountFullscreen } from '../cv/annotator/fullscreen.js';
import { createShapeList } from '../cv/annotator/shape_list.js';
import { createShapeVisibility } from '../cv/annotator/shape_visibility.js';
import { createSplitter } from '../cv/annotator/side_splitter.js';
import { createViewKeys } from '../cv/annotator/view_keys.js';
import { createKeyDraw, drawHelp } from '../cv/annotator/shapes/key_draw.js';
import { classColour } from '../cv/common/class_colors.js';
import { ANNOTATOR_TYPES, backPath, classCounts, classLabels, classOf, confirmedClasses, FIRST_PAGE, grownSlice, keeps, listPath, placeFor, progressOf, queueCounts, queueScope, rowFor, stepTo, validAddress, visibleRows, withImage, withScope } from '../cv/annotator/annotator_queue.js';
import { fiftyoneItems } from '../cv/annotator/annotator_fiftyone.js';
import { neighbourItems } from '../cv/annotator/annotator_neighbours.js';
import { createSession } from '../cv/annotator/annotator_session.js';
import { askConflict } from '../cv/annotator/annotator_conflict.js';
import { bottomBar, conflictNotice, floatBar, helpDialog, queueList, showImageName, sidePanel, stageSection, topBar } from '../cv/annotator/annotator_view.js';
import { showShell } from '../cv/annotator/annotator_shell.js';
import { createPointEditor } from '../cv/annotator/shapes/point_editor.js';
import { reviewPath, withMode } from '../cv/annotator/review_queue.js';
import { classState, completeButton, saveShapes, stateStrip, toggleComplete } from '../cv/annotator/annotator_complete.js';
import { infoRows } from '../cv/annotator/annotator_info.js';
import { classStamp, forgetShown, historySections } from '../cv/annotator/annotator_history.js';
import { chipRow, keepFilter, nextFilter, startFilter, stateSaid, statusGroups } from '../cv/annotator/annotator_chips.js';
import { endNote } from '../cv/annotator/annotator_end.js';
import { createCheck, undoable } from '../cv/annotator/annotator_check.js';
import { createFlag } from '../cv/annotator/annotator_flags.js';
import { createNotes } from '../cv/annotator/annotator_notes.js';
import { createOrderMenu } from '../cv/annotator/annotator_order.js';
import { restoreScope } from '../cv/annotator/annotator_scope.js';
import { createPolygonEditor } from '../cv/annotator/shapes/polygon_editor.js';
import { imageFileUrl, imageThumbUrl } from '../cv/common/image_urls.js';
import { isPrediction } from '../cv/common/labels.js';
import { segModeOf } from '../cv/common/seg_mode.js';
import { createShapeEditor } from '../cv/annotator/shapes/shape_editor.js';
import { samApi } from '../cv/annotator/shapes/sam_api.js';
import { createSamTool } from '../cv/annotator/shapes/sam_tool.js';
import { createBrushTool } from '../cv/annotator/shapes/brush_tool.js';
import { currentClass, drawShapes, mergeNow, pressEye, removeSelected, selectBox, selectRow } from '../cv/annotator/annotator_shapes.js';
import { DELETE_LIST, followSelection, shapeHelp, toolBar, toolBindings, toolsFor } from '../cv/annotator/shapes/tools.js';
import { createToolOptions } from '../cv/annotator/shapes/tool_options.js';
import { createImageTune } from '../cv/annotator/image_tune.js';
import { createShapeCopy } from '../cv/annotator/shapes/shape_copy.js';
import { createGeometryStrip } from '../cv/annotator/shapes/geometry_strip.js';
import { geometryIssues, projectLimits } from '../cv/annotator/shapes/geometry_checks.js';

/** The project types the screen labels: a class per image, boxes, polygons, or poses. */
export const TYPES = ANNOTATOR_TYPES;

/** Where the "go to the next image after a class" choice is kept (on unless turned off). */
export const ADVANCE_KEY = 'al-annotator-advance';

/** Where the "names of the shapes hidden" choice is kept (shown unless turned off, #1957). */
export const NAMES_KEY = 'al-annotator-names';

/**
 * The first page of the queue and its total: the screen opens with it, the rest is read after (#2104). When the
 * address names an image that is not in the page, the pages are read until it is (or the queue ends).
 * @param {number} projectId The project.
 * @param {{task: number|null, job: number|null, round?: number|null, ids?: string[], image?: string|null}} scope The queue.
 * @returns {Promise<{items: import('../cv/annotator/annotator_queue.js').QueueItem[], total: number}>} The images read, in queue order, and how many the queue has.
 */
export async function loadQueue(projectId, scope) {
  const page = await api('GET', listPath(projectId, scope, 0, FIRST_PAGE));
  const queue = { items: page.items, total: page.total };
  while (scope.image && queue.items.length < queue.total && !queue.items.some((i) => i.id === scope.image)) {
    const more = await api('GET', listPath(projectId, scope, queue.items.length));
    if (!more.items.length) break;
    queue.items.push(...more.items);
  }
  return queue;
}

/**
 * Reads the pages of the queue after those read, one after the other, and shows each as it comes. A newer queue
 * (another scope) stops it; `a.rest` is the promise of the whole reading.
 * @param {any} a The state of the screen.
 * @returns {Promise<void>} Resolves when the queue is complete (or the reading stopped).
 */
function loadRest(a) {
  const mine = (a.loads += 1);
  a.rest = (async () => {
    while (mine === a.loads && a.items.length < a.total) {
      const page = await api('GET', listPath(a.project.id, a.scope, a.items.length)).catch((err) => { if (mine === a.loads) toastError(err); return null; });
      if (!page || mine !== a.loads) return;
      if (!page.items.length) break;
      a.items.push(...page.items);
      drawQueue(a);
    }
    if (mine === a.loads) { a.total = a.items.length; drawQueue(a); }   // the count of the queue as it ended
  })();
  return a.rest;
}

/**
 * The name of the queue for the top bar.
 * @param {{task: number|null, job: number|null, round?: number|null, ids?: string[]}} scope The queue.
 * @returns {string} "Task 2 · Job 3", "Task 2" or "All images".
 */
export function scopeName(scope) {
  if (scope.ids && scope.ids.length) return tn('annotator.scope_ids', scope.ids.length);
  if (scope.round != null) return t('annotator.scope_round', { n: scope.round });
  if (scope.task === null) return t('annotator.scope_all');
  const task = t('annotator.scope_task', { n: scope.task });
  return scope.job === null ? task : `${task} · ${t('annotator.scope_job', { n: scope.job })}`;
}

/**
 * Shows a message in place of the annotator (another project type, an empty queue, a failed load).
 * @param {HTMLElement} root The page root.
 * @param {string} text The message.
 * @param {string} back Where the button goes.
 * @param {string} [go] The button's name ("Back" by default).
 * @param {HTMLElement[]} [next] Other ways forward, before the button.
 */
export function message(root, text, back, go = t('annotator.back'), next = []) {
  root.removeAttribute('aria-busy');
  fill(root, el('section', { class: 'annot-message' }, el('h1', { class: 'sr-only' }, t('annotator.title')), emptyState('info', { text, card: true }, ...next, el('a', { class: 'btn primary', href: back }, go))));   // in the page of the shell (its <main>): one heading
}

/**
 * Builds the screen and its state once the project and the queue are read.
 * @param {HTMLElement} root The page root.
 * @param {{id: number, name: string, classes: string[], class_colors?: Record<string, string>, task: string}} project The project.
 * @param {{items: import('../cv/annotator/annotator_queue.js').QueueItem[], total: number}} queue The first page of the queue and its total.
 * @param {{task: number|null, job: number|null, round?: number|null, ids?: string[], image: string|null}} scope The queue asked for.
 * @param {string} back Where "Back" goes.
 * @returns {object} The state of the screen.
 */
function build(root, project, queue, scope, back) {
  const { items } = queue;
  const a = /** @type {any} */ ({ project, items, total: queue.total, loads: 0, rest: Promise.resolve(), scope: { task: scope.task, job: scope.job, round: scope.round, ids: scope.ids }, at: 0, filter: startFilter(location.search), queueClass: null, slice: NEW_SLICE, pending: null, failed: new Set(), prior: new Map(), advance: readItem(ADVANCE_KEY) !== 'off' });
  a.session = createSession({ projectId: project.id, onState: (state, id) => onState(a, state, id), onSaved: (id, data) => onSaved(a, id, data) });
  a.canvas = createLabelCanvas({ onZoom: (zoom, max) => { a.float.setZoom(zoom, max); a.shapes?.setZoom(zoom); } });
  a.canvas.element.classList.toggle('names-off', readItem(NAMES_KEY) === 'off');
  if (project.task === 'detection') addShapes(a);
  else if (project.task === 'keypoints') addPoints(a);
  else if (project.task === 'segmentation') addPolygons(a);
  else addTools(a, []);   // classification: no drawing tool, the column keeps the queue and the view adjustments, as in Continuous Learning
  a.picker = createClassPicker({ classes: project.classes, counts: classCounts(items), colors: project.class_colors, recent: readRecent(String(project.id)), dark: true, onPick: (name) => pick(a, name), onCreate: (name) => { void addClass(a, name).then((made) => { if (made) pick(a, name); }); } });
  watchNoClass(a);
  a.top = topBar({ project: project.name, projectId: project.id, scope, scopeName, onScope: (next) => switchScope(a, next), compare: `/projects/${project.id}#annotations`, onHelp: () => openHelp(a), onRetry: () => a.session.retry(), saveInLine: true, action: () => [...neighbourItems({ projectId: project.id, task: project.task, scope: () => a.scope, onDone: () => suggested(a), waiting: () => (a.items ? todoCount(a) : null), mapped: () => a.mapped ?? null }), ...fiftyoneItems({ projectId: project.id, task: project.task, imageId: () => a.items[a.at]?.id ?? null })][0] ?? null });   // one per project type at most
  showShell(project, back);
  if (project.task === 'classification') void readMapped(a, project.id);
  a.order = createOrderMenu({ projectId: project.id, task: project.task, onChange: (user) => (user || (!scope.image && a.at === a.slice.rows[0]) ? go(a, rows(a)[0] ?? a.at) : drawQueue(a)) });   // read at the opening: the first image follows the order unless one was named or another opened (#4075)
  a.check = createCheck({ projectId: project.id, classes: project.classes, shapes: Boolean(a.shapes), items: () => a.items, current: () => a.items[a.at] ?? null, filter: () => a.filter, queueClass: () => a.queueClass, rows: () => rows(a), setFilter: (f, cls) => setFilter(a, f, cls), restart: () => { a.slice = NEW_SLICE; a.end.hide(); }, go: (at) => go(a, at), end: (note) => showEnd(a, note), redraw: () => drawQueue(a), unsaved: () => a.session.unsaved(), flush: () => a.shapes?.flush?.(), depth: () => a.session.depth(), undoable: () => a.float?.setUndo(undoable(a), a.session.canRedo()) });   // Check labels (#4077)
  a.flag = createFlag({ projectId: project.id, current: () => a.items[a.at] ?? null, redraw: () => drawQueue(a) });   // Flag for review (#4078)
  a.chips = chipRow({ label: t('annotator.status'), onFilter: (f) => setFilter(a, f), extra: el('span', { class: 'annot-chip-extra' }, a.order.element, a.check.button) });
  a.top.element.append(a.chips.element, a.check.element);   // the bar of Check labels under the chips, above the work area (#4077)
  a.queue = queueList({ thumb: (id) => `/api/projects/${project.id}/images/${encodeURIComponent(id)}/thumb`, onPick: (at) => go(a, at), classes: project.classes, shapes: Boolean(a.shapes), onClass: (name) => setFilter(a, a.filter, name), reasonOf: (item) => a.order.reasonOf(item) });
  a.copy = a.shapes ? createShapeCopy({ items: () => a.items, at: () => a.at, item: () => a.items[a.at] ?? null, loaded: () => a.loaded === a.items[a.at]?.id, read: (id) => a.session.read(id), shapes: a.shapes, show: (labels, selected) => showStaged(a, labels, selected), warn: (text) => toast(text, 'info'), announce: (text) => { a.announce.textContent = text; } }) : null;   // Copy previous (#4080)
  a.geo = a.shapes && ['detection', 'segmentation'].includes(project.task) ? createGeometryStrip({ projectId: project.id, shapes: a.shapes, canvas: a.canvas, limits: () => projectLimits(a.project) }) : null;   // geometry checks, with the limits of the settings (#4079)
  a.float = floatBar({ go: (where) => goBy(a, where), zoom: (d) => a.canvas.zoomBy(d), fit: () => a.canvas.fit(), undo: () => travel(a, 'undo'), redo: () => travel(a, 'redo'), onQueue: () => toggleQueue(a), goTo: (at) => goTo(a, at), rail: a.tools?.element, copy: a.copy?.element, edit: a.shapes ? { duplicate: () => { a.shapes.duplicate(); }, remove: () => removeSelected(a), whole: a.shapes.removePose ? (a.shapes.insertVertex ? 'polygon' : 'pose') : undefined, merge: a.canMerge ? () => { mergeNow(a); } : undefined } : undefined, clear: a.shapes ? undefined : () => clearClass(a), fill: a.shapes && project.task !== 'keypoints' ? () => a.view?.stepFill() : undefined });
  a.list = a.shapes ? createShapeList({ colorOf: (name) => classColour(project, name).color, onSelect: (place) => selectRow(a, place), onDelete: (place) => { a.shapes.select(place); removeSelected(a); }, onEye: (place, alone) => pressEye(a, place, alone), onEyeAll: () => a.view?.toggleHidden(), onDuplicate: (place) => { a.shapes.select(place); a.shapes.duplicate(); }, boxes: project.task === 'detection' }) : null;
  a.hide = a.list ? createShapeVisibility(a.list.element) : null;
  const onAdvance = (/** @type {boolean} */ on) => { a.advance = on; writeItem(ADVANCE_KEY, on ? 'on' : 'off'); };   // a class picked for a shape never moves on; Mark as complete does
  a.notes = createNotes({ projectId: project.id, current: () => a.items[a.at] ?? null, inQueue: (id) => a.items.find((i) => i.id === id) ?? null, openTab: () => a.panel.showNotes(), openImage: (id) => go(a, a.items.findIndex((i) => i.id === id)), onCount: () => a.panel?.refresh(), leave: () => /** @type {HTMLElement | null} */ (document.activeElement)?.blur() });   // the Notes tab (#4078)
  a.panel = sidePanel({ picker: a.picker.element, advance: a.advance, onAdvance, shapes: a.list ?? undefined, shapesText: project.task === 'detection' ? 'annotator.tab_boxes' : undefined, notes: a.notes });
  if (a.sam) a.panel.element.prepend(a.sam.panel);   // the options of Segment by click head the side panel, leaving the image free; those of Brush are over the image (#4088)
  a.notice = conflictNotice(() => reload(a));
  a.meta = el('div', { class: 'annot-meta' });
  a.announce = el('p', { class: 'sr-only', role: 'status', 'aria-live': 'polite' });
  a.state = withInfo(a, stateStrip({ classification: !a.shapes }));   // not live: the announcement of the image says its class (#2061); a class picked is the label, so no Mark as complete
  a.complete = a.shapes ? completeButton(() => complete(a)) : null;
  a.end = endNote({ back, onTodo: () => showTodo(a), nextJob: () => a.top.nextJob() });   // the end of the list says what is left, as Continuous Learning
  const stage = stageSection({ head: [a.meta, a.options?.element ?? null, a.tune?.badge ?? null, a.top.saveGroup], strip: a.state.element, rail: a.tools?.element, canvas: [a.canvas.element, a.tune?.element ?? null, a.announce, a.shapes?.notice ?? null, a.end.element], checks: a.geo?.element ?? null, hint: a.shapes?.status ?? null, bar: [a.float.element, a.complete?.element ?? null] });
  const body = el('div', { class: 'annot-body' });   // the <main> is the page of the shell
  a.splitter = createSplitter({ layout: body });
  fill(body, a.queue.element, stage, a.splitter.element, a.panel.element);
  root.removeAttribute('aria-busy');
  const bottom = bottomBar((where) => goBy(a, where));
  fill(root, a.top.element, a.notice, body, bottom);
  followPhone(a.complete?.element, /** @type {HTMLElement} */ (stage.querySelector('.annot-toolbar')), bottom, window.matchMedia?.(SMALL_QUERY));   // on a phone the main action sits in the bottom bar (#4001)
  a.toggleFull = mountFullscreen({ root, button: a.float.full });
  anchorToasts(/** @type {HTMLElement} */ (stage.querySelector('.annot-toolbar')), a.panel.element);   // the messages never cover Mark as complete or Accept (#3164)
  a.float.setUndo(false, false);
  refreshUnsent(a);
  refreshPending(a);
  setQueueOpen(a.queue, a.float, queueOpenAtStart(Boolean(window.matchMedia?.(MEDIUM_QUERY).matches)));   // on a narrower screen it opens over the canvas
  followWidth(a.queue, a.float, window.matchMedia?.(MEDIUM_QUERY));
  const first = scope.image ? items.findIndex((i) => i.id === scope.image) : -1;
  history.replaceState(history.state, '', validAddress(location.href));   // an unknown filter or mode leaves the address (#3173)
  if (scope.image && first < 0) toast(t('annotator.image_missing'), 'info');
  const todo = opensOnTodo(location.search);
  if (todo && visibleRows(items, 'todo').length) setStartFilter(a, 'todo');
  go(a, first >= 0 ? first : (rows(a)[0] ?? 0));   // no image named: the first one the chip of the address keeps
  loadRest(a);
  if (todo && a.filter === 'all') todoLater(a);
  return a;
}

/**
 * Whether the screen opens on "Not annotated" (#3419, as Continuous Learning opens on "To label"): when the address
 * names no filter and no image. Without any image to annotate it stays on "All".
 * @param {string} search The query of the address.
 * @returns {boolean} True when no filter and no image are asked.
 */
export function opensOnTodo(search) {
  const q = new URLSearchParams(search);
  return !q.has('filter') && !q.has('image');
}

/**
 * The chip the screen opens on, kept in the address (a reload shows the same images).
 * @param {any} a The state of the screen.
 * @param {string} filter The filter.
 */
function setStartFilter(a, filter) {
  a.filter = filter;
  a.slice = NEW_SLICE;
  history.replaceState(history.state, '', keepFilter(location.href, filter));
}

/**
 * The first page had no image to annotate: once the rest of the queue is read, an image to annotate on a later page
 * opens with "Not annotated" pressed, unless the person already moved or pressed a chip.
 * @param {any} a The state of the screen.
 */
function todoLater(a) {
  const at = a.at;
  a.rest.then(() => {
    if (a.filter !== 'all' || a.at !== at || !visibleRows(a.items, 'todo').length) return;
    setStartFilter(a, 'todo');
    go(a, rows(a)[0]);
  });
}

/**
 * The shape layer of a detection project: the boxes on the canvas and the tool column.
 * @param {any} a The state of the screen.
 */
function addShapes(a) {
  a.shapes = createShapeEditor({ canvas: a.canvas, classes: a.project.classes, colors: () => a.project.class_colors, onChange: (labels, id) => { if (id) { a.copy?.edited(); saveShapes(a, a.items[a.at], id, labels); } drawShapes(a); }, onSelect: (place) => selectBox(a, place), currentClass: () => currentClass(a) });
  addTools(a);
}

/**
 * The shape layer of a keypoints project: the poses on the canvas and the tool column.
 * @param {any} a The state of the screen.
 */
function addPoints(a) {
  const { keypoint_names: names = [], keypoint_skeleton: skeleton = [] } = a.project;
  a.shapes = createPointEditor({ canvas: a.canvas, classes: a.project.classes, colors: () => a.project.class_colors, names, skeleton, onChange: (labels, id) => { if (id) { a.copy?.edited(); saveShapes(a, a.items[a.at], id, labels); } drawShapes(a); }, onSelect: (place) => selectBox(a, place), currentClass: () => currentClass(a) });
  addTools(a);
}

/**
 * The shape layer of a segmentation project: the polygons on the canvas and the tool column.
 * @param {any} a The state of the screen.
 */
function addPolygons(a) {
  a.canMerge = segModeOf(a.project) !== 'semantic';   // a semantic region is one per class already
  a.shapes = createPolygonEditor({ canvas: a.canvas, classes: a.project.classes, colors: () => a.project.class_colors, semantic: !a.canMerge, onCut: () => pickTool(a, 'polygon'), onChange: (labels, id) => { if (id) { a.copy?.edited(); saveShapes(a, a.items[a.at], id, labels); } drawShapes(a); }, onSelect: (place) => selectBox(a, place), currentClass: () => currentClass(a) });
  a.sam = createSamTool({
    canvas: a.canvas, api: samApi(a.project.id), image: () => a.items[a.at]?.id ?? null, upcoming: () => a.items.slice(a.at + 1).map((i) => i.id),
    currentClass: () => currentClass(a), labels: () => a.shapes.labels(), commit: (labels, place) => { a.shapes.add(labels); if (place !== undefined) a.shapes.select(place); },
    target: () => suggestionAt(a.shapes),
    loading: (on) => samLoading(a, on), nextReady: (on) => a.float?.setNextReady(on),
  });
  a.brush = createBrushTool({
    canvas: a.canvas, api: samApi(a.project.id), image: () => a.items[a.at]?.id ?? null, size: () => (a.items[a.at]?.width ? a.items[a.at] : null),
    labels: () => a.shapes.labels(), selected: () => a.shapes.selected(), editable: () => a.shapes.editable(), currentClass: () => currentClass(a),
    commit: (labels, last) => { a.shapes.add(labels); a.shapes.select(last); },
  });
  window.addEventListener('pagehide', () => { a.sam.close(); leave(a); });
  window.addEventListener('beforeunload', (event) => { if (a.session.unsaved()) event.preventDefault(); });
  addTools(a);
  pickTool(a, 'polygon');   // the first tool of a segmentation project, as in Continuous Learning (#4088)
}

/**
 * The model's suggestion selected on the canvas, which Segment by click refines when it is picked (#1674).
 * @param {any} shapes The polygon layer.
 * @returns {{place: number, label: any}|null} The suggestion and its place, or null when none is selected.
 */
export function suggestionAt(shapes) {
  const place = shapes.selected();
  const label = place === null || place === undefined ? null : shapes.labels()[place];
  return label && isPrediction(label) ? { place, label } : null;
}

/**
 * The tool column of the project type, ended by the view adjustments (brightness and contrast) as in Continuous Learning.
 * @param {object} a The annotator.
 * @param {import('../cv/annotator/shapes/tools.js').Tool[]} [tools] The tools (default: those of the project type).
 */
function addTools(a, tools = toolsFor(a.project.task)) {
  const adjust = el('button', { type: 'button', class: 'shape-tool annot-tune-btn', 'aria-pressed': 'false', 'aria-label': t('annotator.tune_open'), title: t('annotator.tune_open'), onclick: () => a.tune.toggle() }, icon('sliders', 20));
  a.tune = createImageTune({ projectId: a.project.id, target: a.canvas.element, onToggle: (open) => adjust.setAttribute('aria-pressed', String(open)), onAdjusted: (on) => adjust.classList.toggle('is-adjusted', on) });
  a.options = createToolOptions({ pick: (id) => pickTool(a, id), shapes: a.shapes, brush: a.brush });   // over the image: the options of the tool in use (#4088)
  a.tools = toolBar({ current: 'select', tools, onPick: (id) => pickTool(a, id), end: [adjust], options: a.options });
}

/**
 * The S button while the decoder of Segment by click loads (#3411): busy, with the reason in its title.
 * @param {any} a The state of the screen.
 * @param {boolean} on Whether the decoder is loading now.
 */
function samLoading(a, on) {
  const button = a.tools?.element.querySelector('[data-tool="sam"]');
  if (!button) return;
  button.classList.toggle('is-loading', on);
  button.setAttribute('aria-busy', String(on));
  button.title = on ? t('shapes.sam_loading') : `${t('shapes.tool_sam')} (S)`;
}

/**
 * A tool picked (by a click or its key): the column and the shape layer follow; the Hole tool picked again goes back to Polygon.
 * @param {any} a The state of the screen.
 * @param {string} id The tool picked (select, pan, polygon, hole, sam, brush, eraser, box, point...).
 */
function pickTool(a, id) {
  a.tool = id === 'hole' && a.tool === 'hole' ? 'polygon' : id;
  id = a.tool;
  a.tools.setCurrent(id);
  a.canvas.setPanTool(id === 'pan');   // Pan: a press drags the image, the shapes stay as they are
  a.shapes.setTool(id === 'pan' ? 'select' : id);
  a.sam?.setOn(id === 'sam');
  a.brush?.setTool(id);
  a.keyDraw?.toolChanged();
  drawShapes(a);   // the strip of an image with no shape says what the tool does (#3524)
}

/**
 * Mark as complete (Ctrl+Enter, the last button under the image, #4081): the image is marked complete (with no shape,
 * complete with nothing to mark) and the next one opens when "go to the next image" is on; on a complete image the
 * same button and key take the mark off and the screen stays on it, as in Continuous Learning; Ctrl+Z undoes either.
 * @param {any} a The state of the screen.
 */
function complete(a) {
  const item = a.items[a.at];
  if (!item || a.loaded !== item.id) return;
  a.copy?.keep();   // a copy that waited is kept first, as in Continuous Learning (#4080)
  const done = toggleComplete(a, item, () => { void travel(a, 'undo'); });
  if (!done) return;
  const next = done === 'marked' && a.advance ? rowFor(rows(a), a.at, 'next') : -1;
  if (next >= 0) { go(a, next); return; }
  drawShapes(a);
  drawQueue(a);
  if (done === 'marked' && a.advance) showEnd(a);
}

/**
 * N in classification (#4081): the class shown on the image is not here; the class or the suggested class is taken
 * off and the image goes back to "Not annotated", undone by Ctrl+Z.
 * @param {any} a The state of the screen.
 */
function notHere(a) {
  const item = a.items[a.at];
  if (!item || a.loaded !== item.id || !(item.classes?.length || item.suggestions)) return;
  if (item.classes?.length) clearClass(a);
  else { item.suggestions = 0; a.session.save(item.id, [], false); a.state.set(classState([])); drawQueue(a); }
  a.announce.textContent = t('annotator.announce_not_here');
}

/**
 * Shows the labels of the image now: its boxes (detection) or its class.
 * @param {any} a The state of the screen.
 * @param {import('../cv/annotator/annotator_queue.js').QueueItem} item The image whose labels are shown.
 * @param {any[]} labels The labels of the image, as the server holds them.
 * @param {boolean} [arrived] Whether the image was just opened (its announcement is said).
 */
function showLabels(a, item, labels, arrived = false) {
  a.loaded = item.id;
  if (a.shapes) { a.shapes.show(labels, { key: item.id, size: item.width ? item : null }); drawShapes(a); }
  else { showClass(a, classOf(labels)); a.state.set(classState(labels)); }
  if (arrived) a.announce.textContent = imageAnnouncement(a, item, a.shapes ? undefined : classOf(labels));
}

/**
 * The one sentence said when another image is shown: its name, its place in the queue and, for a classification
 * project, its class ("pug_02.jpg, 2 of 40, class pug").
 * @param {{at: number, items: unknown[], total?: number}} a The state of the screen.
 * @param {{name: string}} item The image.
 * @param {string | null | undefined} cls Its class; null for none; undefined when the project has no single class.
 * @returns {string} The sentence.
 */
function imageAnnouncement(a, item, cls) {
  const now = placeNow(a);
  const place = t('annotator.announce_place', { n: num(now.at + 1), total: num(now.total) });
  if (cls === undefined) return `${item.name}, ${place}`;
  return `${item.name}, ${place}, ${cls ? t('annotator.announce_class', { name: cls }) : t('annotator.announce_no_class')}`;
}

/**
 * Asks how many linked images changed here and were not sent to CVAT (local only), and shows the badge (the label and
 * review screens).
 * @param {any} a The state of the screen.
 * @returns {Promise<void>} Once shown (a failed read hides the badge).
 */
export async function refreshUnsent(a) {
  const asked = (a.unsentAsked = (a.unsentAsked || 0) + 1);
  try {
    const data = await api('GET', `/projects/${a.project.id}/sync/cvat/unsent`);
    if (asked !== a.unsentAsked) return;
    a.cvatLinked = !!data.linked;   // the review says "Nothing is sent to CVAT" only in a project linked to it (#3194)
    a.top.setUnsent(data.linked ? data.count : null);
  } catch {
    if (asked === a.unsentAsked) a.top.setUnsent(null); // a failed read just hides the badge
  }
}

/**
 * Asks how many images of the queue wait for review and shows it in "Review (N)" (a failed read leaves the count as it was).
 * @param {any} a The state of the screen.
 */
async function refreshPending(a) {
  const asked = (a.pendingAsked = (a.pendingAsked || 0) + 1);
  try {
    const data = await api('GET', reviewPath(a.project.id, a.scope, { limit: 1 }));   // only the total is needed
    if (asked === a.pendingAsked) { a.pending = data.total; drawChips(a); }
  } catch { /* the chip keeps its count */ }
}

/**
 * A filter chip pressed: the queue shows those images, the address keeps the filter; the segment on view pressed again
 * shows all, and a state under Annotated is said to a screen reader (#4076).
 * @param {any} a The state of the screen.
 * @param {string} filter The chip pressed (todo, done, all, issues, or `state:<filter>` for a state under Annotated).
 * @param {string|null} [cls] The class chosen in the queue (#4092): another class keeps the chip and takes the images again.
 */
function setFilter(a, filter, cls = a.queueClass) {
  a.filter = cls === a.queueClass ? nextFilter(a.filter, filter) : filter;
  a.queueClass = cls;
  if (filter.startsWith('state:')) a.chips.say(stateSaid(a.filter, visibleRows(a.items, a.filter).length));
  a.slice = NEW_SLICE;   // a chip pressed takes its images again (#3440)
  history.replaceState(null, '', keepFilter(location.href, a.filter));
  a.end.hide();   // another list: the end of the last one no longer holds
  const kept = rows(a);
  if (kept.length && !kept.includes(a.at)) go(a, kept[0]);   // the chip is the part of the queue the screen goes through (#3089)
  else drawQueue(a);
  if (!kept.length) showEnd(a, ['complete', 'empty'].includes(a.filter) ? t(`annotator.state_none_${a.filter}`) : '');   // an empty chip: say so over the image, with the next step (#3410)
}

/** A slice of the queue not made yet: the chip's images are taken from the queue at the next `rows`. */
const NEW_SLICE = Object.freeze({ rows: [], seen: 0 });

/**
 * The places of the queue the chip pressed keeps: the arrows, the position and "next image" go through them only.
 * They are taken when the chip is pressed or the page opens and stay until then (#3440, as Continuous Learning): an
 * image annotated under "Not annotated" stays in them with its mark; the pages read later are added. The menu Order
 * may put the images of the newest round first (#4075).
 * @param {any} a The state of the screen.
 * @returns {number[]} The places, in queue order or in the order chosen.
 */
const rows = (a) => a.order.apply((a.slice = grownSlice(a.slice, a.items, a.filter, a.queueClass)).rows, a.items, a.filter);

/**
 * Whether the screen goes through a part of the queue: a chip other than "Show all" pressed, or a class chosen in the queue (#4092).
 * @param {any} a The state of the screen.
 * @returns {boolean} True when the arrows go through `rows`.
 */
const narrowed = (a) => a.filter !== 'all' || a.queueClass !== null;

/**
 * The place and the total the toolbar and the announcement say: inside the chip pressed, or in the whole queue (also
 * the pages still being read) under "All" or while the image is outside the chip. Inside "Not annotated" the total is
 * the count of the chip, which comes from the whole queue and does not grow while the pages are read (#3471).
 * @param {any} a The state of the screen.
 * @returns {{at: number, total: number}} The place (0 for the first) and how many.
 */
function placeNow(a) {
  const at = narrowed(a) ? rows(a).indexOf(a.at) : -1;
  const chip = a.filter === 'todo' ? todoCount(a) : 0;
  return at >= 0 ? { at, total: Math.max(rows(a).length, chip) } : { at: a.at, total: a.total ?? a.items.length };
}

/**
 * The images of the queue with no annotation and no suggestion waiting for review: the count of "Not annotated".
 * @param {any} a The annotator state.
 * @returns {number} The count.
 */
function todoCount(a) {
  const { done, suggested } = queueCounts(a.items);
  return Math.max(0, (a.total ?? a.items.length) - done - (a.pending ?? suggested));   // the images that wait for review are in "Review" (#2921)
}

/**
 * Reads once whether the project has a similarity map, for "Suggest by neighbors" (#3422); a failure leaves it unknown.
 * @param {any} a The annotator state.
 * @param {number} projectId The project.
 */
async function readMapped(a, projectId) {
  try {
    const state = await api('GET', `/projects/${projectId}/curation/similarity?points=0`);
    a.mapped = Boolean(state?.points_count);
  } catch { a.mapped = null; }
  a.top?.refreshAction();
}

/**
 * Draws the status chips (#4076, as Continuous Learning): the segments, the states under Annotated, Problems and Show all.
 * @param {any} a The state of the screen.
 */
function drawChips(a) {
  const { done, empty, issues, geometry } = queueCounts(a.items);
  const counts = { todo: todoCount(a), done, empty, issues, geometry, total: a.total ?? a.items.length };
  a.chips.update(statusGroups({ filter: a.filter, counts, pending: a.pending, reviewHref: withMode(location.href, true), shapes: Boolean(a.shapes) }));
  a.check.paint();
  a.top.refreshAction();   // "Suggest by neighbors" is off once nothing is left to annotate (#3422)
}

/**
 * Reads the queue of another task or job and shows it in place (nothing else of the screen is rebuilt).
 * @param {any} a The state of the screen.
 * @param {{task: number|null, job: number|null, round?: number|null, ids?: string[]}} scope The queue to show.
 */
async function switchScope(a, scope) {
  try {
    const queue = await loadQueue(a.project.id, scope);
    if (!queue.items.length) {
      a.top.setScope(a.scope);
      toastError(new Error(t('annotator.empty')));
      return;
    }
    a.scope = scope;
    a.items = queue.items;
    a.total = queue.total;
    a.slice = NEW_SLICE;   // another queue: the chip takes its images there
    a.failed.clear();
    a.top.setScope(scope);
    history.replaceState(null, '', withScope(location.href, scope));
    refreshPending(a);
    go(a, 0);
    loadRest(a);
  } catch (err) {
    a.top.setScope(a.scope);
    toastError(err);
  }
}

/**
 * Suggestions were written on the images of the queue: what was read is stale, so the image now is read again and "Review (N)" counts them.
 * @param {any} a The state of the screen.
 */
function suggested(a) {
  a.session.forget();
  refreshPending(a);
  go(a, a.at);
}

/**
 * Redraws the queue list and the progress.
 * @param {any} a The state of the screen.
 */
function drawQueue(a) {
  const { done } = progressOf(a.items);
  const total = a.total ?? a.items.length;   // the whole queue, also while its last pages are still being read
  a.order.show(a.filter);
  a.queue.render(a.items, rows(a), a.at, a.failed, (item) => keeps(item, a.filter, a.queueClass));   // an image that no longer fits the list fades (#4092)
  a.queue.setTitle(t(`annotator.queue_title_${a.filter}`));
  a.top.setProgress(a.at, total, done);
  drawChips(a);
  const now = placeNow(a);
  a.float.setPosition(now.at, now.total);
  a.place = { ...now, list: listName(a, now) };
  if (a.items[a.at]) showImageName(a.meta, a.items[a.at], a.place);
  drawInfo(a);
  a.picker.setCounts(classCounts(a.items));
}

/**
 * The name of the list the place of the image counts in, for the line of its name (#4084): the chip pressed and the
 * class chosen in the queue, or all the images while the image is outside them.
 * @param {any} a The state of the screen.
 * @param {{at: number, total: number}} now The place the toolbar says.
 * @returns {string} The name.
 */
function listName(a, now) {
  if (!narrowed(a) || now.at !== rows(a).indexOf(a.at)) return t('annotator.place_all');
  const chip = a.filter === 'all' ? '' : t(['complete', 'empty'].includes(a.filter) ? `annotator.state_${a.filter}` : `annotator.filter_${a.filter}`);
  return [chip, a.queueClass ?? ''].filter(Boolean).join(' · ');
}

/**
 * Makes the strip over the image also redraw the Info tab: every change of the state of the image (a shape, a class,
 * a suggestion taken) goes through the strip (#4086).
 * @param {any} a The state of the screen.
 * @param {ReturnType<typeof stateStrip>} strip The strip.
 * @returns {ReturnType<typeof stateStrip>} The same strip, whose `set` also keeps the state and draws the facts.
 */
function withInfo(a, strip) {
  const set = strip.set;
  strip.set = (now) => {
    const id = a.items[a.at]?.id;
    a.stateNow = a.loaded === id ? now : null;
    set(a.shapes || !a.stateNow ? now : { ...now, when: classStamp(a.session.cached(id), now.cls)?.at ?? null });   // when the class was set (#4245)
    drawInfo(a);
  };
  return strip;
}

/**
 * Draws the Info tab of the image on screen (#4086, as Continuous Learning): each fact only when there is one.
 * @param {any} a The state of the screen.
 */
function drawInfo(a) {
  const item = a.items?.[a.at] ?? null;
  const told = item && a.loaded === item.id ? a.session.cached(item.id)?.history : null;   // who, how and when (#4245)
  const cls = a.shapes ? null : (a.stateNow?.cls ?? null);
  const current = classStamp(item && told ? a.session.cached(item.id) : null, cls);
  a.flag.paint(a.meta);   // the badge beside the name and the flag section, first under the rows (#4078)
  a.notes.show(a.meta);   // the Note button at the end of the line of the name; another image: its notes are read
  a.panel?.setInfo(infoRows({ item, place: a.place ?? null, now: a.stateNow ?? null, task: a.project.task, tags: a.tags ?? [], told, current }),
    [a.flag.section, ...historySections(told, { cls, current, project: a.project, onForget: (name) => forgetShown(a, item, name, () => drawInfo(a)) })]);
}

/**
 * Shows the image at a place of the queue and reads its labels.
 * @param {any} a The state of the screen.
 * @param {number} at The place of the image in the queue.
 */
async function go(a, at) {
  a.at = stepTo(at, 0, a.items.length);
  const item = a.items[a.at];
  a.end.hide();
  a.canvas.show({ thumb: imageThumbUrl(a.project.id, item.id), src: imageFileUrl(a.project.id, item.id), alt: item.name, width: item.width, height: item.height });
  const next = a.items[a.at + 1];
  if (next) a.canvas.preload(imageFileUrl(a.project.id, next.id));
  showImageName(a.meta, item);
  a.stateNow = null;   // the facts of the labels wait for them to be read
  a.tags = [];
  history.replaceState(null, '', withImage(location.href, item.id));
  setPageTitle(() => `${item.name} · ${a.project.name} · ${t('app.name')}`);
  a.loaded = null;
  a.shapes?.show([], { key: item.id });
  a.sam?.imageChanged();
  a.brush?.imageChanged();
  drawShapes(a);
  drawQueue(a);
  try {
    const data = await a.session.read(item.id);
    item.in_progress = Boolean(data.in_progress);   // the list read earlier may be older (#3563)
    if (a.items[a.at] === item) a.tags = Array.isArray(data.tags) ? data.tags : [];
    if (a.items[a.at] === item) showLabels(a, item, data.labels, true);
  } catch (err) {
    toastError(err);
  }
}

/**
 * Goes to the first, previous, next or last image.
 * @param {any} a The state of the screen.
 * @param {'first'|'prev'|'next'|'last'} where Which image to go to.
 */
async function goBy(a, where) {
  if (where === 'last') await a.rest;   // the last image of the queue is known once every page is read
  const to = narrowed(a) ? rowFor(rows(a), a.at, where) : placeFor(where, a.at, a.items.length);
  if (to >= 0 && to !== a.at) go(a, to);
  else if (where === 'next') showEnd(a);   // → on the last image of the list says it ended
}

/**
 * Goes to a place of the queue typed in the floating bar; a place past the pages read so far waits for them.
 * @param {any} a The state of the screen.
 * @param {number} at The place typed in the bar (0 for the first).
 */
async function goTo(a, at) {
  if (narrowed(a)) {   // a place inside the chip pressed
    const to = rows(a)[at] ?? -1;
    if (to >= 0 && to !== a.at) go(a, to);
    return;
  }
  if (at >= a.items.length) await a.rest;
  const to = placeFor(at, a.at, a.items.length);
  if (to >= 0) go(a, to);
}

/**
 * Shows the class of the image now in the list.
 * @param {any} a The state of the screen.
 * @param {string|null} name The class of the image now, or null for none.
 */
function showClass(a, name) {
  a.picker.setCurrent(name);
  a.float.setSelection(Boolean(name));   // the trash of the bar: only an image with a class has one to remove (#3418)
}

/**
 * Takes the class off the image now (the trash of the bar and Delete, #3418, as in Continuous Learning): saved at once,
 * undone by Ctrl+Z; the image goes back to "Not annotated" and the screen stays on it.
 * @param {any} a The state of the screen.
 */
function clearClass(a) {
  const item = a.items[a.at];
  if (!item || !item.classes?.length) return;
  if (!a.prior.has(item.id)) a.prior.set(item.id, item.classes);   // put back if the save is refused
  item.classes = [];
  a.session.save(item.id, []);
  showClass(a, null);
  a.state.set(classState([]));
  a.announce.textContent = t('annotator.class_cleared');
  drawQueue(a);
}

/**
 * Gives the image now a class (detection: the selected box): saved at once, and on to the next image when the choice is on.
 * @param {any} a The state of the screen.
 * @param {string} name The class picked.
 */
function pick(a, name) {
  const item = a.items[a.at];
  if (!item) return;
  a.cls = name;
  rememberClass(String(a.project.id), name);
  a.picker.setRecent(readRecent(String(a.project.id)));
  if (a.shapes) { a.shapes.setClass(name); a.picker.setCurrent(name); a.sam?.classChanged(); drawShapes(a); return; }
  showClass(a, name);
  a.state.set({ state: 'done', suggestions: 0, shapes: 0, cls: name, source: 'human' });
  if (!a.prior.has(item.id)) a.prior.set(item.id, item.classes);   // what the queue showed before this choice, to put back if the save is refused
  item.classes = [name];
  a.session.save(item.id, classLabels(name));
  const next = a.advance ? rowFor(rows(a), a.at, 'next') : -1;
  if (next >= 0) { go(a, next); return; }   // the next image says itself
  a.announce.textContent = t('annotator.announce_class', { name });
  drawQueue(a);
  if (a.advance) showEnd(a);
}

/**
 * What is left in the whole queue: the images not annotated, and the images whose suggestions wait (as the chips count them).
 * @param {any} a The state of the screen.
 * @returns {{todo: number, review: number}} The counts.
 */
const leftNow = (a) => ({ todo: todoCount(a), review: a.pending ?? queueCounts(a.items).suggested });

/**
 * Says that the list ended, over the image, with the next step (#3410); not while pages of the queue are still being read.
 * @param {any} a The state of the screen.
 * @param {string} [note] Why a state chip has no image (#4076), said first.
 */
function showEnd(a, note = '') {
  if (a.items.length < (a.total ?? a.items.length)) return;
  a.end.show(leftNow(a), withMode(location.href, true), note);
}

/**
 * The images still not annotated, from the end of the list: the chip "Not annotated" pressed, on its first image.
 * @param {any} a The state of the screen.
 */
async function showTodo(a) {
  await a.rest;   // a not annotated image may be on a page still being read
  a.filter = 'todo';
  a.slice = NEW_SLICE;
  history.replaceState(null, '', keepFilter(location.href, a.filter));
  const kept = rows(a);
  if (kept.length) go(a, kept[0]);
  else { a.end.hide(); drawQueue(a); }
}

/**
 * Keeps what the server saved in the queue (the progress follows it).
 * @param {any} a The state of the screen.
 * @param {string} id The image saved.
 * @param {{labels: any[], annotated?: boolean, in_progress?: boolean, checked_at?: string|null}} data What the server answered: the labels it keeps and whether the image
 *   is annotated (an empty list: "No objects" or "Not annotated") and whether its shapes are in progress (#3563).
 */
function onSaved(a, id, data) {
  const item = a.items.find((i) => i.id === id);
  if (item) {
    item.classes = confirmedClasses(data.labels);
    item.suggestions = data.labels.filter(isPrediction).length;
    item.labels = data.labels.length - item.suggestions;
    if (a.shapes) item.reviewed = !data.labels.length && data.annotated !== false;   // an undo or redo of the "No objects" mark (#3522)
    item.in_progress = Boolean(data.in_progress);   // finished, or put back in progress by an undo (#3563)
    item.checked_at = data.checked_at ?? null;   // a change takes the check off (#4077)
    if ('geometry' in item) item.geometry = geometryIssues(data.labels, item.width ? item : null, projectLimits(a.project)).length;   // the chip follows the fix (#4079)
  }
  a.failed.delete(id);
  a.prior.delete(id);
  refreshUnsent(a);
  refreshPending(a);
  if (a.items[a.at]?.id === id && a.session.queued() <= 1) showLabels(a, a.items[a.at], data.labels); // not over a newer change still being saved
  a.float.setUndo(undoable(a), a.session.canRedo());
  drawQueue(a);
}

/**
 * Shows the save state; a conflict shows the notice, a failure marks the image in the queue.
 * @param {any} a The state of the screen.
 * @param {string} state The save state (saved, saving, failed, conflict...).
 * @param {string} [id] The image the state is about.
 */
function onState(a, state, id) {
  a.top.setSave(state);
  a.notice.hidden = state !== 'conflict';
  a.conflictId = state === 'conflict' ? id : null;
  if (state === 'conflict') { showConflict(a, id); askConflict(a, id, reload); }
  if (state === 'failed' && id) { a.failed.add(id); drawQueue(a); }
}

/**
 * A conflict: the notice names the image that was refused (the screen may already show the next one) and the queue stops counting it as labeled.
 * @param {any} a The state of the screen.
 * @param {string} id The image the server refused.
 */
function showConflict(a, id) {
  const item = a.items.find((i) => i.id === id);
  const text = a.notice.querySelector('.annot-notice-text');
  if (item && text) text.textContent = t('annotator.conflict_named', { name: item.name });
  if (item && a.prior.has(id)) { item.classes = a.prior.get(id); a.prior.delete(id); }
  drawQueue(a);
}

/**
 * The page goes: the change being made is saved, and the saves are sent so that they finish without the page.
 * @param {any} a The state of the screen.
 */
function leave(a) {
  a.session.leave();
  a.shapes?.flush();
}

/**
 * Keeps the labels saved now after a conflict: reads the image again, shows it and its labels as they are.
 * @param {any} a The state of the screen.
 */
async function reload(a) {
  const conflictId = a.conflictId;
  try {
    const kept = await a.session.keepSaved();
    const id = kept ? kept.id : conflictId;
    if (!id) return;
    const data = kept ? kept.data : await a.session.read(id, true);
    const at = a.items.findIndex((i) => i.id === id);
    if (at >= 0) onSaved(a, id, data);
    if (at >= 0 && at !== a.at) go(a, at);
  } catch (err) {
    toastError(err);
  }
}

/**
 * Shows labels on the image on screen without saving them (a copy that waits, #4080).
 * @param {any} a The state of the screen.
 * @param {object[]} labels The labels.
 * @param {number|null} selected The one selected.
 */
function showStaged(a, labels, selected) {
  const item = a.items[a.at];
  a.shapes.show(labels, { key: item?.id ?? null, size: item?.width ? item : null, selected });
  drawShapes(a);
}

/**
 * Undoes or redoes the last change, and shows its image (the label and review screens).
 * @param {any} a The state of the screen.
 * @param {'undo'|'redo'} way Which.
 * @param {(a: any, at: number) => void} [show] How the screen goes to an image (default: this screen's).
 * @returns {Promise<void>} Once done.
 */
export async function travel(a, way, show = go) {
  a.shapes?.flush();
  if (way === 'undo' && (a.copy?.drop() || a.check?.undoLast())) return;   // a copy not kept yet (#4080) or a check of the labels (#4077) is undone in its turn
  const id = way === 'undo' ? await a.session.undo() : await a.session.redo();
  a.float.setUndo(undoable(a), a.session.canRedo());   // the save reported before the change moved to the other list
  if (!id) return;
  const at = a.items.findIndex((i) => i.id === id);
  if (at >= 0 && at !== a.at) show(a, at);
}

/**
 * Shows or hides the queue column; on a wide screen the choice is kept for the next visit.
 * @param {any} a The state of the screen.
 */
export function toggleQueue(a) {
  setQueueOpen(a.queue, a.float, a.queue.element.hidden, { remember: !window.matchMedia?.(MEDIUM_QUERY).matches });
}

/**
 * Hides or shows the class names over the shapes (an image with many boxes, #1957); the selected shape keeps its name.
 * Like H and O it says what it did to a screen reader only: the change is on the image, and a notice would cover the buttons (#3165).
 * @param {any} a The state of the screen.
 */
function toggleNames(a) {
  const off = a.canvas.element.classList.toggle('names-off');
  writeItem(NAMES_KEY, off ? 'off' : 'on');
  a.announce.textContent = t(off ? 'annotator.names_off' : 'annotator.names_on');
}

/**
 * The text of Delete for a project type: a polygon or a pose loses its selected vertex or point first.
 * @param {string} task The project type.
 * @returns {string} The key of the text.
 */
const deleteText = (task) => ({ segmentation: 'shapes.key_delete_part_polygon', keypoints: 'shapes.key_delete_part_pose' })[task] ?? 'shapes.key_delete';

/**
 * Opens the list of shortcuts.
 * @param {any} a The state of the screen (its `keys`).
 */
export function openHelp(a) {
  const dialog = helpDialog(a.keys.list(), a.keys, a.project.task);
  document.body.append(dialog);
  openModal(dialog);
}

/**
 * The shortcuts of the annotator.
 * @param {object} a The state of the screen.
 * @returns {ReturnType<typeof createHotkeys>} The shortcuts, active.
 */
function annotatorKeys(a) {
  const keys = createHotkeys();
  a.view = createViewKeys({ canvas: a.canvas, task: a.project.task, shapes: a.shapes ?? undefined, tool: () => a.shapes?.tool?.() ?? a.tool ?? 'select', pickTool: (id) => pickTool(a, id), announce: (text) => { a.announce.textContent = text; }, enabled: () => keys.isEnabled(), visible: (place) => !a.hide?.isHidden(place), onHidden: () => drawShapes(a), onFill: (value) => a.float.setFill(value) });
  keys.register('annotator', [
    ...(a.shapes ? shapeHelp(a.project.task) : []),   // listed before a shape is selected (#2792)
    ...digitBindings((n) => a.picker.pickByNumber(n), () => t('annotator.key_class'), false, () => a.picker.keyedCount()),
    ...digitBindings((n) => a.picker.pickRecent(n), () => t('annotator.key_recent'), true, () => a.picker.recentCount()),
    ...stepBindings((where) => goBy(a, where)),
    ...endBindings((where) => goBy(a, where)),
    ...historyBindings((way) => travel(a, way)),
    ...viewBindings({ fit: () => a.canvas.fit(), full: () => a.toggleFull() }),
    ...a.view.bindings,
    ...zoomBindings((d) => a.canvas.zoomBy(d)),
    ...(a.shapes ? [{ id: 'annotator.delete', codes: ['Delete', 'Backspace'], label: DELETE_LIST, description: () => t(deleteText(a.project.task)), handler: () => { a.shapes.remove(); } }] : []),   // the help lists Delete before a shape is selected
    ...(a.shapes ? [] : [{ id: 'annotator.clear_class', codes: ['Delete', 'Backspace'], label: DELETE_LIST, description: () => t('annotator.key_clear_class'), handler: () => clearClass(a) }, { id: 'annotator.not_here', codes: ['KeyN'], label: 'N', description: () => t('annotator.key_not_here'), handler: () => notHere(a) }]),   // classification: Delete takes the class off (#3418), N says it is not here (#4081)
    ...(a.copy?.bindings ?? []),
    ...a.check.bindings,
    ...a.flag.bindings,
    ...a.notes.bindings,
    ...(a.canMerge ? [{ id: 'shapes.merge', codes: ['KeyJ'], label: 'J', description: () => t('shapes.key_merge'), handler: () => { mergeNow(a); } }] : []),
    ...(a.brush ? [{ id: 'shapes.holes', codes: ['KeyF'], shift: true, label: '⇧F', description: () => t('shapes.key_holes'), handler: () => { a.brush.fillHoles(); } }] : []),
    ...(a.shapes ? [{ id: 'annotator.complete', codes: ['Enter'], mod: true, description: () => t('annotator.key_complete'), handler: () => complete(a) }] : []),
    ...(a.shapes ? [{ id: 'annotator.names', codes: ['KeyL'], label: 'L', description: () => t('annotator.key_names'), handler: () => toggleNames(a) }] : []),
    { id: 'annotator.search', codes: ['Slash'], label: '/', description: () => t('annotator.key_search'), handler: () => { a.panel.showClasses(); a.picker.focusSearch(); } },   // the search is in the Classes tab: with Shapes or Info open, / found it hidden and did nothing
    { id: 'annotator.help', codes: [], byKey: true, label: '?', description: () => t('annotator.help'), handler: () => openHelp(a) },
    ...(a.shapes ? toolBindings((id) => pickTool(a, id), toolsFor(a.project.task)) : []),
    ...(a.shapes ? drawHelp(a.project.task) : []),
  ]);
  keys.activate('annotator');
  if (a.shapes) a.follow = followSelection(keys, a.shapes);
  if (a.shapes) a.keyDraw = createKeyDraw({ canvas: a.canvas, keys, tool: () => a.tool ?? 'select', announce: (text) => { a.announce.textContent = text; } });
  return keys;
}

/**
 * Starts the page: reads the project and the queue, then builds the screen.
 * @returns {Promise<object|null>} The state of the screen (its `keys` stop with `destroy()`), or null when a message
 *   took its place.
 */
export async function initAnnotator() {
  const root = document.getElementById('annotator-root');
  if (!root) return null;
  const projectId = Number(root.dataset.projectId);
  const back = backPath(projectId, location.search);
  const scope = queueScope(restoreScope(projectId));   // the task and job chosen last in the project (#4093)
  try {
    const project = await api('GET', `/projects/${projectId}`);
    showShell(project, back);   // the breadcrumb and the steps also frame a message (empty queue, regression)
    loadFeatures(); // whether FiftyOne is installed, for Edit in FiftyOne
    const known = TYPES.includes(project.task);
    const queue = known ? await loadQueue(projectId, scope) : { items: [], total: 0 };
    if (!known || !queue.items.length) {
      const values = project.task === 'regression';   // the value of each image is set on the Images screen (#2083)
      if (values) message(root, t('annotator.only_regression'), `/projects/${projectId}#images`, t('annotator.open_images'));
      else message(root, t(known ? 'annotator.empty' : 'annotator.only_types'), back);
      return null;
    }
    const a = build(root, project, queue, scope, back);
    a.keys = annotatorKeys(a);
    return a;
  } catch (err) {
    message(root, /** @type {Error} */ (err).message || t('common.load_failed'), back);
    return null;
  }
}
