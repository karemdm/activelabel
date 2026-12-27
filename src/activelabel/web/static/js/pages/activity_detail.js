// @ts-check
/* The drawer of the Activity page (#1387): the details of an event or a job, on the right (480 px; the whole
 * screen on a phone). It lists what the row shows and, for a job still known to the server, its parameters,
 * readable parameters, message and error, and "Download again" while the zip of an export exists (GET /api/jobs/<id>).
 * It is a modal <dialog> (#1598): the focus stays inside, the page behind is inert, and Esc, the X, a click on the
 * backdrop and the browser's Back close it and give the focus back. A job's drawer has its address (?job=<id>,
 * #1693): it can be shared or opened again, and Back closes it. */
import { api, jobFailure } from '../shell/api.js';
import { openModal, returnFocus } from '../shell/dialogs.js';
import { el, fill } from '../shell/dom.js';
import { t } from '../shell/i18n.js';
import { onLanguage } from '../shell/language.js';
import { paramFields } from './job_result.js';

/** The parameter of the address that names the job whose drawer is open. */
const JOB_PARAM = 'job';

/**
 * The address of the page with (or without) a job's drawer open.
 * @param {string} href The address now.
 * @param {string} jobId The job ('' to leave the drawer out).
 * @returns {string} The path and the query (the hash stays).
 */
export function jobHref(href, jobId) {
  const url = new URL(href, 'http://x');
  if (jobId) url.searchParams.set(JOB_PARAM, jobId);
  else url.searchParams.delete(JOB_PARAM);
  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * The job the address names ('' for none).
 * @param {string} href The address.
 * @returns {string} The job id, or ''.
 */
export const jobInAddress = (href) => new URL(href, 'http://x').searchParams.get(JOB_PARAM) || '';

/**
 * Opens the drawer.
 * @param {{title: string, fields: [string, (Node|string)][], jobId?: string, describe?: () => {title: string, fields: [string, (Node|string)][]}}} o The title, the label/value pairs
 *   and the job to read the rest from (when it has one); `describe` gives them again when the language changes.
 * @returns {{close: () => void}} A way to close it.
 */
export function openDetails({ title, fields, jobId = '', describe = undefined }) {
  const opener = /** @type {HTMLElement|null} */ (document.activeElement);
  const more = el('div', { class: 'act-more muted' }, jobId ? t('common.loading') : '');
  const heading = el('h2', { id: 'act-drawer-title' }, title);
  const list = el('dl', { class: 'act-fields' });
  const draw = (/** @type {[string, (Node|string)][]} */ rows) => fill(list, ...rows.flatMap(([label, value]) => [el('dt', null, label), el('dd', null, value)]));
  draw(fields);
  const dlg = /** @type {HTMLDialogElement} */ (el('dialog', { class: 'act-drawer', 'aria-labelledby': 'act-drawer-title' }, el('div', { class: 'dialog-body' }, heading, list, more)));
  if (describe) {   // the words of the drawer follow the language, the job's own text is read again
    onLanguage(dlg, () => { const now = describe(); heading.textContent = now.title; draw(now.fields); if (jobId) readJob(jobId, more); });
  }
  const onBack = () => { if (jobInAddress(location.href) !== jobId && dlg.open) dlg.close(); };
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
  const ended = () => {
    if (!dlg.isConnected) return;
    dlg.remove(); returnFocus(opener); window.removeEventListener('popstate', onBack); leaveAddress(jobId);
  };
  dlg.addEventListener('close', ended);
  /* Esc: Chrome may close the dialog without a `close` event; the end is then seen right after the `cancel` */
  dlg.addEventListener('cancel', () => setTimeout(() => { if (!dlg.open) ended(); }, 0));
  document.body.appendChild(dlg);
  openModal(dlg);
  if (jobId && jobInAddress(location.href) !== jobId) history.pushState({ actJob: jobId }, '', jobHref(location.href, jobId));
  if (jobId) window.addEventListener('popstate', onBack);
  if (jobId) readJob(jobId, more);
  return { close: () => dlg.close() };
}

/**
 * Takes the job out of the address when its drawer closes (Back when the drawer put it there).
 * @param {string} jobId The job whose drawer closed.
 */
function leaveAddress(jobId) {
  if (!jobId || jobInAddress(location.href) !== jobId) return;
  if (history.state && history.state.actJob === jobId) history.back();
  else history.replaceState(null, '', jobHref(location.href, ''));
}

/* the newest read of each box: an older answer (before a language switch) is dropped */
const reads = new WeakMap();

/**
 * Fills the lower part of the drawer with what the server still knows of the job: only a 404 says the job left the
 * history; any other failure (offline, a server error) says so, with a button to read it again.
 * @param {string} jobId The job.
 * @param {HTMLElement} box The lower part of the drawer.
 * @returns {Promise<void>} Resolves once the box is filled.
 */
async function readJob(jobId, box) {
  const mine = (reads.get(box) || 0) + 1;
  reads.set(box, mine);
  let job = null;
  let failure = null;
  try { job = await api('GET', `/jobs/${encodeURIComponent(jobId)}`); } catch (err) { if (err && err.status !== 404) failure = err; }
  if (!box.isConnected || reads.get(box) !== mine) return;
  box.classList.remove('muted');
  if (failure) {
    box.classList.add('muted');
    fill(box, el('p', null, failure.message),
      el('button', { type: 'button', class: 'btn small', 'data-act': 'retry', onclick: () => { box.classList.add('muted'); fill(box, t('common.loading')); readJob(jobId, box); } }, t('activity.retry')));
    return;
  }
  if (!job) { box.classList.add('muted'); fill(box, t('activity.job_gone')); return; }
  const params = paramFields(job.params, job.kind);
  const log = [job.message, job.error].filter(Boolean).join('\n');
  fill(box,
    job.download ? el('p', null, el('a', { class: 'btn', href: job.download, download: '', 'data-act': 'download' }, t('activity.download_again'))) : null,
    job.status === 'failed' && job.error_code ? el('p', { class: 'act-failure', role: 'status' }, jobFailure(job)) : null,   // the sentence in the language of the interface; the log below keeps the technical output
    ...(params.length ? [el('h3', null, t('activity.params')), el('dl', { class: 'act-fields' }, ...params.flatMap(([label, value]) => [el('dt', null, label), el('dd', null, value)]))] : []),
    ...(log ? [el('h3', null, t('activity.log')), el('pre', { class: 'act-log' }, log)] : []));
}
