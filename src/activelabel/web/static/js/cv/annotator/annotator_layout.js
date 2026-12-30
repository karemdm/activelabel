// @ts-check
/* What the label and review screens of the annotator share in their layout (#1661): the queue column, open at the
 * start only on a wide screen and as the person left it there (on a narrower one it opens over the canvas, closed at
 * the start), and the keys both screens share: the view as in Continuous Learning (0 fits the image, F enters or leaves
 * full screen, + and − zoom), the ends of the queue, and undo and redo. */
import { t } from '../../shell/i18n.js';
import { readItem, removeItem, writeItem } from '../../shell/storage.js';

/** The two redo keys, listed in one row of the help. */
export const REDO_LIST = 'Ctrl / ⌘ + Shift + Z, Ctrl / ⌘ + Y';

/** Where the choice "queue open" of a wide screen is kept. */
const QUEUE_KEY = 'al-annotator-queue';

/** From this width the queue is open the first time, as in Continuous Learning (a narrower window keeps the room for the image). */
export const QUEUE_OPEN_FROM = '(min-width: 1600px)';

/**
 * Whether the queue is open when the screen starts.
 * @param {boolean} medium Whether the screen is narrower than a wide one (the queue then covers the canvas).
 * @param {import('../../shell/storage.js').Store} [storage] Where the choice is kept (default: localStorage).
 * @param {boolean} [roomy] Whether the window is at least `QUEUE_OPEN_FROM` wide (read from the window by default).
 * @returns {boolean} On a wide screen, the person's choice; with none, open from 1600 px (#3420), as in Continuous
 *   Learning; closed on a narrower screen (the queue opens from the toolbar as a card over the image).
 */
export function queueOpenAtStart(medium, storage = undefined, roomy = Boolean(globalThis.matchMedia?.(QUEUE_OPEN_FROM).matches)) {
  if (medium) return false;
  const kept = readItem(QUEUE_KEY, null, storage);
  return kept === null ? roomy : kept === 'on';
}

/**
 * Opens or closes the queue column and says so on its button.
 * @param {{element: HTMLElement}} queue The queue list.
 * @param {{setQueueOpen: (open: boolean) => void}} float The toolbar under the canvas, whose button shows the state.
 * @param {boolean} open Whether to open it.
 * @param {object} [o] Options of the call.
 * @param {boolean} [o.remember] Keep the choice (a wide screen, by the person).
 * @param {import('../../shell/storage.js').Store} [o.storage] Where the choice is kept (default: localStorage).
 */
export function setQueueOpen(queue, float, open, { remember = false, storage = undefined } = {}) {
  queue.element.hidden = !open;
  float.setQueueOpen(open);
  if (!remember) return;
  if (open) writeItem(QUEUE_KEY, 'on', storage);
  else removeItem(QUEUE_KEY, storage);
}

/**
 * Keeps the queue right when the window crosses the wide width: narrower, the queue would cover the canvas, so it
 * closes; wider again, it opens as the person left it on a wide screen.
 * @param {{element: HTMLElement}} queue The queue list.
 * @param {{setQueueOpen: (open: boolean) => void}} float The toolbar under the canvas.
 * @param {MediaQueryList|undefined} media The query of a narrower screen (MEDIUM_QUERY).
 * @param {import('../../shell/storage.js').Store} [storage] Where the choice is kept (default: localStorage).
 */
export function followWidth(queue, float, media, storage = undefined) {
  media?.addEventListener?.('change', (e) => setQueueOpen(queue, float, queueOpenAtStart(e.matches, storage)));
}

/**
 * Puts the main action of the image (Finish image, Mark no objects) where the thumb reaches it: on a phone, between
 * previous and next in the bottom bar, as Mark complete in the bottom bar of Continuous Learning; wider, back at the
 * end of the row under the image. One button moves, so the action never shows twice (#4001).
 * @param {HTMLElement|null|undefined} button The main action (none on a classification screen).
 * @param {HTMLElement} toolbar The row under the image.
 * @param {HTMLElement} bar The bottom bar of a phone (previous, then next).
 * @param {MediaQueryList|undefined} media The query of a phone (SMALL_QUERY).
 */
export function followPhone(button, toolbar, bar, media) {
  if (!button) return;
  const place = (/** @type {boolean} */ phone) => {
    if (phone) bar.insertBefore(button, bar.lastElementChild);
    else toolbar.append(button);
  };
  place(Boolean(media?.matches));
  media?.addEventListener?.('change', (e) => place(e.matches));
}

/**
 * The keys of the view: 0 fits the image, F enters or leaves full screen.
 * @param {object} o What they do.
 * @param {() => void} o.fit Fits the image to the canvas.
 * @param {() => void} o.full Enters or leaves full screen.
 * @returns {import('../../shell/hotkeys.js').Binding[]} The bindings.
 */
export function viewBindings({ fit, full }) {
  return [
    { id: 'annotator.fit', codes: ['Digit0', 'Numpad0'], label: '0', description: () => t('annotator.key_fit'), handler: () => fit() },
    { id: 'annotator.full', codes: ['KeyF'], label: 'F', description: () => t('annotator.key_full'), handler: () => full() },
  ];
}

/**
 * The keys of the steps through the queue: → or D go to the next image, ← or A to the previous one (held, they repeat).
 * @param {(where: 'prev'|'next') => void} go What they do.
 * @returns {import('../../shell/hotkeys.js').Binding[]} The bindings.
 */
export function stepBindings(go) {
  return [
    { id: 'annotator.next', codes: ['ArrowRight', 'KeyD'], repeat: true, label: '→ / D', description: () => t('annotator.next'), handler: () => go('next') },
    { id: 'annotator.prev', codes: ['ArrowLeft', 'KeyA'], repeat: true, label: '← / A', description: () => t('annotator.prev'), handler: () => go('prev') },
  ];
}

/**
 * The keys of the ends of the queue (#1662): Home goes to the first image, End to the last.
 * @param {(where: 'first'|'last') => void} go What they do.
 * @returns {import('../../shell/hotkeys.js').Binding[]} The bindings.
 */
export function endBindings(go) {
  return [
    { id: 'annotator.first', codes: ['Home'], label: 'Home / End', description: () => t('annotator.key_ends'), handler: () => go('first') },
    { id: 'annotator.last', codes: ['End'], label: 'End', listLabel: () => '', description: () => t('annotator.key_ends'), handler: () => go('last') },
  ];
}

/**
 * The keys of the zoom: + zooms in and − out, towards the center.
 * @param {(direction: 1|-1) => void} zoomBy What they do.
 * @returns {import('../../shell/hotkeys.js').Binding[]} The bindings.
 */
export function zoomBindings(zoomBy) {
  return [
    { id: 'annotator.zoom_in', codes: ['Equal', 'NumpadAdd'], byKey: true, label: '+', description: () => t('annotator.zoom_in'), handler: () => zoomBy(1) },
    { id: 'annotator.zoom_out', codes: ['Minus', 'NumpadSubtract'], label: '−', description: () => t('annotator.zoom_out'), handler: () => zoomBy(-1) },
  ];
}

/**
 * The keys of the history: Ctrl + Z undoes, Ctrl + Shift + Z and Ctrl + Y redo (one row of the help for both).
 * @param {(way: 'undo'|'redo') => void} travel What they do.
 * @returns {import('../../shell/hotkeys.js').Binding[]} The bindings.
 */
export function historyBindings(travel) {
  return [
    { id: 'annotator.undo', codes: ['KeyZ'], mod: true, description: () => t('annotator.undo'), handler: () => travel('undo') },
    { id: 'annotator.redo', codes: ['KeyZ'], mod: true, shift: true, listLabel: REDO_LIST, description: () => t('annotator.redo'), handler: () => travel('redo') },
    { id: 'annotator.redo_y', codes: ['KeyY'], mod: true, listLabel: '', description: () => t('annotator.redo'), handler: () => travel('redo') },
  ];
}
