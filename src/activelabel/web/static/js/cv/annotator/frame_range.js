// @ts-check
/* The class for a range of frames, on the frame ruler of the annotator of a classification (#4361, ported from
 * label-frame-range.js of Continuous Learning). "Start a range here" marks the frame on screen as one end; the person
 * then opens another frame of the same video (a click on the strip, or "," and ".") that has a class, and "Give
 * {class} to frames a–b" asks, then gives that class to every frame of the video between the two, both included
 * (POST /projects/{id}/labels/frame-range, web/api/data/labels_frame_range.py). Only frames without a label take it: a
 * frame that already has one keeps it. The toast says what it did; its Undo, or Ctrl+Z, takes the range back in one
 * step (bulk_steps.js, #4496). The start goes when the range is given, when the person cancels it (the same button on
 * the start frame) or when another video opens. */
import { api } from '../../shell/api.js';
import { confirmDialog } from '../../shell/dialogs.js';
import { el } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';
import { toast, toastError } from '../../shell/toast.js';

/**
 * @typedef {{id: string, video?: string, frame?: number|null, classes?: string[]}} RangeItem
 * @typedef {{changed: number, labelled: number, ids: string[], undo?: string}} RangeDone
 */

/** How long the toast with Undo stays, in ms (as after a fill of a track, track_panel.js). */
const UNDO_MS = 8000;

/**
 * The class of a frame a range can give: its only class.
 * @param {RangeItem|null} item The image on screen.
 * @returns {string|null} The class, or null when it has none or several.
 */
export function rangeClass(item) {
  const classes = item?.classes ?? [];
  return classes.length === 1 ? classes[0] : null;
}

/**
 * Both ends of a range in the order of the video.
 * @param {{frame: number}} start The start of the range.
 * @param {{frame?: number|null}} end The frame on screen.
 * @returns {{from: number, to: number}} The first and the last frame numbers.
 */
export function rangeEnds(start, end) {
  const here = end.frame ?? 0;
  return { from: Math.min(start.frame, here), to: Math.max(start.frame, here) };
}

/**
 * What a range did, for the toast.
 * @param {RangeDone} done The answer of the server.
 * @param {string} name The class.
 * @returns {string} The sentence.
 */
export function rangeReport(done, name) {
  const parts = [tn('annotator.range_done', done.changed, { name })];
  if (done.labelled > 0) parts.push(tn('annotator.range_kept', done.labelled));
  return parts.join(' ');
}

/**
 * Adds the class for a range of frames to a frame ruler.
 * @param {object} o How it works.
 * @param {{mark: (id: string|null) => void, append: (node: HTMLElement) => void}} o.ruler The frame ruler (frame_ruler.js).
 * @param {number} o.projectId The project.
 * @param {() => {task?: number|null, job?: number|null}} o.scope The queue of the screen (its task and job).
 * @param {() => RangeItem|null} o.current The image on screen.
 * @param {(done: RangeDone, name: string) => void} o.onDone Called once a range is given (the queue takes the class).
 * @param {import('./bulk_steps.js').BulkSteps} o.steps The changes of many frames Undo takes back (a range is one).
 * @returns {{element: HTMLElement, show: () => void}} `show()` paints the buttons for the image on screen (and drops
 *   the start when another video opened).
 */
export function createFrameRange(o) {
  const s = /** @type {any} */ ({ ...o, start: null, video: null, busy: false });
  s.startButton = el('button', { type: 'button', class: 'btn small frame-range-start', 'aria-pressed': 'false', onclick: () => toggleStart(s) });
  s.applyButton = el('button', { type: 'button', class: 'btn small frame-range-apply', hidden: true, onclick: () => { void apply(s); } });
  s.element = el('span', { class: 'frame-range', hidden: true }, s.startButton, s.applyButton);
  o.ruler.append(s.element);
  return { element: s.element, show: () => show(s) };
}

/**
 * Paints the buttons for the image on screen, and drops the start when another video opened.
 * @param {any} s The state of the range.
 */
function show(s) {
  const video = s.current()?.video || null;
  if (video !== s.video) {
    s.video = video;
    setStart(s, null);
  }
  paint(s);
}

/**
 * Sets the start of the range (or none) and marks it on the strip.
 * @param {any} s The state of the range.
 * @param {{id: string, frame: number}|null} start The start.
 */
function setStart(s, start) {
  const changed = (s.start?.id ?? null) !== (start?.id ?? null);
  s.start = start;
  if (changed) s.ruler.mark(start?.id ?? null);
}

/**
 * Starts the range on the frame on screen, or cancels it when the frame on screen is its start.
 * @param {any} s The state of the range.
 */
function toggleStart(s) {
  const item = s.current();
  if (!item?.video) return;
  setStart(s, s.start?.id === item.id ? null : { id: item.id, frame: item.frame ?? 0 });
  paint(s);
}

/**
 * Writes the buttons: the start (start, move or cancel) and, from another frame with a class, the range to give.
 * @param {any} s The state of the range.
 */
function paint(s) {
  const item = s.current();
  s.element.hidden = !item?.video;
  if (!item?.video) return;
  const here = s.start?.id === item.id;
  s.startButton.textContent = t(here ? 'annotator.range_cancel' : s.start ? 'annotator.range_move' : 'annotator.range_start');
  s.startButton.setAttribute('aria-pressed', here ? 'true' : 'false');
  const name = rangeClass(item);
  s.applyButton.hidden = !s.start || here || name === null;
  if (!s.applyButton.hidden) {
    const { from, to } = rangeEnds(s.start, item);
    s.applyButton.textContent = t('annotator.range_apply', { name, from: num(from), to: num(to) });
  }
  s.applyButton.disabled = s.busy;
}

/**
 * Asks, then gives the class of the frame on screen to the frames from the start to it.
 * @param {any} s The state of the range.
 * @returns {Promise<void>} Resolves once the range is given or the person said no.
 */
async function apply(s) {
  const item = s.current();
  const name = rangeClass(item);
  if (!s.start || !item?.video || name === null || s.busy) return;
  const { from, to } = rangeEnds(s.start, item);
  const yes = await confirmDialog({
    title: t('annotator.range_title', { name }),
    text: t('annotator.range_body', { name, from: num(from), to: num(to) }),
    confirmLabel: t('annotator.range_action', { name }),
    danger: false,
  });
  if (!yes) return;
  s.busy = true;
  paint(s);
  try {
    const { task = null, job = null } = s.scope();
    const json = { video: item.video, first: s.start.id, last: item.id, label: name, task, job };
    const done = await api('POST', `/projects/${s.projectId}/labels/frame-range`, { json });
    setStart(s, null);
    s.onDone(done, name);
    s.steps.add(done.undo ?? '', done.ids ?? []);
    const text = rangeReport(done, name);
    toast(done.undo ? el('span', { class: 'frame-range-toast' }, text, ' ', s.steps.button(done.undo, 'frame-range-undo')) : text, 'success', UNDO_MS);
  } catch (err) {
    toastError(err);   // the start stays, so the person can try again
  } finally {
    s.busy = false;
    paint(s);
  }
}
