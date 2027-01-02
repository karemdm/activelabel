// @ts-check
/* The changes of many frames at once in the Undo of the annotator (#4496): the class given to a range of frames
 * (frame_range.js, #4361) and the boxes filled between the keyframes of a track (track_panel.js, #4362). Each is one
 * step, put back with the token the server gave (POST /projects/{id}/labels/bulk/undo, one write), by Ctrl+Z in its
 * turn among the saves of the session (as a check of the labels, annotator_check.js) or by the Undo of its toast;
 * either way the other is spent. A step is not redone. */
import { api } from '../../shell/api.js';
import { el } from '../../shell/dom.js';
import { t, tn } from '../../shell/i18n.js';
import { closeToastsWith, toast, toastError } from '../../shell/toast.js';

/**
 * One change of many frames: its undo token, the frames it changed and how many saves Undo could take back when it
 * was made.
 * @typedef {{token: string, ids: string[], depth: number}} BulkStep
 */

/**
 * @typedef {object} BulkSteps
 * @property {(token: string, ids: string[]) => void} add Keeps a change for Undo (nothing for an empty token).
 * @property {() => boolean} canUndo Whether Ctrl+Z takes a change back now.
 * @property {() => boolean} undoLast Ctrl+Z: takes back the last change when no save came after it.
 * @property {(token: string) => Promise<boolean>} undo Takes one change back.
 * @property {(token: string, name?: string) => HTMLButtonElement} button The Undo of the toast of a change.
 */

/**
 * Makes the steps of the annotator of one project.
 * @param {object} o How it works.
 * @param {number} o.projectId The project.
 * @param {() => number} o.depth How many saves Undo of the session can take back now.
 * @param {(ids: string[]) => Promise<void>|void} o.onUndone Told the frames a change taken back wrote again.
 * @param {() => void} [o.undoable] Told when Undo has one step more or less (the Undo button follows).
 * @returns {BulkSteps} The steps.
 */
export function createBulkSteps(o) {
  const s = { ...o, past: /** @type {BulkStep[]} */ ([]) };
  return {
    add: (token, ids) => add(s, token, ids),
    canUndo: () => lastStep(s) !== null,
    undoLast: () => undoLast(s),
    undo: (token) => undo(s, token),
    button: (token, name = '') => undoButton(s, token, name),
  };
}

/**
 * Keeps a change for Undo.
 * @param {any} s The state of the steps.
 * @param {string} token The undo token the server gave ("" when nothing changed).
 * @param {string[]} ids The frames it changed.
 */
function add(s, token, ids) {
  if (!token) return;
  s.past.push({ token, ids, depth: s.depth() });
  s.undoable?.();
}

/**
 * The change Ctrl+Z takes back now: the last one, when no save came after it.
 * @param {any} s The state of the steps.
 * @returns {BulkStep|null} The change, or null when Undo goes to the saves.
 */
function lastStep(s) {
  while (s.past.length && s.past.at(-1).depth > s.depth()) s.past.pop();   // the saves it came after were undone
  const last = s.past.at(-1);
  return last && last.depth === s.depth() ? last : null;
}

/**
 * Ctrl+Z: the last change is taken back when it is the last one, with its toast closed.
 * @param {any} s The state of the steps.
 * @returns {boolean} Whether a change is taken back (else Undo goes to the saves).
 */
function undoLast(s) {
  const last = lastStep(s);
  if (!last) return false;
  void undo(s, last.token);
  return true;
}

/**
 * Takes one change back in one write; a frame edited since refuses it (nothing is written) and the change is gone.
 * @param {any} s The state of the steps.
 * @param {string} token The undo token.
 * @returns {Promise<boolean>} Whether it was taken back.
 */
async function undo(s, token) {
  const at = s.past.findIndex((/** @type {BulkStep} */ step) => step.token === token);
  const step = at >= 0 ? s.past.splice(at, 1)[0] : null;
  s.undoable?.();
  try {
    const r = await api('POST', `/projects/${s.projectId}/labels/bulk/undo`, { json: { token } });
    closeToastsWith(`[data-undo="${token}"]`);   // its Undo is spent
    await s.onUndone(Object.keys(r.revisions ?? {}));
    toast(tn('annotator.bulk_undone', r.restored ?? 0), 'success');
    return true;
  } catch (err) {
    const status = /** @type {{status?: number}} */ (err).status;
    if (status === 404 || status === 409) closeToastsWith(`[data-undo="${token}"]`);   // refused for good
    else if (step) { s.past.splice(at, 0, step); s.undoable?.(); }   // a failed call can be tried again
    toastError(err);
    return false;
  }
}

/**
 * The Undo of the toast of a change.
 * @param {any} s The state of the steps.
 * @param {string} token The undo token.
 * @param {string} name A class to add to the button.
 * @returns {HTMLButtonElement} The button.
 */
function undoButton(s, token, name) {
  const button = /** @type {HTMLButtonElement} */ (el('button', { type: 'button', class: `btn small ${name}`.trim(), 'data-undo': token, onclick: () => {
    button.disabled = true;
    void undo(s, token).then(() => { button.disabled = false; });
  } }, t('annotator.undo')));
  return button;
}
