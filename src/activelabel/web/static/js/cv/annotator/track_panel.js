// @ts-check
/* The Track of the selected box on a frame of a video, in the Shapes tab of the annotator of a detection (#4362,
 * ported from components/boxes/box-track-panel.js of Continuous Learning). A track names one object across the frames
 * of its video: the person gives the same track to the box of that object on a few frames (the keyframes), then
 * "Fill between keyframes" asks and puts a box on every frame between two keyframes of the same class
 * (POST /projects/{id}/videos/{video}/tracks/{track}/interpolate, web/api/data/tracks.py), in the task or job of the
 * queue; the toast says what it did and its Undo, or Ctrl+Z, puts those frames back in one step (bulk_steps.js). A
 * filled box is drawn with a dashed line inside its outline; it is an annotation of the track that teaches and goes
 * into versions and exports (a box of a person of the same track on that frame wins), and becomes a keyframe once a
 * person moves, resizes, reclassifies or confirms it (Confirm here, one change Ctrl+Z takes back). On a keyframe,
 * "Follow back" and "Follow ahead" (Shift + , and Shift + .) follow its box through the previous or the next frames,
 * up to the next keyframe of the track or where the object is lost (POST .../tracks/{track}/follow,
 * annotations/follow.py, as box-track-follow.js of Continuous Learning); the boxes it puts are filled boxes of the
 * track, and its toast has the same Undo as a fill (one step of Ctrl+Z). The keyframes of the track of the selected
 * box are raised on the frame ruler (frame_ruler.js), as on the timeline of CVAT. Nothing shows for an image that is not a frame of a video. The
 * tracks are read again on each frame of the video and once a track given here is saved, so the list, the number of
 * "New track" and the keyframes follow what was saved; a track made here counts until the server has it (#4432), and
 * leaves the list once no box of the frame it was made on holds it (#4501). */
import { api } from '../../shell/api.js';
import { confirmDialog } from '../../shell/dialogs.js';
import { el, fill } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { toast, toastError } from '../../shell/toast.js';
import { isPrediction } from '../common/labels.js';
import { listPath } from './annotator_queue.js';
import { confirmedAt, fillReport, followReport, isFilled, keyframesOn, newTrack, trackChoices, trackedAt, trackOption, trackRef } from './box_tracks.js';

/** The value of the option that gives the box a new track. */
const NEW_TRACK = 'new';

/** A follow toward the next frames of the video. */
const FORWARD = 'forward';

/** A follow toward the previous frames of the video. */
const BACKWARD = 'backward';

/** The keys of the follows, as the list of shortcuts shows them. */
const FOLLOW_KEYS = 'Shift + , / .';

/** How long the toast with Undo stays, in ms (as the class given to many images, bulk_class.js). */
const UNDO_MS = 8000;

/** How many images of the queue one read asks for after a fill. */
const REFRESH_PAGE = 100;

/**
 * @typedef {{id: string, video?: string|null, frame?: number|null}} TrackItem
 * @typedef {{label: string, bbox?: number[]|null, track?: number|null, interpolated?: boolean|null}} TrackLabel
 * @typedef {object} TrackOptions
 * @property {number} projectId The project.
 * @property {() => {task?: number|null, job?: number|null}} scope The queue of the screen (its task and job).
 * @property {() => TrackItem|null} current The image on screen.
 * @property {() => TrackLabel[]} labels The labels of the image on screen.
 * @property {() => number|null} selected The place of the selected label.
 * @property {() => boolean} editable Whether the shapes can change.
 * @property {(labels: TrackLabel[]) => boolean} replace Hands over the labels with the box changed (one change).
 * @property {{keys: (frames: number[]) => void}} ruler The frame ruler.
 * @property {() => Promise<void>} beforeFill Saves what waits, before the server fills from the saved keyframes.
 * @property {(ids: string[]) => Promise<void>|void} onChanged Told the frames a fill changed.
 * @property {import('./bulk_steps.js').BulkSteps} steps The changes of many frames Undo takes back (a fill is one).
 */

/**
 * Reads again the images of the queue whose labels changed elsewhere (a fill), a page at a time, and gives each its
 * new counts.
 * @param {number} projectId The project.
 * @param {Array<{id: string}>} items The images of the queue (changed in place).
 * @param {string[]} ids The images that changed.
 * @param {number} [page] How many images one read asks for.
 * @returns {Promise<void>} Once they are read.
 */
export async function refreshItems(projectId, items, ids, page = REFRESH_PAGE) {
  const byId = new Map(items.map((item) => [item.id, item]));
  const wanted = ids.filter((id) => byId.has(id));
  for (let from = 0; from < wanted.length; from += page) {
    const part = wanted.slice(from, from + page);
    const read = await api('GET', listPath(projectId, { task: null, job: null, ids: part }, 0, part.length));
    for (const fresh of read.items ?? []) if (byId.has(fresh.id)) Object.assign(/** @type {object} */ (byId.get(fresh.id)), fresh);
  }
}

/**
 * Waits while saves are on their way (a fill reads the keyframes as the server has them).
 * @param {() => boolean} busy Whether a save is still on its way.
 * @param {number} [pause] How long to wait between looks, in ms.
 * @param {number} [most] The most looks.
 * @returns {Promise<void>} Once nothing is on its way (or after the most looks).
 */
export async function waitSaves(busy, pause = 100, most = 100) {
  for (let look = 0; look < most && busy(); look += 1) await new Promise((resolve) => { setTimeout(resolve, pause); });
}

/**
 * Makes the Track group of the Shapes tab.
 * @param {TrackOptions} o How it works.
 * @returns {{element: HTMLElement, show: () => void, reload: () => Promise<void>, bindings: object[]}} The group:
 *   `show()` paints it for the selected box (and reads the tracks when another frame, video or queue is on screen);
 *   `reload()` reads the tracks again (a fill was undone); `bindings` are the keys of the follows.
 */
export function createTrackPanel(o) {
  const s = /** @type {any} */ ({ ...o, video: null, frame: null, known: [], server: [], made: new Map(), next: 1, busy: false, reading: 0 });
  s.title = el('span', {}, t('tracks.title'));
  s.note = el('span', { class: 'annot-track-note' }, ` · ${t('tracks.filled')}`);
  s.select = el('select', { id: 'annot-track-select', class: 'annot-track-select', onchange: () => chosen(s) });
  s.confirm = el('button', { type: 'button', class: 'btn small annot-track-confirm', title: t('tracks.filled_note'), onclick: () => confirmBox(s) }, t('tracks.confirm'));
  s.fill = el('button', { type: 'button', class: 'btn small annot-track-fill', title: t('tracks.fill_hint'), onclick: () => { void fillTrack(s); } }, t('tracks.fill'));
  s.back = el('button', { type: 'button', class: 'btn small annot-track-follow', 'data-direction': BACKWARD, title: t('tracks.follow_hint'), 'aria-keyshortcuts': 'Shift+Comma', onclick: () => { void followTrack(s, BACKWARD); } }, t('tracks.follow_back'));
  s.ahead = el('button', { type: 'button', class: 'btn small annot-track-follow', 'data-direction': FORWARD, title: t('tracks.follow_hint'), 'aria-keyshortcuts': 'Shift+Period', onclick: () => { void followTrack(s, FORWARD); } }, t('tracks.follow_ahead'));
  const legend = el('p', { class: 'annot-track-legend muted' },
    el('span', { class: 'annot-track-key' }, el('span', { class: 'annot-track-swatch', 'aria-hidden': 'true' }), t('tracks.legend_key')),
    el('span', { class: 'annot-track-key' }, el('span', { class: 'annot-track-swatch is-filled', 'aria-hidden': 'true' }), t('tracks.legend_filled')));
  s.element = el('fieldset', { class: 'annot-track', hidden: true },
    el('legend', { class: 'annot-track-title' }, s.title, s.note),
    el('div', { class: 'annot-track-row' }, el('label', { for: 'annot-track-select' }, t('tracks.object')), s.select),
    legend,
    el('div', { class: 'annot-track-actions' }, s.confirm, s.fill, s.back, s.ahead));
  return { element: s.element, show: () => show(s), reload: () => (s.video ? load(s) : Promise.resolve()), bindings: followBindings(s) };
}

/**
 * The address of the tracks of a video, in the queue of the screen.
 * @param {any} s The state of the group.
 * @param {string} video The video.
 * @param {string} [rest] What follows `/tracks` (the interpolation of a track).
 * @returns {string} The API path.
 */
function tracksPath(s, video, rest = '') {
  const { task = null, job = null } = s.scope();
  const q = new URLSearchParams();
  if (task !== null) q.set('task', String(task));
  if (job !== null) q.set('job', String(job));
  const query = rest || !q.size ? '' : `?${q}`;
  return `/projects/${s.projectId}/videos/${encodeURIComponent(video)}/tracks${rest}${query}`;
}

/**
 * Paints the group for the selected box, and reads the tracks when another frame, video or queue is on screen.
 * @param {any} s The state of the group.
 */
function show(s) {
  const item = s.current();
  const video = item?.video ? tracksPath(s, item.video) : null;
  const frame = video ? item.id : null;
  if (video !== s.video) {
    s.video = video;
    s.server = [];
    s.made = new Map();
    s.next = 1;
    merge(s);
  }
  if (frame !== s.frame) {
    s.frame = frame;
    if (video) void load(s);
  }
  paint(s);
}

/**
 * The tracks of the video as the server has them, with the tracks made here that it does not have yet.
 * @param {any} s The state of the group.
 */
function merge(s) {
  const have = new Set(s.server.map((/** @type {any} */ item) => item.track));
  s.known = [...s.server, ...[...s.made.values()].filter((item) => !have.has(item.track))];
}

/**
 * Forgets the tracks made here on the frame on screen that no box of it holds any more (given back, or its box deleted),
 * so the list does not offer a track that is nowhere (#4501). A track made on another frame is kept: its box is there.
 * @param {any} s The state of the group.
 * @param {number} frame The number of the frame on screen.
 * @param {TrackLabel[]} labels The labels of the frame on screen.
 */
function forgetUnheld(s, frame, labels) {
  const held = new Set(labels.map((label) => label.track ?? null));
  let gone = false;
  for (const [track, item] of s.made) {
    if (item.keyframes[0] === frame && !held.has(track)) {
      s.made.delete(track);
      gone = true;
    }
  }
  if (gone) merge(s);
}

/**
 * Reads the tracks of the video on screen (the last read wins).
 * @param {any} s The state of the group.
 * @returns {Promise<void>} Once read and painted.
 */
async function load(s) {
  const path = s.video;
  s.reading += 1;
  const mine = s.reading;
  try {
    const out = await api('GET', path);
    if (mine !== s.reading || path !== s.video) return;
    s.server = out.tracks ?? [];
    s.next = Math.max(out.next_track ?? 1, ...[...s.made.keys()].map((track) => track + 1));
    merge(s);
  } catch {
    return;   // the tracks of the boxes on screen still show; the next video reads them again
  }
  paint(s);
}

/**
 * The selected box, when it is a box of the person on a frame of a video.
 * @param {any} s The state of the group.
 * @returns {{item: TrackItem, place: number, label: TrackLabel}|null} The frame, the place and the label.
 */
function selectedBox(s) {
  const item = s.current();
  const place = s.selected();
  const label = place === null ? null : s.labels()[place];
  if (!item?.video || !label || !Array.isArray(label.bbox) || isPrediction(label)) return null;
  return { item, place, label };
}

/**
 * Writes the group: the tracks to choose from, the mark of a filled box, the buttons and the keyframes on the ruler.
 * @param {any} s The state of the group.
 */
function paint(s) {
  const box = selectedBox(s);
  s.element.hidden = !box;
  const labels = s.labels();
  const item = s.current();
  if (item?.video) forgetUnheld(s, item.frame ?? 0, labels);
  s.ruler.keys(box ? keyframesOn(s.known, box.label.track ?? null, box.item.frame ?? 0, labels) : []);
  if (!box) return;
  fill(s.select,
    el('option', { value: '' }, t('tracks.none')),
    ...trackChoices(s.known, labels, box.place).map((item) => el('option', { value: String(item.track) }, trackOption(item))),
    el('option', { value: NEW_TRACK }, t('tracks.new')));
  s.select.value = box.label.track ? String(box.label.track) : '';
  const filled = isFilled(box.label);
  s.note.hidden = !filled;
  s.confirm.hidden = !filled;
  s.fill.hidden = !box.label.track;
  const off = s.busy || !s.editable();
  s.select.disabled = off;
  s.confirm.disabled = off;
  s.fill.disabled = off;
  for (const button of [s.back, s.ahead]) {
    button.hidden = !box.label.track || filled;   // a keyframe only: a box a person drew or confirmed
    button.disabled = off;
  }
}

/**
 * Gives the selected box the track the person chose (none, one of the list or a new one), then saves it and reads
 * the tracks again. A new track counts at once: its number is not offered again on another frame (#4432).
 * @param {any} s The state of the group.
 */
function chosen(s) {
  const box = selectedBox(s);
  if (!box) return;
  const value = s.select.value;
  const track = value === '' ? null : value === NEW_TRACK ? newTrack(s.next, s.labels()) : Number(value);
  if (!s.replace(trackedAt(s.labels(), box.place, track))) return;
  if (value === NEW_TRACK && track !== null) {
    s.made.set(track, { track, label: box.label.label, keyframes: [box.item.frame ?? 0], filled: 0 });
    s.next = Math.max(s.next, track + 1);
    merge(s);
  }
  void saved(s);
}

/**
 * Saves what waits and reads the tracks again, after a track was given to a box.
 * @param {any} s The state of the group.
 * @returns {Promise<void>} Once read.
 */
async function saved(s) {
  try {
    await s.beforeFill();
  } catch {
    return;   // the save says why; the next frame reads the tracks again
  }
  await load(s);
}

/**
 * Confirms the selected filled box as it is: it is a keyframe of its track from now on.
 * @param {any} s The state of the group.
 */
function confirmBox(s) {
  const box = selectedBox(s);
  if (box && isFilled(box.label)) s.replace(confirmedAt(s.labels(), box.place));
}

/**
 * Turns the controls off while a track fills, and back on.
 * @param {any} s The state of the group.
 * @param {boolean} on Whether it works.
 */
function setBusy(s, on) {
  s.busy = on;
  paint(s);
}

/**
 * Asks, then fills the track of the selected box between its keyframes, in the queue of the screen.
 * @param {any} s The state of the group.
 * @returns {Promise<void>} Once filled (or the person said no).
 */
async function fillTrack(s) {
  const box = selectedBox(s);
  const track = box?.label.track;
  if (!box || !track || s.busy) return;
  const yes = await confirmDialog({
    title: t('tracks.fill_title', { track: trackRef(track) }),
    text: t('tracks.fill_body', { name: box.label.label, track: trackRef(track) }),
    confirmLabel: t('tracks.fill_action'),
    danger: false,
  });
  if (!yes) return;
  setBusy(s, true);
  try {
    await s.beforeFill();
    const { task = null, job = null } = s.scope();
    const done = await api('POST', tracksPath(s, /** @type {string} */ (box.item.video), `/${track}/interpolate`), { json: { task, job } });
    if (done.ids?.length) await s.onChanged(done.ids);
    s.steps.add(done.undo ?? '', done.ids ?? []);
    toast(stepToast(s, fillReport(done), done.undo), 'success', UNDO_MS);
    await load(s);
  } catch (err) {
    toastError(err);
  } finally {
    setBusy(s, false);
  }
}

/**
 * The toast after a fill or a follow: what it did, and Undo when it changed frames (the same step as Ctrl+Z,
 * bulk_steps.js).
 * @param {any} s The state of the group.
 * @param {string} text What it did.
 * @param {string} [undo] The token of its Undo; empty or missing when nothing changed.
 * @returns {string|HTMLElement} The text, with Undo.
 */
function stepToast(s, text, undo) {
  if (!undo) return text;
  return el('span', { class: 'annot-track-toast' }, text, ' ', s.steps.button(undo, 'annot-track-undo'));
}

/**
 * The keys of the follows: Shift + , follows back and Shift + . follows ahead, as , and . open the previous and the
 * next frame; they work while the buttons show (a keyframe of a track is selected).
 * @param {any} s The state of the group.
 * @returns {object[]} The bindings.
 */
function followBindings(s) {
  return [{
    id: 'tracks.follow', codes: ['Comma', 'Period'], shift: true, label: FOLLOW_KEYS, listLabel: () => (s.current()?.video ? FOLLOW_KEYS : ''),
    when: () => !s.element.hidden && !s.ahead.hidden && !s.ahead.disabled, description: () => t('tracks.key_follow'),
    handler: (/** @type {KeyboardEvent} */ event) => { void followTrack(s, event.code === 'Period' ? FORWARD : BACKWARD); },
  }];
}

/**
 * Follows the box of the selected keyframe through the previous or the next frames of the queue, saving first; the
 * toast says what it did, with Undo.
 * @param {any} s The state of the group.
 * @param {string} direction `forward` or `backward`.
 * @returns {Promise<void>} Once followed (or refused).
 */
async function followTrack(s, direction) {
  const box = selectedBox(s);
  const track = box?.label.track;
  if (!box || !track || isFilled(box.label) || s.busy || !s.editable()) return;
  setBusy(s, true);
  try {
    await s.beforeFill();
    const { task = null, job = null } = s.scope();
    const body = { image_id: box.item.id, direction, task, job };
    const done = await api('POST', tracksPath(s, /** @type {string} */ (box.item.video), `/${track}/follow`), { json: body });
    if (done.ids?.length) await s.onChanged(done.ids);
    s.steps.add(done.undo ?? '', done.ids ?? []);
    toast(stepToast(s, followReport(done), done.undo), done.filled ? 'success' : 'info', UNDO_MS);
    await load(s);
  } catch (err) {
    toastError(err);
  } finally {
    setBusy(s, false);
  }
}
