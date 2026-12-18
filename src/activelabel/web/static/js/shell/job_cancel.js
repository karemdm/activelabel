// @ts-check
/* Cancels a job of the queue after the person confirms (the one cancel route of every job). */
import { api } from './api.js';
import { confirmDialog } from './dialogs.js';
import { t } from './i18n.js';
import { toastError } from './toast.js';

/**
 * Asks to cancel a job and, when confirmed, cancels it.
 * @param {{cancel: string, project_name?: string, project_id?: number}} row The job (`cancel` is its route).
 * @param {string} what The name of the job in the question.
 * @returns {Promise<boolean>} True when the person confirmed (an error from the server is shown as a toast).
 */
export async function cancelJob(row, what) {
  const project = row.project_name || `#${row.project_id}`;
  const ok = await confirmDialog({ title: t('queue.cancel_title'), text: t('queue.cancel_text', { what, project }), confirmLabel: t('queue.cancel_confirm'), cancelLabel: t('queue.keep') });
  if (!ok) return false;
  try { await api('POST', row.cancel); } catch (err) { toastError(err); }
  return true;
}
