// @ts-check
/* The drawer of the Activity page (#1387): the details of an event or a job, on the right (480 px; the whole
 * screen on a phone). It lists what the row shows and, for a job still known to the server, its parameters,
 * message and error (GET /api/jobs/<id>). It is a modal <dialog> (#1598): the focus stays inside, the page behind
 * is inert, and Esc, the X, a click on the backdrop and the browser's Back close it and give the focus back. */
import { api } from '../shell/api.js';
import { openModal, returnFocus } from '../shell/dialogs.js';
import { el, fill } from '../shell/dom.js';
import { t } from '../shell/i18n.js';

/**
 * Opens the drawer.
 * @param {{title: string, fields: [string, (Node|string)][], jobId?: string}} o The title, the label/value pairs
 *   and the job to read the rest from (when it has one).
 * @returns {{close: () => void}} A way to close it.
 */
export function openDetails({ title, fields, jobId = '' }) {
  const opener = /** @type {HTMLElement|null} */ (document.activeElement);
  const more = el('div', { class: 'act-more muted' }, jobId ? t('common.loading') : '');
  const dlg = /** @type {HTMLDialogElement} */ (el('dialog', { class: 'act-drawer', 'aria-labelledby': 'act-drawer-title' },
    el('div', { class: 'dialog-body' },
      el('h2', { id: 'act-drawer-title' }, title),
      el('dl', { class: 'act-fields' }, ...fields.flatMap(([label, value]) => [el('dt', null, label), el('dd', null, value)])),
      more)));
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
  dlg.addEventListener('close', () => { dlg.remove(); returnFocus(opener); });
  document.body.appendChild(dlg);
  openModal(dlg);
  if (jobId) readJob(jobId, more);
  return { close: () => dlg.close() };
}

/** Fills the lower part of the drawer with what the server still knows of the job. */
async function readJob(jobId, box) {
  let job = null;
  try { job = await api('GET', `/jobs/${encodeURIComponent(jobId)}`); } catch { /* the job left the memory of the server */ }
  if (!box.isConnected) return;
  box.classList.remove('muted');
  if (!job) { box.classList.add('muted'); fill(box, t('activity.job_gone')); return; }
  const block = (title, text) => (text ? [el('h3', null, title), el('pre', { class: 'act-log' }, text)] : []);
  const params = Object.keys(job.params || {}).length ? JSON.stringify(job.params, null, 2) : '';
  const result = Object.keys(job.result || {}).length ? JSON.stringify(job.result, null, 2) : '';
  fill(box, ...block(t('activity.params'), params), ...block(t('activity.log'), [job.message, job.error].filter(Boolean).join('\n')), ...block(t('activity.result'), result));
}
