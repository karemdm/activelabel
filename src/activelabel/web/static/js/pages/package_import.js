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
async function send(ctx) {
  const file = ctx.input.files && ctx.input.files[0];
  if (!file) { ctx.status.textContent = t('package.import_choose'); ctx.input.focus(); return; }
  ctx.button.disabled = true;
  ctx.status.textContent = t('package.importing');
  const body = new FormData();
  body.append('file', file);
  try {
    const project = await api('POST', '/projects/import-package', { body });
    ctx.dlg.close();
    ctx.go(projectUrl(project));
  } catch (err) {
    ctx.status.textContent = '';
    ctx.button.disabled = false;
    toastError(err);
  }
}

/**
 * Opens the dialog that imports a project package.
 * @param {function(string): void} [go] Where to go with the address of the new project (the page by default).
 * @returns {HTMLDialogElement} The dialog.
 */
export function openPackageImport(go = (url) => { location.href = url; }) {
  const ctx = {
    go,
    input: el('input', { id: 'pk-file', type: 'file', accept: '.zip,application/zip' }),
    button: el('button', { type: 'submit', class: 'btn primary', 'data-act': 'import-package' }, t('package.import_button')),
    status: el('p', { class: 'hint', role: 'status' }),
    dlg: null,
  };
  ctx.dlg = el('dialog', { class: 'dialog', 'aria-label': t('package.import_title') },
    el('form', { class: 'dialog-body form', method: 'dialog' },
      el('h2', null, t('package.import_title')),
      el('p', { class: 'hint' }, t('package.import_help')),
      el('div', { class: 'field' }, el('label', { for: 'pk-file' }, t('package.import_file')), ctx.input),
      ctx.status,
      el('div', { class: 'form-actions' }, el('button', { type: 'button', class: 'btn', onclick: () => requestClose(ctx.dlg) }, t('common.cancel')), ctx.button)));
  ctx.dlg.querySelector('form').addEventListener('submit', (e) => { e.preventDefault(); send(ctx); });
  ctx.dlg.addEventListener('close', () => ctx.dlg.remove());
  document.body.appendChild(ctx.dlg);
  openModal(ctx.dlg);
  return ctx.dlg;
}
