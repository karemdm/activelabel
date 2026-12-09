// @ts-check
/* The "Import project from a package" dialog of the projects page (#896): the zip an "Export project" wrote. The
 * server checks it (format version, paths, size), makes a project with a new id and answers with it. */
import { api } from '../shell/api.js';
import { openModal, requestClose } from '../shell/dialogs.js';
import { el } from '../shell/dom.js';
import { t } from '../shell/i18n.js';
import { toastError } from '../shell/toast.js';

/** Where the person goes when the import is done: the new project. */
export const projectUrl = (project) => `/projects/${project.id}`;

/** Sends the chosen zip; the new project opens when it is made, a refusal is said in the dialog. */
async function send(fm) {
  const file = fm.input.files && fm.input.files[0];
  if (!file) { fm.status.textContent = t('package.import_choose'); fm.input.focus(); return; }
  fm.button.disabled = true;
  fm.status.textContent = t('package.importing');
  const body = new FormData();
  body.append('file', file);
  try {
    const project = await api('POST', '/projects/import-package', { body });
    fm.dlg.close();
    fm.go(projectUrl(project));
  } catch (err) {
    fm.status.textContent = '';
    fm.button.disabled = false;
    toastError(err);
  }
}

/**
 * Opens the dialog that imports a project package.
 * @param {function(string): void} [go] Where to go with the address of the new project (the page by default).
 * @returns {HTMLDialogElement} The dialog.
 */
export function openPackageImport(go = (url) => { location.href = url; }) {
  const fm = {
    go,
    input: el('input', { id: 'pk-file', type: 'file', accept: '.zip,application/zip' }),
    button: el('button', { type: 'submit', class: 'btn primary', 'data-act': 'import-package' }, t('package.import_button')),
    status: el('p', { class: 'hint', role: 'status' }),
    dlg: null,
  };
  fm.dlg = el('dialog', { class: 'dialog', 'aria-label': t('package.import_title') },
    el('form', { class: 'dialog-body form', method: 'dialog' },
      el('h2', null, t('package.import_title')),
      el('p', { class: 'hint' }, t('package.import_help')),
      el('div', { class: 'field' }, el('label', { for: 'pk-file' }, t('package.import_file')), fm.input),
      fm.status,
      el('div', { class: 'form-actions' }, el('button', { type: 'button', class: 'btn', onclick: () => requestClose(fm.dlg) }, t('common.cancel')), fm.button)));
  fm.dlg.querySelector('form').addEventListener('submit', (e) => { e.preventDefault(); send(fm); });
  fm.dlg.addEventListener('close', () => fm.dlg.remove());
  document.body.appendChild(fm.dlg);
  openModal(fm.dlg);
  return fm.dlg;
}
