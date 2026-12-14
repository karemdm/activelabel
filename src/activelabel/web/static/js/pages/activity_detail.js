// @ts-check
/* The drawer of the Activity page (#1387): the details of an event or a job, on the right (480 px; the whole
 * screen on a phone). It lists what the row shows and, for a job still known to the server, its parameters,
 * message and error (GET /api/jobs/<id>). Esc, the X and the scrim close it and give the focus back. */
import { api } from '../shell/api.js';
import { el, fill, icon } from '../shell/dom.js';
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
  const close = () => { drawer.remove(); scrim.remove(); document.removeEventListener('keydown', onKey); if (opener && opener.isConnected) opener.focus(); };
  const onKey = (/** @type {KeyboardEvent} */ e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  const scrim = el('div', { class: 'act-scrim', onclick: close });
  const drawer = el('aside', { class: 'act-drawer', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'act-drawer-title' },
    el('div', { class: 'act-drawer-head' },
      el('h2', { id: 'act-drawer-title' }, title),
      el('button', { type: 'button', class: 'icon-btn', 'aria-label': t('common.close'), title: t('common.close'), onclick: close }, icon('close', 18))),
    el('dl', { class: 'act-fields' }, ...fields.flatMap(([label, value]) => [el('dt', null, label), el('dd', null, value)])),
    more);
  document.body.append(scrim, drawer);
  document.addEventListener('keydown', onKey);
  /** @type {HTMLElement} */ (drawer.querySelector('.icon-btn')).focus();
  if (jobId) readJob(jobId, more);
  return { close };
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
