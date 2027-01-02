// @ts-check
/* What the Activity page (#1387, #1590) does with the jobs that run or wait: it reads them from GET /api/queue, moves
 * a waiting job (POST /api/queue/<id>/move) and cancels any job after a confirmation (POST /api/jobs/<id>/cancel),
 * and gives a live row its menu (move and cancel; the details open from the name of the row). */
import { api } from '../shell/api.js';
import { el } from '../shell/dom.js';
import { fmtDateTime, num, t } from '../shell/i18n.js';
import { toastError } from '../shell/toast.js';
import { openDetails } from './activity_detail.js';
import { durationText, fromEvent } from './activity_rows.js';
import { lineResult } from './job_result.js';
import { jobLabel, kindHref, projectCell, shownStatus, statusWord } from '../shell/activity_format.js';
import { isActiveJob, isStoppedJob } from '../shell/job_status.js';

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
 * The status word of a line.
 * @param {{status: string}} item A line of the list.
 * @returns {string} The word.
 */
const statusOf = (item) => (item.status === 'running' ? t('queue.running') : item.status === 'queued' ? t('queue.waiting') : statusWord(shownStatus(item)));

/**
 * How far a running job is, in words.
 * @param {{done: number, total: number}} item A running line.
 * @returns {string} `12 / 40 (30%)`, or the word for running when the job does not count its steps.
 */
export function progressText(item) {
  if (!item.total) return t('queue.running');
  return `${num(item.done)} / ${num(item.total)} (${num(Math.round((item.done / item.total) * 100))}%)`;
}

/**
 * What a click on a line does (#3329): a line that did not fail goes to the place that made it (the address of "View in
 * project"); a failed or canceled one, or one with no place, opens the drawer with the log.
 * @param {object} item A line of the list (activity_rows.js).
 * @param {(href: string) => void} [go] Goes to an address (the page does by default).
 * @returns {void}
 */
export function openLine(item, go = (href) => window.location.assign(href)) {
  const href = isStoppedJob(item) ? '' : kindHref(item.kind, item);
  if (href) go(href); else showDetails(item);
}

/**
 * The drawer with the details of a line.
 * @param {object} item A line of the list (activity_rows.js).
 * @returns {void}
 */
export function showDetails(item) {
  /* what the drawer says, built again when the language changes (the line keeps its data, not its words) */
  const describe = () => {
    const finished = !isActiveJob(item);
    /** @type {[string, Node|string][]} */
    const fields = [[t('activity.col_status'), statusOf(item)], [t('activity.col_when'), fmtDateTime(item.when)], [t('activity.col_project'), projectCell(item)]];
    const screen = kindHref(item.kind, item);
    if (screen) fields.push([t('activity.col_open'), el('a', { href: screen, 'data-act': 'open-result' }, t('activity.open_result'))]);
    if (finished) fields.push([t('activity.col_duration'), durationText(item)]);
    const result = finished ? lineResult(item) : '';
    if (result) fields.push([t('activity.col_result'), result]);   // a training or a version has none: its name already says it
    if (item.status === 'running') fields.push([t('activity.col_progress'), progressText(item)]);
    const title = jobLabel(item.kind, item.type || 'other', { number: item.number ?? (item.result || {}).number ?? null, version: item.version ?? (item.kind === 'version' ? (item.result || {}).version : null) ?? null, params: item.params, status: item.status });
    return { title, fields };
  };
  openDetails({ ...describe(), jobId: /^(run|version)-/.test(item.id) ? '' : item.id, describe });
}

/**
 * A job read from the server (GET /api/jobs/<id>) as a line of the list, for the drawer an address opens.
 * @param {{id: string, kind: string, type?: string, status: string, project_id?: number, started?: string, finished?: string, created?: string, done?: number, total?: number}} job The job.
 * @param {{id: number, name: string}[]} projects The projects (to name the job's one).
 * @returns {object} The line.
 */
function lineOfJob(job, projects) {
  const project = projects.find((p) => p.id === job.project_id);
  const seconds = job.started && job.finished ? (Date.parse(job.finished) - Date.parse(job.started)) / 1000 : NaN;
  return {
    ...fromEvent({ ...job, project_id: job.project_id || 0, type: job.type || 'other', when: job.finished || job.started || job.created || '', project_name: project ? project.name : '', project_deleted: !!job.project_id && !project }),
    done: job.done || 0, total: job.total || 0, duration: Number.isFinite(seconds) && seconds >= 0 ? seconds : null,
  };
}

/**
 * Opens the drawer of the job an address names (/activity?job=<id>); a job the server no longer knows opens nothing.
 * @param {string} jobId The job.
 * @param {{id: number, name: string}[]} projects The projects.
 * @returns {Promise<void>} Resolves once the drawer is open (or the job was not found).
 */
export async function showJobById(jobId, projects) {
  let job = null;
  try { job = await api('GET', `/jobs/${encodeURIComponent(jobId)}`); } catch (err) { toastError(err); }
  if (job) showDetails(lineOfJob(job, projects));
}

/**
 * The entries of the menu of a line: only what the name of the line does not already do (#3955). The name goes to the place
 * that made the job ("View in project") unless the job failed, was canceled or has no place, and then it opens the details
 * and log; so the menu offers the other one of the two, Resume first when the job is paused (#3435), and for a job that
 * runs or waits also moving it, pausing a running training or pre-annotation, and canceling it. The main action of the
 * line is marked `main` (#4626): Pause of a running training, Cancel of another job that runs or waits, Resume of a
 * paused one, else the other one of the two; every row shows it as a button, as the Pause and Resume of the CL's
 * shell/activity.js `liveRow` and `endedRow`, and the rest goes beside it (activity_rows.js).
 * @param {object} item A line of the list.
 * @param {{move: (row: object, to: number) => void, cancel: (row: object) => void, pause: (row: object) => void, resume: (row: object) => void}} act What the entries do.
 * @param {object[]} rows The lines of the queue (to know the places).
 * @returns {{label?: string, onclick?: () => void, disabled?: boolean, separator?: boolean, menu?: boolean, main?: boolean}[]} The entries.
 */
export function menuItems(item, act, rows) {
  const place = kindHref(item.kind, item);
  const nameGoesToPlace = !!place && !isStoppedJob(item);
  const other = nameGoesToPlace
    ? [{ label: t('activity.details_log'), onclick: () => showDetails(item) }]
    : (place ? [{ label: t('activity.open_result'), onclick: () => window.location.assign(place) }] : []);
  if (!isActiveJob(item)) {
    const resume = shownStatus(item) === 'paused' ? [{ label: t('tr.resume'), onclick: () => act.resume(item), main: true }] : [];   // #3435
    return resume.length ? [...resume, ...other] : other.map((entry) => ({ ...entry, main: true }));
  }
  const pause = item.status === 'running' && PAUSABLE.has(item.kind) ? [{ label: t('tr.pause'), onclick: () => act.pause(item), main: true }] : [];   // #3435
  const up = stepPosition(item, -1, rows);
  const down = stepPosition(item, 1, rows);
  const move = item.position ? [
    { label: t('activity.move_up'), disabled: !up, onclick: () => act.move(item, /** @type {number} */ (up)) },
    { label: t('activity.move_down'), disabled: !down, onclick: () => act.move(item, /** @type {number} */ (down)) },
  ] : [];
  const cancel = { label: t('queue.cancel'), onclick: () => act.cancel(item), main: !pause.length };
  const groups = [other, move, pause, [cancel]].filter((g) => g.length);
  return groups.flatMap((g, k) => (k ? [{ separator: true }, ...g] : g));
}

/** The kinds of work that can be paused and resumed from the Activity (#3435). */
const PAUSABLE = new Set(['training', 'preannotate']);

/**
 * Pauses a running training or pre-annotation (#3435): it stops now and keeps its work.
 * @param {{id: string}} row The job.
 * @returns {Promise<void>} Resolves when the server answered (an error is shown as a toast).
 */
export async function pauseJob(row) {
  try { await api('POST', `/jobs/${encodeURIComponent(row.id)}/pause`); } catch (err) { toastError(err); }
}

/**
 * Resumes a paused training or pre-annotation from where it stopped (#3435).
 * @param {{kind: string, project_id: number, result?: {number?: number}, params?: {number?: number}}} row The event.
 * @returns {Promise<void>} Resolves when the server answered (an error is shown as a toast).
 */
export async function resumeJob(row) {
  const number = row.kind === 'training' ? (row.result || {}).number : (row.params || {}).number;
  const path = row.kind === 'training' ? 'runs' : 'preannotations';
  try { await api('POST', `/projects/${row.project_id}/${path}/${number}/resume`); } catch (err) { toastError(err); }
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
