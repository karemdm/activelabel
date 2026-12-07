// @ts-check
/* Step 4, Data split: the buttons that export a dataset version as a YOLO or COCO zip (docs/DATASETS.md). The
   server checks the version and starts an export job; the activity panel shows its progress and the browser
   downloads the zip when the job is done. */
import { api } from '../shell/api.js';
import { once } from '../shell/dialogs.js';
import { el, icon } from '../shell/dom.js';
import { t } from '../shell/i18n.js';
import { toast, toastError } from '../shell/toast.js';

/** Kind of the job that writes the zip of a version. */
export const EXPORT_KIND = 'dataset_export';

/** The export formats a version of this task can have: neither format holds a number per image (regression),
 *  and COCO has no label for a whole image (classification). */
export function exportFormats(task) {
  if (task === 'regression') return [];
  return task === 'classification' ? ['yolo'] : ['yolo', 'coco'];
}

/** Where the zip of a finished export job is served. */
export const exportUrl = (projectId, version, jobId) => `/api/projects/${projectId}/datasets/${version}/export/${jobId}`;

/** Starts the browser download of the zip of a finished export job. */
export function downloadExport(projectId, job) {
  const link = el('a', { href: exportUrl(projectId, job.params.number, job.id), download: '' });
  document.body.appendChild(link);
  link.click();
  link.remove();
}

/* export jobs started on this page: their zip is downloaded when they finish */
const waiting = new Set();

/** Downloads the zip of each export job started on this page that is done (called after every read of the jobs);
 *  a failed or cancelled one is only forgotten (the activity panel says why). */
export function downloadFinished(projectId, jobs) {
  for (const job of jobs) {
    if (!waiting.has(job.id) || job.status === 'queued' || job.status === 'running') continue;
    waiting.delete(job.id);
    if (job.status === 'done') downloadExport(projectId, job);
  }
}

/** Asks the server to export the version: it says why when it cannot, otherwise the job starts. */
async function start(page, version, format) {
  const job = await api('POST', `/projects/${page.projectId}/datasets/${version}/export`, { json: { format } });
  waiting.add(job.id);
  toast(t('ds.exporting', { n: version, format: format.toUpperCase() }), 'info', 4000);
  await page.jobStarted(job);
}

/** The row "Export: YOLO, COCO" of a version card (nothing when the task has no format). `page` gives the
 *  project id and `jobStarted` of the activity panel. */
export function exportRow(page, v) {
  const formats = exportFormats(v.type);
  if (!formats.length) return null;
  return el('div', { class: 'ds-view ds-export' },
    el('span', { class: 'muted', title: t('ds.export_help') }, t('ds.export')),
    ...formats.map((format) => el('button', {
      type: 'button', class: 'btn small', 'data-format': format, disabled: !!v.incomplete,
      'aria-label': t('ds.export_aria', { n: v.version, format: format.toUpperCase() }),
      onclick: once(async () => { try { await start(page, v.version, format); } catch (err) { toastError(err); } }),
    }, icon('download', 14), format.toUpperCase())));
}
