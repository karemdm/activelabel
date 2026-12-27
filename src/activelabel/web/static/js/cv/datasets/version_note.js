// @ts-check
/* The note of a dataset version, edited from the menu of its row (#1771): a small dialog with the note, Save and
 * Cancel. Only the note changes; the images and parts of the version stay as they are. */
import { MAX_VERSION_NOTE } from '../common/limits.js';
import { api } from '../../shell/api.js';
import { openModal, dialogCancelButton } from '../../shell/dialogs.js';
import { el } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { toast, toastError } from '../../shell/toast.js';

/**
 * Opens the dialog that edits the note of a version and saves it.
 *
 * @param {number} projectId The project.
 * @param {{version: number, note?: string}} v The version.
 * @returns {Promise<boolean>} True when the note was saved, false when the dialog was canceled or closed.
 */
export function editVersionNote(projectId, v) {
  return new Promise((resolve) => {
    let saved = false;
    const field = el('textarea', { id: 'ds-note-edit', rows: '3', maxlength: String(MAX_VERSION_NOTE) });
    field.value = v.note || '';
    const save = el('button', { type: 'submit', class: 'btn primary' }, t('common.save'));
    const form = el('form', { class: 'dialog-body' },
      el('h2', null, t('ds.note_title', { n: v.version })),
      el('div', { class: 'field' }, el('label', { for: field.id }, t('ds.note')), field,
        el('p', { class: 'hint' }, t('ds.note_help'))),
      el('div', { class: 'form-actions' },
        dialogCancelButton(), save));
    field.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); form.requestSubmit(); } });   // Ctrl+Enter saves, as in the other dialogs with a text box
    const dlg = el('dialog', { class: 'dialog', 'aria-label': t('ds.note_title', { n: v.version }) }, form);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      save.disabled = true;
      try {
        await api('PATCH', `/projects/${projectId}/datasets/${v.version}`, { json: { note: field.value } });
        saved = true;
        toast(t('ds.note_saved', { n: v.version }), 'success', 2500);
        dlg.close();
      } catch (err) {
        toastError(err);
        save.disabled = false;
      }
    });
    dlg.addEventListener('close', () => { dlg.remove(); resolve(saved); });
    document.body.appendChild(dlg);
    openModal(dlg, { dirty: true });
    field.focus();
  });
}
