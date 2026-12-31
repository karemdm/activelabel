// @ts-check
/* Step 4, Data split: "Revert to the version" for the images that changed after a dataset version (#4134). One
 * image or all of them go back as the version froze them, after a confirmation that says how many images change and
 * how; the toast that follows has Undo, which gives each image what it had unless it changed since (the undo of a
 * batch of the Continuous Learning app: its `undoneText` says how many came back and how many were kept). */
import { api } from '../../shell/api.js';
import { confirmDialog } from '../../shell/dialogs.js';
import { el } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';
import { closeToast, toast, toastError } from '../../shell/toast.js';

/** How long the toast with Undo stays. */
export const UNDO_MS = 10000;
/** The kinds whose labels go back to the version's. */
const LABEL_KINDS = ['changed_images', 'added', 'removed'];

/**
 * @typedef {{id: string, name: string, kind: string, revision: string}} ChangedImage
 * @typedef {{projectId: number, reload?: () => unknown}} RevertStep
 */

/**
 * The images a revert can change: a new image has nothing to go back to.
 * @param {ChangedImage[]} images The images that changed.
 * @returns {ChangedImage[]} Those that can go back.
 */
export const revertable = (images) => images.filter((x) => x.kind !== 'outside');

/**
 * What the revert does to the images, one line per way: labels back, excluded images restored, restored ones excluded again.
 * @param {ChangedImage[]} images The images to revert.
 * @returns {string[]} The lines (the ways without images left out).
 */
export function revertLines(images) {
  const count = (pick) => images.filter(pick).length;
  const labels = count((x) => LABEL_KINDS.includes(x.kind));
  const restore = count((x) => x.kind === 'excluded');
  const exclude = count((x) => x.kind === 'restored');
  return [
    labels ? tn('ds.revert_does_labels', labels, { n: num(labels) }) : '',
    restore ? tn('ds.revert_does_restore', restore, { n: num(restore) }) : '',
    exclude ? tn('ds.revert_does_exclude', exclude, { n: num(exclude) }) : '',
  ].filter(Boolean);
}

/**
 * How an undo went: how many images came back and how many changed since and were kept (the CL's `undoneText`).
 * @param {{undone: number, kept: number}} out The answer of the undo.
 * @returns {string} The sentence.
 */
export function undoneText(out) {
  const back = tn('ds.revert_undone', out.undone, { n: num(out.undone) });
  return out.kept > 0 ? `${back} ${tn('ds.revert_kept', out.kept, { n: num(out.kept) })}` : back;
}

/**
 * The toast after a revert, with Undo when something changed.
 * @param {RevertStep} step The step.
 * @param {number} version The version.
 * @param {{labels: number, restored: number, excluded: number, undo: string}} result The answer of the revert.
 * @param {() => unknown} done What to do once the images changed again (read the list and the counts again).
 * @returns {string|HTMLElement} The text alone, or the text with the Undo button.
 */
export function revertToast(step, version, result, done) {
  const changed = result.labels + result.restored + result.excluded;
  if (!changed || !result.undo) return t('ds.revert_nothing');
  const text = tn('ds.reverted', changed, { n: num(changed), version: num(version) });
  const button = el('button', { type: 'button', class: 'btn small', 'data-act': 'undo', onclick: () => undoRevert(step, result.undo, button, done) }, t('bulk.undo'));
  return el('span', { class: 'bulk-toast' }, text, ' ', button);
}

/**
 * Takes the revert back.
 * @param {RevertStep} step The step.
 * @param {string} token The token of the undo.
 * @param {HTMLButtonElement} button The Undo button, off while it works.
 * @param {() => unknown} done What to do once the images changed again.
 * @returns {Promise<void>}
 */
export async function undoRevert(step, token, button, done) {
  button.disabled = true;
  try {
    const out = await api('POST', `/projects/${step.projectId}/datasets/revert/undo`, { json: { token } });
    closeToast(button);   // its Undo is spent
    toast(undoneText(out), 'success', 5000);
    done();
  } catch (err) { button.disabled = false; toastError(err); }
}

/**
 * Asks, then puts the images back as the version froze them; the toast that follows has Undo.
 * @param {RevertStep} step The step.
 * @param {number} version The version.
 * @param {ChangedImage[]} images The images to revert (the new ones are left out).
 * @param {() => unknown} done What to do once the images changed (read the list and the counts again).
 * @returns {Promise<boolean>} Whether the revert was made.
 */
export async function revertImages(step, version, images, done) {
  const going = revertable(images);
  if (!going.length) return false;
  const ids = going.map((x) => x.id);
  const revisions = Object.fromEntries(going.map((x) => [x.id, x.revision]));
  /** @type {any} */
  let result = null;
  try {
    const ok = await confirmDialog({
      title: t('ds.revert_title', { n: num(version) }),
      text: tn('ds.revert_text', ids.length, { n: num(ids.length), version: num(version) }),
      lines: revertLines(going),
      confirmLabel: tn('ds.revert_confirm', ids.length, { n: num(ids.length) }),
      danger: false,
      work: async () => { result = await api('POST', `/projects/${step.projectId}/datasets/${version}/revert`, { json: { ids, revisions } }); },
    });
    if (!ok || !result) return false;
  } catch (err) {
    toastError(err);
    done();   // an image changed since the list was read: the list is read again
    return false;
  }
  toast(revertToast(step, version, result, done), 'success', UNDO_MS);
  done();
  return true;
}
