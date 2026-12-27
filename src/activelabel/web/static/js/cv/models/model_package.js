// @ts-check
/* The package of a model (#889): the dialog that imports the zip made by "Model package" of another project, and
 * the line that tells where an imported model came from. The server checks the zip (training/models/package_import.py). */
import { MAX_MODEL_NOTE } from '../common/limits.js';
import { api } from '../../shell/api.js';
import { filePicker } from '../../shell/file_picker.js';
import { openModal, dialogCancelButton } from '../../shell/dialogs.js';
import { el } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { toast } from '../../shell/toast.js';

/**
 * Whether a model was imported from a package.
 * @param {any} m The model.
 * @returns {boolean} True when it is imported.
 */
export const isImported = (m) => m.source === 'imported';

/** Where an imported model came from, as one phrase (the run and the data version it was trained with there).
 *  @param {{origin?: {run?: number|null, dataset?: number|null}}} m The imported model.
 *  @returns {string} The phrase. */
export function originText(m) {
  const o = m.origin || {};
  return o.run == null ? t('md.imported') : t('md.imported_from', { run: o.run, dataset: o.dataset == null ? '-' : o.dataset });
}

/** The dialog that sends a package zip; calls `onAdded` after the model was added.
 *  @param {{projectId: number, trigger?: HTMLElement|null, onAdded?: function(object): *}} options The project, the button that opened the dialog and what to call once the model is added.
 *  @returns {HTMLElement} The dialog (already open). */
export function importPackageDialog({ projectId, trigger, onAdded }) {
  const picker = filePicker({ id: 'md-pkg-file', accept: '.zip' });
  const file = picker.input;
  const note = el('textarea', { id: 'md-pkg-note', rows: '2', maxlength: String(MAX_MODEL_NOTE), placeholder: t('md.note_placeholder') });
  const err = el('p', { class: 'tr-form-error', role: 'alert', hidden: true });
  const save = el('button', { type: 'submit', class: 'btn primary' }, t('md.import_add'));
  const dlg = el('dialog', { class: 'dialog', 'aria-labelledby': 'md-pkg-t' },
    el('form', { class: 'dialog-body form', method: 'dialog' },
      el('h2', { id: 'md-pkg-t' }, t('md.import_title')),
      el('p', { class: 'muted' }, t('md.import_help')),
      el('div', { class: 'field' }, el('label', { for: 'md-pkg-file' }, t('md.import_file')), picker.node),
      el('div', { class: 'field' }, el('label', { for: 'md-pkg-note' }, t('md.note'), el('span', { class: 'optional' }, ` · ${t('step.optional')}`)), note),
      err,
      el('div', { class: 'form-actions' }, dialogCancelButton(), save)));
  const fail = (text) => { err.textContent = text; err.hidden = false; };
  dlg.querySelector('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    err.hidden = true;
    if (!file.files || !file.files.length) { fail(t('md.own_need_file')); picker.button.focus(); return; }
    const form = new FormData();
    form.append('file', file.files[0]);
    form.append('note', note.value);
    save.disabled = true;
    save.textContent = t('md.own_sending');
    try {
      const m = await api('POST', `/projects/${projectId}/models/import`, { body: form });
      dlg.close();
      toast(t('md.import_added', { n: m.number }), 'success', 5000);
      if (onAdded) await onAdded(m);
    } catch (e2) {
      save.disabled = false;
      save.textContent = t('md.import_add');
      fail(e2.message);
    }
  });
  dlg.addEventListener('close', () => { dlg.remove(); if (trigger) trigger.focus(); });
  document.body.appendChild(dlg);
  openModal(dlg, { dirty: true });
  picker.button.focus();   // the visible button, not the native input kept out of sight
  return dlg;
}
