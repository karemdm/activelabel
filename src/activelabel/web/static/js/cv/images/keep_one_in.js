// @ts-check
/* "Keep 1 in N" of the selection bar of the gallery (#4295, as in Continuous Learning): for each video among the
 * selected images, the first frame stays and then one in every N, in the order of the frames; the others are excluded
 * as Exclude does (reason video_thin), so the Excluded filter lists them and Restore brings them back. The dialog asks
 * the server what a choice of N does before anything changes; once done, the toast offers Undo. */
import { excludeWithUndo } from './bulk_exclude.js';
import { api } from '../../shell/api.js';
import { openModal } from '../../shell/dialogs.js';
import { el } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';

/** N the dialog starts with. */
export const EVERY_DEFAULT = 3;
const EVERY_MIN = 2;
const EVERY_MAX = 100;
/** Milliseconds after the last change of N before the count is asked again. */
const RECOUNT_DELAY = 250;

/**
 * The state of the dialog.
 * @typedef {object} KeepView
 * @property {number} projectId The project.
 * @property {string[]} ids The selected images.
 * @property {HTMLInputElement} input N.
 * @property {HTMLElement} status What N does.
 * @property {HTMLElement} failure Why the server refused.
 * @property {HTMLButtonElement} confirm The button that excludes.
 * @property {number} left The frames N leaves out (0 until counted).
 * @property {number|null} counted The N of the count shown, null while it is not (what Confirm applies, #4386).
 * @property {number} token The last count asked (an answer a newer one overtook is dropped).
 */

/**
 * Whether the selection may hold frames of a video: a selected image of the page read from a video, or selected images
 * whose page is not read (after "Select all").
 * @param {string[]} selected The selected ids.
 * @param {{id: string, video?: string}[]} items The images of the page read.
 * @returns {boolean} True when the action is offered.
 */
export function mayHoldFrames(selected, items) {
  const byId = new Map(items.map((item) => [item.id, item]));
  return selected.some((id) => !byId.has(id) || !!(byId.get(id) || {}).video);
}

/**
 * Reads N from its field and marks it when it is wrong.
 * @param {HTMLInputElement} input The field.
 * @returns {number|null} N, or null when it is not a whole number from 2 to 100.
 */
export function everyOf(input) {
  const every = Number(input.value);
  const ok = input.value.trim() !== '' && Number.isInteger(every) && every >= EVERY_MIN && every <= EVERY_MAX;
  if (ok) input.removeAttribute('aria-invalid');
  else input.setAttribute('aria-invalid', 'true');
  return ok ? every : null;
}

/**
 * Says what the choice of N does.
 * @param {{videos: number, frames: number, kept: number, left_out: number}} answer The count of the server.
 * @returns {string} The sentence.
 */
export function countText(answer) {
  if (!answer.frames) return t('thin.none');
  return t('thin.count', { frames: num(answer.frames), videos: num(answer.videos), kept: num(answer.kept), left: num(answer.left_out) });
}

/**
 * Writes the button that excludes: how many frames go, and off while none would.
 * @param {KeepView} view The dialog.
 */
function paintConfirm(view) {
  view.confirm.disabled = view.left === 0;
  view.confirm.textContent = view.left > 0 ? tn('thin.confirm', view.left, { n: num(view.left) }) : t('thin.confirm_none');
}

/**
 * Asks the server what N does and shows it.
 * @param {KeepView} view The dialog.
 * @returns {Promise<void>} Settles once shown.
 */
export async function recount(view) {
  view.failure.textContent = '';
  view.left = 0;
  view.counted = null;
  paintConfirm(view);
  const every = everyOf(view.input);
  if (every === null) { view.status.textContent = t('thin.invalid'); return; }
  const mine = ++view.token;
  try {
    const answer = await api('POST', `/projects/${view.projectId}/images/keep-one-in`, { json: { ids: view.ids, every } });
    if (mine !== view.token) return;
    view.status.textContent = countText(answer);
    view.left = answer.left_out;
    view.counted = every;
    paintConfirm(view);
  } catch (err) {
    if (mine === view.token) view.failure.textContent = err.message;
  }
}

/**
 * Opens the dialog for the selected images.
 * @param {{projectId: number, ids: string[], done: () => unknown}} o The project, the selected images and what runs
 *   after the frames are excluded (and after an undo).
 * @returns {KeepView} The state of the dialog.
 */
export function openKeepOneIn(o) {
  const input = /** @type {HTMLInputElement} */ (el('input', { type: 'number', id: 'thin-every', inputmode: 'numeric', min: String(EVERY_MIN), max: String(EVERY_MAX), step: '1', value: String(EVERY_DEFAULT) }));
  const confirm = /** @type {HTMLButtonElement} */ (el('button', { type: 'submit', value: 'ok', class: 'btn primary', 'data-act': 'confirm-thin' }));
  /** @type {KeepView} */
  const view = {
    projectId: o.projectId, ids: o.ids, input, confirm, left: 0, counted: null, token: 0,
    status: el('p', { class: 'thin-count', id: 'thin-count', role: 'status' }),
    failure: el('p', { class: 'field-error', role: 'alert' }),
  };
  const cancel = el('button', { type: 'button', class: 'btn', onclick: () => dlg.close('cancel') }, t('common.cancel'));
  const dlg = /** @type {HTMLDialogElement} */ (el('dialog', { class: 'dialog', 'aria-label': t('thin.title') },
    el('form', { method: 'dialog', class: 'dialog-body' },
      el('h2', null, t('thin.title')),
      el('p', null, t('thin.body')),
      el('div', { class: 'field' }, el('label', { for: 'thin-every' }, t('thin.every')), input),
      view.status,
      el('p', { class: 'muted' }, t('thin.restore')),
      view.failure,
      el('div', { class: 'form-actions' }, cancel, confirm))));
  let timer = 0;
  input.addEventListener('input', () => {
    view.left = 0;   // the count shown is of the old N: Confirm waits for the new one (#4386)
    view.counted = null;
    view.token += 1;   // an answer still on its way is of the old N
    paintConfirm(view);
    clearTimeout(timer); timer = window.setTimeout(() => recount(view), RECOUNT_DELAY);
  });
  dlg.addEventListener('close', () => {
    clearTimeout(timer);
    dlg.remove();
    if (dlg.returnValue === 'ok') applyKeepOneIn(view, o.done);
  });
  document.body.appendChild(dlg);
  openModal(dlg);
  input.focus();
  recount(view);
  return view;
}

/**
 * Excludes the frames N leaves out, then offers Undo in a toast.
 * @param {KeepView} view The dialog.
 * @param {() => unknown} done What runs after (and after an undo).
 * @returns {Promise<boolean>} True when the frames were excluded.
 */
export async function applyKeepOneIn(view, done) {
  const every = view.counted;   // the N of the count the person saw, not what the field says now
  if (every === null) return false;
  return excludeWithUndo({
    projectId: view.projectId, done, text: 'images.excluded_n',   // View excluded of the gallery restores them (#4597)
    send: () => api('POST', `/projects/${view.projectId}/images/keep-one-in`, { json: { ids: view.ids, every, apply: true } }),
  });
}
