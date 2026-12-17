// @ts-check
/* The actions of a project that the menu of its row (List mode) and of its card (Blocks mode) share: open, rename,
 * edit the description, export, settings and delete. Rename and description answer with the changed project, so the
 * page updates the row or the card without loading again. */
import { api } from '../shell/api.js';
import { menuButton, openModal } from '../shell/dialogs.js';
import { el } from '../shell/dom.js';
import { t } from '../shell/i18n.js';
import { toast, toastError } from '../shell/toast.js';

/** How often an export job is read while the zip is written (ms), and how many times at most. */
export const EXPORT_POLL_MS = 1500;
const EXPORT_POLLS = 400;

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
 * @returns {Promise<boolean>} True when it was saved, false when the dialog was cancelled.
 */
export function fieldDialog({ title, label, value, multiline = false, required = false, maxlength = 100, save }) {
  return new Promise((resolve) => {
    const field = /** @type {HTMLInputElement|HTMLTextAreaElement} */ (multiline
      ? el('textarea', { id: 'pa-field', rows: '4', maxlength: String(maxlength) }, value)
      : el('input', { id: 'pa-field', type: 'text', maxlength: String(maxlength), value }));
    const error = el('p', { class: 'field-error', role: 'alert', hidden: true });
    const okBtn = el('button', { type: 'submit', class: 'btn primary' }, t('common.save'));
    const cancelBtn = el('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, t('common.cancel'));
    const form = el('form', { class: 'dialog-body' },
      el('h2', null, title),
      el('div', { class: 'field' }, el('label', { for: 'pa-field' }, label), field, error),
      el('div', { class: 'form-actions' }, cancelBtn, okBtn));
    const dlg = el('dialog', { class: 'dialog', 'aria-label': title }, form);
    let saved = false;
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const text = field.value.trim();
      error.hidden = true;
      if (required && !text) { error.textContent = t('new.name_required'); error.hidden = false; return; }
      okBtn.disabled = true;
      try {
        await save(text);
        saved = true;
        dlg.close();
      } catch (err) {
        error.textContent = (err && err.message) || '';
        error.hidden = false;
        okBtn.disabled = false;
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
  const updated = await api('PATCH', `/projects/${p.id}`, { json: changes });
  Object.assign(p, { name: updated.name, description: updated.description || '' });
  toast(t('project.saved'), 'success', 3000);
  onChange(p);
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
export function editDescription(p, onChange) {
  return fieldDialog({
    title: t('projects.description_title'), label: t('field.description'), value: p.description || '', multiline: true, maxlength: 2000,
    save: async (description) => { if (description !== (p.description || '')) await patchProject(p, { description }, onChange); },
  });
}

/** Downloads the zip of a finished export job. */
function download(p, job) {
  const link = el('a', { href: `/api/projects/${p.id}/package/${job.id}`, download: '' });
  document.body.appendChild(link);
  link.click();
  link.remove();
}

/**
 * Exports the whole project as one zip: starts the job, waits for it and downloads the zip (the same job the
 * Export section of the project settings starts, without the models and runs).
 * @param {object} p The project.
 * @returns {Promise<void>} Resolves when the zip was handed to the browser, or the job ended without one.
 */
export async function exportProject(p) {
  try {
    let job = await api('POST', `/projects/${p.id}/package`, { json: { models: false, runs: false } });
    toast(t('package.started'), 'info', 4000);
    for (let i = 0; i < EXPORT_POLLS && (job.status === 'queued' || job.status === 'running'); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, EXPORT_POLL_MS));
      job = await api('GET', `/jobs/${job.id}`);
    }
    if (job.status === 'done') download(p, job);
    else toast(t('projects.export_failed', { name: p.name }), 'error', 8000);
  } catch (err) {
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
    { label: t('projects.export'), onclick: () => exportProject(p) },
    { label: t('projects.settings'), onclick: () => location.assign(`${href}#settings`) },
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
