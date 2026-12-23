// @ts-check
/* What the label and review screens of the annotator share in their layout (#1661): the queue column, open at the
 * start only on a wide screen and as the person left it there (on a narrower one it opens over the canvas, closed at
 * the start), and the keys of the view as in Continuous Learning: 0 fits the image, F enters or leaves full screen. */
import { t } from '../../shell/i18n.js';
import { readItem, removeItem, writeItem } from '../../shell/storage.js';

/** Where the choice "queue closed" of a wide screen is kept. */
export const QUEUE_KEY = 'al-annotator-queue';

/**
 * Whether the queue is open when the screen starts.
 * @param {boolean} medium Whether the screen is narrower than a wide one (the queue then covers the canvas).
 * @param {import('../../shell/storage.js').Store} [storage] Where the choice is kept (default: localStorage).
 * @returns {boolean} True on a wide screen, unless the person closed it there.
 */
export function queueOpenAtStart(medium, storage = undefined) {
  return !medium && readItem(QUEUE_KEY, null, storage) !== 'off';
}

/**
 * Opens or closes the queue column and says so on its button.
 * @param {{element: HTMLElement}} queue The queue list.
 * @param {{setQueueOpen: (open: boolean) => void}} float The floating bar, whose button shows the state.
 * @param {boolean} open Whether to open it.
 * @param {{remember?: boolean, storage?: import('../../shell/storage.js').Store}} [o] `remember`: keep the choice (a wide screen, by the person).
 */
export function setQueueOpen(queue, float, open, { remember = false, storage = undefined } = {}) {
  queue.element.hidden = !open;
  float.setQueueOpen(open);
  if (!remember) return;
  if (open) removeItem(QUEUE_KEY, storage);
  else writeItem(QUEUE_KEY, 'off', storage);
}

/**
 * The keys of the view: 0 fits the image, F enters or leaves full screen.
 * @param {{fit: () => void, full: () => void}} o What they do.
 * @returns {import('../../shell/hotkeys.js').Binding[]} The bindings.
 */
export function viewBindings({ fit, full }) {
  return [
    { id: 'annotator.fit', codes: ['Digit0', 'Numpad0'], label: '0', description: () => t('annotator.fit_named'), handler: () => fit() },
    { id: 'annotator.full', codes: ['KeyF'], label: 'F', description: () => t('annotator.key_full'), handler: () => full() },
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
