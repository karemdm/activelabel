// @ts-check
/* The parts of the full-screen annotator screen (#1419): the top bar (back, project, queue, progress, save state,
 * help), the queue list, the toolbar under the canvas (the queue button, the place, zoom, full screen, undo), the
 * side panel (the tabs Classes, Shapes and Info, #1661), the conflict notice and the bottom bar of a phone. Each part is built once and updated with its own `set...`
 * functions; the page (pages/annotator.js) wires them. */
import { menuButton, openModal } from '../../shell/dialogs.js';
import { el, fill, icon } from '../../shell/dom.js';
import { setUnavailable, whenOn } from '../../shell/unavailable.js';
import { fullName } from '../../shell/explained.js';
import { createPanelTabs } from './panel_tabs.js';
import { createPositionField } from './position_field.js';
import { nf1, num, t, tn } from '../../shell/i18n.js';
import { oneKeySwitch } from '../../shell/hotkeys_switch.js';
import { progressBar } from '../../shell/widgets.js';
import { FILTERS, isLabelled } from './annotator_queue.js';
import { MAX_PIXEL } from './canvas_view.js';
import { scopeControl } from './annotator_scope.js';

/**
 * A button with an icon or a text, and its name as aria-label and title.
 * @param {string} cls Its class.
 * @param {string} label Its name.
 * @param {() => void} onclick What it does.
 * @param {string|Node} content The icon or the text.
 * @returns {HTMLButtonElement} The button.
 */
const tool = (cls, label, onclick, content) => el('button', { type: 'button', class: cls, 'aria-label': label, title: label, onclick }, content);

/**
 * The text of a save state.
 * @param {import('./annotator_session.js').SaveState} state The state.
 * @returns {string} "Saved", "Saving…", "Not saved"… ('' before the first save).
 */
export function saveText(state) {
  return state === 'idle' ? '' : t(`annotator.save_${state}`);
}

/**
 * The "⋯" control of the top bar: nothing without items, the one action itself when there is only one (a menu of one
 * item is a click more for the same thing), a menu otherwise.
 * @param {(() => {label: string, reason?: string, disabled?: boolean, onclick: () => void}[])|undefined} menu The items, read when it opens.
 * @returns {HTMLElement|null} The control, or null when there is nothing to offer.
 */
function moreControl(menu) {
  const items = menu?.() ?? [];
  if (items.length === 0) return null;
  if (items.length > 1) return menuButton('more', t('annotator.more'), menu, 'annot-more');
  return el('button', { type: 'button', class: 'btn small annot-more', onclick: (/** @type {Event} */ e) => {
    if (/** @type {HTMLElement} */ (e.currentTarget).getAttribute('aria-disabled') !== 'true') menu?.()[0]?.onclick();
  } });
}

/**
 * Shows the one action of the "⋯" control as it is now: its label, whether it is on and why not (#3422). Off, it stays
 * focusable with `aria-disabled` and says why in its hint and its name, as in Continuous Learning (#3697: a disabled
 * button shows no hint). A menu reads its items when it opens and needs nothing.
 * @param {HTMLElement|null} more The control.
 * @param {(() => {label: string, reason?: string, disabled?: boolean, onclick: () => void}[])|undefined} menu The items.
 */
function drawMore(more, menu) {
  const only = menu?.()[0];
  if (more?.tagName !== 'BUTTON' || !only) return;   // a menu is a wrapper that reads its items when it opens
  more.textContent = only.label;
  more.setAttribute('aria-disabled', String(Boolean(only.disabled)));
  more.title = only.reason || '';
  if (only.disabled && only.reason) more.setAttribute('aria-label', `${only.label}. ${only.reason}`);
  else more.removeAttribute('aria-label');
}

/**
 * The top bar.
 * @param {{compare: string, project: string, projectId: number,
 *   scope: {task: number|null, job: number|null, round?: number|null}, scopeName: (scope: {task: number|null, job: number|null, round?: number|null}) => string,
 *   onScope: (scope: {task: number|null, job: number|null, round?: number|null}) => void, onHelp: () => void,
 *   onRetry: () => void, progress?: string, done?: string, mode?: 'label'|'review', pending?: number,
 *   modeHref?: (review: boolean) => string, menu?: () => {label: string, reason?: string, disabled?: boolean, onclick: () => void}[]}} o Where "Compare with CVAT" goes, the project name and id (the task
 *   and job pickers of the queue read its tasks a page at a time, #1701), the queue now, its name and what the selector and the buttons do (`progress` and `done`: the keys of the texts
 *   of the progress bar and of the count, the labeling ones by default; `mode`, `pending` and `modeHref`: the screen
 *   now, the images waiting for review and the address of each mode, for the control "Label | Review (N)"; `menu`: the
 *   items of the "⋯" menu, read when it opens (no menu when none is given or it gives none)).
 * @returns {{element: HTMLElement, setProgress: (at: number, total: number, done: number) => void,
 *   setSave: (state: import('./annotator_session.js').SaveState) => void,
 *   setUnsent: (count: number|null) => void, setScope: (scope: {task: number|null, job: number|null, round?: number|null}) => void,
 *   setPending: (count: number) => void, refreshMore: () => void}} The bar and its updates (`setUnsent`: images changed here and not sent
 *   to CVAT; null when the project is not linked; `refreshMore`: shows the one action of "⋯" as it is now). The place of the image is said once, in the toolbar (#2081).
 */
export function topBar(o) {
  const scope = scopeControl({ projectId: o.projectId, scope: o.scope, scopeName: o.scopeName, onScope: o.onScope });
  const bar = el('span', { class: 'annot-bar' });
  const done = el('span', { class: 'annot-done muted' });
  /* the visible state is not a live region: "Saving…" and "Saved" on every image tire a long session; only a failure is said (#2061) */
  const save = el('span', { class: 'annot-save' });
  const saveAlert = el('span', { class: 'sr-only', role: 'alert' });
  const unsent = el('a', { class: 'annot-unsent', href: o.compare, hidden: true, title: t('annotator.unsent_compare') });
  const retry = el('button', { type: 'button', class: 'btn small annot-retry', hidden: true, onclick: o.onRetry }, t('annotator.retry'));
  const mode = el('nav', { class: 'annot-mode', 'aria-label': t('annotator.mode') });
  const drawMode = (/** @type {number} */ pending) => {
    const review = o.mode === 'review';
    const part = (/** @type {boolean} */ isReview, /** @type {string} */ text) => {
      const on = isReview === review;
      const off = isReview && !on && !pending; // nothing to review: not a link
      return on || off
        ? el('span', { class: `annot-mode-opt${on ? ' is-on' : ''}`, 'aria-current': on ? 'page' : null, 'aria-disabled': off ? 'true' : null }, text)
        : el('a', { class: 'annot-mode-opt', href: o.modeHref?.(isReview) ?? '#' }, text);
    };
    fill(mode, part(false, t('annotator.mode_label')), part(true, t('annotator.mode_review', { n: num(pending) })));
  };
  drawMode(o.pending ?? 0);
  const more = moreControl(o.menu);
  drawMore(more, o.menu);
  const element = el('header', { class: 'annot-top' },
    el('h1', { class: 'annot-title' }, t('step.annotations')),   // as Continuous Learning: the step is the title, the project is in the breadcrumb and the sidebar
    el('span', { class: 'annot-crumb' }, scope.node),
    o.modeHref ? mode : null,   // without addresses the chips of the queue are the one switch: left out, not hidden with a stale count (#3696)
    el('div', { class: 'annot-progress' }, bar, done),
    el('div', { class: 'annot-top-end' }, save, saveAlert, unsent, retry, tool('icon-btn small annot-help-btn', t('annotator.help'), o.onHelp, '?'), more));
  let pendingNow = o.pending ?? 0;
  return {
    element,
    setScope: (/** @type {{task: number|null, job: number|null, round?: number|null}} */ now) => { scope.setScope(now); drawMode(pendingNow); },
    setPending(count) { pendingNow = count; drawMode(count); },
    refreshMore: () => drawMore(more, o.menu),
    setProgress(at, total, count) {
      drawMode(pendingNow); // the address carries the image now
      fill(bar, progressBar(count, total, t(o.progress ?? 'annotator.progress')));
      done.textContent = tn(o.done ?? 'annotator.done', count, { total: num(total) });   // the share needs its whole
    },
    setSave(state) {
      save.textContent = saveText(state);
      save.className = `annot-save is-${state}`;
      saveAlert.textContent = state === 'failed' || state === 'conflict' ? saveText(state) : '';
      retry.hidden = state !== 'failed';
    },
    setUnsent(count) {
      unsent.hidden = !count;
      unsent.textContent = count ? tn('annotator.unsent', count) : '';
    },
  };
}

/**
 * The queue with its filter, under a title that names the list and over the legend of its dots (#3420): a grid of two
 * columns of thumbnails, as in Continuous Learning (#3469), each with its place and its dot; the file name is in its
 * tooltip and its accessible name.
 * @param {{thumb: (id: string) => string, onPick: (at: number) => void, onFilter?: (filter: string) => void,
 *   filters?: string[], filterText?: (filter: string) => string, dotOf?: (item: any) => [string, string],
 *   legend?: [string, string][]}} o The thumbnail address of an image, and what
 *   a tile and the filter do (`filters` and `filterText`: the filters of the menu and their texts,
 *   `dotOf`: the class of an image's dot and the key of its text; the labeling ones by default; `legend`: the dots
 *   the legend explains, as `[class, key of the text]`, the labeling ones by default).
 * @returns {{element: HTMLElement, render: (items: import('./annotator_queue.js').QueueItem[], rows: number[], at: number,
 *   failed: Set<string>) => void, setTitle: (text: string) => void}} The queue, its redraw (`rows`: the places the
 *   filter keeps) and the title of the list (the chip pressed).
 */
export function queueList(o) {
  const onFilter = o.onFilter;   // the screens filter with the status chips (annotator_chips.js); the menu stays for a list without them
  const select = onFilter ? el('select', { class: 'annot-filter', 'aria-label': t('annotator.filter'), onchange: () => { onFilter(select.value); select.blur(); } },
    ...(o.filters ?? FILTERS).map((f) => el('option', { value: f }, (o.filterText ?? ((x) => t(`annotator.filter_${x}`)))(f)))) : null;
  const list = el('ol', { class: 'annot-rows' });
  const none = el('p', { class: 'annot-queue-none', hidden: true }, t('annotator.queue_none'));
  const title = el('h2', { class: 'annot-queue-title', id: 'annot-queue-title' }, t('annotator.queue'));
  const legend = el('p', { class: 'annot-queue-legend', 'aria-label': t('annotator.queue_legend') },
    ...(o.legend ?? LABEL_LEGEND).map(([dot, key]) => el('span', { class: 'annot-legend-item' }, el('span', { class: `annot-dot ${dot}`, 'aria-hidden': 'true' }), t(key))));
  const element = el('aside', { class: 'annot-queue', id: 'annot-queue', 'aria-labelledby': 'annot-queue-title' }, title, select, none, list, legend);
  /** @type {QueueView} */
  const view = { o, list, items: [], rows: [], at: -1, failed: new Set(), linePx: LINE_PX };
  list.addEventListener('scroll', () => drawWindow(view), { passive: true });
  // a queue opened (or resized) after the image changed shows the image now and fills its new height
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => { showCurrent(view); drawWindow(view); }).observe(list);
  return {
    element,
    render(items, rows, at, failed) {
      Object.assign(view, { items, rows, at, failed });
      none.hidden = rows.length > 0 || items.length === 0;   // a filter that keeps no image says so
      showCurrent(view);
      drawWindow(view);
    },
    setTitle(text) { title.textContent = text; },
  };
}

/** The dots of the labeling queue, for its legend. @type {[string, string][]} */
const LABEL_LEGEND = [['is-done', 'annotator.row_done'], ['', 'annotator.row_todo']];

/**
 * What the queue draws from: only the lines of tiles in sight are in the page, so a queue of 20,000 images keeps a
 * few dozen tiles and a step to the next image does not rebuild them all.
 * @typedef {{o: {thumb: (id: string) => string, onPick: (at: number) => void, dotOf?: (item: any) => [string, string]},
 *   list: HTMLElement, items: any[], rows: number[], at: number, failed: Set<string>, linePx: number}} QueueView
 */

/** Tiles per line of the queue (#3469: two columns of thumbnails, as in Continuous Learning). */
const COLUMNS = 2;
/** Height of a line of tiles until one is measured (a square tile of the 200 px queue and the gap under it). */
const LINE_PX = 90;
/** Lines drawn above and below the ones in sight, so a quick scroll does not show an empty grid. */
const OVERSCAN = 6;
/** Lines drawn when the grid has no height yet (hidden, or before the first layout). */
const MIN_LINES = 20;

/**
 * Scrolls the grid so the image now is in sight, when it is not.
 * @param {QueueView} view The queue.
 */
function showCurrent(view) {
  const place = view.rows.indexOf(view.at);
  if (place < 0) return;
  const top = Math.floor(place / COLUMNS) * view.linePx;
  const height = view.list.clientHeight;
  if (top < view.list.scrollTop) view.list.scrollTop = top;
  else if (height && top + view.linePx > view.list.scrollTop + height) view.list.scrollTop = top + view.linePx - height;
}

/**
 * Draws the lines of tiles in sight between two spacers that keep the height of the whole queue.
 * @param {QueueView} view The queue.
 */
function drawWindow(view) {
  const { list, rows, linePx } = view;
  const lines = Math.ceil(rows.length / COLUMNS);
  const shown = Math.max(MIN_LINES, Math.ceil(list.clientHeight / linePx) + 2 * OVERSCAN);
  // a filter that leaves fewer lines than the old scroll reached starts from the end of the new list
  const first = Math.max(0, Math.min(Math.floor(list.scrollTop / linePx) - OVERSCAN, lines - shown));
  const last = Math.min(lines, first + shown);
  fill(list, gap(first, linePx), ...rows.slice(first * COLUMNS, last * COLUMNS).map((i, k) => queueTile(view, i, first * COLUMNS + k)), gap(lines - last, linePx));
  const drawn = list.querySelector('.annot-tile')?.closest('li')?.offsetHeight;   // a tile and the space under it (no row gap: the spacers stay exact)
  if (drawn && drawn !== view.linePx) {   // the real height, once laid out
    view.linePx = drawn;
    showCurrent(view);
    drawWindow(view);
  }
}

/**
 * The empty space that stands for lines not drawn, so the scroll bar keeps the size of the whole queue.
 * @param {number} count The lines it stands for.
 * @param {number} linePx The height of a line.
 * @returns {HTMLElement} The spacer, across both columns.
 */
function gap(count, linePx) {
  return el('li', { class: 'annot-rows-gap', 'aria-hidden': 'true', style: `height:${count * linePx}px` });
}

/**
 * One tile of the queue: the thumbnail, its place and its dot; the file name is its tooltip; a click opens its image.
 * @param {QueueView} view The queue.
 * @param {number} i The place of the image in the queue.
 * @param {number} place The place of the tile in the list (for the screen reader's "n of N").
 * @returns {HTMLElement} The tile.
 */
function queueTile(view, i, place) {
  const { o, items, at, failed } = view;
  const item = items[i];
  const [dot, text] = failed.has(item.id) ? ['is-failed', 'annotator.row_failed'] : (o.dotOf ?? labelDot)(item);
  return el('li', { 'aria-posinset': String(place + 1), 'aria-setsize': String(view.rows.length) }, fullName(el('button', {
    type: 'button', class: `annot-tile${i === at ? ' is-current' : ''}`, 'aria-current': i === at ? 'true' : null,
    'aria-label': `${num(i + 1)}. ${item.name}, ${t(text)}`, onclick: () => o.onPick(i),
  },
  el('img', { src: o.thumb(item.id), alt: '', loading: 'lazy', decoding: 'async', draggable: 'false' }),
  el('span', { class: 'annot-tile-n', 'aria-hidden': 'true' }, num(i + 1)),
  el('span', { class: `annot-dot ${dot}`, 'aria-hidden': 'true' })), item.name));
}

/**
 * The dot of an image in the labeling queue: done once it is annotated, half while its shapes are in progress (#3563).
 * @param {import('./annotator_queue.js').QueueItem} item The image.
 * @returns {[string, string]} The class of the dot and the key of its text.
 */
const labelDot = (item) => (isLabelled(item) ? ['is-done', 'annotator.row_done'] : item.in_progress ? ['is-progress', 'annotator.row_progress'] : ['', 'annotator.row_todo']);

/**
 * How much of the image's own pixels a zoom shows (#3697): the highest zoom gives one pixel of the image MAX_PIXEL
 * pixels of the screen (#3562), so the share follows from the zoom and the highest zoom.
 * @param {number} zoom The zoom, in times the fitted size.
 * @param {number} max The highest zoom of the image (Infinity while its size is not known).
 * @returns {number|null} The share in percent, rounded, or null when the size is not known or the image is so small
 *   that the highest zoom is "fit".
 */
export const realPixels = (zoom, max) => (Number.isFinite(max) && max > 1 ? Math.round((100 * zoom * MAX_PIXEL) / max) : null);

/**
 * The toolbar under the canvas: the queue button; first, previous, position, next, last; zoom out, zoom, zoom in,
 * fit and full screen; undo and redo; with shapes, copy and delete the selected shape (as in Continuous Learning).
 * It stays in full screen, so the queue and the way out are always at hand.
 * @param {{go: (where: 'first'|'prev'|'next'|'last') => void, zoom: (direction: number) => void, fit: () => void,
 *   undo: () => void, redo: () => void, onQueue?: () => void, goTo?: (at: number) => void, rail?: HTMLElement|null,
 *   edit?: {duplicate: () => void, remove: () => void, whole?: 'pose'|'polygon', merge?: () => void}, clear?: () => void}} o What the buttons do (`onQueue`: show or hide the queue, no
 *   queue button without it; `goTo`: the image of a position typed in the bar; `rail`: the tool column, where the
 *   queue button goes on top as in Continuous Learning, leaving the row its room; `edit`: copy and delete the
 *   selected shape, no such buttons without it; `whole`: what delete takes whole (`pose` or `polygon`), not one point or vertex; `merge`: merge
 *   the polygons selected, #3337; `clear`: in classification, the trash that takes the class off the image, #3418).
 * @returns {{element: HTMLElement, full: HTMLElement, setPosition: (at: number, total: number) => void, setZoom: (zoom: number, max?: number) => void,
 *   setUndo: (canUndo: boolean, canRedo: boolean) => void, setQueueOpen: (open: boolean) => void,
 *   setSelection: (on: boolean) => void, setMerge: (on: boolean) => void}} The bar, its full screen button (wired by
 *   fullscreen.js) and its updates (`setSelection`: whether a shape is selected and can change, for copy and delete, or
 *   in classification whether the image has a class to remove;
 *   `setMerge`: whether two polygons or more are selected).
 */
export function floatBar(o) {
  const position = createPositionField({ onGo: (at) => o.goTo?.(at) });
  const queue = o.onQueue ? el('button', { type: 'button', class: o.rail ? 'rail-btn annot-queue-btn' : 'icon-btn small annot-queue-btn', 'aria-pressed': 'true', 'aria-controls': 'annot-queue', 'aria-label': t('annotator.queue_toggle'), title: t('annotator.queue_toggle'), onclick: o.onQueue }, icon('queue', o.rail ? 20 : 16)) : null;
  if (queue && o.rail) o.rail.prepend(queue, el('span', { class: 'shape-tools-sep', 'aria-hidden': 'true' }));
  const inBar = o.rail ? null : queue;
  const edit = o.clear ? clearButton(o.clear) : editButtons(o.edit);
  const full = el('button', { type: 'button', class: 'icon-btn small annot-full' });
  const zoom = el('span', { class: 'annot-float-zoom', title: t('annotator.zoom_level') });
  const zoomOut = tool('icon-btn small annot-zoom-out', t('annotator.zoom_out'), () => o.zoom(-1), '−');
  const zoomIn = tool('icon-btn small annot-zoom-in', t('annotator.zoom_in'), () => o.zoom(1), '+');
  const fit = el('button', { type: 'button', class: 'icon-btn small annot-fit', 'aria-label': t('annotator.fit_named'), title: t('annotator.fit_named'), onclick: o.fit }, icon('fit', 16));   // an icon, as in Continuous Learning: the row keeps room for the main action
  const setZoom = (/** @type {number} */ value, max = Infinity) => {
    zoom.textContent = `${nf1.format(value)}×`;   // times the fitted size, as in Continuous Learning ("100%" read as the image's own pixels)
    const share = realPixels(value, max);
    zoom.title = share === null ? t('annotator.zoom_level') : t('annotator.zoom_level_px', { pct: num(share) });   // the image's own pixels on hover (#3697)
    zoomOut.disabled = value <= 1;
    fit.disabled = value <= 1;
    zoomIn.disabled = value >= max - 1e-9;   // the highest zoom of this image (#3562)
  };
  setZoom(1);
  const undo = tool('icon-btn small annot-undo', t('annotator.undo'), o.undo, icon('undo'));
  const redo = tool('icon-btn small annot-redo', t('annotator.redo'), o.redo, icon('redo'));
  undo.title = t('annotator.undo_named');   // the shortcut shows on hover, like fit (0) and full screen (F)
  redo.title = t('annotator.redo_named');
  undo.setAttribute('aria-keyshortcuts', 'Control+Z');
  redo.setAttribute('aria-keyshortcuts', 'Control+Shift+Z Control+Y');
  undo.disabled = true;   // nothing to undo or redo before the first change
  redo.disabled = true;
  const element = el('div', { class: 'annot-float', role: 'toolbar', 'aria-label': t('annotator.toolbar') },
    inBar,
    inBar ? el('span', { class: 'annot-float-sep', 'aria-hidden': 'true' }) : null,
    tool('icon-btn small annot-first', t('annotator.first'), () => o.go('first'), '|‹'),
    tool('icon-btn small', t('annotator.prev'), () => o.go('prev'), '‹'),
    position.element,
    tool('icon-btn small', t('annotator.next'), () => o.go('next'), '›'),
    tool('icon-btn small annot-last', t('annotator.last'), () => o.go('last'), '›|'),
    el('span', { class: 'annot-float-sep', 'aria-hidden': 'true' }),
    zoomOut,
    zoom,
    zoomIn,
    fit,
    full,
    el('span', { class: 'annot-float-sep', 'aria-hidden': 'true' }),
    undo,
    redo,
    ...edit.parts);
  return {
    element,
    full,
    setQueueOpen(open) { queue?.setAttribute('aria-pressed', String(open)); },
    setPosition(at, total) { position.set(at, total); },
    setZoom,
    setUndo(canUndo, canRedo) { undo.disabled = !canUndo; redo.disabled = !canRedo; },
    setSelection: edit.set,
    setMerge: edit.setMerge,
  };
}

/**
 * The trash of a classification image (#3418), after undo and redo as in Continuous Learning: it takes the class off
 * the image (Delete does the same); off while the image has no class.
 * @param {() => void} clear What it does.
 * @returns {{parts: HTMLElement[], set: (on: boolean) => void, setMerge: (on: boolean) => void}} The separator and
 *   the button, and its switch (`setMerge` does nothing: there is no merge).
 */
function clearButton(clear) {
  const remove = tool('icon-btn small annot-clear', t('annotator.clear_class'), clear, icon('trash'));
  remove.title = t('annotator.clear_class_named');
  remove.setAttribute('aria-keyshortcuts', 'Delete');
  const set = (/** @type {boolean} */ on) => { remove.disabled = !on; };
  set(false);
  return { parts: [el('span', { class: 'annot-float-sep', 'aria-hidden': 'true' }), remove], set, setMerge: () => {} };
}

/**
 * Copy and delete of the selected shape, after undo and redo as in Continuous Learning; off until a shape is selected.
 * @param {{duplicate: () => void, remove: () => void, whole?: 'pose'|'polygon', merge?: () => void}|undefined} edit What they
 *   do (`whole`: `pose` or `polygon`, what delete takes whole; `merge`: a third button merges the polygons selected, #3337);
 *   none without it.
 * @returns {{parts: HTMLElement[], set: (on: boolean) => void, setMerge: (on: boolean) => void}} The separator and
 *   the buttons, and their switches.
 */
function editButtons(edit) {
  if (!edit) return { parts: [], set: () => {}, setMerge: () => {} };
  const copy = tool('icon-btn small annot-duplicate', t('shapes.key_duplicate'), edit.duplicate, icon('copy'));
  const remove = tool('icon-btn small annot-delete', t(edit.whole ? `shapes.key_delete_whole_${edit.whole}` : 'shapes.key_delete'), edit.remove, icon('trash'));
  copy.title = t('annotator.duplicate_named');   // the shortcut shows on hover, like undo
  copy.setAttribute('aria-keyshortcuts', 'Control+D');
  if (!edit.whole) { remove.title = t('annotator.delete_named'); remove.setAttribute('aria-keyshortcuts', 'Delete'); }   // in keypoints Delete takes one point
  const set = (/** @type {boolean} */ on) => { copy.disabled = !on; remove.disabled = !on; };
  set(false);
  const merge = edit.merge ? tool('icon-btn small annot-merge', t('shapes.merge'), whenOn(edit.merge), icon('mix')) : null;
  if (merge) { merge.title = t('shapes.merge_named'); merge.setAttribute('aria-keyshortcuts', 'J'); setUnavailable(merge, true, t('shapes.merge_need')); }
  const setMerge = (/** @type {boolean} */ on) => { if (merge) setUnavailable(merge, !on, t('shapes.merge_need')); };
  return { parts: [el('span', { class: 'annot-float-sep', 'aria-hidden': 'true' }), copy, remove, ...(merge ? [merge] : [])], set, setMerge };
}

/**
 * The side panel: the tabs Classes, Shapes (only when a shape list is given) and Info (#1661), the class picker, the
 * facts of the image and, under the tabs as in Continuous Learning, the "go to the next image after annotating"
 * choice (in classification a class picked moves on; with shapes, Mark as complete does).
 * @param {{picker: HTMLElement, advance?: boolean, onAdvance?: (on: boolean) => void,
 *   shapes?: {element: HTMLElement, count: () => number}}} o The picker element, the choice (no choice without
 *   `onAdvance`) and the shape list.
 * @returns {{element: HTMLElement, setInfo: (rows: Array<[string, string]>) => void, refresh: () => void,
 *   showClasses: () => void}} The panel, its Info update, `refresh` (the count of the Shapes tab) and `showClasses`
 *   (opens the Classes tab for the screen, as / does before it puts the focus on the search).
 */
export function sidePanel(o) {
  const box = el('input', { type: 'checkbox', id: 'annot-advance', checked: Boolean(o.advance), onchange: () => { o.onAdvance?.(box.checked); box.blur(); } });
  const info = el('dl', { class: 'annot-info' });
  const classes = el('div', { class: 'annot-tabpanel' }, o.picker);
  const shapes = o.shapes ? el('div', { class: 'annot-tabpanel' }, o.shapes.element) : null;
  const facts = el('div', { class: 'annot-tabpanel' }, info);
  const tabs = createPanelTabs({ tabs: [
    { id: 'classes', text: 'annotator.tab_classes', panel: classes },
    ...(shapes && o.shapes ? [{ id: 'shapes', text: 'annotator.tab_shapes', panel: shapes, count: o.shapes.count }] : []),
    { id: 'info', text: 'annotator.tab_info', panel: facts },
  ] });
  const element = el('aside', { class: 'annot-panel', 'aria-label': t('annotator.panel') }, tabs.element, classes, shapes, facts,
    o.onAdvance ? el('label', { class: 'annot-advance', for: 'annot-advance' }, box, t('annotator.advance')) : null);
  return {
    element,
    setInfo(rows) { fill(info, ...rows.flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, v)])); },
    refresh: () => tabs.refresh(),
    showClasses: () => tabs.select('classes'),
  };
}

/**
 * The notice of a conflict: the image changed somewhere else, nothing was overwritten.
 * @param {() => void} onReload What "Reload the image" does.
 * @returns {HTMLElement} The notice (hidden until a conflict).
 */
export function conflictNotice(onReload) {
  return el('div', { class: 'annot-notice', role: 'alert', hidden: true },
    icon('warning', 16), el('span', { class: 'annot-notice-text' }, t('annotator.conflict')),
    el('button', { type: 'button', class: 'btn small annot-reload', onclick: onReload }, t('annotator.reload')));
}

/**
 * What one side of a conflict holds: its classes by name when they are given, else how many labels.
 * @param {'saved'|'mine'} side The side.
 * @param {number} count How many labels it has.
 * @param {string[]|null} classes Its classes, or null to count the labels.
 * @returns {string} The text.
 */
function sideText(side, count, classes) {
  if (!classes) return tn(`annotator.conflict_${side}`, count);
  return t(`annotator.conflict_${side}_class`, { name: classes.length ? classes.join(', ') : t('annotator.conflict_no_class') });
}

/**
 * The shapes only one side of a conflict has, under its line (#3567).
 * @param {string|undefined} list The shapes, as "1 cat, 2 dog" ('' or undefined: nothing to show).
 * @returns {HTMLElement|null} The line, or null.
 */
const onlyText = (list) => (list ? el('span', { class: 'annot-conflict-only' }, t('annotator.conflict_only', { list })) : null);

/**
 * Asks what stays when a save was refused because the image changed somewhere else (#1668): the labels saved now,
 * the ones of this screen or, with shapes, both versions joined (#3567). Closing it any other way (Esc, its X) keeps the saved ones, as nothing is overwritten.
 * @param {object} o The image and how many labels each side has.
 * @param {string} o.name The name of the image.
 * @param {number} o.saved How many labels were saved by the other change.
 * @param {number} o.mine How many labels this screen has.
 * @param {string[]|null} [o.savedClasses] The classes saved now, to name them instead of counting labels (a
 *   classification image has one class, and two counts of 1 cannot tell what differs).
 * @param {string[]|null} [o.mineClasses] The classes on this screen.
 * @param {{saved: string, mine: string}|null} [o.only] With shapes: what only each side has ("1 cat, 2 dog", '' for
 *   nothing), shown under it, and the choice to keep both versions (#3567).
 * @returns {Promise<'saved'|'mine'|'both'>} The choice.
 */
export function conflictDialog({ name, saved, mine, savedClasses = null, mineClasses = null, only = null }) {
  return new Promise((resolve) => {
    let choice = /** @type {'saved'|'mine'|'both'} */ ('saved');
    const dlg = /** @type {HTMLDialogElement} */ (el('dialog', { class: 'dialog annot-conflict', 'aria-label': t('annotator.conflict_title') }));
    const pick = (/** @type {'saved'|'mine'|'both'} */ value) => { choice = value; dlg.close(); };
    const keep = el('button', { type: 'button', class: 'btn', 'data-act': 'saved', onclick: () => pick('saved') }, t('annotator.conflict_keep_saved'));
    const both = only ? el('button', { type: 'button', class: 'btn', 'data-act': 'both', title: t('annotator.conflict_both_named'), onclick: () => pick('both') }, t('annotator.conflict_both')) : null;
    dlg.append(el('div', { class: 'dialog-body' },
      el('h2', null, t('annotator.conflict_title')),
      el('p', null, t('annotator.conflict_text', { name })),
      el('ul', { class: 'annot-conflict-sides' },
        el('li', null, sideText('saved', saved, savedClasses), onlyText(only?.saved)), el('li', null, sideText('mine', mine, mineClasses), onlyText(only?.mine))),
      el('div', { class: 'form-actions' }, keep, both,
        el('button', { type: 'button', class: 'btn primary', 'data-act': 'mine', onclick: () => pick('mine') }, t('annotator.conflict_use_mine')))));
    dlg.addEventListener('close', () => { dlg.remove(); resolve(choice); });
    document.body.append(dlg);
    openModal(dlg);
    keep.focus();   // Enter never sends over what another place saved
  });
}

/**
 * The stage of the annotator, laid out as in Continuous Learning: a line with the name of the image on top, then the
 * tool rail and the canvas side by side, then the toolbar as a row under the canvas. The toolbar and the decision
 * buttons are never drawn over the image, so fitting the image uses only the room left to the canvas.
 * @param {{head: (HTMLElement|null)[], strip?: HTMLElement|null, rail?: HTMLElement|null, canvas: (HTMLElement|null)[],
 *   hint?: HTMLElement|null, bar: (HTMLElement|null)[]}} o `head` the parts of the top line, `strip` the state of the
 *   image over it (as in Continuous Learning), `rail` the tool column, `canvas` the canvas and what is drawn over it
 *   (notices, the end of the review), `hint` the line of the drawing tool, under the image so it never covers it, as
 *   the hint zone of Continuous Learning (#3334), `bar` the parts of the row under it.
 * @returns {HTMLElement} The stage.
 */
export function stageSection(o) {
  return el('section', { class: 'annot-stage', 'aria-label': t('annotator.canvas') },
    el('div', { class: 'annot-stage-head' }, ...o.head),
    o.strip ?? null,
    el('div', { class: 'annot-work' }, o.rail ?? null, el('div', { class: 'annot-canvas' }, ...o.canvas)),
    o.hint ? el('div', { class: 'annot-hint' }, o.hint) : null,
    el('div', { class: 'annot-toolbar' }, ...o.bar));
}

/**
 * Writes the top line of the stage: the file name of the image and its size in pixels.
 * @param {HTMLElement} node The line.
 * @param {{name: string, width?: number, height?: number}} item The image.
 */
export function showImageName(node, item) {
  fill(node, fullName(el('span', { class: 'annot-name', translate: 'no' }, item.name), item.name),
    item.width ? el('span', { class: 'annot-dims muted' }, `${num(item.width)} × ${num(item.height ?? 0)} px`) : null);
}

/**
 * The bottom bar of a phone: previous and next as big buttons.
 * @param {(where: 'prev'|'next') => void} go What the buttons do.
 * @returns {HTMLElement} The bar.
 */
export function bottomBar(go) {
  return el('nav', { class: 'annot-bottom', 'aria-label': t('annotator.toolbar') },
    tool('btn annot-big', t('annotator.prev'), () => go('prev'), '‹'),
    tool('btn annot-big', t('annotator.next'), () => go('next'), '›'));
}

/**
 * The groups of the help, in the order of the work: decide, draw, name, edit, move on, look. A shortcut goes to the first
 * group whose pattern matches its id; one that matches none goes to the last, "Other".
 * @type {Array<[string, RegExp]>}
 */
const HELP_GROUPS = [
  ['annotator.keys_review', /^review\./],
  ['annotator.keys_tools', /^(shapes\.tool\.|shapes\.(help|key)_|shapes\.skip$|annotator\.tool_back$)/],
  ['annotator.keys_classes', /^(shift\.)?digit\.|^annotator\.search$/],
  ['annotator.keys_edit', /^(annotator\.(nudge|resize|duplicate|undo|redo|redo_y|delete|clear_class|complete)$|shapes\.)/],
  ['annotator.keys_images', /^annotator\.(next|prev|first|last)$/],
  ['annotator.keys_view', /^annotator\./],
  ['annotator.keys_other', /(?:)/],
];

/**
 * The order of the "Edit" group of the help (#3172): the actions on the shape together (move, resize, copy, delete), then
 * undo, redo and complete. A shortcut that is not listed keeps its place after these.
 * @type {RegExp[]}
 */
const EDIT_ORDER = [/^annotator\.nudge$/, /^annotator\.resize$/, /^annotator\.duplicate$/, /^(annotator|shapes)\.delete$/, /^annotator\.clear_class$/, /^annotator\.undo$/, /^annotator\.redo/, /^annotator\.complete$/];

/**
 * The place of a shortcut in the "Edit" group.
 * @param {{id?: string}} row The shortcut.
 * @returns {number} Its index in {@link EDIT_ORDER}, or the length of it when it is not there.
 */
const editRank = (row) => {
  const at = EDIT_ORDER.findIndex((re) => re.test(row.id ?? ''));
  return at < 0 ? EDIT_ORDER.length : at;
};

/**
 * The shortcuts split into the groups of the help, each keeping the order of the list (the "Edit" group has its own
 * order, see {@link EDIT_ORDER}); empty groups are left out.
 * @param {Array<{id?: string, label: string, description: string}>} rows The shortcuts.
 * @returns {Array<{title: string, rows: Array<{label: string, description: string}>}>} The groups, titles translated.
 */
export function helpGroups(rows) {
  const at = (r) => HELP_GROUPS.findIndex(([, re]) => re.test(r.id ?? ''));
  return HELP_GROUPS.map(([key], i) => {
    const group = rows.filter((r) => at(r) === i);
    return { title: t(key), rows: key === 'annotator.keys_edit' ? group.toSorted((a, b) => editRank(a) - editRank(b)) : group };
  }).filter((g) => g.rows.length);
}

/**
 * The keys of a shortcut, one cap per alternative ("Ctrl+Z, Ctrl+Y"), so a long one wraps between them (#2961).
 * @param {string} label The keys, as the shortcuts list them.
 * @returns {Array<HTMLElement|string>} The caps, with the comma between them.
 */
function keyCaps(label) {
  return label.split(', ').flatMap((keys, i) => (i ? [', ', el('kbd', {}, keys)] : [el('kbd', {}, keys)]));
}

/**
 * The help: every shortcut that works now and what it does, in groups.
 * @param {Array<{id?: string, label: string, description: string}>} rows The shortcuts (hotkeys `list()`).
 * @param {{isEnabled: () => boolean, setEnabled: (on: boolean) => void}} keys The shortcuts of the page: the switch of the
 *   one-key shortcuts at the top of the list turns them on or off (#2058).
 * @returns {HTMLDialogElement} The dialog, not yet open (`openModal` adds its X); it leaves the page when it closes.
 */
export function helpDialog(rows, keys) {
  const groups = helpGroups(rows).map((g) => el('section', { class: 'annot-keys-group' }, el('h3', {}, g.title),
    el('dl', { class: 'annot-keys' }, ...g.rows.flatMap((r) => [el('dt', {}, ...keyCaps(r.label)), el('dd', {}, r.description)]))));
  const dialog = /** @type {HTMLDialogElement} */ (el('dialog', { class: 'dialog annot-help', 'aria-label': t('annotator.help') },
    el('div', { class: 'dialog-body' }, el('h2', {}, t('annotator.help')),
      oneKeySwitch({ id: 'help-one-key', isOn: () => keys.isEnabled(), setOn: (on) => keys.setEnabled(on) }),
      el('div', { class: 'annot-keys-groups' }, ...groups))));
  dialog.addEventListener('close', () => dialog.remove());
  return dialog;
}
