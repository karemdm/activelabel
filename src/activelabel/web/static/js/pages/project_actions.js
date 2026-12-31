// @ts-check
/* The actions of a project that the menu of its row (List mode) and of its card (Blocks mode) share, in the order of
 * Continuous Learning (#4062; CL `components/project-card.js` projectMenu): open, rename, edit the description, export,
 * save as template (#4060) and delete. Rename and description answer with the changed project, so the page updates the row or the card without
 * loading again, and their toast has Undo, which puts the old text back. */
import { api } from '../shell/api.js';
import { menuButton, openModal } from '../shell/dialogs.js';
import { downloadFile } from '../shell/download.js';
import { el } from '../shell/dom.js';
import { t } from '../shell/i18n.js';
import { isActiveJob, poll } from '../shell/poll.js';
import { closeToast, toast, toastError } from '../shell/toast.js';
import { fieldError } from '../shell/widgets.js';
import { packageUrl } from '../cv/project/package_export.js';
import { filtersHref } from './activity_filters.js';
import { saveTemplateDialog } from './project_templates.js';

/** How often an export job is read while the zip is written (ms). */
export const EXPORT_POLL_MS = 1500;

/** How long the toast of a rename or a description keeps its Undo (ms). */
export const UNDO_MS = 10000;

/** Ids of the projects whose export started from the menu is still running: a second Export waits for it. */
const exporting = new Set();

/**
 * A small dialog with one field (a line or a text), saved by `save`; a refusal of the server is written under the
 * field and the dialog stays open.
 * @param {object} o
 * @param {string} o.title The heading.
 * @param {string} o.label The label of the field.
 * @param {string} o.value What the field holds at first.
 * @param {boolean} [o.multiline] A text area instead of a line.
 * @param {boolean} [o.required] The field cannot be empty.
 * @param {number} [o.maxlength] The longest text.
 * @param {(value: string) => Promise<void>} o.save Sends the new text; it throws when the server refuses.
 * @returns {Promise<boolean>} True when it was saved, false when the dialog was canceled.
 */
function fieldDialog({ title, label, value, multiline = false, required = false, maxlength = 100, save }) {
  return new Promise((resolve) => {
    const field = /** @type {HTMLInputElement|HTMLTextAreaElement} */ (multiline
      ? el('textarea', { id: 'pa-field', rows: '4', maxlength: String(maxlength) }, value)
      : el('input', { id: 'pa-field', type: 'text', maxlength: String(maxlength), value }));
    const error = fieldError(field, 'pa-field-error');
    const okBtn = el('button', { type: 'submit', class: 'btn primary' }, t('common.save'));
    const cancelBtn = el('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, t('common.cancel'));
    const form = el('form', { class: 'dialog-body' },
      el('h2', null, title),
      el('div', { class: 'field' }, el('label', { for: 'pa-field' }, label), field),
      el('div', { class: 'form-actions' }, cancelBtn, okBtn));
    const dlg = el('dialog', { class: 'dialog', 'aria-label': title }, form);
    let saved = false;
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const text = field.value.trim();
      error.clear();
      if (required && !text) { error.show(t('error.project_name_empty')); return; }
      okBtn.disabled = true;
      try {
        await save(text);
        saved = true;
        dlg.close();
      } catch (err) {
        okBtn.disabled = false;
        error.show((err && err.message) || '');
      }
    });
    dlg.addEventListener('close', () => { dlg.remove(); resolve(saved); });
    document.body.appendChild(dlg);
    openModal(dlg);
    field.focus();
  });
}

/**
 * Changes one field of the project (PATCH) and tells the page, which draws the new text.
 * @param {object} p The project; it is updated with the answer.
 * @param {object} changes The fields to send (`name` or `description`).
 * @param {(p: object) => void} onChange Called with the project once it is saved.
 * @returns {Promise<void>} Resolves when saved; throws what the server said when it refused.
 */
async function patchProject(p, changes, onChange) {
  const before = Object.fromEntries(Object.keys(changes).map((key) => [key, key === 'description' ? p.description || '' : p[key]]));
  const updated = await api('PATCH', `/projects/${p.id}`, { json: changes });
  Object.assign(p, { name: updated.name, description: updated.description || '' });
  const undo = /** @type {HTMLButtonElement} */ (el('button', { type: 'button', class: 'btn small', 'data-act': 'undo-edit' }, t('bulk.undo')));
  undo.addEventListener('click', () => undoPatch(p, before, onChange, undo));
  toast(el('span', { class: 'toast-lines' }, el('span', null, t('project.saved')), el('span', { class: 'toast-actions' }, undo)), 'success', UNDO_MS);
  onChange(p);
}

/**
 * Puts back the name or the description a rename or an edit changed (the Undo of its toast).
 * @param {object} p The project; it is updated with the answer.
 * @param {object} before The fields as they were.
 * @param {(p: object) => void} onChange Called with the project once it is back.
 * @param {HTMLButtonElement} button The Undo button (off while it works; its toast closes once done).
 * @returns {Promise<void>} Resolves once the old text is back, or the failure is said.
 */
async function undoPatch(p, before, onChange, button) {
  button.disabled = true;
  try {
    const updated = await api('PATCH', `/projects/${p.id}`, { json: before });
    Object.assign(p, { name: updated.name, description: updated.description || '' });
    closeToast(button);
    toast(t('project.edit_undone'), 'success');
    onChange(p);
  } catch (err) {
    button.disabled = false;
    toastError(err);   // another tab took the old name meanwhile: the new one stays
  }
}

/**
 * Asks for a new name and saves it.
 * @param {object} p The project.
 * @param {(p: object) => void} onChange Called with the project once it is saved.
 * @returns {Promise<boolean>} True when the name was changed.
 */
export function renameProject(p, onChange) {
  return fieldDialog({
    title: t('projects.rename_title'), label: t('field.name'), value: p.name, required: true,
    save: async (name) => { if (name !== p.name) await patchProject(p, { name }, onChange); },
  });
}

/**
 * Asks for a new description and saves it.
 * @param {object} p The project.
 * @param {(p: object) => void} onChange Called with the project once it is saved.
 * @returns {Promise<boolean>} True when the dialog was saved.
 */
function editDescription(p, onChange) {
  return fieldDialog({
    title: t('projects.description_title'), label: t('field.description'), value: p.description || '', multiline: true, maxlength: 2000,
    save: async (description) => { if (description !== (p.description || '')) await patchProject(p, { description }, onChange); },
  });
}

/**
 * Tells that the export of a project did not finish, with a link to its jobs in the Activity.
 * @param {object} p The project.
 * @returns {void}
 */
function exportFailed(p) {
  const link = el('a', { href: filtersHref({ status: 'all', project: String(p.id) }) }, t('projects.export_activity'));
  toast(el('span', null, `${t('projects.export_failed', { name: p.name })} `, link), 'error', 10000);
}

/**
 * Follows an export job until it ends (as long as the server says it is queued or running, however long that is) and
 * downloads the zip when it is done.
 * @param {object} p The project.
 * @param {{id: number}} job The job just started.
 * @param {HTMLElement|null} progress The "exporting" toast, closed when the job ends.
 * @returns {Promise<void>} Resolves when the loop ended.
 */
function followExport(p, job, progress) {
  return new Promise((resolve) => {
    const end = () => { if (progress) progress.remove(); exporting.delete(p.id); resolve(); };
    const loop = poll(async () => {
      const now = await api('GET', `/jobs/${job.id}`);
      if (isActiveJob(now)) return true;
      if (now.status === 'done') downloadFile(packageUrl(p.id, job.id));
      else exportFailed(p);
      end();
      return false;
    }, { every: EXPORT_POLL_MS, tries: 5, onError: (err, fails) => { if (fails >= 5) { exportFailed(p); end(); } } });
    loop.start(EXPORT_POLL_MS);
  });
}

/**
 * Exports the whole project as one zip: starts the job, follows it and downloads the zip (the same job the Export
 * section of the project settings starts, without the models and runs). While it runs, a second call does nothing.
 * @param {object} p The project.
 * @returns {Promise<void>} Resolves when the export ended (the zip was handed to the browser, or the job ended
 *   without one).
 */
export async function exportProject(p) {
  if (exporting.has(p.id)) return;
  exporting.add(p.id);
  let progress = null;
  try {
    const job = await api('POST', `/projects/${p.id}/package`, { json: { models: false, runs: false } });
    progress = toast(t('package.started'), 'info', 0);   // stays while the job runs, then closes with it
    await followExport(p, job, progress);
  } catch (err) {
    if (progress) progress.remove();
    exporting.delete(p.id);
    toastError(err);
  }
}

/**
 * The items of the menu of a project, the same in the list and on the cards.
 * @param {object} p The project.
 * @param {{onChange: (p: object) => void, onDelete: (p: object) => void}} actions What the page does after a rename or a
 *   description, and when Delete is chosen.
 * @returns {object[]} The items for `menuButton`.
 */
export function projectMenuItems(p, { onChange, onDelete }) {
  const href = `/projects/${p.id}`;
  return [
    { label: t('projects.open'), onclick: () => location.assign(href) },
    { label: t('projects.rename'), onclick: () => renameProject(p, onChange) },
    { label: t('projects.edit_description'), onclick: () => editDescription(p, onChange) },
    exporting.has(p.id)
      ? { label: t('projects.export'), disabled: true, reason: t('projects.export_running') }
      : { label: t('projects.export'), onclick: () => exportProject(p) },
    { label: t('templates.save'), onclick: () => saveTemplateDialog(p) },   // its type and classes, for the next project (#4060)
    { separator: true },
    { label: t('projects.delete'), danger: true, onclick: () => onDelete(p) },
  ];
}

/**
 * The ⋯ button of a project with its menu.
 * @param {object} p The project.
 * @param {string} extraClass The class of the button (the row's or the card's).
 * @param {{onChange: (p: object) => void, onDelete: (p: object) => void}} actions See `projectMenuItems`.
 * @returns {HTMLElement} The button with its menu.
 */
export function projectMenu(p, extraClass, actions) {
  return menuButton('more', t('projects.actions', { name: p.name }), () => projectMenuItems(p, actions), extraClass);
}
