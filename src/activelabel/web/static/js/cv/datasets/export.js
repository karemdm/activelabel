// @ts-check
/* Step 4, Data split: the buttons that export a dataset version as a YOLO, COCO or CSV zip, and for a detection version
   with frames of a video as MOT or CVAT for video 1.1 with their tracks (docs/DATASETS.md, #4468). The
   server checks the version and starts an export job; the activity panel shows its progress and the browser
   downloads the zip when the job is done. */
import { api } from '../../shell/api.js';
import { once } from '../../shell/dialogs.js';
import { el, icon } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { toast, toastError } from '../../shell/toast.js';
import { downloadFile } from '../../shell/download.js';
import { isActiveJob } from '../../shell/job_status.js';

/** Kind of the job that writes the zip of a version. */
export const EXPORT_KIND = 'dataset_export';

/**
 * The export formats of a version, as the server says for its task (#1915): a regression version (a number per
 * image) only as CSV, which holds nothing else, and COCO has no label for a whole image (classification).
 * @param {{export_formats?: string[], track_formats?: string[]}} version The version summary (`track_formats`: MOT and CVAT
 *   for video 1.1 when a detection version has frames of a video, #4468).
 * @returns {string[]} The formats, in the order of the buttons.
 */
export function exportFormats(version) {
  return [...(version.export_formats || []), ...(version.track_formats || [])];
}

/** The formats that write the frames of each video with the tracks of their boxes (named as in the CL). */
const TRACK_NAMES = { mot: 'ds.fmt_mot', cvat_video: 'ds.fmt_cvat_video' };
/** What the button of a track format writes (its title). */
const TRACK_HELP = { mot: 'ds.export_mot_help', cvat_video: 'ds.export_cvat_video_help' };

/**
 * The name of a format on its button: the "YOLO" export of a version with one class per image is a folder per class,
 * so it says so (#1771).
 * @param {string} format The format (`yolo`, `coco`, `csv`, `mot` or `cvat_video`).
 * @param {{single_class?: boolean}} version The version, as the server sent it.
 * @returns {string} The name shown.
 */
export function formatName(format, version) {
  if (TRACK_NAMES[format]) return t(TRACK_NAMES[format]);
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
    if (!waiting.has(job.id) || isActiveJob(job)) continue;
    waiting.delete(job.id);
    if (job.status !== 'done') continue;
    downloadFile(exportUrl(projectId, job.params.number, job.id));
  }
}

/** Asks the server to export the version: it says why when it cannot, otherwise the job starts.
 *  @param {*} page The page (the project and the activity panel).
 *  @param {number} version The version.
 *  @param {string} format The format.
 *  @param {string} name The name of the format on its button.
 *  @param {boolean} labelsOnly Write the annotations without the images (#3579). */
async function start(page, version, format, name, labelsOnly) {
  const job = await api('POST', `/projects/${page.projectId}/datasets/${version}/export`, { json: labelsOnly ? { format, images: false } : { format } });
  waiting.add(job.id);
  toast(t(labelsOnly ? 'ds.exporting_labels' : 'ds.exporting', { n: version, format: name }), 'info', 4000);
  await page.jobStarted(job);
}

/** The formats of a version with an export queued or running, from the jobs the server lists (#4570).
 *  @param {{kind?: string, status?: string, params?: {number?: number, format?: string}}[]|null|undefined} jobs The jobs.
 *  @param {number} version The version.
 *  @returns {Set<string>} The formats. */
export function busyFormats(jobs, version) {
  return new Set((jobs || []).filter((j) => j.kind === EXPORT_KIND && isActiveJob(j) && j.params && j.params.number === version).map((j) => String(j.params && j.params.format)));
}

/** Shows on the export buttons which formats are being exported: the button of a format with an export queued or
 *  running is turned off and says so, so a second click does not queue the same export again (#4570).
 *  @param {ParentNode} root Where the export rows are.
 *  @param {any[]|null|undefined} jobs The jobs the server lists. */
export function markExporting(root, jobs) {
  for (const b of /** @type {NodeListOf<HTMLButtonElement>} */ (root.querySelectorAll('.ds-export button[data-format]'))) {
    const busy = busyFormats(jobs, Number(b.dataset.version)).has(String(b.dataset.format));
    b.disabled = busy || b.dataset.incomplete === 'true';
    const help = busy ? t('ds.export_queued') : b.dataset.help || '';
    if (help) b.title = help; else b.removeAttribute('title');
  }
}

/** The row "Export: YOLO, COCO" of a version card (CSV for regression; MOT and CVAT for video 1.1 too when a
 *  detection version has frames of a video). `page` gives the project id and `jobStarted` of the activity panel.
 *  @param {{projectId: number, jobStarted?: function(object): Promise<*>, ctx?: {jobs?: any[]}}} page The page (the project, the
 *    activity panel and the jobs it lists).
 *  @param {{version: number, export_formats?: string[], track_formats?: string[], single_class?: boolean, incomplete?: boolean}} v The version.
 *  @returns {HTMLElement} The row. */
export function exportRow(page, v) {
  const formats = exportFormats(v);
  const labelsOnly = el('input', { type: 'checkbox', id: `ds-export-labels-${v.version}`, disabled: !!v.incomplete });
  const row = el('div', { class: 'ds-view ds-export' },
    el('span', { class: 'muted', title: t('ds.export_help') }, t('ds.export')),
    formats.length ? el('label', { class: 'check', for: labelsOnly.id, title: t('ds.export_labels_help') }, labelsOnly, el('span', null, t('ds.export_labels'))) : null,
    ...formats.map((format) => el('button', {
      type: 'button', class: 'btn small', 'data-format': format, 'data-version': String(v.version), 'data-incomplete': String(!!v.incomplete),
      'data-help': TRACK_HELP[format] ? t(TRACK_HELP[format]) : null, disabled: !!v.incomplete, title: TRACK_HELP[format] ? t(TRACK_HELP[format]) : null,
      'aria-label': t('ds.export_aria', { n: v.version, format: formatName(format, v) }),
      onclick: once(async () => { try { await start(page, v.version, format, formatName(format, v), labelsOnly.checked); } catch (err) { toastError(err); } }),
    }, icon('download', 14), formatName(format, v))));
  markExporting(row, page && page.ctx && page.ctx.jobs);
  return row;
}
