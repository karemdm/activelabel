// @ts-check
/* The "Export project" section of the project settings (#896, #1392): the whole project as one zip (images, annotations,
 * tasks, dataset versions and, when asked, the saved models and the runs) to open in another workspace. The server
 * starts an export job; the activity panel shows its progress and the browser downloads the zip when it is done. */
import { api } from '../../shell/api.js';
import { once } from '../../shell/dialogs.js';
import { downloadFile } from '../../shell/download.js';
import { el, icon } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { toast, toastError } from '../../shell/toast.js';
import { isActiveJob } from '../../shell/job_status.js';

/**
 * Where the zip of a finished export job is served.
 * @param {number} projectId The project.
 * @param {number} jobId The export job.
 * @returns {string} The address of the zip.
 */
export const packageUrl = (projectId, jobId) => `/api/projects/${projectId}/package/${jobId}`;

/* export jobs started on this page, each with its "exporting" toast: the zip is downloaded and the toast closed when the job ends */
const waiting = new Map();

/** Downloads the zip of each project export started on this page that is done (called after every read of the jobs);
 *  a failed or canceled one is only forgotten (the activity panel says why).
 *  @param {number} projectId The project.
 *  @param {{id: number, status: string}[]} jobs The jobs the server lists. */
export function downloadPackages(projectId, jobs) {
  for (const job of jobs) {
    if (!waiting.has(job.id) || isActiveJob(job)) continue;
    const progress = waiting.get(job.id);
    if (progress) progress.remove();
    waiting.delete(job.id);
    if (job.status !== 'done') continue;
    downloadFile(packageUrl(projectId, job.id));
  }
}

/**
 * Asks the server to export the project; it says why when it cannot, otherwise the job starts.
 * @param {any} page The project page (`projectId`, `jobStarted`).
 * @param {HTMLInputElement} models The box that adds the models.
 * @param {HTMLInputElement} runs The box that adds the runs.
 * @returns {Promise<void>}
 */
async function start(page, models, runs) {
  const job = await api('POST', `/projects/${page.projectId}/package`, { json: { models: models.checked, runs: runs.checked } });
  waiting.set(job.id, toast(t('package.started'), 'info', 0));
  await page.jobStarted(job);
}

/**
 * The section of the project settings that exports the project.
 * @param {object} page The project page (`projectId`, `jobStarted`).
 * @param {string} id The id of the section (the anchor of the subnavigation).
 * @returns {HTMLElement} The section.
 */
export function packageSection(page, id) {
  const models = el('input', { type: 'checkbox', id: 'pk-models', name: 'models' });
  const runs = el('input', { type: 'checkbox', id: 'pk-runs', name: 'runs' });
  const button = el('button', {
    type: 'button', class: 'btn', 'data-act': 'export-package',
    onclick: once(async () => { try { await start(page, models, runs); } catch (err) { toastError(err); } }),
  }, icon('download', 14), t('package.button'));
  return el('section', { class: 'settings-section ps-section package-section', id, 'aria-labelledby': 'pk-title' },
    el('h2', { id: 'pk-title' }, t('package.title')),
    el('p', { class: 'hint' }, t('package.help')),
    el('label', { class: 'check', for: 'pk-models' }, models, t('package.models')),
    el('label', { class: 'check', for: 'pk-runs' }, runs, t('package.runs')),
    button);
}
