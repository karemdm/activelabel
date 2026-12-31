// @ts-check
/* What the Activity page does to many processes at once: cancel the waiting ones (#1958: one question, one call for
 * up to CHUNK of them, instead of a menu and a question per row; running ones are never part of it) and clear the
 * finished ones (#4067, as the Continuous Learning's Clear finished processes). */
import { api } from '../shell/api.js';
import { confirmDialog } from '../shell/dialogs.js';
import { num, t, tn } from '../shell/i18n.js';
import { toast, toastError } from '../shell/toast.js';

/** The most activities one call cancels (the server refuses more). */
export const CHUNK = 1000;

/**
 * The activities of a list that are waiting in the queue.
 * @param {{id: string, status: string}[]} lines The lines of the list (running and waiting jobs).
 * @returns {string[]} The ids of the waiting ones, in the order of the list.
 */
export const waitingIds = (lines) => lines.filter((line) => line.status === 'queued').map((line) => line.id);

/**
 * The text of the button: how many are waiting.
 * @param {number} n The waiting activities.
 * @returns {string} For example "Cancel waiting (146)".
 */
export const bulkLabel = (n) => t('activity.cancel_waiting', { n: num(n) });

/**
 * Asks, then cancels the waiting activities; the running ones stay.
 * @param {string[]} ids The waiting activities to cancel.
 * @param {string} projectName The project they belong to ('' when they are of every project).
 * @returns {Promise<boolean>} True when the person confirmed (a failure is shown as a toast).
 */
export async function cancelWaiting(ids, projectName) {
  const scope = projectName ? t('activity.cancel_waiting_of', { project: projectName }) : t('activity.cancel_waiting_all');
  const ok = await confirmDialog({
    title: t('activity.cancel_waiting_title'), text: tn('activity.cancel_waiting_text', ids.length, { scope }),
    confirmLabel: t('activity.cancel_waiting_confirm'), cancelLabel: t('queue.keep'),
  });
  if (!ok) return false;
  let cancelled = 0;
  try {
    for (let from = 0; from < ids.length; from += CHUNK) {
      const answer = await api('POST', '/queue/cancel', { json: { ids: ids.slice(from, from + CHUNK) } });
      cancelled += Number(answer.cancelled) || 0;
    }
    toast(tn('activity.cancelled_n', cancelled), 'success');
  } catch (err) { toastError(err); }
  return true;
}

/**
 * Takes the finished processes (done, failed, canceled) out of the Activity, of one project or of all; the ones that
 * run, wait or are paused stay, and so do the trainings and the versions. Says how many as a toast.
 * @param {string} project The project id ('' for every project).
 * @returns {Promise<boolean>} True when the server took them out (a failure is shown as a toast).
 */
export async function clearFinished(project) {
  const query = project ? `?${new URLSearchParams({ project })}` : '';
  try {
    const answer = await api('DELETE', `/activity/history${query}`);
    toast(tn('activity.cleared', Number(answer.removed) || 0), 'success');
    return true;
  } catch (err) { toastError(err); return false; }
}
