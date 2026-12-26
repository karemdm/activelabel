// @ts-check
/* The state of the image on the annotator, as in Continuous Learning (#1669): a strip over the image says whether the
 * image is complete, still to label or has suggestions to review, and how many shapes it has; the row under the image
 * ends in "Mark as complete" (Ctrl+Enter). An image with shapes is complete as soon as they are saved, so the button
 * marks an image with no objects: the empty list saved is what "annotated with no objects" means (#2720). */

import { el, fill, icon } from '../../shell/dom.js';
import { t, tn } from '../../shell/i18n.js';
import { isPrediction } from '../common/labels.js';

/** @typedef {'done'|'todo'|'review'} ImageState */

/**
 * The state of the image now, from the shapes on the canvas (so it follows every change before the save comes back).
 * @param {{reviewed?: boolean}|undefined} item The image of the queue (`reviewed`: listed with no objects).
 * @param {Array<{score?: number|null, model?: string|null}>} labels Its shapes, suggestions included.
 * @returns {{state: ImageState, suggestions: number, shapes: number}} `review` while a suggestion waits, `done` with a
 *   confirmed shape or marked with no objects, `todo` otherwise; the suggestions and the shapes counted.
 */
export function imageState(item, labels) {
  const suggestions = labels.filter(isPrediction).length;
  const state = suggestions ? 'review' : labels.length || item?.reviewed ? 'done' : 'todo';
  return { state, suggestions, shapes: labels.length };
}

/**
 * The strip over the image: the state, then the number of shapes.
 * @returns {{element: HTMLElement, set: (now: {state: ImageState, suggestions: number, shapes: number}) => void}}
 *   The strip and its update.
 */
export function stateStrip() {
  const element = el('div', { class: 'annot-state' });
  return {
    element,
    set(now) {
      element.dataset.state = now.state;
      const text = now.state === 'review' ? tn('annotator.state_review', now.suggestions) : t(`annotator.state_${now.state}`);
      fill(element,
        now.state === 'done' ? icon('check', 14) : el('span', { class: 'annot-state-dot', 'aria-hidden': 'true' }),
        el('strong', {}, text),
        el('span', { class: 'annot-state-n' }, tn('annotator.state_shapes', now.shapes)));
    },
  };
}

/**
 * The main action at the end of the row under the image. It keeps a word at every width: a narrow row shows the
 * short one.
 * @param {() => void} onComplete What it does (the page saves the image with no objects and opens the next one).
 * @returns {{element: HTMLButtonElement, set: (state: ImageState, ready?: boolean) => void}} The button and its update:
 *   it marks an image still to label once its labels are read (`ready`); a complete one says so, one with suggestions
 *   asks to review them first.
 */
export function completeButton(onComplete) {
  const text = el('span', { class: 'annot-complete-text' }, t('annotator.complete'));
  const short = el('span', { class: 'annot-complete-short' }, t('annotator.complete_short'));   // a narrow row shows the short word, as in Continuous Learning
  const element = /** @type {HTMLButtonElement} */ (el('button', { type: 'button', class: 'btn small annot-complete', 'aria-keyshortcuts': 'Control+Enter', onclick: onComplete }, icon('check', 16), text, short));
  return {
    element,
    set(state, ready = true) {
      element.disabled = state !== 'todo' || !ready;
      element.dataset.state = state;
      text.textContent = t(state === 'done' ? 'annotator.state_done' : 'annotator.complete');
      short.textContent = t(state === 'done' ? 'annotator.state_done' : 'annotator.complete_short');
      element.title = t({ todo: 'annotator.complete_named', done: 'annotator.complete_done', review: 'annotator.complete_review' }[state]);
    },
  };
}
