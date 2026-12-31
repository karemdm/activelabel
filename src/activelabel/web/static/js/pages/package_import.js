// @ts-check
/* The "Import project from a package" dialog of the projects page (#896): the zip an "Export project" wrote. The
 * server checks it (format version, paths, size), makes a project with a new id and answers with it. */
import { api } from '../shell/api.js';
import { openModal, requestClose } from '../shell/dialogs.js';
import { el } from '../shell/dom.js';
import { filePicker } from '../shell/file_picker.js';
import { t } from '../shell/i18n.js';
import { toastError } from '../shell/toast.js';

/**
 * Where the person goes when the import is done: the new project.
 * @param {{id: number|string}} project The project made.
 * @returns {string} Its address.
 */
export const projectUrl = (project) => `/projects/${project.id}`;

/**
 * Sends the chosen zip; the new project opens when it is made, a refusal is said in the dialog.
 * @param {any} box The dialog: its picker, status, button, dialog and `go`.
 */
async function send(box) {
  const file = box.picker.file();
  if (!file) { box.status.textContent = t('package.import_choose'); box.picker.button.focus(); return; }
  box.button.disabled = true;
  box.status.textContent = t('package.importing');
  const body = new FormData();
  body.append('file', file);
  try {
    const project = await api('POST', '/projects/import-package', { body });
    box.dlg.close();
    box.go(projectUrl(project));
  } catch (err) {
    box.status.textContent = '';
    box.button.disabled = false;
    toastError(err);
  }
}

/**
 * Opens the dialog that imports a project package.
 * @param {function(string): void} [go] Where to go with the address of the new project (the page by default).
 * @returns {HTMLDialogElement} The dialog.
 */
export function openPackageImport(go = (url) => { location.href = url; }) {
  const box = {
    go,
    picker: filePicker({ id: 'pk-file', accept: '.zip,application/zip', onChange: () => { box.status.textContent = ''; } }),
    button: el('button', { type: 'submit', class: 'btn primary', 'data-act': 'import-package' }, t('package.import_button')),
    status: el('p', { class: 'hint', role: 'status' }),
    dlg: null,
  };
  box.dlg = el('dialog', { class: 'dialog', 'aria-label': t('package.import_title') },
    el('form', { class: 'dialog-body form', method: 'dialog' },
      el('h2', null, t('package.import_title')),
      el('p', { class: 'hint' }, t('package.import_help')),
      el('div', { class: 'field' }, el('label', { for: 'pk-file' }, t('package.import_file')), box.picker.node),
      box.status,
      /* a project that lives in CVAT comes in from its own page, reached from here as in the head of the list (#4061) */
      el('p', { class: 'hint pk-cvat' }, `${t('package.import_cvat')} `, el('a', { href: '/projects/import', 'data-act': 'import-cvat' }, t('projects.new_cvat'))),
      el('div', { class: 'form-actions' }, el('button', { type: 'button', class: 'btn', onclick: () => requestClose(box.dlg) }, t('common.cancel')), box.button)));
  box.dlg.querySelector('form').addEventListener('submit', (e) => { e.preventDefault(); send(box); });
  box.dlg.addEventListener('close', () => box.dlg.remove());
  document.body.appendChild(box.dlg);
  openModal(box.dlg);
  return box.dlg;
}
