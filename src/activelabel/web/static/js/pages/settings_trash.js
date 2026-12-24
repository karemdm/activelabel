// @ts-check
/* The Trash section of the settings (#1911): the deleted projects with their type, the date they were deleted and the
 * disk they take, each with Restore and Delete for good, and Empty the trash. A project whose name another project
 * took is restored under a new name, asked in a small dialog. Deleting for good asks first and cannot be undone. */
import { taskName } from '../cv/common/names.js';
import { api } from '../shell/api.js';
import { confirmDialog, openModal } from '../shell/dialogs.js';
import { el, fill } from '../shell/dom.js';
import { fmtBytes, fmtDateTime, t, tn } from '../shell/i18n.js';
import { onLanguage } from '../shell/language.js';
import { toast, toastError } from '../shell/toast.js';

/**
 * @typedef {{id: string, project_id: number, name: string, task: string, deleted_at: string, bytes: number}} Trashed
 */

/**
 * A long name cut for a title (the full name is typed to confirm and is in the row).
 * @param {string} name The name.
 * @returns {string} The name, at most 40 characters.
 */
export function shortName(name) {
  return name.length > 40 ? `${name.slice(0, 39)}…` : name;
}

/**
 * The name proposed when another project took the name of the one restored: "Name (2)", "Name (3)"...
 * @param {string} name The name the project had.
 * @param {string[]} taken The names in use (any letter case).
 * @returns {string} The first free name.
 */
export function freeName(name, taken) {
  const used = new Set(taken.map((n) => n.toLowerCase()));
  for (let i = 2; ; i += 1) {
    const candidate = `${name} (${i})`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
}

/**
 * Asks for the name to restore a project under, when another project has its name.
 * @param {Trashed} item The copy in the trash.
 * @param {string} proposed The name proposed.
 * @param {string} [problem] Why the last name was refused, shown in the dialog.
 * @returns {Promise<string|null>} The name typed, or null when cancelled.
 */
function askNewName(item, proposed, problem = '') {
  return new Promise((resolve) => {
    let chosen = /** @type {string|null} */ (null);
    const field = /** @type {HTMLInputElement} */ (el('input', { id: 'trash-new-name', type: 'text', maxlength: '100', autocomplete: 'off' }));
    field.value = proposed;
    const form = el('form', { class: 'dialog-body' },
      el('h2', null, t('trash.rename_title')),
      el('p', null, t('trash.rename_text', { name: item.name })),
      el('div', { class: 'field' }, el('label', { for: field.id }, t('trash.rename_label')), field,
        problem ? el('p', { class: 'hint', role: 'alert', 'data-trash-error': '' }, problem) : null),
      el('div', { class: 'form-actions' },
        el('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, t('common.cancel')),
        el('button', { type: 'submit', class: 'btn primary' }, t('trash.restore'))));
    const dlg = el('dialog', { class: 'dialog', 'aria-label': t('trash.rename_title') }, form);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (!field.value.trim()) { field.focus(); return; }
      chosen = field.value.trim();
      dlg.close();
    });
    dlg.addEventListener('close', () => { dlg.remove(); resolve(chosen); });
    document.body.appendChild(dlg);
    openModal(dlg);
    field.select();
  });
}

/**
 * Restores a project; when another project has its name, asks for a new one and tries again.
 * @param {Trashed} item The copy in the trash.
 * @returns {Promise<{id: number, name: string}|null>} The project restored, or null when it was not.
 */
export async function restoreProject(item) {
  const path = `/trash/${encodeURIComponent(item.id)}/restore`;
  let name = null;
  for (;;) {
    try {
      return await api('POST', path, name ? { json: { name } } : {});
    } catch (err) {
      if (err.code !== 'project_name_taken') { toastError(err); return null; }
      const problem = name ? err.message || '' : '';   // a second refusal is said in the dialog, with the name kept (#2367)
      let taken = [];
      try { taken = (await api('GET', '/projects')).map((p) => p.name); } catch { /* the server checks the name anyway */ }
      name = await askNewName(item, name && problem ? name : freeName(item.name, taken), problem);
      if (!name) return null;
    }
  }
}

/**
 * One deleted project: its name, type, date and size, with Restore and Delete for good.
 * @param {Trashed} item The copy in the trash.
 * @param {(focus: string) => void} redraw Reads the trash again and puts the focus on the row with that id (or the
 *   next one).
 * @returns {HTMLElement} The row.
 */
function trashRow(item, redraw) {
  const restore = async () => {
    const back = await restoreProject(item);
    if (!back) return;
    toast(el('div', { class: 'toast-lines' }, el('span', null, t('trash.restored', { name: back.name })), el('span', { class: 'toast-actions' }, el('a', { class: 'btn small', href: `/projects/${back.id}` }, t('trash.open_project')))), 'success');
    redraw(item.id);
  };
  const remove = async () => {
    const ok = await confirmDialog({
      title: t('trash.delete_title', { name: shortName(item.name) }), text: `${t('trash.delete_text', { size: fmtBytes(item.bytes) })} ${t('delete.type_to_confirm')}`, confirmLabel: t('trash.delete'),
      requireText: item.name,
      work: () => api('DELETE', `/trash/${encodeURIComponent(item.id)}`, { json: { confirm: true } }),
    });
    if (!ok) return;
    toast(t('trash.deleted', { name: item.name }), 'success');
    redraw(item.id);
  };
  return el('li', { class: 'trash-row', 'data-trash': item.id },
    el('div', null,
      el('strong', { translate: 'no', title: item.name }, item.name),
      el('p', { class: 'hint' }, [item.task ? taskName(item.task) : '', t('trash.deleted_at', { date: fmtDateTime(item.deleted_at) }), fmtBytes(item.bytes)].filter(Boolean).join(' · '))),
    el('div', { class: 'trash-actions' },
      el('button', { type: 'button', class: 'btn small', 'data-act': 'restore', 'aria-label': t('trash.restore_named', { name: item.name }), onclick: restore }, t('trash.restore')),
      el('button', { type: 'button', class: 'btn danger-outline small', 'data-act': 'delete-for-good', 'aria-label': t('trash.delete_named', { name: item.name }), onclick: remove }, t('trash.delete'))));
}

/**
 * Asks to empty the trash and empties it.
 * @param {{projects: Trashed[], bytes: number}} answer The trash as read.
 * @param {(focus: string) => void} redraw Reads the trash again.
 * @returns {Promise<void>} Done when the question was answered.
 */
async function emptyTrash(answer, redraw) {
  const n = answer.projects.length;
  const ok = await confirmDialog({
    title: t('trash.empty_title'), text: tn('trash.empty_text', n, { size: fmtBytes(answer.bytes) }), confirmLabel: t('trash.empty'),
    work: () => api('DELETE', '/trash', { json: { confirm: true } }),
  });
  if (!ok) return;
  toast(t('trash.emptied'), 'success');
  redraw('');
}

/**
 * Reads the trash and draws it in `body`; the focus goes to the row after `focus` (the one acted on), or the title.
 * @param {HTMLElement} body Where the list goes.
 * @param {string} [focus] The id of the row acted on, to keep the keyboard in the list.
 * @returns {Promise<void>} Done when drawn.
 */
export async function drawTrash(body, focus = '') {
  const redraw = (id) => { drawTrash(body, id); };
  let answer;
  try {
    answer = await api('GET', '/trash');
  } catch (err) {
    fill(body, el('p', { class: 'hint', role: 'alert' }, t('trash.load_failed')), el('button', { type: 'button', class: 'btn small', onclick: () => redraw('') }, t('project.retry')));
    return;
  }
  const items = /** @type {Trashed[]} */ (answer.projects);
  if (!items.length) { fill(body, el('p', { class: 'muted', 'data-trash-empty': '' }, t('trash.none'))); focusAfter(body, focus, -1); return; }
  const before = [...body.querySelectorAll('[data-trash]')].map((n) => /** @type {HTMLElement} */ (n).dataset.trash);
  fill(body,
    el('div', { class: 'trash-bar' },
      el('p', { class: 'hint', role: 'status' }, tn('trash.summary', items.length, { size: fmtBytes(answer.bytes) })),
      el('button', { type: 'button', class: 'btn danger-outline small', 'data-act': 'empty-trash', onclick: () => emptyTrash(answer, redraw) }, t('trash.empty'))),
    el('ul', { class: 'trash-list' }, ...items.map((item) => trashRow(item, redraw))));
  focusAfter(body, focus, before.indexOf(focus));
}

/**
 * After a row left the list, puts the focus on the row now at its place (or the last one, or the section title).
 * @param {HTMLElement} body The list.
 * @param {string} focus The id of the row acted on ('' when nothing was).
 * @param {number} index Where that row was.
 */
function focusAfter(body, focus, index) {
  if (!focus) return;
  const rows = [...body.querySelectorAll('[data-trash] [data-act="restore"]')];
  const target = /** @type {HTMLElement|undefined} */ (rows[Math.min(Math.max(index, 0), rows.length - 1)]);
  if (target) target.focus();
  else /** @type {HTMLElement|null} */ (body.closest('section')?.querySelector('h2') || null)?.focus();
}

/**
 * The Trash section of the settings.
 * @returns {HTMLElement} The section, which reads the trash when it is made.
 */
export function trashSection() {
  const body = el('div', { class: 'trash-body' }, el('p', { class: 'muted' }, t('common.loading')));
  drawTrash(body);
  onLanguage(body, () => { drawTrash(body); });   // each row joins its type, date and size: drawn again, not swapped
  return el('section', { class: 'settings-section', id: 'trash', 'aria-labelledby': 'trash-title' },
    el('h2', { id: 'trash-title', tabindex: '-1' }, t('trash.title')),
    el('p', { class: 'muted' }, t('trash.help')),
    el('div', { class: 'card' }, body));
}
