// @ts-check
/* The frame ruler of the annotator and the review (#4296, ported from label-frames.js of Continuous Learning). Over
 * the buttons under the image of a frame taken from a video: the frame number, its time and its place among the frames
 * of that video in the list, then a strip with a mark per frame of that video in the list, in the order of the frames,
 * the annotated ones filled and the one on screen taller. A click on the strip opens the frame under it, and "," and
 * "." open the previous and the next frame. Nothing shows for an image that is not a frame of a video. The list is the
 * queue of the screen, which holds every image of the queue once its pages are read. A screen may add its own controls at
 * the end of the ruler and mark one frame of the strip (the start of a range of frame_range.js, #4361), and raise the
 * marks of some frames (the keyframes of the track of the selected box, track_panel.js, #4362, as the keyframes on the
 * timeline of CVAT). */
import { el, fill } from '../../shell/dom.js';
import { num, t } from '../../shell/i18n.js';
import { fmtClock } from '../images/video_time.js';

/** The marks of the strip: past this many frames, neighbouring frames share a mark. */
export const CELLS_MAX = 200;

/**
 * @typedef {{id: string, video?: string, frame?: number|null, time?: number|null}} FrameItem
 * @typedef {{id: string, frame: number, time: number, labelled: boolean}} Frame
 */

/**
 * The order of the frames of a video, the same as frame_order of images/manifest.py: the frame number, then the time,
 * then the id; an unknown frame number or time counts as 0, so a frame without a place comes first.
 * @param {{id: string, frame: number, time: number}} a A frame.
 * @param {{id: string, frame: number, time: number}} b Another frame.
 * @returns {number} Below 0 when a comes first, above 0 when b does, 0 for the same frame.
 */
export function frameOrder(a, b) {
  return a.frame - b.frame || a.time - b.time || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * The frames of one video among the images of a list, in the order of the frames (frameOrder).
 * @param {FrameItem[]} items The images of the list.
 * @param {string} video The video.
 * @param {(item: any) => boolean} labelled Whether an image is annotated.
 * @returns {Frame[]} The frames.
 */
export function framesOf(items, video, labelled) {
  return items
    .filter((item) => item?.video === video)
    .map((item) => ({ id: item.id, frame: item.frame ?? 0, time: item.time ?? 0, labelled: labelled(item) }))
    .sort(frameOrder);
}

/**
 * Cuts the frames into the marks of the strip, each a run of neighbouring frames.
 * @param {Frame[]} frames The frames in order.
 * @param {string|null} currentId The image on screen.
 * @param {number} [most] The most marks.
 * @param {string|null} [markedId] A frame the screen marks, or null.
 * @param {Set<number>} [keys] The frame numbers of the keyframes to raise.
 * @returns {{from: number, state: string, current: boolean, marked: boolean, key: boolean}[]} Per mark: its first
 *   frame (a place in `frames`), `done` (every frame annotated), `some` or `todo`, and whether it holds the image on
 *   screen, the marked frame and a keyframe.
 */
export function frameCells(frames, currentId, most = CELLS_MAX, markedId = null, keys = new Set()) {
  const count = Math.min(frames.length, most);
  return Array.from({ length: count }, (_, cell) => {
    const from = Math.floor((cell * frames.length) / count);
    const part = frames.slice(from, Math.floor(((cell + 1) * frames.length) / count));
    const done = part.filter((frame) => frame.labelled).length;
    const state = done === part.length ? 'done' : done > 0 ? 'some' : 'todo';
    return { from, state, current: part.some((frame) => frame.id === currentId), marked: part.some((frame) => frame.id === markedId), key: part.some((frame) => keys.has(frame.frame)) };
  });
}

/**
 * The frame before or after the one on screen.
 * @param {Frame[]} frames The frames in order.
 * @param {string|null} currentId The image on screen.
 * @param {number} step -1 for the previous frame, 1 for the next.
 * @returns {Frame|null} The frame, or null at either end or when the image on screen is not among them.
 */
export function neighbour(frames, currentId, step) {
  const at = frames.findIndex((frame) => frame.id === currentId);
  return at === -1 ? null : (frames[at + step] ?? null);
}

/**
 * The text of the ruler, as videoFrameText of Continuous Learning writes it: "frame 250 · 0:10 · 3 of 40 in the list".
 * @param {FrameItem} item The frame on screen.
 * @param {Frame[]} frames The frames of its video in the list.
 * @returns {string} The text.
 */
export function rulerText(item, frames) {
  const at = frames.findIndex((frame) => frame.id === item.id);
  const place = at === -1 ? '' : t('annotator.frame_place', { index: num(at + 1), total: num(frames.length) });
  return [t('video.as_frame', { n: num(item.frame ?? 0) }), fmtClock(item.time ?? 0), place].filter(Boolean).join(' · ');
}

/**
 * The longest text of the ruler for the frames of a video: the last frame, at the latest time, last in the list. The
 * ruler keeps the room of this text, so the strip does not move when the number of digits changes (#4499).
 * @param {Frame[]} frames The frames of the video in the list, in order.
 * @returns {string} The text, or "" without frames.
 */
export function widestText(frames) {
  const last = frames[frames.length - 1];
  if (!last) return '';
  return rulerText({ id: last.id, frame: last.frame, time: Math.max(...frames.map((frame) => frame.time)) }, frames);
}

/**
 * Makes the frame ruler of a screen.
 * @param {object} o What it reads.
 * @param {() => FrameItem[]} o.list The images of the list the screen goes through.
 * @param {() => FrameItem|null} o.current The image on screen.
 * @param {(item: any) => boolean} o.labelled Whether an image is annotated.
 * @param {(id: string) => void} o.open Opens an image of the list.
 * @returns {{element: HTMLElement, show: () => void, active: () => boolean, step: (step: number) => boolean,
 *   mark: (id: string|null) => void, keys: (frames: number[]) => void, append: (node: HTMLElement) => void,
 *   bindings: import('../../shell/hotkeys.js').Binding[]}} The ruler: `show()` paints it for the image on screen,
 *   `active()` says whether that image is a frame of a video, `step(-1 | 1)` opens the previous or the next frame,
 *   `mark(id)` marks one frame of the strip (null for none), `keys(frames)` raises the marks of these frame numbers
 *   (the keyframes of a track; [] for none), `append(node)` adds a control at the end of the ruler and `bindings` are
 *   the keys "," and ".".
 */
export function createFrameRuler(o) {
  const s = { ...o, frames: /** @type {Frame[]} */ ([]), currentId: /** @type {string|null} */ (null), markedId: /** @type {string|null} */ (null), keyed: /** @type {Set<number>} */ (new Set()) };
  const text = el('span', { class: 'frame-ruler-now' });
  const widest = el('span', { class: 'frame-ruler-widest', 'aria-hidden': 'true' });   // holds the room of the longest text (#4499)
  const line = el('p', { class: 'frame-ruler-text' }, text, widest);
  const track = el('div', { class: 'frame-ruler-track', title: t('annotator.frames_track'), 'aria-hidden': 'true' });
  const element = el('div', { class: 'frame-ruler', hidden: true }, line, track);
  track.addEventListener('click', (event) => {
    const cell = /** @type {HTMLElement|null} */ (/** @type {HTMLElement} */ (event.target).closest?.('.frame-ruler-cell'));
    const frame = cell ? s.frames[Number(cell.dataset.from)] : null;
    if (frame && frame.id !== s.currentId) s.open(frame.id);
  });
  const show = () => {
    const item = s.current();
    s.currentId = item?.id ?? null;
    element.hidden = !item?.video;
    s.frames = item?.video ? framesOf(s.list(), item.video, s.labelled) : [];
    if (!item?.video) return;
    text.textContent = rulerText(item, s.frames);
    widest.textContent = widestText(s.frames);
    track.title = s.keyed.size ? `${t('annotator.frames_track')} · ${t('tracks.ruler_keys')}` : t('annotator.frames_track');
    fill(track, ...frameCells(s.frames, s.currentId, CELLS_MAX, s.markedId, s.keyed).map((cell) => el('span', {
      class: 'frame-ruler-cell', 'data-from': String(cell.from), 'data-state': cell.state, 'data-current': cell.current ? 'true' : null, 'data-marked': cell.marked ? 'true' : null, 'data-key': cell.key ? 'true' : null,
    })));
  };
  const active = () => !element.hidden;
  const step = (/** @type {number} */ by) => {
    const frame = neighbour(s.frames, s.currentId, by);
    if (frame) s.open(frame.id);
    return Boolean(frame);
  };
  const bindings = [{
    id: 'annotator.frame', codes: ['Comma', 'Period'], label: ', / .', listLabel: () => (s.list().some((item) => item?.video) ? ', / .' : ''),
    when: active, description: () => t('annotator.key_frame'), handler: (/** @type {KeyboardEvent} */ event) => { step(event.code === 'Period' ? 1 : -1); },
  }];
  const mark = (/** @type {string|null} */ id) => { s.markedId = id; show(); };
  const keys = (/** @type {number[]} */ frames) => {
    const next = new Set(frames);
    if (next.size === s.keyed.size && frames.every((n) => s.keyed.has(n))) return;   // the same keyframes: nothing to paint
    s.keyed = next;
    show();
  };
  const append = (/** @type {HTMLElement} */ node) => { element.append(node); };
  return { element, show, active, step, mark, keys, append, bindings };
}
