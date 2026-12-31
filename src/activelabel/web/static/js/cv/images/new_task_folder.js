// @ts-check
/* The "Import a folder" tab of the New task dialog: a folder of the machine the server runs on, inside the import
 * root (ACTIVELABEL_IMPORT_ROOT). The tab exists only when the server has a root; Browse lists the folders inside it
 * (nothing is sent from the browser); the job is `import_folder`, followed as the upload is, with the same report. */
import { emptyReport, mergeReport, reportCard } from './upload_report.js';
import { jobMessage } from '../../integrations/tools.js';
import { api, errorMessage } from '../../shell/api.js';
import { add, el, fill, icon } from '../../shell/dom.js';
import { num, t, tn, tr } from '../../shell/i18n.js';
import { isActiveJob, poll } from '../../shell/poll.js';
import { toastError } from '../../shell/toast.js';
import { progressBar } from '../../shell/widgets.js';

/** @typedef {import('./new_task.js').NewTaskDialog} NewTaskDialog */

/** Failed reads of the job in a row before the person is told and can leave. */
const LOST = 3;

/**
 * Builds the tab: the path, Browse and the list of folders. The tab button stays hidden until the server says it
 * has an import root.
 * @param {NewTaskDialog} dialog
 */
export function buildFolderForm(dialog) {
  dialog.fRoot = '';
  dialog.fJobId = null;
  dialog.fPath = el('input', { type: 'text', id: 'folder-path', autocomplete: 'off', spellcheck: 'false', 'aria-describedby': 'folder-path-hint' });
  dialog.fHint = el('p', { class: 'hint', id: 'folder-path-hint' });
  dialog.fError = el('p', { class: 'field-error', role: 'alert', hidden: true });
  dialog.fList = el('div', { class: 'folder-browser', hidden: true });
  dialog.fPath.addEventListener('input', () => { showFolderError(dialog, ''); dialog.syncCreate(); });
  dialog.fPath.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); if (!dialog.createBtn.disabled) dialog.createBtn.click(); } });
  const browse = el('button', { type: 'button', class: 'btn', id: 'folder-browse', onclick: () => browseFolder(dialog, dialog.fPath.value.trim()) }, t('folder.browse'));
  add(dialog.folderBox, el('div', { class: 'field' },
    el('label', { for: 'folder-path' }, t('folder.path')),
    el('div', { class: 'folder-path-row' }, dialog.fPath, browse), dialog.fHint, dialog.fError), dialog.fList);
  dialog.fPoller = poll(() => readFolderJob(dialog), { every: 1000, tries: Infinity, onError: () => lostFolderJob(dialog) });
}

/**
 * Asks the server whether importing by path is on and shows the tab only when it is.
 * @param {NewTaskDialog} dialog
 * @returns {Promise<void>} Settles when the tab is shown or left hidden.
 */
export async function loadFolderOption(dialog) {
  try {
    const answer = await api('GET', '/import-folders');
    dialog.fRoot = answer.enabled ? answer.root : '';
  } catch (err) {
    dialog.fRoot = '';  // the option is an extra: a server that does not answer leaves it out
  }
  dialog.modeBtns.folder.hidden = !dialog.fRoot;
  dialog.fHint.textContent = t('folder.hint', { root: dialog.fRoot });
  dialog.fPath.placeholder = dialog.fRoot;
}

/**
 * Lists the folders inside the root, starting at a path (the root when it is empty or not usable).
 * @param {NewTaskDialog} dialog
 * @param {string} path The folder to list.
 * @returns {Promise<void>} Settles when the list is drawn.
 */
async function browseFolder(dialog, path) {
  let answer;
  try {
    answer = await api('GET', `/import-folders?path=${encodeURIComponent(path)}`);
  } catch (err) {
    if (!path) { toastError(err); return; }
    return browseFolder(dialog, '');  // a typed path that is not a folder inside the root: start at the root
  }
  const rows = answer.folders.map((/** @type {{name: string, path: string}} */ f) => el('li', null,
    el('button', { type: 'button', class: 'folder-row', onclick: () => browseFolder(dialog, f.path) }, el('span', { translate: 'no' }, f.name), icon('chevron', 16))));
  fill(dialog.fList,
    el('div', { class: 'folder-here' },
      answer.parent ? el('button', { type: 'button', class: 'btn small', onclick: () => browseFolder(dialog, answer.parent) }, t('folder.up')) : null,
      el('code', { class: 'folder-current', translate: 'no' }, answer.path),
      el('button', { type: 'button', class: 'btn small primary', onclick: () => useFolder(dialog, answer.path) }, t('folder.use'))),
    rows.length ? el('ul', { class: 'plain folder-rows' }, ...rows) : el('p', { class: 'muted' }, t('folder.empty')),
    answer.truncated ? el('p', { class: 'muted' }, t('folder.truncated')) : null);
  dialog.fList.hidden = false;
}

/**
 * Takes a folder of the list as the path and closes the list.
 * @param {NewTaskDialog} dialog
 * @param {string} path The folder.
 */
function useFolder(dialog, path) {
  dialog.fPath.value = path;
  dialog.fList.hidden = true;
  showFolderError(dialog, '');
  dialog.syncCreate();
  dialog.fPath.focus();
}

/**
 * @param {NewTaskDialog} dialog
 * @param {string} message The message under the path, empty to clear it.
 */
export function showFolderError(dialog, message) {
  dialog.fError.textContent = message || '';
  dialog.fError.hidden = !message;
  if (message) dialog.fPath.setAttribute('aria-invalid', 'true'); else dialog.fPath.removeAttribute('aria-invalid');
}

/**
 * Whether the tab can be sent: a path was typed or chosen.
 * @param {NewTaskDialog} dialog
 * @returns {boolean}
 */
export function folderReady(dialog) {
  return !!dialog.fPath.value.trim();
}

/**
 * Starts the import of the folder as a task and follows its job.
 * @param {NewTaskDialog} dialog
 * @returns {Promise<void>} Settles when the job was queued (or refused).
 */
export async function importFolder(dialog) {
  if (dialog.uploading || !folderReady(dialog)) return;
  const jobSize = dialog.readJobSize();
  if (jobSize == null) return;
  /** @type {Record<string, *>} */
  const body = { path: dialog.fPath.value.trim(), name: dialog.nameInput.value.trim() };
  if (jobSize) body.job_size = Number(jobSize);
  let job;
  try {
    job = await api('POST', `/projects/${dialog.projectId}/images/folder`, { json: body });
  } catch (err) {
    if (['task_name_taken', 'task_name_empty', 'task_name_too_long', 'control_characters'].includes(err.code)) { dialog.showNameError(errorMessage(err)); dialog.nameInput.focus(); } else showFolderError(dialog, errorMessage(err));
    return;
  }
  dialog.uploading = true;
  dialog.ctx.busy.add('upload');
  dialog.fJobId = job.id;
  dialog.fFails = 0;
  fill(dialog.reportBox);
  fill(dialog.classBox);
  dialog.setStage('uploading');
  drawFolderJob(dialog, job);
  dialog.fPoller.start();
}

/**
 * Draws the progress of the import, with its Cancel.
 * @param {NewTaskDialog} dialog
 * @param {Record<string, any>} job The job as the server answered it.
 */
function drawFolderJob(dialog, job) {
  const cancel = el('button', { type: 'button', class: 'btn small', id: 'upload-cancel', onclick: () => cancelFolderJob(dialog) }, t('folder.cancel'));
  fill(dialog.progressBox,
    el('div', { class: 'upload-line' }, el('strong', null, t('folder.importing')), el('span', { class: 'muted', translate: 'no' }, dialog.fPath.value.trim()), cancel),
    el('p', { class: 'muted' }, countLine(job)),
    progressBar(job.total ? job.done || 0 : 0, job.total || 0, t('folder.importing')),  // empty while the folder is listed
    job.message ? el('p', { class: 'muted job-msg' }, jobMessage(job)) : null);
  dialog.progressBox.hidden = false;
}

/**
 * The line under the title: the files read of all, the images found while the folder is still listed (CL #5083),
 * or that it is starting.
 * @param {Record<string, any>} job The job as the server answered it.
 * @returns {string} The line.
 */
export function countLine(job) {
  if (job.total) return t('folder.count', { done: num(job.done || 0), total: num(job.total) });
  return job.done ? tn('folder.found', job.done) : t('folder.starting');
}

/** @param {NewTaskDialog} dialog */
async function cancelFolderJob(dialog) {
  try { await api('POST', `/jobs/${dialog.fJobId}/cancel`); } catch (err) { toastError(err); }
}

/**
 * Leaves the dialog able to close when the server stops answering; the job goes on and shows in the activity bar.
 * @param {NewTaskDialog} dialog
 */
function lostFolderJob(dialog) {
  dialog.fFails += 1;
  if (dialog.fFails < LOST) return;
  dialog.fPoller.stop();
  finishFolder(dialog, emptyReport(), t('video.poll_lost'));
}

/**
 * @param {NewTaskDialog} dialog
 * @returns {Promise<boolean>} True while the job runs (the poller goes on).
 */
async function readFolderJob(dialog) {
  const id = dialog.fJobId;
  const job = await api('GET', `/jobs/${id}`);
  if (dialog.fJobId !== id) return false;
  dialog.fFails = 0;
  if (isActiveJob(job)) { drawFolderJob(dialog, job); return true; }
  const report = emptyReport();
  mergeReport(report, job.result || {});
  const reason = job.status === 'done' ? '' : (job.status === 'cancelled' ? t('video.cancelled') : job.error || tr(`job.status.${job.status}`, job.status));
  finishFolder(dialog, report, reason, !!(job.result && job.result.task));
  await dialog.onTasksChanged();
  return false;
}

/**
 * Shows the report of the import, the same card as an upload's.
 * @param {NewTaskDialog} dialog
 * @param {object} report The report of the job.
 * @param {string} reason Why it stopped, empty when it finished.
 * @param {boolean} [made] Whether a task was made.
 */
function finishFolder(dialog, report, reason, made = false) {
  dialog.uploading = false;
  dialog.ctx.busy.delete('upload');
  dialog.fJobId = null;
  if (made) { dialog.nameInput.value = ''; dialog.jobSizeInput.value = ''; dialog.fPath.value = ''; }
  dialog.setStage(made ? 'done' : 'form');
  dialog.showReport(report, false, reason ? { message: reason } : null, null);
}
