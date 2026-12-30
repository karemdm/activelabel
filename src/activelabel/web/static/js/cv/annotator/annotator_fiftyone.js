// @ts-check
/* "Edit in FiftyOne" in the top bar of the annotator (#1428): the boxes of the image now can still be edited in the
 * FiftyOne App, as an option beside the editor of the screen, which stays the default. It uses the edit sessions of
 * the Annotations step (POST .../annotate with the image chosen); the edits come back there. */
import { api } from '../../shell/api.js';
import { fiftyoneError, fiftyoneInstall, fiftyoneMissing, sayFiftyoneMissing } from '../../shell/features.js';
import { t } from '../../shell/i18n.js';
import { dropTab, reserveTab, showInTab } from '../../shell/newtab.js';
import { toast, toastError } from '../../shell/toast.js';
import { isHttp, toolName } from '../../integrations/tools.js';
import { isActiveJob } from '../../shell/job_status.js';

/** How often the job that opens the App is read, in milliseconds. */
const POLL_MS = 1500;

/** The project types whose boxes the FiftyOne App edits here. */
const FIFTYONE_TYPES = ['detection'];

/**
 * Where a finished job left the App: the address of its edit session.
 * @param {{result?: {url?: string, links?: {url?: string}[]}}} job The job.
 * @returns {string} The address, or '' when the job gave none.
 */
export function appUrl(job) {
  const r = job.result || {};
  const link = (r.links || []).find((l) => l && isHttp(l.url));
  return isHttp(r.url) ? /** @type {string} */ (r.url) : (link ? /** @type {string} */ (link.url) : '');
}

/**
 * Waits for a job to end.
 * @param {string} id The job.
 * @param {number} wait Milliseconds between two reads.
 * @returns {Promise<any>} The job when it is done, failed or canceled.
 */
async function waitJob(id, wait = POLL_MS) {
  for (;;) {
    const job = await api('GET', `/jobs/${encodeURIComponent(id)}`);
    if (!isActiveJob(job)) return job;
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

/**
 * Sends one image to a FiftyOne edit session and opens the App in a new tab when it is ready. Call it from the click
 * itself (the tab is reserved before any await). Without FiftyOne it says how to install it instead.
 * @param {object} o The project and the image.
 * @param {number} o.projectId The project.
 * @param {string} o.imageId The image to edit.
 * @param {number} [o.wait] The milliseconds between two reads of the job (default 1500).
 * @returns {Promise<boolean>} Whether the App was opened.
 */
export async function editInFiftyOne({ projectId, imageId, wait = POLL_MS }) {
  if (sayFiftyoneMissing()) return false;
  const tab = reserveTab(t('cur.fo_waiting'));
  try {
    const job = await api('POST', `/projects/${projectId}/annotate`, { json: { tool: 'fiftyone', scope: 'selected', ids: [imageId] } });
    toast(t('annotate.send_started', { tool: toolName('fiftyone') }), 'info', 4000);
    const done = job && job.id ? await waitJob(job.id, wait) : job;
    const url = done && done.status === 'done' ? appUrl(done) : '';
    if (!url) throw new Error((done && done.error) || t('annotator.fo_failed'));
    toast(t('annotator.fo_opened'), 'info', 8000);
    return showInTab(tab, url);
  } catch (err) {
    dropTab(tab);
    if (!fiftyoneError(err)) toastError(err);
    return false;
  }
}

/**
 * The action of the annotator's top bar that edits the image now in FiftyOne: dimmed, with how to install it, while FiftyOne
 * is missing (#658, #675).
 * @param {object} o The project, its type and the image now.
 * @param {number} o.projectId The project.
 * @param {string} o.task The type of the project.
 * @param {() => string|null} o.imageId Gives the id of the image now shown, or null.
 * @returns {{label: string, disabled?: boolean, reason?: string, onclick: () => void}[]} The item (none for a type the App does not edit).
 */
export function fiftyoneItems({ projectId, task, imageId }) {
  if (!FIFTYONE_TYPES.includes(task)) return [];
  const label = t('annotator.fo_edit', { tool: toolName('fiftyone') });
  const missing = fiftyoneMissing();
  return [{
    label,
    disabled: missing,
    reason: missing ? t('features.fo_missing_short', { install: fiftyoneInstall() }) : t('annotator.fo_hint'),
    onclick: () => { const id = imageId(); if (id) editInFiftyOne({ projectId, imageId: id }); },
  }];
}
