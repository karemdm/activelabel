// @ts-check
/* The review of pre-annotations in the full-screen annotator (#1422), at /projects/{id}/annotate?mode=review: the
 * images a model labeled and nobody reviewed, with the same canvas, queue, class picker and saving as the labeling
 * screen. A person accepts (the label loses its `model` and `score` and becomes ground truth), rejects, changes the
 * class, moves the threshold, or accepts every prediction above a score in one step. Each decision is saved through
 * PUT .../labels with the revision read (cv/annotator/annotator_session.js), so the image changes and stops being "not
 * reviewed"; nothing is sent to CVAT. A box can also be selected, moved, resized and nudged before the decision
 * (cv/annotator/shapes/shape_editor.js, #1423); it stays a prediction until it is accepted. In a keypoints project the poses are
 * drawn and edited the same way (a point selected, moved, nudged, hidden: cv/annotator/shapes/point_editor.js, #1425); the
 * polygons of a segmentation project too (a polygon or a vertex moved, vertices added or deleted: cv/annotator/shapes/polygon_editor.js, #1426), and Segment by click refines a
 * selected suggestion (#1674). The tool column of the labeling screen stays (#3566, as in Continuous Learning): a box,
 * polygon or pose the model missed is drawn on the same image and saved as the person's. The bar filters by model and class, hides the predictions under the threshold and warns
 * about a model with a poor validation result. The chip Accepted in a batch shows the labels accepted in a batch and not checked
 * yet; Confirm (Enter or A) keeps one as it is so it teaches (#4174, cv/annotator/review_batch.js). main.js starts it when the address has `mode=review`. */
import { MEDIUM_QUERY } from '../shell/breakpoints.js';
import { api } from '../shell/api.js';
import { confirmDialog } from '../shell/dialogs.js';
import { el, fill } from '../shell/dom.js';
import { createHotkeys, digitBindings } from '../shell/hotkeys.js';
import { t, tn } from '../shell/i18n.js';
import { onLanguage, setPageTitle } from '../shell/language.js';
import { anchorToasts, closeToast, closeToastsWith, toast, toastError } from '../shell/toast.js';
import { createClassPicker, readRecent, rememberClass } from '../cv/annotator/class_picker.js';
import { createLabelCanvas } from '../cv/annotator/label_canvas.js';
import { backPath, facetsPath, placeFor, queueScope, stepTo, validAddress, withImage, withScope } from '../cv/annotator/annotator_queue.js';
import { createSession } from '../cv/annotator/annotator_session.js';
import { endBindings, followWidth, historyBindings, queueOpenAtStart, setQueueOpen, stepBindings, viewBindings, zoomBindings } from '../cv/annotator/annotator_layout.js';
import { mountFullscreen } from '../cv/annotator/fullscreen.js';
import { createViewKeys } from '../cv/annotator/view_keys.js';
import { bottomBar, conflictNotice, floatBar, queueList, showImageName, stageSection, topBar } from '../cv/annotator/annotator_view.js';
import { showShell } from '../cv/annotator/annotator_shell.js';
import { chipRow, withFilter } from '../cv/annotator/annotator_chips.js';
import { createReviewOrder, readReviewOrder } from '../cv/annotator/review_order.js';
import { aboveCount, acceptLabels, acceptPlaces, batchBody, batchNote, belowCount, HIDE_LOW_KEY, isAbove, moveScores, nextPending, pendingIndexes, predictionsOf, rejectLabels, REVIEW_FILTERS, reviewCounts, reviewDot, reviewPath, rowsOf, savedThreshold, scoreTable, skippedNotes, startThreshold, thresholdKey } from '../cv/annotator/review_queue.js';
import { decisionBar, levelOf, predictionsPanel, reviewBar, reviewLook } from '../cv/annotator/review_view.js';
import { cutoffText, onHundredth, serverCounts } from '../cv/annotator/score_cutoff.js';
import { BATCH_FILTER, batchChip, batchIndexes, confirmLabels, confirmPlaces, drawBatch, reclassed } from '../cv/annotator/review_batch.js';
import { qualityWarnings } from '../cv/common/model_quality.js';
import { createPointEditor } from '../cv/annotator/shapes/point_editor.js';
import { createPolygonEditor } from '../cv/annotator/shapes/polygon_editor.js';
import { samApi } from '../cv/annotator/shapes/sam_api.js';
import { createSamTool } from '../cv/annotator/shapes/sam_tool.js';
import { imageFileUrl, imageThumbUrl } from '../cv/common/image_urls.js';
import { segModeOf } from '../cv/common/seg_mode.js';
import { createShapeEditor } from '../cv/annotator/shapes/shape_editor.js';
import { DELETE_LIST, followSelection, toolBar, toolBindings, toolsFor } from '../cv/annotator/shapes/tools.js';
import { createToolOptions } from '../cv/annotator/shapes/tool_options.js';
import { createBrushTool } from '../cv/annotator/shapes/brush_tool.js';
import { message, openHelp, refreshUnsent, scopeName, suggestionAt, toggleQueue, travel } from './annotator.js';
import { readItem, writeItem } from '../shell/storage.js';

/** The project types the review draws: a class per image, boxes, polygons, or poses. */
const TYPES = ['classification', 'detection', 'segmentation', 'keypoints'];

/**
 * The shape layer for the type of a project.
 * @param {import('../shell/types.js').Project} project The project.
 * @param {object} editor What every shape layer takes (canvas, classes, what it tells and how a label looks).
 * @returns {any} The box, polygon or keypoint layer.
 */
function editorOf(project, editor) {
  if (project.task === 'keypoints') return createPointEditor({ ...editor, names: project.keypoint_names ?? [], skeleton: project.keypoint_skeleton ?? [] });
  if (project.task === 'segmentation') return createPolygonEditor({ ...editor, semantic: segModeOf(project) === 'semantic' });
  return createShapeEditor(editor);
}

/**
 * Asks for one page of the queue of the review, with the counts of the whole queue.
 * @param {number} projectId The project.
 * @param {{task: number|null, job: number|null, round?: number|null, ids?: string[]}} scope The queue.
 * @param {number} [offset] The images to skip.
 * @returns {Promise<{items: import('../cv/annotator/review_queue.js').ReviewItem[], total: number, models: string[],
 *   suggested?: Record<string, number>, origins?: Record<string, {number: number, arch: string, version: number|null}>, scores: Array<[string|null, string, number, number]>, classes: string[], task: string, batch?: number, suggestions?: number}>} The answer.
 */
export const loadReview = (projectId, scope, offset = 0) => api('GET', reviewPath(projectId, scope, { offset }));

/**
 * Builds the screen and its state once the project and the queue are read.
 * @param {HTMLElement} root The page root.
 * @param {import('../shell/types.js').Project} project The project.
 * @param {Awaited<ReturnType<typeof loadReview>>} review The queue.
 * @param {{task: number|null, job: number|null, round?: number|null, ids?: string[], image: string|null, batch?: boolean, order?: string}} scope The queue asked for (`batch`: the labels accepted in a batch, #4174; `order`: its order, #4075).
 * @param {string} back Where "Back" goes.
 * @returns {object} The state of the screen.
 */
function build(root, project, review, scope, back) {
  const kept = savedThreshold(project.id);
  const scores = scoreTable(review.scores);
  const a = /** @type {any} */ ({ project, items: review.items, total: review.total, scores, loads: 0, scope: { task: scope.task, job: scope.job, round: scope.round, ids: scope.ids, batch: Boolean(scope.batch), order: scope.order }, at: 0, filter: scope.batch ? BATCH_FILTER : 'todo', model: '', label: '', threshold: kept ?? startThreshold(review.suggested, '', review.models, scores), kept: kept !== null, suggested: review.suggested ?? {}, origins: review.origins ?? {}, models: review.models, hideLow: readItem(`${HIDE_LOW_KEY}:${project.id}`) !== 'off', selected: null, labels: [], failed: new Set(), changing: false, batchTotal: review.batch ?? 0, reviewTotal: scope.batch ? review.suggestions ?? 0 : review.total, todoLeft: scope.batch ? review.suggestions : undefined });
  a.session = makeSession(a);
  a.canvas = createLabelCanvas({ onZoom: (zoom, max) => { a.float.setZoom(zoom, max); a.shapes?.setZoom(zoom); } });
  const editor = { canvas: a.canvas, classes: project.classes, colors: () => project.class_colors, onChange: (/** @type {any[]} */ labels, /** @type {string|null} */ id) => edit(a, labels, id), onSelect: (/** @type {number|null} */ place) => selectFromCanvas(a, place), look: (/** @type {any} */ lb) => reviewLook(lb, a.threshold), currentClass: () => a.drawClass ?? project.classes[0] ?? null };
  a.shapes = editorOf(project, editor);
  a.picker = createClassPicker({ classes: project.classes, colors: project.class_colors, recent: readRecent(String(project.id)), dark: true, onPick: (name) => changeTo(a, name), onEscape: () => setChanging(a, false) });
  a.top = topBar({ project: project.name, projectId: project.id, scope, scopeName, onScope: (next) => switchScope(a, next), compare: `/projects/${project.id}#annotations`, onHelp: () => openHelp(a), onRetry: () => a.session.retry(), progress: 'review.progress', done: 'review.done' });
  showShell(project, back);
  a.order = createReviewOrder({ projectId: project.id, task: project.task, order: scope.order, hidden: Boolean(scope.batch), onChange: (order) => reloadQueue(a, { ...a.scope, order }).catch(toastError) });   // Uncertain first, as Continuous Learning (#4075)
  a.chips = chipRow({ label: t('annotator.status'), onFilter: (f) => pickFilter(a, f), extra: a.order.element });
  a.queue = queueList({ thumb: (id) => `/api/projects/${project.id}/images/${encodeURIComponent(id)}/thumb`, onPick: (at) => go(a, at), dotOf: reviewDot, legend: [['is-done', 'review.row_done'], ['', 'review.row_todo'], ['is-cleared', 'annotator.row_todo']] });
  a.float = floatBar({ go: (where) => goBy(a, where), zoom: (d) => a.canvas.zoomBy(d), fit: () => a.canvas.fit(), undo: () => travel(a, 'undo', go), redo: () => travel(a, 'redo', go), onQueue: () => toggleQueue(a), goTo: (at) => goTo(a, at), rail: a.tools?.element, fill: a.shapes && !['keypoints', 'classification'].includes(a.project.task) ? () => a.view?.stepFill() : undefined });   // no shapes to fill in classification
  a.decide = decisionBar({ onReject: () => decide(a, 'reject'), onChange: () => setChanging(a, !a.changing), onAccept: () => decide(a, 'accept') });
  a.bar = reviewBar({ answers: a.decide.element, projectId: project.id, models: review.models, origins: a.origins, classes: project.classes, threshold: a.threshold, hideLow: a.hideLow, onModel: (m) => chooseModel(a, m), onClass: (c) => { a.label = c; refresh(a); }, onThreshold: (v) => setThreshold(a, v), onAcceptAll: () => batch(a, 'accept'), onRejectBelow: () => batch(a, 'reject'), onHideLow: (on) => setHideLow(a, on) });
  a.bar.setSuggested(!a.kept && Object.keys(a.suggested).length > 0);
  a.bar.setWarning(poorModels(a));
  onLanguage(a.bar.element, () => a.bar.setWarning(poorModels(a)));   // the metric name inside the sentence is not swapped in place
  a.top.element.append(el('div', { class: 'annot-chipline' }, a.chips.element, a.bar.element));   // the filters on the line of the chips, as in Continuous Learning
  if (project.task === 'segmentation') addSam(a);
  if (project.task !== 'classification') addTools(a);
  guardLeave(a);
  a.panel = predictionsPanel({ picker: a.picker.element, onSelect: (place) => { a.selected = place; draw(a); }, onAccept: (place) => decide(a, 'accept', { places: [place] }), onReject: (place) => decide(a, 'reject', { places: [place] }), classification: project.task === 'classification', boxes: project.task === 'detection' });
  if (a.sam) a.panel.element.prepend(a.sam.panel);   // the options of Segment by click head the side panel, leaving the image free
  a.notice = conflictNotice(() => reload(a));
  a.endCleared = el('p', { hidden: true });
  a.endGo = el('a', { class: 'btn primary', href: withFilter(location.href, 'todo'), hidden: true });   // the images sent back, named as the next step (#3212)
  a.endBack = el('a', { class: 'btn primary review-end-back', href: back }, t('review.end_back'));
  a.endTitle = el('p', {}, t('review.end'));
  a.end = el('div', { class: 'review-end', hidden: true }, a.endTitle, a.endCleared, el('p', { class: 'muted' }, t('review.end_next')),
    el('div', { class: 'review-end-actions' },
      el('a', { class: 'btn', href: `/projects/${project.id}#training` }, t('review.end_train')), el('a', { class: 'btn', href: `/projects/${project.id}#annotations/preannotate` }, t('review.end_more')), a.endBack, a.endGo));   // what to do with the images just reviewed (#3575)
  a.meta = el('div', { class: 'annot-meta' });
  a.announce = el('p', { class: 'sr-only', role: 'status', 'aria-live': 'polite' });   // H and O say what they did
  const stage = stageSection({ head: [a.meta, a.options?.element ?? null], strip: a.bar.strip, rail: a.tools?.element, canvas: [a.canvas.element, a.announce, a.shapes.notice, a.end], hint: a.shapes.status ?? null, bar: [a.float.element] });   // the answers are in the strip, beside the chip of the suggestion (#4073)
  root.removeAttribute('aria-busy');
  root.classList.add('annot-review');
  root.classList.toggle('hide-low', a.hideLow);
  fill(root, a.top.element, a.notice, el('div', { class: 'annot-body' }, a.queue.element, stage, a.panel.element), bottomBar((where) => goBy(a, where)));
  a.toggleFull = mountFullscreen({ root, button: a.float.full });
  anchorToasts(/** @type {HTMLElement} */ (stage.querySelector('.annot-toolbar')), a.panel.element);   // the messages never cover Mark as complete or Accept (#3164)
  a.float.setUndo(false, false);
  refreshUnsent(a);
  setQueueOpen(a.queue, a.float, queueOpenAtStart(Boolean(window.matchMedia?.(MEDIUM_QUERY).matches)));
  followWidth(a.queue, a.float, window.matchMedia?.(MEDIUM_QUERY));
  const first = scope.image ? a.items.findIndex((i) => i.id === scope.image) : -1;
  history.replaceState(history.state, '', validAddress(location.href));   // an unknown filter or mode leaves the address (#3173)
  if (scope.image && first < 0 && a.items.length) toast(t('annotator.image_missing'), 'info');
  if (a.scope.batch) { a.bar.setBatch(0); a.decide.setConfirm(true); }   // opened on the labels accepted in a batch
  if (a.items.length) go(a, first >= 0 ? first : 0);
  else showNothing(a);   // nothing waits: the screen stays, with the empty state in the image area (#4074)
  loadRest(a);
  refreshFacets(a);
  return a;
}

/** The waits, in ms, before the counts of the chips are read again after a failed read (#3168). */
const FACETS_RETRY_MS = [1000, 3000];

/**
 * Reads how many images of the queue each class and each state has (the facets of the image list), for the counts
 * of the Classes tab and of the status chips, as the annotate screen shows them. A failed read keeps the counts as
 * they were and is tried again a little later, so the chips of a first open (the server still busy right after a
 * pre-annotation) get their numbers (#3168); a newer read cancels the retry.
 * @param {any} a The state of the screen.
 * @param {number} [attempt] The retries made so far.
 * @returns {Promise<void>} Once shown, or once the read failed.
 */
async function refreshFacets(a, attempt = 0) {
  const asked = (a.facetsAsked = (a.facetsAsked || 0) + 1);
  try {
    const data = await api('GET', facetsPath(a.project.id, a.scope));
    if (asked !== a.facetsAsked) return;
    a.facets = data.facets;
    a.picker.setCounts(data.facets?.classes ?? {});
    drawQueue(a);   // the chips show the counts
  } catch {
    if (asked !== a.facetsAsked || attempt >= FACETS_RETRY_MS.length) return;
    setTimeout(() => { if (asked === a.facetsAsked) refreshFacets(a, attempt + 1); }, FACETS_RETRY_MS[attempt]);
  }
}

/**
 * The page goes (F5, a link, the tab closed) as in the editor: the shape being moved is saved and the saves still
 * waiting are sent so that they finish without the page; while a decision is still saving the browser asks first,
 * so F5 never drops one (#3896).
 * @param {any} a The state of the screen.
 */
function guardLeave(a) {
  window.addEventListener('pagehide', () => { a.session.leave(); a.shapes?.flush(); });
  window.addEventListener('beforeunload', (event) => { if (a.session.unsaved()) event.preventDefault(); });
}

/**
 * Adds Segment by click to the review of a segmentation project (#1674): picked with a suggestion selected, its box
 * starts the prompt and Enter puts the mask in its place as a label of the person (reviewed); with none selected the
 * mask is a new polygon of the class of the first suggestion.
 * @param {object} a The state.
 */
function addSam(a) {
  a.sam = createSamTool({
    canvas: a.canvas, api: samApi(a.project.id), image: () => a.items[a.at]?.id ?? null, upcoming: () => a.items.slice(a.at + 1).map((i) => i.id),
    currentClass: () => a.labels.find((lb) => lb.score != null || lb.model != null)?.label ?? a.project.classes[0] ?? null,
    labels: () => a.shapes.labels(), commit: (labels, place) => refined(a, labels, place), target: () => suggestionAt(a.shapes),
    nextReady: (on) => a.float?.setNextReady(on),
  });
  window.addEventListener('pagehide', () => a.sam.close());
}

/**
 * Turns Segment by click on or off; the canvas stops taking the presses of the shapes while it is on, and the
 * decision bar steps aside, so only the tool's own Keep (Enter) shows (#2770).
 * @param {any} a The state of the screen.
 * @param {boolean} on Whether the tool is on.
 */
function toggleSam(a, on) {
  if (!a.sam || on === a.sam.state.on) return;
  a.sam.setOn(on);
  a.decide.element.hidden = on || !pendingIndexes(a.labels).length;
  if (!on && a.tool === 'sam') pickTool(a, 'select');
  else if (on && a.tool !== 'sam') pickTool(a, 'sam');
}

/**
 * The tool column of the review, the one of the labeling screen (#3566): with a drawing tool a shape the model missed
 * is drawn on the image under review; Segment by click (S) refines the suggestion selected.
 * @param {any} a The state of the screen.
 */
function addTools(a) {
  a.tool = 'select';
  if (a.project.task === 'segmentation') {
    a.brush = createBrushTool({
      canvas: a.canvas, api: samApi(a.project.id), image: () => a.items[a.at]?.id ?? null, size: () => (a.items[a.at]?.width ? a.items[a.at] : null),
      labels: () => a.shapes.labels(), selected: () => a.shapes.selected(), editable: () => a.shapes.editable(), currentClass: () => a.drawClass ?? a.project.classes[0] ?? null,
      commit: (labels, last) => { a.shapes.add(labels); a.shapes.select(last); },
    });
  }
  a.options = createToolOptions({ pick: (id) => pickTool(a, id), shapes: a.shapes, brush: a.brush });   // over the image, as on the labeling screen (#4088)
  a.tools = toolBar({ current: 'select', tools: toolsFor(a.project.task), onPick: (id) => pickTool(a, id), options: a.options });
}

/**
 * A tool picked (by a click or its key): the column, the shape layer and Segment by click follow; the Hole tool picked
 * again goes back to Polygon, as on the labeling screen.
 * @param {any} a The state of the screen.
 * @param {string} id The tool picked (select, pan, box, point, polygon, hole, sam, brush, eraser).
 */
function pickTool(a, id) {
  const tool = id === 'hole' && a.tool === 'hole' ? 'polygon' : id;
  a.tool = tool;
  if (a.sam && (tool === 'sam') !== a.sam.state.on) toggleSam(a, tool === 'sam');
  a.tools?.setCurrent(tool);
  a.canvas.setPanTool(tool === 'pan');   // Pan: a press drags the image, the shapes stay as they are
  a.shapes.setTool(tool === 'pan' ? 'select' : tool);
  a.brush?.setTool(tool);
}

/**
 * Delete: a shape of the person selected, drawn here or accepted, is taken away, as on the labeling screen (#3566); a
 * suggestion is answered with X, never with Delete (#4073).
 * @param {any} a The state of the screen.
 */
function removeOwn(a) {
  if (a.selected !== null && a.labels[a.selected] && !pendingIndexes(a.labels).includes(a.selected)) a.shapes.remove();
}

/**
 * The mask of Segment by click kept: saved as one change; with nothing left to review the next image follows.
 * @param {any} a The state of the screen.
 * @param {any[]} labels The labels the tool made.
 * @param {number} [place] The place of the label to select afterwards.
 * @returns {Promise<void>} Resolves when saved and, if due, on the next image.
 */
async function refined(a, labels, place) {
  a.shapes.add(labels);
  toggleSam(a, false);
  if (place !== undefined) a.shapes.select(place);
  if (a.items[a.at]?.pending === 0) await advance(a);
}

/**
 * Reads the pages of the queue after the first, one after the other, and shows each as it comes ("N of M" until the
 * last). A newer queue (another scope, a reload) stops it.
 * @param {object} a The state.
 */
async function loadRest(a) {
  const mine = (a.loads += 1);
  while (a.items.length < a.total) {
    a.bar.setLoaded(a.items.length, a.total);
    let page;
    try {
      page = await loadReview(a.project.id, a.scope, a.items.length);
    } catch (err) {
      if (mine === a.loads) toastError(err);
      return;
    }
    if (mine !== a.loads) return;
    if (!page.items.length) break;
    a.items.push(...page.items);
    drawQueue(a);
  }
  a.bar.setLoaded(a.items.length, a.items.length);
}

/**
 * Makes the saving of the project, told what to show.
 * @param {any} a The state of the screen.
 * @returns {ReturnType<typeof createSession>} The saving session.
 */
function makeSession(a) {
  return createSession({ projectId: a.project.id, onState: (state, id) => onState(a, state, id), onSaved: (id, data) => onSaved(a, id, data) });
}

/**
 * The predictions the model and class choices keep, for the counts.
 * @param {any} a The state of the screen.
 * @returns {{model: any, label: any}} The model and the class chosen in the bar.
 */
const choiceOf = (a) => ({ model: a.model, label: a.label });

/**
 * Tells the bar how many predictions are at or above the threshold and how many are under it: from the summary of the
 * queue for a step of the slider, from the server for a typed score between two (#4283).
 * @param {any} a The state of the screen.
 * @returns {void|Promise<void>}
 */
const showCounts = (a) => (onHundredth(a.threshold)
  ? a.bar.setCounts(aboveCount(a.scores, choiceOf(a), a.threshold), belowCount(a.scores, choiceOf(a), a.threshold))
  : serverCounts(`/projects/${a.project.id}/preannotations`, (accept) => batchBody(a, accept), a.bar.setCounts));

/**
 * Redraws the counts of the bar, the queue and the progress.
 * @param {any} a The state of the screen.
 */
function refresh(a) {
  showCounts(a);
  drawQueue(a);
  draw(a);
}

/**
 * Draws the status chips, as Continuous Learning: Not annotated and Annotated open the annotate screen with that filter,
 * Review is the screen on view (named only: its count is the one of Not reviewed); then No objects and Problems (once the curation checks flagged some image), which open
 * the annotate screen too, next to them; last, set apart by a title, the filters of this queue: Not reviewed and All suggestions (#3547). The counts of the annotate
 * screen's chips are read from the facets of the queue (`a.facets`), the same numbers that screen shows.
 * @param {any} a The state of the screen.
 * @param {number} waiting The images still waiting for review.
 */
function drawChips(a, waiting) {
  const batch = batchChip(a, waiting);   // first: it keeps the count of the queue on view (#4174)
  const f = a.facets;
  const link = (/** @type {string} */ filter, /** @type {number|undefined} */ count) => ({ id: `label-${filter}`, text: t(`annotator.filter_${filter}`), count, href: withFilter(location.href, filter) });
  const issues = f?.issue?.any ?? 0;
  a.chips.update([
    [link('todo', f ? f.annotated?.no ?? 0 : undefined), { id: 'review', text: t('annotator.chip_review'), current: true }, link('done', f?.annotated?.yes)],   // an image that waits for review is counted in Review, not here (#1806, #2921)
    ...(a.project.task === 'classification' ? [] : [[link('empty', f?.objects?.['0'])]]),   // a classification image always takes a class
    ...(issues ? [[link('issues', issues)]] : []),
    { title: t('review.filter_title'), chips: [...REVIEW_FILTERS.map((id) => ({ id, text: t(id === 'todo' ? 'review.filter_todo' : 'review.filter_all'), count: id === 'todo' ? a.todoLeft : a.reviewTotal, pressed: a.filter === id })), ...batch] },   // last: they filter this queue, the others open the annotate screen
  ]);
}

/**
 * A filter chip of this queue pressed: Not reviewed and All suggestions filter the queue on view; Accepted in a batch, or
 * leaving it, reads the other queue (#4174).
 * @param {any} a The state of the screen.
 * @param {string} filter The chip pressed.
 */
function pickFilter(a, filter) {
  const batch = filter === BATCH_FILTER;
  a.filter = filter;
  if (batch === Boolean(a.scope.batch)) drawQueue(a);
  else reloadQueue(a, { ...a.scope, batch }).catch(toastError);
}

/**
 * Redraws the queue list and the progress (images reviewed of the images the screen opened with, read or not yet).
 * An image whose suggestions were all rejected is back in "Not annotated" (#1808): it no longer waits and counts as
 * reviewed (#3088), and the end of the queue says how many went back (#2770).
 * @param {any} a The state of the screen.
 */
function drawQueue(a) {
  const { reviewed, cleared } = reviewCounts(a.items);
  const back = cleared || a.sentBack || 0;   // after a whole-queue rejection the queue is empty: the server's count says how many went back
  a.queue.render(a.items, rowsOf(a.items, a.filter), a.at, a.failed);
  a.queue.setTitle(t(a.scope.batch ? 'review.queue_title_batch' : a.filter === 'todo' ? 'review.queue_title_todo' : 'review.queue_title_all'));
  drawChips(a, a.total - reviewed);
  a.top.setProgress(a.at, a.total, reviewed);
  drawEnd(a, back);
  a.bar.strip.hidden = !a.items.length;   // no image: nothing to say about "this image" (#4074)
  const place = placeNow(a, a.total - reviewed);
  a.float.setPosition(place.at, place.total);
  showCounts(a);
}

/**
 * Writes the end of the queue: how many images went back to "Not annotated" and the button that opens them (#3212);
 * on a queue with nothing to review, how many images are still to annotate and the button that shows them, the one
 * main action, inside the image area (#4074, as "Show To label" of Continuous Learning).
 * @param {any} a The state of the screen.
 * @param {number} back The images whose suggestions were all rejected.
 */
function drawEnd(a, back) {
  const batch = Boolean(a.scope.batch);
  const todo = !back && !batch && !a.items.length ? a.facets?.annotated?.no ?? 0 : 0;
  a.endTitle.textContent = t(batch ? (a.items.length ? 'review.batch_end' : 'review.batch_empty') : a.items.length ? 'review.end' : 'review.empty');
  a.endCleared.textContent = back ? tn('review.end_cleared', back) : todo ? tn('review.todo_left', todo) : '';
  a.endCleared.hidden = !back && !todo;
  a.endGo.textContent = back ? tn('review.end_annotate', back) : todo ? t('review.show_todo') : '';
  a.endGo.hidden = !back && !todo;
  a.endBack.classList.toggle('primary', !back && !todo);   // one main button: the next step when there is one
}

/**
 * The place of the image in the floating bar, as on the annotate screen (#3426): inside the chip pressed ("Not
 * reviewed": among the images that wait), or in the whole queue with "All" or once the image no longer waits.
 * @param {any} a The state of the screen.
 * @param {number} waiting The images still waiting for review (the count of the chip).
 * @returns {{at: number, total: number}} The place and the count it is out of.
 */
function placeNow(a, waiting) {
  const at = a.filter === 'all' ? -1 : rowsOf(a.items, a.filter).indexOf(a.at);
  return at >= 0 ? { at, total: waiting } : { at: a.at, total: a.total };
}

/**
 * Keeps what waits in an image after its labels changed: its count in the queue, and the score table (#1810: the
 * "accept all above" count falls when a prediction is rejected or accepted).
 * @param {object} a The state.
 * @param {import('../cv/annotator/review_queue.js').ReviewItem} item The image.
 * @param {import('../cv/annotator/review_queue.js').ReviewLabel[]} labels Its labels now.
 */
function track(a, item, labels) {
  if (a.scope.batch) { item.pending = batchIndexes(labels).length; item.cleared = false; return; }   // the labels accepted in a batch wait (#4174)
  const after = predictionsOf(labels);
  moveScores(a.scores, item.preds ?? after, after);
  item.preds = after;
  item.pending = after.length;
  item.cleared = labels.length === 0;
}

/**
 * Draws the labels of the image now: the boxes, the list of predictions and what the decision bar can do.
 * @param {any} a The state of the screen.
 */
function draw(a) {
  const classes = a.project.classes;
  a.panel.render(a.labels, classes, a.threshold, a.selected, a.project.class_colors, a.origins);
  const item = a.items[a.at];
  a.shapes.show(a.labels, { key: item?.id ?? null, size: item?.width ? item : null, selected: a.selected });
  if (a.scope.batch) { drawBatch(a); return; }
  const pending = pendingIndexes(a.labels).length;
  const least = a.hideLow ? a.threshold : null;   // the hidden ones are not named on the image (#3696)
  const shown = shownPending(a.labels, a.selected, least).length;
  const top = a.project.task === 'classification' ? topSuggestion(a.labels, least) : null;
  a.decide.setGuessed(!top || levelOf(top.score) !== 'dont_know');   // a Don't know offers only Choose a class, as in Continuous Learning
  a.decide.setEnabled(shown > 0, pending > 0 && shown === 0 ? t('review.decide_hidden') : '');   // the decision is for what is in view (#3717)
  a.decide.element.hidden = pending === 0 || Boolean(a.sam?.state.on);   // an image with nothing to answer shows no answers
  if (a.changing && shown === 0) setChanging(a, false);
  a.bar.setImage(pending, top, hiddenCount(a.labels, least));
}

/**
 * The suggestion with the highest confidence still waiting on the image (#3421): a classification image takes one class,
 * so the strip names it.
 * @param {any[]} labels The labels of the image.
 * @param {number|null} [least] The threshold while the suggestions under it are hidden (they are left out); null: all.
 * @returns {{label: string, score?: number|null}|null} The suggestion, or null when none waits (or none is shown).
 */
export function topSuggestion(labels, least = null) {
  const waiting = pendingIndexes(labels).map((i) => labels[i]).filter((lb) => least === null || isAbove({ score: lb.score ?? null }, least));
  return waiting.reduce((best, lb) => (best && (best.score ?? 0) >= (lb.score ?? 0) ? best : lb), null);
}

/**
 * How many suggestions of the image are hidden because they are under the threshold (#3696).
 * @param {any[]} labels The labels of the image.
 * @param {number|null} least The threshold while the suggestions under it are hidden; null: none is hidden.
 * @returns {number} The count.
 */
export function hiddenCount(labels, least) {
  if (least === null) return 0;
  return pendingIndexes(labels).filter((i) => !isAbove({ score: labels[i].score ?? null }, least)).length;
}

/**
 * The suggestions of the image a decision without a place is for: the ones in view, that is, all of them, or only those
 * at or above the threshold while the ones under it are hidden (a hidden one that is selected stays in view) (#3717).
 * @param {any[]} labels The labels of the image.
 * @param {number|null} selected The place selected, or null.
 * @param {number|null} least The threshold while the suggestions under it are hidden; null: none is hidden.
 * @returns {number[]} The places, in order.
 */
export function shownPending(labels, selected, least) {
  return pendingIndexes(labels).filter((i) => least === null || i === selected || isAbove({ score: labels[i].score ?? null }, least));
}

/**
 * A box selected on the canvas (a click, or the focus): the panel follows, and the keys of the shape.
 * @param {any} a The state of the screen.
 * @param {number|null} place The place of the label selected, or null.
 */
function selectFromCanvas(a, place) {
  a.follow?.(place);
  if (place === a.selected) return;
  a.selected = place;
  a.panel.render(a.labels, a.project.classes, a.threshold, a.selected, a.project.class_colors, a.origins);
}

/**
 * A box moved or resized on the canvas: the labels of its image are saved (it stays a prediction until accepted).
 * @param {any} a The state of the screen.
 * @param {any[]} labels The labels of the image now.
 * @param {string|null} id The image.
 */
function edit(a, labels, id) {
  const item = a.items.find((i) => i.id === id);
  if (item) track(a, item, labels);
  if (id && a.items[a.at]?.id === id) { a.labels = labels; draw(a); }
  if (id) a.session.save(id, labels);
}

/** The warning about the model chosen in the bar (or every model of the queue now) when its validation result is poor or missing (#2489).
 *  @param {any} a The state.
 *  @returns {string} The sentence, '' when nothing is wrong. */
function poorModels(a) {
  const names = a.model ? [a.model] : a.models;
  return qualityWarnings(names.map((m) => [m, a.origins[m]]));
}

/**
 * Picks the model of the bar; while the person has not chosen a threshold it follows where that model's pre-annotation started (#3202).
 * @param {any} a The state of the screen.
 * @param {string} model The model ('' for every model).
 */
function chooseModel(a, model) {
  a.model = model;
  a.bar.setWarning(poorModels(a));
  if (!a.kept) {
    a.threshold = startThreshold(a.suggested, model, a.models, a.scores);
    a.bar.setThreshold(a.threshold);
  }
  refresh(a);
}

/**
 * Hides the predictions under the threshold on the canvas and in the list (or shows them), kept for this project;
 * they start hidden, so weak suggestions never crowd the image on a first visit (#3339).
 * @param {any} a The state of the screen.
 * @param {boolean} on Whether to hide them.
 */
function setHideLow(a, on) {
  a.hideLow = on;
  writeItem(`${HIDE_LOW_KEY}:${a.project.id}`, on ? 'on' : 'off');
  document.getElementById('annotator-root')?.classList.toggle('hide-low', on);
  draw(a);   // the strip names the suggestion shown, or says they are all hidden
}

/**
 * Sets the threshold, keeps it in the browser for this project and redraws.
 * @param {any} a The state of the screen.
 * @param {number} value The threshold.
 */
function setThreshold(a, value) {
  a.threshold = value;
  a.kept = true;
  a.bar.setSuggested(false);
  a.bar.setThreshold(value);
  writeItem(thresholdKey(a.project.id), String(value));
  refresh(a);
}

/**
 * Shows or hides the class picker of "Change class".
 * @param {any} a The state of the screen.
 * @param {boolean} on Whether to show it.
 */
function setChanging(a, on) {
  a.changing = on && shownPending(a.labels, a.selected, a.hideLow ? a.threshold : null).length > 0;
  a.panel.setChanging(a.changing);
  if (a.changing) a.picker.focusSearch();
}

/**
 * Shows the image at a place of the queue and reads its labels.
 * @param {any} a The state of the screen.
 * @param {number} at The place in the queue.
 * @returns {Promise<void>} Resolves when the labels were read and drawn.
 */
async function go(a, at) {
  a.at = stepTo(at, 0, a.items.length);
  a.end.hidden = true;
  a.selected = null;
  setChanging(a, false);
  const item = a.items[a.at];
  toggleSam(a, false);   // a prompt belongs to its image
  a.canvas.show({ thumb: imageThumbUrl(a.project.id, item.id), src: imageFileUrl(a.project.id, item.id), alt: item.name, width: item.width, height: item.height });
  const next = a.items[a.at + 1];
  if (next) a.canvas.preload(imageFileUrl(a.project.id, next.id));
  showImageName(a.meta, item);
  a.panel.setInfo([[t('annotator.info_name'), item.name], [t('annotator.info_size'), item.width ? `${item.width} × ${item.height} px` : '—']]);
  setPageTitle(() => `${item.name} · ${a.project.name} · ${t('app.name')}`);   // as on the annotate screen: the tab names the image, not "Annotator"
  history.replaceState(null, '', withImage(location.href, item.id));
  a.labels = [];
  a.panel.clear();   // the predictions of the image before must not show while this one's are read (#1540)
  a.decide.setEnabled(false);
  drawQueue(a);
  try {
    const data = await a.session.read(item.id);
    item.preds ??= predictionsOf(data.labels);   // what the score table counts for it, until a decision moves it
    if (a.items[a.at] === item) { a.labels = data.labels; draw(a); }
  } catch (err) {
    toastError(err);
  }
}

/**
 * Goes to a place of the queue typed in the floating bar (the pages read so far).
 * @param {any} a The state of the screen.
 * @param {number} at The place typed.
 */
function goTo(a, at) {
  const shown = a.filter === 'all' ? null : rowsOf(a.items, a.filter);   // a place inside the chip pressed, as on the annotate screen
  const to = shown ? shown[at] ?? -1 : placeFor(at, a.at, a.items.length);
  if (to >= 0) go(a, to);
}

/**
 * Goes to the first, previous, next or last image.
 * @param {any} a The state of the screen.
 * @param {'first'|'prev'|'next'|'last'} where The move.
 */
function goBy(a, where) {
  const to = placeFor(where, a.at, a.items.length);   // "last": the last read yet
  if (to >= 0) go(a, to);
}

/**
 * Accepts or rejects predictions of the image now: the ones given, else the selected one, else every one that waits
 * (an accept without a class takes those at or above the threshold, #1807, and every one that waits when none reaches it, #1921). The image is saved at once; when
 * nothing waits in it any more the screen goes on to the next image that waits, and a toast says what was done, with Undo
 * (#4073). A classification suggestion of the level Don't know has no class to accept or reject: a key says how to pick one.
 * @param {object} a The state.
 * @param {'accept'|'reject'} kind What to do.
 * @param {{places?: number[], label?: string|null}} [how] The places of the labels (default: the selected one, else all
 *   that wait) and the class to give.
 */
async function decide(a, kind, { places, label = null } = {}) {
  a.shapes.flush();
  if (a.scope.batch) { if (kind === 'accept') await confirmBatch(a); return; }   // a label accepted in a batch is confirmed, moved or reclassed
  const item = a.items[a.at];
  if (!item || !a.labels.length) return;
  if (!places && !label && dontKnow(a)) { toast(t('review.dont_know_keys'), 'info'); return; }
  const waiting = places ? pendingIndexes(a.labels) : shownPending(a.labels, a.selected, a.hideLow ? a.threshold : null);
  const all = a.selected !== null && waiting.includes(a.selected) ? [a.selected] : waiting;
  let chosen = places ?? (kind === 'accept' && !label ? acceptPlaces(a.labels, a.selected, a.threshold) : all);
  if (!chosen.length && kind === 'accept' && !places) chosen = all;   // an explicit accept of this image works below the minimum confidence too (#1921): only the batch obeys it
  if (!chosen.length) return;
  const single = a.project.task === 'classification';
  const before = a.labels;
  const labels = kind === 'accept' ? acceptLabels(a.labels, chosen, { label, single }) : rejectLabels(a.labels, chosen);
  if (label) { rememberClass(String(a.project.id), label); a.picker.setRecent(readRecent(String(a.project.id))); }
  await answered(a, item, labels, answerText(kind, label, chosen.map((i) => before[i]?.label ?? '')));
}

/**
 * Confirm in the queue of the labels accepted in a batch (#4174): the label selected, else every one of the image, stays
 * as it is and is `confirmed`, so it teaches; a toast says so, with Undo.
 * @param {any} a The state of the screen.
 * @returns {Promise<void>} Resolves when saved and, if due, on the next image.
 */
async function confirmBatch(a) {
  const item = a.items[a.at];
  const places = confirmPlaces(a.labels, a.selected);
  if (item && places.length) await answered(a, item, confirmLabels(a.labels, places), tn('review.done_confirmed', places.length));
}

/**
 * Saves the labels an answer gave the image now, says what was done with Undo, and goes on to the next image that waits
 * once nothing waits in this one (#4073).
 * @param {any} a The state of the screen.
 * @param {any} item The image.
 * @param {any[]} labels Its labels after the answer.
 * @param {string} text What was done.
 * @returns {Promise<void>} Resolves when saved and, if due, on the next image.
 */
async function answered(a, item, labels, text) {
  a.labels = labels;
  a.selected = null;
  setChanging(a, false);
  draw(a);
  const ok = a.session.save(item.id, labels);
  sayAnswered(a, text);
  track(a, item, labels);
  if (item.pending === 0) await advance(a);
  else drawQueue(a);
  const now = document.activeElement;
  if (!now || now === document.body || !now.isConnected) a.canvas.element.focus({ preventScroll: true });   // a decision never leaves the focus on the page: the keys of the canvas go on
  await ok;
}

/**
 * Whether the suggestion on view is a Don't know of a classification image, which offers no class to accept or reject.
 * @param {any} a The state of the screen.
 * @returns {boolean} True when the strip offers only Choose a class.
 */
function dontKnow(a) {
  if (a.project.task !== 'classification') return false;
  const top = topSuggestion(a.labels, a.hideLow ? a.threshold : null);
  return Boolean(top) && levelOf(top?.score) === 'dont_know';
}

/**
 * What an answer did, as Continuous Learning says it (#4073): "Accepted: tulip.", "Corrected to rose.", "Suggestion
 * rejected.", or the count when the answer took several suggestions of the image.
 * @param {'accept'|'reject'} kind The answer.
 * @param {string|null} label The class given (a correction), or null.
 * @param {string[]} names The classes of the suggestions answered.
 * @returns {string} The sentence.
 */
export function answerText(kind, label, names) {
  if (label) return t('review.done_corrected', { name: label });
  if (kind === 'reject') return tn('review.done_rejected', names.length);
  return names.length === 1 ? t('review.done_accepted', { name: names[0] }) : tn('review.done_accepted_n', names.length);
}

/** How long the toast of an answer keeps its Undo, in ms, as in Continuous Learning. */
const UNDO_TOAST_MS = 6000;

/**
 * Says what an answer did, with Undo (also U or Ctrl+Z): the image comes back with its suggestion. A newer answer
 * replaces the toast of the one before.
 * @param {any} a The state of the screen.
 * @param {string} text What was done.
 */
function sayAnswered(a, text) {
  closeToastsWith('[data-act="undo-answer"]');
  const button = el('button', { type: 'button', class: 'btn small', 'data-act': 'undo-answer', onclick: () => { closeToast(button); travel(a, 'undo', go); } }, t('annotator.undo'));
  toast(el('span', { class: 'toast-undo' }, text, ' ', button), 'success', UNDO_TOAST_MS);
}

/**
 * Shows or hides the end of the queue; at the end the header no longer names the last image (#3212).
 * @param {any} a The state of the screen.
 * @param {boolean} on True at the end of the queue.
 */
function showEnd(a, on) {
  a.end.hidden = !on;
  if (on) fill(a.meta);
  else if (a.items[a.at]) showImageName(a.meta, a.items[a.at]);
}

/**
 * Goes to the next image that waits, or says the queue is done.
 * @param {any} a The state of the screen.
 * @returns {Promise<void>} Resolves when the next image is shown.
 */
async function advance(a) {
  const at = nextPending(a.items, a.at);
  if (at >= 0) await go(a, at);
  else { drawQueue(a); showEnd(a, true); }
}

/**
 * The class picked while "Change class" is on: the predictions in question are accepted with that class.
 * @param {any} a The state of the screen.
 * @param {string} name The class.
 */
function changeTo(a, name) {
  a.drawClass = name;   // the class of the next shape drawn (#3566)
  const item = a.items[a.at];
  if (a.scope.batch && a.project.task === 'classification' && item && batchIndexes(a.labels).length) { answered(a, item, reclassed(a.labels, name), t('review.done_corrected', { name })); return; }   // another class: corrected (#4174)
  if (a.selected !== null && a.labels[a.selected] && !pendingIndexes(a.labels).includes(a.selected)) { a.shapes.setClass(name); setChanging(a, false); return; }   // a shape of the person changes class in place
  if (shownPending(a.labels, a.selected, a.hideLow ? a.threshold : null).length) decide(a, 'accept', { label: name });   // a class picked in the Classes tab is a change of class, with C or without
}

/**
 * The sentence of the question of a batch: how many suggestions of what confidence, in how many images (the two questions
 * name them in the same order, #3174); accepting adds whether the batch teaches the model (#4072) and that nothing is sent
 * to CVAT, only in a project linked to it (#3194).
 * @param {any} a The state of the screen.
 * @param {boolean} accept Whether the batch accepts (else it rejects).
 * @param {{labels: number, images: number}} plan What the server counted without writing.
 * @returns {string} The text of the question.
 */
function batchText(a, accept, plan) {
  const text = tn(accept ? 'review.confirm_text' : 'review.reject_text', plan.labels, { score: cutoffText(a.threshold), images: tn('review.n_images', plan.images) });
  if (!accept) return text;
  return `${text} ${batchNote(Boolean(a.project.batch_teaches), Boolean(a.cvatLinked))}`;
}

/**
 * Asks, then accepts every prediction at or above the threshold of the queue (the model and class chosen) in one step,
 * or rejects every one under it (#1807). The question says how many suggestions and how many images it takes, counted
 * by the server without writing anything.
 * @param {object} a The state.
 * @param {'accept'|'reject'} kind What to do.
 */
async function batch(a, kind) {
  a.shapes.flush();
  const accept = kind === 'accept';
  if (onHundredth(a.threshold) && !(accept ? aboveCount : belowCount)(a.scores, choiceOf(a), a.threshold)) return;
  const body = batchBody(a, accept);
  const path = `/projects/${a.project.id}/preannotations/${kind}`;
  a.bar.setBusy(kind);   // counting takes a second or two on a large queue (#3174)
  try {
    const plan = await api('POST', path, { json: { ...body, dry_run: true } });
    showCounts(a);   // free again while the question is open
    if (!plan.labels) { toast(t('review.none_batch'), 'info'); return; }
    const key = accept ? 'review.confirm_text' : 'review.reject_text';
    const warn = accept ? poorModels(a) : '';   // said under the question when the model is poor (#2489)
    const ok = await confirmDialog({ title: t(accept ? 'review.confirm_title' : 'review.reject_title'), text: batchText(a, accept, plan), warning: warn, confirmLabel: t(accept ? 'review.confirm' : 'review.reject_confirm'), danger: !accept, cancelLabel: t('common.cancel') });
    if (!ok) return;
    a.bar.setBusy(kind);
    const done = await api('POST', path, { json: body });
    const notes = skippedNotes(done.skipped);   // a class a person gave is kept on purpose: said apart (#4174)
    if (notes.failed) toastError(new Error(notes.failed));
    if (notes.kept) toast(notes.kept, 'info');
    toast(tn(accept ? 'review.batch_accepted' : 'review.batch_rejected', plan.labels, { images: tn('review.n_images', plan.images) }), 'success');   // what was done, #3144
    await reloadQueue(a, a.scope);
    if (!a.items.length && !accept) { a.sentBack = plan.images; drawQueue(a); }   // nothing waits: say how many went back to Not annotated
  } catch (err) {
    toastError(err);
  } finally {
    showCounts(a);   // the buttons are free again, with the counts of the queue as it is now
  }
}

/**
 * Reads the queue again (after a step done on the server), with a new saving so the revisions are read afresh.
 * @param {any} a The state of the screen.
 * @param {any} scope The scope of the queue (task, job, round or images).
 * @returns {Promise<void>} Resolves when the first image is shown.
 */
async function reloadQueue(a, scope) {
  const review = await loadReview(a.project.id, scope);
  if (!scope.batch && a.filter === BATCH_FILTER) a.filter = 'todo';
  a.batchTotal = review.batch ?? a.batchTotal;
  if (!scope.batch) a.reviewTotal = review.total;
  a.bar.setBatch(scope.batch ? 0 : null);
  a.decide.setConfirm(Boolean(scope.batch));
  a.order.show(!scope.batch);   // the labels accepted in a batch have no scores to order by
  a.sentBack = 0;
  a.session = makeSession(a);
  a.float.setUndo(false, false);
  a.scope = scope;
  a.items = review.items;
  a.total = review.total;
  a.scores = scoreTable(review.scores);
  a.origins = { ...a.origins, ...review.origins };
  a.models = review.models;
  a.model = a.bar.setModels(review.models, a.origins);   // another task may have other models: a model gone from the queue is no longer chosen
  a.bar.setWarning(poorModels(a));
  a.failed.clear();
  a.top.setScope(scope);
  refreshUnsent(a);
  refreshFacets(a);
  if (!a.items.length) { showNothing(a); return; }
  loadRest(a);
  await go(a, 0);
}

/**
 * Shows a queue with no image to review: the header, the chips and the strip stay, so another chip or scope is one
 * click away (#4074), and the image area says what is left to do; the name of the last image goes too (#3144).
 * @param {any} a The state of the screen.
 */
function showNothing(a) {
  a.loads += 1;
  a.bar.setLoaded(0, 0);
  a.labels = [];
  a.canvas.clear();
  fill(a.meta);
  draw(a);
  drawQueue(a);
  a.end.hidden = false;
}

/**
 * Reads the queue of another task or job and shows it in place.
 * @param {any} a The state of the screen.
 * @param {any} scope The scope of the queue.
 * @returns {Promise<void>} Resolves when shown (or the failure was told).
 */
async function switchScope(a, scope) {
  scope = { ...scope, batch: Boolean(a.scope.batch), order: a.scope.order };   // the queue on view stays the one of the chip pressed
  try {
    const review = await loadReview(a.project.id, scope);
    if (!review.items.length) {
      a.top.setScope(a.scope);
      toastError(new Error(t('review.empty')));
      return;
    }
    history.replaceState(null, '', withScope(location.href, scope));
    await reloadQueue(a, scope);
  } catch (err) {
    a.top.setScope(a.scope);
    toastError(err);
  }
}

/**
 * Keeps what the server saved: the image's predictions and the progress follow it.
 * @param {any} a The state of the screen.
 * @param {string} id The image.
 * @param {{labels: any[]}} data What the server saved.
 */
function onSaved(a, id, data) {
  const item = a.items.find((i) => i.id === id);
  if (item) track(a, item, data.labels);
  a.failed.delete(id);
  refreshUnsent(a);
  refreshFacets(a);
  if (a.items[a.at]?.id === id) { a.labels = data.labels; draw(a); showEnd(a, a.items[a.at].pending === 0 && nextPending(a.items, a.at) < 0); }   // an undo at the end of the queue brings a suggestion back
  a.float.setUndo(a.session.canUndo(), a.session.canRedo());
  drawQueue(a);
}

/**
 * Shows the save state; a conflict shows the notice, a failure marks the image in the queue.
 * @param {any} a The state of the screen.
 * @param {string} state The state of the saving.
 * @param {string|null} id The image the state is about.
 */
function onState(a, state, id) {
  a.top.setSave(state);
  a.notice.hidden = state !== 'conflict';
  a.conflictId = state === 'conflict' ? id : null;
  if (state === 'failed' && id) { a.failed.add(id); drawQueue(a); }
}

/**
 * Reads again the image of a conflict and shows its labels as they are now.
 * @param {any} a The state of the screen.
 * @returns {Promise<void>} Resolves when read.
 */
async function reload(a) {
  const id = a.conflictId;
  if (!id) return;
  try {
    const data = await a.session.read(id, true);
    const at = a.items.findIndex((i) => i.id === id);
    if (at >= 0) onSaved(a, id, data);
    if (at >= 0 && at !== a.at) go(a, at);
  } catch (err) {
    toastError(err);
  }
}

/**
 * The shortcuts of the review.
 * @param {object} a The state of the screen.
 * @returns {ReturnType<typeof createHotkeys>} The shortcuts, active.
 */
function reviewKeys(a) {
  const keys = createHotkeys();
  a.view = createViewKeys({ canvas: a.canvas, task: a.project.task, shapes: a.shapes, tool: () => a.tool ?? 'select', pickTool: (id) => pickTool(a, id), announce: (text) => { a.announce.textContent = text; }, enabled: () => keys.isEnabled(), onFill: (value) => a.float.setFill(value) });
  keys.register('annotator', [
    { id: 'review.accept', codes: ['Enter', 'KeyA'], label: 'Enter / A', description: () => t('review.accept_key'), handler: () => decide(a, 'accept') },
    { id: 'review.reject', codes: ['KeyX'], label: 'X', description: () => t('review.reject_key'), handler: () => decide(a, 'reject') },
    { id: 'review.undo', codes: ['KeyU'], label: 'U', description: () => t('review.undo_key'), handler: () => { closeToastsWith('[data-act="undo-answer"]'); travel(a, 'undo', go); } },
    ...digitBindings((n) => a.picker.pickByNumber(n), () => t('review.key_class'), false, () => a.picker.keyedCount()),   // a digit answers with that class, as in Continuous Learning
    ...(a.project.task === 'classification' ? [] : [{ id: 'annotator.delete', codes: ['Delete', 'Backspace'], label: DELETE_LIST, description: () => t('review.delete_key'), handler: () => removeOwn(a) }]),   // Delete takes away a shape of the person, never a suggestion (#4073)
    ...(a.sam ? [{ id: 'review.refine_off', codes: ['Escape'], label: 'Esc', when: () => a.sam.state.on, description: () => t('review.refine_off'), handler: () => toggleSam(a, false) }] : []),
    ...stepBindings((where) => goBy(a, where)).map((b) => (b.id === 'annotator.prev' ? { ...b, codes: ['ArrowLeft'], label: '←' } : b)),   // A accepts here
    ...endBindings((where) => goBy(a, where)),
    ...historyBindings((way) => travel(a, way, go)),
    ...viewBindings({ fit: () => a.canvas.fit(), full: () => a.toggleFull() }),
    ...a.view.bindings,
    ...zoomBindings((d) => a.canvas.zoomBy(d)),
    { id: 'annotator.help', codes: [], byKey: true, label: '?', description: () => t('annotator.help'), handler: () => openHelp(a) },
    ...(a.tools ? toolBindings((id) => pickTool(a, id), toolsFor(a.project.task)) : []),   // S picks Segment by click, as on the labeling screen
  ]);
  keys.activate('annotator');
  a.follow = followSelection(keys, a.shapes, { remove: false });
  a.follow(a.shapes.selected());
  return keys;
}

/**
 * Starts the review page: reads the project and the queue, then builds the screen.
 * @returns {Promise<object|null>} The state of the screen (its `keys` stop with `destroy()`), or null when a message
 *   took its place.
 */
export async function initReview() {
  const root = document.getElementById('annotator-root');
  if (!root) return null;
  const projectId = Number(root.dataset.projectId);
  const back = new URLSearchParams(location.search).get('from') ? backPath(projectId, location.search) : `/projects/${projectId}#annotations`;   // where it was opened from (#1809)
  const scope = { ...queueScope(location.search), batch: new URLSearchParams(location.search).get('filter') === BATCH_FILTER, order: 'default' };   // a link can open the labels accepted in a batch (#4174)
  try {
    const project = await api('GET', `/projects/${projectId}`);
    showShell(project, back);   // the breadcrumb and the steps also frame a message (regression, a failed read)
    if (!TYPES.includes(project.task)) {
      const values = project.task === 'regression';   // suggested values are reviewed on the Images screen (#1811), filtered to the pre-annotated images
      message(root, t(values ? 'review.only_regression' : 'review.only_types'), values ? `/projects/${projectId}?annotated=pre#images` : back, values ? t('annotator.open_images') : undefined);   // the button says where it goes
      return null;
    }
    scope.order = readReviewOrder(projectId, project.task);   // the order kept for the project and type (#4075)
    const review = await loadReview(projectId, scope);
    const a = build(root, project, review, scope, back);
    a.keys = reviewKeys(a);
    return a;
  } catch (err) {
    message(root, /** @type {Error} */ (err).message || t('common.load_failed'), back);
    return null;
  }
}
