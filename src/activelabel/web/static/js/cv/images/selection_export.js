// @ts-check
/* "Export N selected" of the selection bar of Images (#4178): the dialog asks the format (the formats a version of the
 * project exports to, as in Data split) and whether the images go with the annotations; the server writes the
 * selected images with their annotations now as a zip in a job, and the browser downloads it when the job is done.
 * The choice of scope is the selection itself, as "The current selection" of the export of the Continuous Learning
 * (components/export-dialog.js). */
import { formatName } from '../datasets/export.js';
import { api, jobFailure } from '../../shell/api.js';
import { capabilitiesOf, can } from '../../shell/capabilities.js';
import { openModal } from '../../shell/dialogs.js';
import { downloadFile } from '../../shell/download.js';
import { el } from '../../shell/dom.js';
import { t, tn } from '../../shell/i18n.js';
import { isActiveJob, poll } from '../../shell/poll.js';
import { toast, toastError } from '../../shell/toast.js';

/** @typedef {import('./images.js').ImagesStep} ImagesStep */

/** Where the zip of a finished export of selected images is served.
 *  @param {number} projectId The project.
 *  @param {string} jobId The export job.
 *  @returns {string} The address. */
export const selectionExportUrl = (projectId, jobId) => `/api/projects/${projectId}/images/export/${jobId}`;

/** Opens the dialog that exports the images selected in the grid.
 *  @param {ImagesStep} step */
export function openSelectionExport(step) {
  const ids = [...step.grid.selected];
  const project = step.ctx.project;
  const formats = capabilitiesOf(project).export_formats;
  const named = { single_class: can(project, 'single_class') };
  let chosen = formats[0] || '';
  const radios = formats.map((format) => el('label', { class: 'check' },
    el('input', { type: 'radio', name: 'sel-export-format', value: format, checked: format === chosen, onchange: () => { chosen = format; } }),
    el('span', null, formatName(format, named))));
  const labelsOnly = el('input', { type: 'checkbox', id: 'sel-export-labels' });
  const error = el('p', { class: 'field-error', role: 'alert', hidden: true });
  const go = el('button', { type: 'button', class: 'btn primary', id: 'sel-export-go', disabled: !formats.length }, t('gal.export_go'));
  const dlg = /** @type {HTMLDialogElement} */ (el('dialog', { class: 'dialog sel-export-dialog', 'aria-label': tn('gal.export_n', ids.length) },
    el('div', { class: 'dialog-body' },
      el('h2', null, tn('gal.export_n', ids.length)),
      el('p', { class: 'muted' }, t('gal.export_help')),
      el('fieldset', { class: 'plain' }, el('legend', { class: 'field-label' }, t('gal.export_format')), ...radios),
      el('label', { class: 'check', for: labelsOnly.id, title: t('ds.export_labels_help') }, labelsOnly, el('span', null, t('ds.export_labels'))),
      error,
      el('div', { class: 'form-actions' },
        el('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, t('common.cancel')), go))));
  go.addEventListener('click', async () => {
    go.disabled = true;
    const started = await startSelectionExport(step.projectId, ids, chosen, labelsOnly.checked);
    if (typeof started === 'string') { error.textContent = started; error.hidden = false; go.disabled = false; return; }
    dlg.close();
    toast(t(labelsOnly.checked ? 'gal.exporting_labels' : 'gal.exporting', { format: formatName(chosen, named) }), 'info', 4000);
  });
  dlg.addEventListener('close', () => dlg.remove());
  document.body.appendChild(dlg);
  openModal(dlg);
}

/** Starts the export and downloads its zip when the job is done; a failed or cancelled job says why.
 *  @param {number} projectId The project.
 *  @param {string[]} ids The selected images.
 *  @param {string} format `yolo`, `coco` or `csv`.
 *  @param {boolean} labelsOnly Write the annotations without the images.
 *  @returns {Promise<object|string>} The job, or why the server refused it. */
export async function startSelectionExport(projectId, ids, format, labelsOnly) {
  let job;
  try {
    job = await api('POST', `/projects/${projectId}/images/export`, { json: { ids, format, images: !labelsOnly } });
  } catch (err) {
    return String(err.message || err);
  }
  const watcher = poll(() => followExport(projectId, job.id), { every: 1000 });
  watcher.start();
  return job;
}

/** Reads the export job once: downloads the zip when it is done.
 *  @param {number} projectId The project.
 *  @param {string} jobId The job.
 *  @returns {Promise<boolean>} True while the job goes on. */
export async function followExport(projectId, jobId) {
  const job = await api('GET', `/jobs/${jobId}`);
  if (isActiveJob(job)) return true;
  if (job.status === 'done') downloadFile(selectionExportUrl(projectId, jobId));
  else if (job.status !== 'cancelled') toastError(new Error(jobFailure(job) || t('gal.export_failed')));
  return false;
}
