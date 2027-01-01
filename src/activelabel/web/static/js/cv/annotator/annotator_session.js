// @ts-check
/* The saving of the full-screen annotator (#1419). Labels are written only through PUT .../images/{id}/labels with
 * the revision they were read at (annotations/edit.py `save_image_labels`): nothing is kept in the browser beyond the
 * images already read, and nothing goes to CVAT. The saves run one after the other, so a quick series of keys never
 * sends an old revision. Every save can be undone and redone, in the order it was made, also from another image.
 * A 409 `labels_changed` (the image changed somewhere else) overwrites nothing: the state becomes `conflict` and the
 * refused labels are kept until the person picks the saved ones or theirs (#1668); a failed call keeps what was not
 * saved so "Try again" sends it. When the page is left the saves still go (`leave`: fetch keepalive). */
import { api } from '../../shell/api.js';

/**
 * The state of the saving, as the top bar shows it.
 * @typedef {'idle'|'saving'|'saved'|'failed'|'conflict'} SaveState
 */

/**
 * The labels of one image, whether it is annotated (false: an empty list is "not annotated yet", not "no objects",
 * #3522), whether its shapes are still in progress (#3563) and the revision they were read at.
 * @typedef {{labels: Array<{label: string}>, annotated: boolean, in_progress?: boolean, revision: string, history?: any}} ImageData
 */

/**
 * A change kept for Undo and Redo: the image, its labels before and after, whether it was annotated on each side
 * (an empty list either "no objects" or "not annotated", #3522) and whether it was in progress (#3563).
 * @typedef {{id: string, before: Array<{label: string}>, after: Array<{label: string}>, marks?: {before: boolean, after: boolean}, progress?: {before: boolean, after: boolean}, failed?: boolean}} Change
 */

/**
 * Makes the saving of one project.
 * @param {object} o How it works.
 * @param {number|string} o.projectId The project.
 * @param {typeof api} [o.call] How the API is called (a stand-in in tests).
 * @param {(state: SaveState, imageId: string|null) => void} [o.onState] Told each time the state changes, with the
 *   image the state is about.
 * @param {(imageId: string, data: ImageData) => void} [o.onSaved] Told after each save, with what the server kept.
 * @returns {{
 *   read: (imageId: string, again?: boolean) => Promise<ImageData>,
 *   save: (imageId: string, labels: Array<{label: string}>, annotated?: boolean, complete?: boolean) => Promise<boolean>,
 *   undo: () => Promise<string|null>,
 *   redo: () => Promise<string|null>,
 *   retry: () => Promise<boolean>,
 *   refused: () => {id: string, labels: Array<{label: string}>}|null,
 *   keepMine: (labels?: Array<{label: string}>) => Promise<boolean>,
 *   keepSaved: () => Promise<{id: string, data: ImageData}|null>,
 *   unsaved: () => boolean,
 *   leave: () => void,
 *   forget: () => void,
 *   state: () => SaveState,
 *   cached: (imageId: string) => ImageData|null,
 *   queued: () => number,
 *   canUndo: () => boolean,
 *   canRedo: () => boolean,
 *   depth: () => number,
 * }} `read`: the labels of an image (from the server once, or `again`); `save`: writes the labels of an image and
 *   says whether it worked (`annotated` false with no labels: back to "not annotated", #3522; `complete` true:
 *   finished, false: in progress, left out: as it was, #3563); `undo`/`redo`: put back the labels before/after the last change and give its image
 *   (null when there is nothing to do or it failed); `retry`: sends again what failed; `refused`: the image and labels
 *   a conflict refused; `keepMine`: sends them (or the `labels` given, both versions joined, #3567) over what is saved now (an undoable change); `keepSaved`: drops them and
 *   reads the image as it is saved; `cached`: what was read or saved of an image (null when not read yet, #4245); `unsaved`: whether something is waiting, failed or refused; `leave`: the page goes,
 *   the next saves are sent so that they finish without it; `forget`: drops what was read, so the next
 *   read asks the server (labels were written by something else, as the suggestions of the neighbors); `queued`: how many saves are
 *   waiting or running (the one that just finished still counts in `onSaved`); `depth`: how many changes Undo can take
 *   back (a check of the labels keeps its turn among them, #4077).
 */
export function createSession({ projectId, call = api, onState = () => {}, onSaved = () => {} }) {
  const s = {
    projectId, call, onState, onSaved,
    data: /** @type {Map<string, ImageData>} */ (new Map()),
    past: /** @type {Change[]} */ ([]),
    future: /** @type {Change[]} */ ([]),
    chain: Promise.resolve(true),
    state: /** @type {SaveState} */ ('idle'),
    pending: /** @type {{id: string, labels: Array<{label: string}>, record: string, annotated: boolean, complete?: boolean}|null} */ (null),
    refused: /** @type {{id: string, labels: Array<{label: string}>}|null} */ (null),
    queued: 0,
    leaving: false,
  };
  return {
    read: (imageId, again = false) => read(s, imageId, again),
    save: (imageId, labels, annotated = true, complete = undefined) => queue(s, imageId, labels, 'new', annotated, complete),
    undo: () => travel(s, s.past, s.future, 'before'),
    redo: () => travel(s, s.future, s.past, 'after'),
    forget: () => { s.data.clear(); },
    retry: () => (s.pending ? queue(s, s.pending.id, s.pending.labels, s.pending.record, s.pending.annotated, s.pending.complete) : Promise.resolve(false)),
    refused: () => s.refused,
    keepMine: (labels) => keepMine(s, labels),
    keepSaved: () => keepSaved(s),
    unsaved: () => s.queued > 0 || s.pending !== null || s.refused !== null,
    leave: () => { s.leaving = true; },
    state: () => s.state,
    cached: (imageId) => s.data.get(imageId) ?? null,
    queued: () => s.queued,
    canUndo: () => s.past.length > 0,
    canRedo: () => s.future.length > 0,
    depth: () => s.past.length,
  };
}

/** The largest body sent with fetch keepalive (browsers allow 64 KiB in all); a larger one is sent as usual. */
const KEEPALIVE_MAX = 60000;

/**
 * The address of the labels of an image.
 * @param {{projectId: number|string}} s The state of the session.
 * @param {string} imageId The image.
 * @returns {string} The address under the API.
 */
const path = (s, imageId) => `/projects/${s.projectId}/images/${encodeURIComponent(imageId)}/labels`;

/**
 * Sets the state and tells the page.
 * @param {*} s The state of the session.
 * @param {SaveState} state The new state.
 * @param {string|null} imageId The image the state is about.
 */
function setState(s, state, imageId) {
  s.state = state;
  s.onState(state, imageId);
}

/**
 * The labels of an image: read from the server the first time, or again after a conflict (whose state stays until
 * the refused labels are settled).
 * @param {*} s The state of the session.
 * @param {string} imageId The image.
 * @param {boolean} again Whether to ask the server even when the image was read.
 * @returns {Promise<ImageData>} Its labels and revision.
 */
async function read(s, imageId, again) {
  const known = s.data.get(imageId);
  if (known && !again) return known;
  const answer = await s.call('GET', `${path(s, imageId)}?schema=false`);   // the classes came with the project (#1957)
  const data = { labels: answer.labels || [], annotated: answer.annotated ?? true, in_progress: Boolean(answer.in_progress), revision: answer.revision, ...(answer.history ? { history: answer.history } : {}) };
  s.data.set(imageId, data);
  if (again && s.state === 'conflict' && !s.refused) setState(s, 'idle', imageId);
  return data;
}

/**
 * Puts a save after the ones already running.
 * @param {*} s The state of the session.
 * @param {string} imageId The image.
 * @param {Array<{label: string}>} labels The labels to write.
 * @param {string} record `new` (a change: undo history, redo cleared) or `none`.
 * @param {boolean} [annotated] False with no labels: the image goes back to "not annotated" (#3522).
 * @param {boolean} [complete] True: finished; false: in progress; left out: as it was (#3563).
 * @returns {Promise<boolean>} Whether the save worked.
 */
function queue(s, imageId, labels, record, annotated = true, complete = undefined) {
  const change = record === 'new' ? note(s, imageId) : null;
  return run(s, () => write(s, imageId, labels, record, annotated, complete, change));
}

/**
 * Runs a write after the ones already queued.
 * @param {*} s The state of the session.
 * @param {() => Promise<boolean>} job The write.
 * @returns {Promise<boolean>} Whether it worked.
 */
function run(s, job) {
  s.queued += 1;
  s.chain = s.chain.then(job).finally(() => { s.queued -= 1; });
  return s.chain;
}

/**
 * Puts a change on the undo list when it is made, before its save comes back, so Ctrl+Z always takes back the last
 * change (#4364); its labels before and after are filled in when the save comes back.
 * @param {*} s The state of the session.
 * @param {string} imageId The image changed.
 * @returns {Change} The change, still without its labels.
 */
function note(s, imageId) {
  const change = { id: imageId, before: [], after: [] };
  s.past.push(change);
  s.future = [];
  return change;
}

/**
 * Takes a change whose save failed off the undo and redo lists.
 * @param {*} s The state of the session.
 * @param {Change} change The change.
 */
function drop(s, change) {
  change.failed = true;
  for (const list of [s.past, s.future]) {
    const at = list.lastIndexOf(change);
    if (at >= 0) list.splice(at, 1);
  }
}

/**
 * Writes the labels of one image with the revision read, and keeps the change for Undo.
 * @param {*} s The state of the session.
 * @param {string} imageId The image.
 * @param {Array<{label: string}>} labels The labels to write.
 * @param {string} record `new` or `none`, as for `queue`.
 * @param {boolean} annotated As for `queue`.
 * @param {boolean|undefined} complete As for `queue`.
 * @param {Change|null} [change] The change already on the undo list (`new`), filled in here.
 * @returns {Promise<boolean>} Whether it worked (a conflict or a failure leaves the state to say so).
 */
async function write(s, imageId, labels, record, annotated, complete, change = null) {
  setState(s, 'saving', imageId);
  try {
    const before = await read(s, imageId, false);
    const json = { labels, revision: before.revision, ...(annotated ? {} : { annotated }), ...(complete === undefined ? {} : { complete }) };
    const answer = await s.call('PUT', path(s, imageId), { json, keepalive: s.leaving && JSON.stringify(json).length < KEEPALIVE_MAX });
    const data = { labels: answer.labels || labels, annotated: answer.annotated ?? (annotated || labels.length > 0), in_progress: Boolean(answer.in_progress), revision: answer.revision, ...(answer.history ? { history: answer.history } : {}) };
    s.data.set(imageId, data);
    s.pending = null;
    if (change) {
      Object.assign(change, { before: before.labels, after: data.labels, marks: { before: before.annotated ?? true, after: data.annotated }, progress: { before: Boolean(before.in_progress), after: data.in_progress } });
    }
    setState(s, 'saved', imageId);
    s.onSaved(imageId, data);
    return true;
  } catch (err) {
    const failure = /** @type {{status?: number, code?: string|null}} */ (err);
    const conflict = failure.status === 409 && failure.code === 'labels_changed';
    s.pending = conflict ? null : { id: imageId, labels, record, annotated, complete };
    if (conflict) s.refused = { id: imageId, labels };
    if (change) drop(s, change);
    setState(s, conflict ? 'conflict' : 'failed', imageId);
    return false;
  }
}

/**
 * Undo or redo: takes the last change of `from`, moves it to `to` at once and writes its `side`; a failed write puts
 * it back. Moving it before the write comes back lets a quick Redo find the change a pending Undo took, so every key
 * counts, in order, while another image loads (#3171). The labels are read when the write runs: a change whose own
 * save is still on its way is filled in by then, and one whose save failed writes nothing (#4364).
 * @param {*} s The state of the session.
 * @param {Change[]} from The changes to take from.
 * @param {Change[]} to Where a done change goes.
 * @param {'before'|'after'} side The labels to write: those before the change (undo) or after it (redo), with the
 *   "no objects" mark (#3522) and the "in progress" mark (#3563) of that side.
 * @returns {Promise<string|null>} The image of the change, or null when there was none or the write failed.
 */
async function travel(s, from, to, side) {
  const change = from.pop();
  if (!change) return null;
  to.push(change);
  const ok = await run(s, async () => !change.failed && write(s, change.id, change[side], 'none', change.marks?.[side] ?? true, change.progress ? !change.progress[side] : undefined));
  if (ok) return change.id;
  const at = to.lastIndexOf(change);
  if (at >= 0) to.splice(at, 1);
  if (!change.failed) from.push(change);
  return null;
}

/**
 * After a conflict: reads the image as it is saved now (its revision) and sends the refused labels over it.
 * @param {*} s The state of the session.
 * @param {Array<{label: string}>} [labels] What to send instead of the refused labels (both versions joined, #3567).
 * @returns {Promise<boolean>} Whether they were saved (false with nothing refused or when the read failed).
 */
async function keepMine(s, labels = undefined) {
  const mine = s.refused;
  if (!mine) return false;
  s.refused = null;
  try {
    await read(s, mine.id, true);
  } catch {
    s.refused = mine;
    return false;
  }
  return queue(s, mine.id, labels ?? mine.labels, 'new');
}

/**
 * After a conflict: drops the refused labels and reads the image as it is saved now.
 * @param {*} s The state of the session.
 * @returns {Promise<{id: string, data: ImageData}|null>} The image and what is saved, or null with nothing refused.
 */
async function keepSaved(s) {
  const mine = s.refused;
  if (!mine) return null;
  s.refused = null;
  const data = await read(s, mine.id, true);
  return { id: mine.id, data };
}
