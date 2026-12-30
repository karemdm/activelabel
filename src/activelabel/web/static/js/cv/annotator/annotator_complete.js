// @ts-check
/* The state of the image on the annotator, as in Continuous Learning (#1669): a strip over the image says whether the
 * image is annotated, in progress, still to label or has suggestions to review, and how many shapes it has (in
 * classification, its class or what to do: picking a class is the label); the row under the image ends in the main
 * action (Ctrl+Enter). The first shape leaves the image "in progress" and Finish marks it annotated and opens the next
 * one (#3563); on an image with no shape the same button marks it with no objects: the empty list saved is what
 * "annotated with no objects" means (#2720). */

import { el, fill, icon } from '../../shell/dom.js';
import { t, tn } from '../../shell/i18n.js';
import { fullName } from '../../shell/explained.js';
import { isPrediction } from '../common/labels.js';

/** @typedef {'done'|'progress'|'todo'|'review'} ImageState */

/**
 * The state of the image now, from the shapes on the canvas (so it follows every change before the save comes back).
 * @param {{reviewed?: boolean, in_progress?: boolean}|undefined} item The image of the queue (`reviewed`: listed with no
 *   objects; `in_progress`: its shapes are not marked finished yet, #3563).
 * @param {Array<{score?: number|null, model?: string|null}>} labels Its shapes, suggestions included.
 * @returns {{state: ImageState, suggestions: number, shapes: number}} `review` while a suggestion waits, `progress`
 *   with shapes not finished, `done` with shapes finished or marked with no objects, `todo` otherwise; the
 *   suggestions and the shapes counted.
 */
export function imageState(item, labels) {
  const suggestions = labels.filter(isPrediction).length;
  const drawn = labels.length ? (item?.in_progress ? 'progress' : 'done') : '';
  const state = suggestions ? 'review' : drawn || (item?.reviewed ? 'done' : 'todo');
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
      el('span', { class: 'picker-chip', style: `--c: ${how.color}`, 'aria-hidden': 'true' }), fullName(el('span', { class: 'annot-state-cls', translate: 'no' }, how.cls), how.cls)));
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

/** The words of the main action in each state: its text and its title. The button always names its action, Mark no
 * objects or Finish image, one text at every width (#3697); the state of the image is the strip's, not the button's (#3960). */
const BUTTON_WORDS = {
  todo: ['annotator.complete', 'annotator.complete_named'],
  progress: ['annotator.finish', 'annotator.finish_named'],
  done: ['annotator.finish', 'annotator.complete_done'],
  review: ['annotator.finish', 'annotator.complete_review'],
};

/**
 * The main action at the end of the row under the image (on a phone, in the bottom bar: `followPhone`).
 * @param {() => void} onComplete What it does (the page finishes the image, or saves it with no objects, and opens
 *   the next one).
 * @returns {{element: HTMLButtonElement, set: (state: ImageState, ready?: boolean, marked?: boolean) => void}} The button
 *   and its update: once the labels are read (`ready`) it finishes an image in progress ("Finish image", #3563) and marks
 *   one still to label with no objects ("Mark no objects"); on an annotated one it is off and says why, on one with
 *   suggestions it asks to review them first; on one marked with no objects (`marked`) it stays pressed and takes the
 *   mark off, as in Continuous Learning (#3522).
 */
export function completeButton(onComplete) {
  const text = el('span', { class: 'annot-complete-text' }, t('annotator.complete'));
  const element = /** @type {HTMLButtonElement} */ (el('button', { type: 'button', class: 'btn small annot-complete', 'aria-keyshortcuts': 'Control+Enter', onclick: onComplete }, icon('check', 16), text));
  return {
    element,
    set(state, ready = true, marked = false) {
      element.disabled = !ready || !(state === 'todo' || state === 'progress' || marked);
      element.dataset.state = state;
      if (marked) element.setAttribute('aria-pressed', 'true'); else element.removeAttribute('aria-pressed');
      const words = BUTTON_WORDS[marked ? 'todo' : state];   // marked: the same Mark no objects, pressed
      text.textContent = t(words[0]);
      element.title = t(marked ? 'annotator.complete_unmark' : words[1]);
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

/**
 * Saves the shapes of an image after a change: an image that was not annotated, or in progress, stays in progress
 * until it is finished (#3563), and goes back to "not annotated" when its last shape is deleted; an annotated one
 * stays annotated.
 * @param {any} a The state of the screen (its session and the state of the image last shown, `a.now`).
 * @param {{id: string, in_progress?: boolean}|undefined} item The image, when it is the one on screen.
 * @param {string} id The image saved.
 * @param {Array<{label: string, score?: number|null, model?: string|null}>} labels Its shapes now.
 */
export function saveShapes(a, item, id, labels) {
  const working = item?.id === id && a.now?.state !== 'done' && labels.some((label) => !isPrediction(label));
  if (working) item.in_progress = true;
  const emptied = item?.id === id && a.now?.state === 'progress' && !labels.length;
  if (emptied) item.in_progress = false;
  a.session.save(id, labels, !emptied, working ? false : undefined);
}

/**
 * Finishes an image in progress (Finish, Ctrl+Enter, #3563): saved as annotated, announced; the page opens the next one.
 * @param {any} a The state of the screen (its session, its shapes and its line for screen readers).
 * @param {{id: string, in_progress?: boolean}} item The image.
 */
export function finishImage(a, item) {
  item.in_progress = false;
  a.session.save(item.id, a.shapes.labels(), true, true);
  a.announce.textContent = t('annotator.announce_finished');
}
