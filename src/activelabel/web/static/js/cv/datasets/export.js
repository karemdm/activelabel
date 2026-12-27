// @ts-check
/* Step 4, Data split: the buttons that export a dataset version as a YOLO, COCO or CSV zip (docs/DATASETS.md). The
   server checks the version and starts an export job; the activity panel shows its progress and the browser
   downloads the zip when the job is done. */
import { api } from '../../shell/api.js';
import { once } from '../../shell/dialogs.js';
import { el, icon } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { toast, toastError } from '../../shell/toast.js';
import { downloadFile } from '../../shell/download.js';

/** Kind of the job that writes the zip of a version. */
export const EXPORT_KIND = 'dataset_export';

/**
 * The export formats of a version, as the server says for its task (#1915): a regression version (a number per
 * image) only as CSV, which holds nothing else, and COCO has no label for a whole image (classification).
 * @param {{export_formats?: string[]}} version The version summary.
 * @returns {string[]} The formats, in the order of the buttons.
 */
export function exportFormats(version) {
  return version.export_formats || [];
}

/**
 * The name of a format on its button: the "YOLO" export of a version with one class per image is a folder per class,
 * so it says so (#1771).
 * @param {string} format The format (`yolo`, `coco` or `csv`).
 * @param {{single_class?: boolean}} version The version, as the server sent it.
 * @returns {string} The name shown.
 */
export function formatName(format, version) {
  return format === 'yolo' && version.single_class ? t('ds.fmt_class_folders') : format.toUpperCase();
}

/** Where the zip of a finished export job is served. */
export const exportUrl = (projectId, version, jobId) => `/api/projects/${projectId}/datasets/${version}/export/${jobId}`;

/* export jobs started on this page: their zip is downloaded when they finish */
const waiting = new Set();

/** Downloads the zip of each export job started on this page that is done (called after every read of the jobs);
 *  a failed or canceled one is only forgotten (the activity panel says why).
 *  @param {number} projectId The project.
 *  @param {{id: number, status: string, params: {number: number}}[]} jobs The jobs the server lists. */
export function downloadFinished(projectId, jobs) {
  for (const job of jobs) {
    if (!waiting.has(job.id) || job.status === 'queued' || job.status === 'running') continue;
    waiting.delete(job.id);
    if (job.status !== 'done') continue;
    downloadFile(exportUrl(projectId, job.params.number, job.id));
  }
}

/** Asks the server to export the version: it says why when it cannot, otherwise the job starts. */
async function start(page, version, format, name) {
  const job = await api('POST', `/projects/${page.projectId}/datasets/${version}/export`, { json: { format } });
  waiting.add(job.id);
  toast(t('ds.exporting', { n: version, format: name }), 'info', 4000);
  await page.jobStarted(job);
}

/** The row "Export: YOLO, COCO" of a version card (CSV for regression). `page` gives the
 *  project id and `jobStarted` of the activity panel.
 *  @param {{projectId: number, jobStarted?: function(object): Promise<*>}} page The page (the project and the activity panel).
 *  @param {{version: number, export_formats?: string[], single_class?: boolean, incomplete?: boolean}} v The version.
 *  @returns {HTMLElement} The row. */
export function exportRow(page, v) {
  const formats = exportFormats(v);
  return el('div', { class: 'ds-view ds-export' },
    el('span', { class: 'muted', title: t('ds.export_help') }, t('ds.export')),
    ...formats.map((format) => el('button', {
      type: 'button', class: 'btn small', 'data-format': format, disabled: !!v.incomplete,
      'aria-label': t('ds.export_aria', { n: v.version, format: formatName(format, v) }),
      onclick: once(async () => { try { await start(page, v.version, format, formatName(format, v)); } catch (err) { toastError(err); } }),
    }, icon('download', 14), formatName(format, v))));
}
