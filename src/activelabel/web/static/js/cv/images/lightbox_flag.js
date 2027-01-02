// @ts-check
/* "Flag for review" in the image window (#4599), ported from Continuous Learning's components/flag-row.js (the flag
 * row of the viewer of Data, under the picture, above the tags): with the image flagged, when it was flagged and its
 * reason, with Unflag; else an optional reason and "Flag". The same calls and texts as the flag of the annotator
 * (annotator_flags.js, #4078), which stays. A flag is a "look at this again": it never changes a label. */
import { flagState, NOTE_MAX } from '../annotator/annotator_flags.js';
import { api } from '../../shell/api.js';
import { el, fill, icon } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { toastError } from '../../shell/toast.js';

/**
 * The flag row of one image in the image window.
 * @param {number} projectId The project.
 * @param {*} img The image shown (its `flag` is kept up to date here).
 * @param {() => void} [onChange] Called after the flag was saved or taken off.
 * @returns {HTMLElement} The row.
 */
export function flagRow(projectId, img, onChange = () => {}) {
  const v = /** @type {any} */ ({ projectId, img, onChange, saving: false });
  v.state = el('p', { class: 'lightbox-flag-state', role: 'status' });
  v.note = el('input', {
    type: 'text', class: 'input small lightbox-flag-note', id: 'lightbox-flag-note', maxlength: String(NOTE_MAX), autocomplete: 'off',
    onkeydown: (/** @type {KeyboardEvent} */ e) => { if (e.key === 'Enter') { e.preventDefault(); void send(v, 'add'); } },
  });
  v.label = el('label', { for: 'lightbox-flag-note' });
  v.addText = el('span');
  v.add = el('button', { type: 'button', class: 'btn small', 'data-action': 'flag', onclick: () => send(v, 'add') }, icon('flag', 16), v.addText);
  v.remove = el('button', { type: 'button', class: 'btn small', 'data-action': 'unflag', onclick: () => send(v, 'remove') });
  v.form = el('div', { class: 'lightbox-flag-add' }, v.label, v.note, v.add);
  v.element = el('section', { class: 'lightbox-flag' }, v.state, v.form, v.remove);
  paint(v);
  return v.element;
}

/**
 * Draws the row from the flag of its image, in the language on screen.
 * @param {any} v The state of the row.
 */
function paint(v) {
  const flag = v.img.flag ?? null;
  v.element.setAttribute('aria-label', t('annotator.flag_title'));
  v.label.textContent = t('annotator.flag_note');
  v.note.placeholder = t('annotator.flag_note_placeholder');
  v.addText.textContent = t('annotator.flag_title');
  v.remove.textContent = t('annotator.flag_remove');
  v.state.hidden = !flag;
  fill(v.state, ...(flag ? [icon('flag', 16), el('span', null, flagState(flag))] : []));
  v.form.hidden = Boolean(flag);
  v.remove.hidden = !flag;
  v.add.disabled = v.saving;
  v.remove.disabled = v.saving;
}

/**
 * Flags the image with the reason typed, or takes its flag off, and draws the answer; the focus goes to the control
 * that took the place of the one pressed.
 * @param {any} v The state of the row.
 * @param {'add'|'remove'} kind Flag, or take the flag off.
 * @returns {Promise<void>} Resolves when saved (a failure is said in a message).
 */
async function send(v, kind) {
  if (v.saving) return;
  v.saving = true;
  paint(v);
  try {
    const ids = [v.img.id];
    const answer = await api('POST', `/projects/${v.projectId}/flags/${kind}`, { json: kind === 'add' ? { ids, note: v.note.value } : { ids } });
    v.img.flag = kind === 'add' ? (answer.flagged?.[v.img.id] ?? v.img.flag ?? null) : null;
    v.note.value = '';
    v.onChange();
  } catch (err) {
    toastError(err);
  } finally {
    v.saving = false;
    paint(v);
    (v.img.flag ? v.remove : v.note).focus();
  }
}
