// @ts-check
/* What the Activity page (#1387, #1590) does with the jobs that run or wait: it reads them from GET /api/queue, moves
 * a waiting job (POST /api/queue/<id>/move) and cancels any job after a confirmation (POST /api/queue/<id>/cancel),
 * and gives every row its menu (details, and for a live job move and cancel). */
import { rowsFromQueue } from './queue.js';
import { api } from '../shell/api.js';
import { confirmDialog } from '../shell/dialogs.js';
import { fmtDateTime, t } from '../shell/i18n.js';
import { toastError } from '../shell/toast.js';
import { openDetails } from './activity_detail.js';
import { durationText } from './activity_rows.js';
import { projectCell, resultText, statusWord } from '../cv/activity/activity_format.js';

/**
 * The place a waiting job takes after a move.
 * @param {{position: number|null, device: string}} row The job.
 * @param {number} step -1 to go up, 1 to go down.
 * @param {{position: number|null, device: string}[]} rows Every row of the list.
 * @returns {number|null} The new place in the lane, or null when the job is already at that end.
 */
export function stepPosition(row, step, rows) {
  if (!row.position) return null;
  const waiting = rows.filter((r) => r.position && r.device === row.device).length;
  const to = row.position + step;
  return to >= 1 && to <= waiting ? to : null;
}

/**
 * The jobs that run or wait, running first.
 * @returns {Promise<object[]>} The rows of rowsFromQueue, each with its `device` (the lane it waits in).
 */
export async function readQueue() {
  const snapshot = await api('GET', '/queue');
  const device = new Map(snapshot.items.map((i) => [i.id, i.device || '']));
  return rowsFromQueue(snapshot).map((r) => ({ ...r, device: device.get(r.id) || '' }));
}

/** The status word of a line. */
const statusOf = (item) => (item.status === 'running' ? t('queue.running') : item.status === 'queued' ? t('queue.waiting') : statusWord(item.status));

/**
 * The drawer with the details of a line.
 * @param {object} item A line of the list (activity_rows.js).
 * @returns {void}
 */
export function showDetails(item) {
  const finished = item.status !== 'running' && item.status !== 'queued';
  /** @type {[string, Node|string][]} */
  const fields = [[t('activity.col_status'), statusOf(item)], [t('activity.col_when'), fmtDateTime(item.when)], [t('activity.col_project'), projectCell(item)]];
  if (finished) fields.push([t('activity.col_duration'), durationText(item)], [t('activity.col_result'), resultText(item) || '—']);
  openDetails({ title: item.name, jobId: /^(run|version)-/.test(item.id) ? '' : item.id, fields });
}

/**
 * The entries of the menu of a line: its details, and for a job that runs or waits to move it and cancel it.
 * @param {object} item A line of the list.
 * @param {{move: (row: object, to: number) => void, cancel: (row: object) => void}} act What the entries do.
 * @param {object[]} rows The lines of the queue (to know the places).
 * @returns {{label?: string, onclick?: () => void, disabled?: boolean, separator?: boolean}[]} The entries.
 */
export function menuItems(item, act, rows) {
  const details = { label: t('activity.details'), onclick: () => showDetails(item) };
  if (item.status !== 'running' && item.status !== 'queued') return [details];
  const up = stepPosition(item, -1, rows);
  const down = stepPosition(item, 1, rows);
  return [
    ...(item.position ? [
      { label: t('activity.move_up'), disabled: !up, onclick: () => act.move(item, /** @type {number} */ (up)) },
      { label: t('activity.move_down'), disabled: !down, onclick: () => act.move(item, /** @type {number} */ (down)) },
      { separator: true },
    ] : []),
    details,
    { label: t('queue.cancel'), onclick: () => act.cancel(item) },
  ];
}

/**
 * Moves a waiting job to a place of its lane.
 * @param {{id: string}} row The job.
 * @param {number} position The new place.
 * @returns {Promise<void>} Resolves when the server answered (an error is shown as a toast).
 */
export async function moveJob(row, position) {
  try { await api('POST', `/queue/${encodeURIComponent(row.id)}/move`, { json: { position } }); } catch (err) { toastError(err); }
}

/**
 * Cancels a job after the person confirms.
 * @param {{name: string, project_id: number, project_name: string, cancel: string}} row The job.
 * @returns {Promise<void>} Resolves when done (an error is shown as a toast).
 */
export async function cancelJob(row) {
  const ok = await confirmDialog({ title: t('queue.cancel_title'), text: t('queue.cancel_text', { what: row.name, project: row.project_name || `#${row.project_id}` }), confirmLabel: t('queue.cancel_confirm'), cancelLabel: t('queue.keep') });
  if (!ok) return;
  try { await api('POST', row.cancel); } catch (err) { toastError(err); }
}
