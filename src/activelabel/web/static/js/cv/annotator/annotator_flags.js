// @ts-check
/* "Flag for review" in the annotator (#4078), as in Continuous Learning (components/label/label-flags.js and
 * components/flag-row.js): the Flagged badge beside the name of the image (its note in the tooltip), and in the Info
 * tab the flag section: an optional reason and "Flag for review", or, with the image flagged, when it was flagged and
 * its reason, with Unflag. Shift + M flags the image on screen, or takes its flag off, at once, with Undo in the
 * message. A flag is a "look at this again": it never changes a label nor what a model learns or measures. */
import { api } from '../../shell/api.js';
import { el, fill, icon } from '../../shell/dom.js';
import { fmtDateTime, t } from '../../shell/i18n.js';
import { closeToast, closeToastsWith, toast, toastError } from '../../shell/toast.js';

/** How long the message of a flag offers Undo (ms), as the check of Check labels. */
export const UNDO_MS = 6000;

/** Characters of the reason of a flag, as the server keeps it (labels/flags.py NOTE_MAX). */
export const NOTE_MAX = 200;

/**
 * The flag of an image, as the image list gives it.
 * @typedef {{note: string, at: string}} Flag
 */

/**
 * What the screen gives the flag.
 * @typedef {object} FlagScreen
 * @property {number} projectId The project.
 * @property {() => any|null} current The image on screen (its `flag` is kept up to date here).
 * @property {() => void} redraw Draws the queue and the Info tab again.
 */

/**
 * The text of the tooltip of the badge: the reason when there is one.
 * @param {Flag} flag The flag.
 * @returns {string} For example "Flagged: check the class".
 */
export const flagTitle = (flag) => (flag.note ? t('annotator.flag_badge_note', { note: flag.note }) : t('annotator.flag_badge'));

/**
 * The state written in the Info tab: when the image was flagged, and its reason.
 * @param {Flag} flag The flag.
 * @returns {string} For example "Flagged on 31 Dec 2026, 10:00: check the class".
 */
export function flagState(flag) {
  const when = fmtDateTime(flag.at);
  return flag.note ? t('annotator.flag_at_note', { when, note: flag.note }) : t('annotator.flag_at', { when });
}

/**
 * Makes the badge, the section of the Info tab and the key of the flag.
 * @param {FlagScreen} o What the screen gives.
 * @returns {{badge: HTMLElement, section: HTMLElement, paint: (meta: HTMLElement|null) => void,
 *   toggle: () => Promise<void>, bindings: import('../../shell/hotkeys.js').Binding[]}} The badge (put beside the
 *   name by `paint`), the section (under the rows of the Info tab), `paint` (after each change of the image),
 *   `toggle` (Shift + M) and the key.
 */
export function createFlag(o) {
  const f = /** @type {any} */ ({ o, saving: false, image: null });
  f.badge = el('span', { class: 'annot-flag-badge', role: 'img', hidden: true });
  f.state = el('p', { class: 'annot-flag-state' });
  f.label = el('label', { class: 'annot-flag-label', for: 'annot-flag-note' });
  f.note = el('input', { type: 'text', class: 'input small annot-flag-note', id: 'annot-flag-note', maxlength: String(NOTE_MAX), autocomplete: 'off', onkeydown: (/** @type {KeyboardEvent} */ e) => { if (e.key === 'Enter') { e.preventDefault(); void send(f, 'add', f.note.value); } } });
  f.addText = el('span');
  f.add = el('button', { type: 'button', class: 'btn small annot-flag-add', onclick: () => send(f, 'add', f.note.value) }, icon('flag', 16), f.addText);
  f.remove = el('button', { type: 'button', class: 'btn small annot-flag-remove', onclick: () => send(f, 'remove') });
  f.title = el('h3', { class: 'annot-flag-title' });
  f.form = el('div', { class: 'annot-flag-form' }, f.label, el('div', { class: 'annot-flag-row' }, f.note, f.add));
  f.section = el('section', { class: 'annot-flag' }, f.title, f.state, f.form, f.remove);
  const binding = { id: 'annotator.flag', codes: ['KeyM'], shift: true, label: 'Shift + M', description: () => t('annotator.key_flag'), handler: () => { void toggle(f); } };
  return { badge: f.badge, section: f.section, paint: (meta) => paint(f, meta), toggle: () => toggle(f), bindings: [binding] };
}

/**
 * Draws the badge (beside the name, in `meta`) and the section from the image on screen.
 * @param {any} f The state of the flag.
 * @param {HTMLElement|null} meta The line of the name of the image, redrawn with each image (null: leave the badge).
 */
function paint(f, meta) {
  const item = f.o.current();
  const flag = item?.flag ?? null;
  if ((item?.id ?? null) !== f.image) {
    f.image = item?.id ?? null;
    f.note.value = '';  // a reason typed for one image is not carried to the next (#4431)
  }
  f.badge.hidden = !flag;
  if (flag) {
    const title = flagTitle(flag);
    f.badge.title = title;
    f.badge.setAttribute('aria-label', title);
    fill(f.badge, icon('flag', 14), el('span', { class: 'annot-flag-text' }, t('annotator.flag_badge')));
  }
  meta?.querySelector('.annot-name')?.after(f.badge);
  f.section.hidden = !item;
  f.title.textContent = t('annotator.flag_title');
  f.state.hidden = !flag;
  fill(f.state, ...(flag ? [icon('flag', 14), el('span', null, flagState(flag))] : []));
  f.form.hidden = Boolean(flag);
  f.label.textContent = t('annotator.flag_note');
  f.note.placeholder = t('annotator.flag_note_placeholder');
  f.addText.textContent = t('annotator.flag_add');
  f.remove.hidden = !flag;
  f.remove.textContent = t('annotator.flag_remove');
  f.add.disabled = f.saving;
  f.remove.disabled = f.saving;
}

/**
 * Sends a flag or its removal for the image on screen and keeps the answer in it.
 * @param {any} f The state of the flag.
 * @param {'add'|'remove'} kind Flag, or take the flag off.
 * @param {string} [note] The reason of a flag.
 * @param {any} [image] The image (the one on screen by default; the Undo names its own).
 * @returns {Promise<boolean>} True once the server saved it.
 */
async function send(f, kind, note = '', image = f.o.current()) {
  if (!image || f.saving) return false;
  f.saving = true;
  paint(f, null);
  try {
    const answer = await api('POST', `/projects/${f.o.projectId}/flags/${kind}`, { json: kind === 'add' ? { ids: [image.id], note } : { ids: [image.id] } });
    image.flag = kind === 'add' ? (answer.flagged?.[image.id] ?? image.flag ?? null) : null;
    if (kind === 'add' && image.id === f.o.current()?.id) f.note.value = '';
    return true;
  } catch (err) {
    toastError(err);
    return false;
  } finally {
    f.saving = false;
    f.o.redraw();
  }
}

/**
 * Shift + M: flags the image on screen, or takes its flag off, and says so with Undo.
 * @param {any} f The state of the flag.
 * @returns {Promise<void>} Resolves when saved.
 */
async function toggle(f) {
  const image = f.o.current();
  if (!image) return;
  const was = image.flag ?? null;
  if (!(await send(f, was ? 'remove' : 'add', ''))) return;
  closeToastsWith('[data-act="undo-flag"]');
  const button = el('button', { type: 'button', class: 'btn small', 'data-act': 'undo-flag', onclick: () => { closeToast(button); void send(f, was ? 'add' : 'remove', was?.note ?? '', image); } }, t('annotator.undo'));
  toast(el('span', { class: 'toast-undo' }, t(was ? 'annotator.flag_removed' : 'annotator.flag_added'), ' ', button), 'success', UNDO_MS);
}
