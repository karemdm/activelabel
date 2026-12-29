// @ts-check
/* The state of the image on the annotator, as in Continuous Learning (#1669): a strip over the image says whether the
 * image is complete, still to label or has suggestions to review, and how many shapes it has (in classification, its
 * class or what to do, with no Mark as complete: picking a class is the label); the row under the image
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
 * The state of a classification image, from its labels: `done` with a class confirmed, `review` while only a
 * suggestion is there, `todo` otherwise.
 * @param {Array<{label: string, score?: number|null, model?: string|null}>} labels Its labels, suggestions included.
 * @returns {{state: ImageState, suggestions: number, shapes: number, cls: string|null}} The state, the suggestions,
 *   no shapes and the confirmed class (null without one).
 */
export function classState(labels) {
  const cls = labels.find((label) => !isPrediction(label))?.label ?? null;
  const suggestions = labels.filter(isPrediction).length;
  return { state: cls ? 'done' : suggestions ? 'review' : 'todo', suggestions, shapes: 0, cls };
}

/**
 * The strip over the image: the state, then the number of shapes; in classification, as in Continuous Learning, the
 * class of the image or what to do ("No class yet. Pick one.").
 * @param {{classification?: boolean}} [o] Whether the image takes one class instead of shapes.
 * @returns {{element: HTMLElement, set: (now: {state: ImageState, suggestions: number, shapes: number, cls?: string|null, how?: DrawHow}) => void}}
 *   The strip and its update.
 */
export function stateStrip({ classification = false } = {}) {
  const element = el('div', { class: 'annot-state' });
  return {
    element,
    set(now) {
      element.dataset.state = now.state;
      fill(element,
        now.state === 'done' ? icon('check', 14) : el('span', { class: 'annot-state-dot', 'aria-hidden': 'true' }),
        ...(classification ? classParts(now) : shapeParts(now)));
    },
  };
}

/**
 * The tool and the class a new shape gets, for the strip of an image with no shape yet (#3524).
 * @typedef {{tool: string, task: string, cls: string|null, color: string}} DrawHow
 */

/** What each drawing tool asks to do on an image with no shape yet, as in Continuous Learning (#3524). */
const HOW = { box: 'annotator.how_box', polygon: 'annotator.how_polygon', point: 'annotator.how_point', sam: 'annotator.how_sam', brush: 'annotator.how_brush' };

/** The drawing tool of each type and its key, named when another tool (Select, Pan) is on. */
const MAIN_TOOL = { detection: ['box', 'B'], segmentation: ['polygon', 'P'], keypoints: ['point', 'P'] };

/**
 * The words of the state of an image with shapes: the state and the number of shapes; "No objects" alone when it was
 * marked complete with none (not "Complete · 0 shapes"); with no shape yet, what to do with the tool on and the class
 * the new shape gets (#3524).
 * @param {{state: ImageState, suggestions: number, shapes: number, how?: DrawHow}} now The state.
 * @returns {HTMLElement[]} The parts after the mark.
 */
function shapeParts(now) {
  if (now.state === 'done' && !now.shapes) return [el('strong', {}, t('annotator.filter_empty'))];
  if (now.state === 'todo' && !now.shapes && now.how) return [el('strong', {}, stateText(now)), ...howParts(now.how)];
  return [el('strong', {}, stateText(now)), el('span', { class: 'annot-state-n' }, tn('annotator.state_shapes', now.shapes))];
}

/**
 * What to do on an image with no shape yet: the action of the drawing tool on and the class the new shape gets, or
 * which tool draws when Select or Pan is on.
 * @param {DrawHow} how The tool and the class.
 * @returns {HTMLElement[]} The parts.
 */
function howParts(how) {
  const key = HOW[/** @type {keyof typeof HOW} */ (how.tool)];
  if (!key) {
    const [tool, letter] = MAIN_TOOL[/** @type {keyof typeof MAIN_TOOL} */ (how.task)] ?? [];
    return tool ? [el('span', { class: 'annot-state-how' }, t('annotator.how_pick_tool', { tool: t(`shapes.tool_${tool}`), key: letter }))] : [];
  }
  const parts = [el('span', { class: 'annot-state-how' }, t(key))];
  if (how.cls) {
    parts.push(el('span', { class: 'annot-state-how annot-state-new' }, t(how.task === 'detection' ? 'annotator.new_box_gets' : 'annotator.new_shape_gets'),
      el('span', { class: 'picker-chip', style: `--c: ${how.color}`, 'aria-hidden': 'true' }), el('span', { class: 'annot-state-cls', translate: 'no' }, how.cls)));
  }
  return parts;
}

/** The words of a state of an image with shapes. */
const stateText = (/** @type {{state: ImageState, suggestions: number}} */ now) => (now.state === 'review' ? tn('annotator.state_review', now.suggestions) : t(`annotator.state_${now.state}`));

/**
 * The words of the state of a classification image: its class, or what to do.
 * @param {{state: ImageState, suggestions: number, cls?: string|null}} now The state.
 * @returns {HTMLElement[]} The parts after the mark.
 */
function classParts(now) {
  if (now.state === 'done') return [el('strong', {}, t('annotator.state_class_is')), el('span', { class: 'annot-state-class', translate: 'no' }, now.cls ?? '')];
  if (now.state === 'review') return [el('strong', {}, tn('annotator.state_review', now.suggestions)), el('span', { class: 'annot-state-n' }, t('annotator.state_class_pick'))];
  return [el('strong', {}, t('annotator.state_class_none'))];
}

/**
 * The main action at the end of the row under the image. It keeps a word at every width: a narrow row shows the
 * short one.
 * @param {() => void} onComplete What it does (the page saves the image with no objects and opens the next one).
 * @returns {{element: HTMLButtonElement, set: (state: ImageState, ready?: boolean, marked?: boolean) => void}} The button
 *   and its update: it marks an image still to label once its labels are read (`ready`); a complete one says so, one
 *   with suggestions asks to review them first; on one marked "No objects" (`marked`) it stays pressed and takes the
 *   mark off, as in Continuous Learning (#3522).
 */
export function completeButton(onComplete) {
  const text = el('span', { class: 'annot-complete-text' }, t('annotator.complete'));
  const short = el('span', { class: 'annot-complete-short' }, t('annotator.complete_short'));   // a narrow row shows the short word, as in Continuous Learning
  const element = /** @type {HTMLButtonElement} */ (el('button', { type: 'button', class: 'btn small annot-complete', 'aria-keyshortcuts': 'Control+Enter', onclick: onComplete }, icon('check', 16), text, short));
  return {
    element,
    set(state, ready = true, marked = false) {
      element.disabled = !ready || !(state === 'todo' || marked);
      element.dataset.state = state;
      if (marked) element.setAttribute('aria-pressed', 'true'); else element.removeAttribute('aria-pressed');
      text.textContent = t(state === 'done' ? 'annotator.state_done' : 'annotator.complete');
      short.textContent = t(state === 'done' ? 'annotator.state_done' : 'annotator.complete_short');
      element.title = t(marked ? 'annotator.complete_unmark' : { todo: 'annotator.complete_named', done: 'annotator.complete_done', review: 'annotator.complete_review' }[state]);
    },
  };
}

/**
 * Takes the "No objects" mark off an image (#3522): saved at once as "not annotated", undone by Ctrl+Z.
 * @param {any} a The state of the screen (its session and its line for screen readers).
 * @param {{id: string, reviewed?: boolean}} item The image.
 */
export function unmarkEmpty(a, item) {
  item.reviewed = false;
  a.session.save(item.id, [], false);
  a.announce.textContent = t('annotator.announce_unmarked');
}
