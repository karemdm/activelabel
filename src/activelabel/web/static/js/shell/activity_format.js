// @ts-check
/* What the Activity page (#1387) shows of an event or a job: the relative time, the name of the event, the
 * result in one line, the project (no link once it is deleted) and the status as a dot and a word. */
import { LOCALE, num, t, tr } from './i18n.js';
import { el } from './dom.js';
import { jobFailure } from './api.js';
import { durationText } from './duration.js';

const UNITS = /** @type {[Intl.RelativeTimeFormatUnit, number][]} */ ([['day', 86400], ['hour', 3600], ['minute', 60]]);

/**
 * A moment as people say it ("2 hours ago"), in the language of the interface.
 * @param {string} iso The moment as the server writes it.
 * @param {number} [now] The time now, in ms.
 * @returns {string} The text, or '' when the moment cannot be read.
 */
export function relativeTime(iso, now = Date.now()) {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return '';
  const seconds = Math.round((at - now) / 1000);
  const format = new Intl.RelativeTimeFormat(LOCALE, { numeric: 'auto' });
  const unit = UNITS.find(([, size]) => Math.abs(seconds) >= size);
  return unit ? format.format(Math.round(seconds / unit[1]), unit[0]) : format.format(Math.min(seconds, 0), 'second');
}

/**
 * The name of what happened: the name of its job in the form of its state, else of its type.
 * @param {{type: string, kind?: string, status?: string}} event An event of GET /api/activity/history.
 * @returns {string} The name.
 */
export const eventName = (event) => jobName(event.kind || '', event.type, event.status);

/**
 * The outcome of an event in one line: the failure in the language of the interface (its code translated, #3523), otherwise up to two numbers of the
 * job's result that the interface has a name for ("40 images"), after "Resumed after a restart" when the work went on by
 * itself (#3436). A training or a version has no numbers: its number is
 * already the name of the line ("Training #1"), and repeating it said nothing.
 * @param {{type: string, status: string, error?: string, error_code?: string, error_params?: *, result?: Record<string, *>, params?: Record<string, *>}} event The event.
 * @returns {string} The text ('' when there is nothing to say).
 */
export function resultText(event) {
  const note = (event.params || {}).resumed === 'restart' ? t('activity.resumed_restart') : '';   // went on by itself (#3436)
  return [note, outcomeText(event)].filter(Boolean).join(' · ');
}

/**
 * The failure or the numbers of the result of an event (see :func:`resultText`).
 * @param {{type: string, status: string, error?: string, error_code?: string, error_params?: *, result?: Record<string, *>}} event The event.
 * @returns {string} The text ('' when there is nothing to say).
 */
function outcomeText(event) {
  const result = event.result || {};
  if (event.status === 'failed') return jobFailure(event) || '';
  if (event.type === 'training' || event.type === 'version') return '';
  return Object.entries(result)
    .filter(([key, value]) => typeof value === 'number' && tr(`activity.result_${key}`, ''))
    .slice(0, 2)
    .map(([key, value]) => `${num(value)} ${t(`activity.result_${key}`)}`)
    .join(' · ');
}

/**
 * What a row says of a project that is gone, never its bare id: the name its copy in the Trash keeps (marked as in the Trash),
 * else the name its job recorded (marked as deleted), else a generic label.
 * @param {{project_name?: string, project_trashed?: boolean}} row An event or a queue row of a deleted project.
 * @returns {string} The text.
 */
export const deletedProject = (row) => {
  if (!row.project_name) return t('activity.project_deleted');
  return t(row.project_trashed ? 'activity.project_in_trash' : 'activity.project_deleted_named', { name: row.project_name });
};

/**
 * The project of a row: a link to it, or its name (its id when none was kept) marked as deleted (the project is gone, so is its link).
 * @param {{project_id?: number, project_name?: string, project_deleted?: boolean}} row An event or a queue row.
 * @returns {Node|string} The cell's content ('—' for the work that belongs to no project).
 */
export function projectCell(row) {
  if (!row.project_id) return '—';
  if (row.project_deleted || !row.project_name) return el('span', { class: 'muted' }, deletedProject(row));
  return el('a', { href: `/projects/${row.project_id}`, title: row.project_name, translate: 'no' }, row.project_name);
}

/**
 * A status as a dot and a word (never the color alone).
 * @param {string} status `running`, `queued`, `done`, `failed` or `cancelled`.
 * @param {string|Node} text The word.
 * @returns {HTMLElement} The mark.
 */
export const statusDot = (status, text) => el('span', { class: `act-status st-${status}` }, el('span', { class: 'act-dot', 'aria-hidden': 'true' }), text);

/**
 * The status of a finished line as it is shown: a job that failed only because the ActiveLabel was closed is
 * `interrupted`, a neutral state, not a failure of the person or the model (#3574); a training or pre-annotation
 * that was paused (canceled with its work kept, #3435) is `paused`.
 * @param {{status: string, error_code?: string, params?: {paused?: boolean}}} row An event or a queue line.
 * @returns {string} `interrupted` or `paused` for such a job, else its own status.
 */
export const shownStatus = (row) => {
  if (row.status === 'failed' && row.error_code === 'server_restarted') return 'interrupted';
  return row.status === 'cancelled' && row.params && row.params.paused ? 'paused' : row.status;
};

/**
 * The word of a finished event's status.
 * @param {string} status `done`, `failed`, `cancelled`, `interrupted` or `paused`.
 * @returns {string} The word.
 */
export const statusWord = (status) => t(`activity.status_${status}`);

/** The tab of the project page where the work of each kind of job shows (the address after `#`). */
const KIND_TABS = {
  training: 'training', version: 'datasets', dataset_export: 'datasets', images_export: 'images', export: 'models', analyze: 'curation',
  import_folder: 'images', annotations_import: 'annotations', import_project: 'images', video_task: 'images', preannotate: 'annotations', box_masks: 'annotations',
  sam_prepare: 'annotations',
  similarity: 'curation', clustering: 'curation', similarity_fiftyone: 'curation', uniqueness: 'curation', mistakenness: 'curation',
  evaluation: 'models', gradcam: 'models', own_check: 'models', batch_prediction: 'models', project_export: 'settings/package',
  rebuild_thumbnails: 'settings/integrity', text_search: 'curation', zero_shot: 'curation',
  sync_plan: 'annotations', sync_apply: 'annotations', annotate_send: 'annotations', annotate_pull: 'annotations',
};

/** The form of the name by the state of the job, as in the Continuous Learning (#4035): it is going on, or it is done. */
const NAME_FORMS = /** @type {Record<string, string>} */ ({ queued: '.running', running: '.running', done: '.ended' });

/**
 * The suffix of the key of a job name in the form of a state (#4035).
 * @param {string} [status] The state of the job.
 * @returns {string} `.running` while it waits or runs, `.ended` once done, '' (the plain noun) otherwise.
 */
export const jobNameForm = (status = '') => NAME_FORMS[status] || '';

/**
 * The name of a job or event in the language of the interface, never its internal kind, in the form of its state
 * (#4035): "Exporting the project" while it waits or runs, "Project exported" once done, and the plain noun
 * ("Project export") once it failed, was canceled or when no state is given, so it claims neither that it is going
 * on nor that it happened.
 * @param {string} kind The kind of the job (`training`, `analyze`, `version`, ...).
 * @param {string} [type] The type of the event (`other` when unknown); names a kind that has no text of its own.
 * @param {string} [status] The state of the job (`queued`, `running`, `done`, `failed`, `cancelled`...).
 * @returns {string} The name.
 */
export function jobName(kind, type = 'other', status = '') {
  const key = kind === 'sync_plan' ? 'job.kind.sync_plan_generic' : `job.kind.${kind}`;
  const noun = tr(key, t(`activity.type_${type}`));
  return tr(`${key}${jobNameForm(status)}`, noun);
}

/** The names of the formats a model is exported in, for the name of its export job (#2364). */
const EXPORT_FORMATS = { onnx: 'ONNX', torchscript: 'TorchScript' };

/** The jobs that have a number of their own in the project (a training, a pre-annotation). */
const NUMBERED = new Set(['training', 'preannotate']);

/**
 * The name of a job with what tells it apart from the others of its kind: its number in the project and, for a
 * training that is queued or running, the data version it trains on ("Training #101 · v2"). A hundred queued
 * trainings are then a hundred different lines (#1958).
 * @param {string} kind The kind of the job.
 * @param {string} type The type of the event (`other` when unknown).
 * @param {{number?: number|null, version?: number|null, params?: any, status?: string}} [which] Its number and data version, when
 *   known (a split version job is named by its own version), and its state, for the form of the name (#4035).
 *   An export also gives its `params`, to name its format.
 * @returns {string} The name; without a number, the plain name.
 */
export function jobLabel(kind, type, { number = null, version = null, params = null, status = '' } = {}) {
  const name = jobName(kind, type, status);
  const format = kind === 'export' && params ? EXPORT_FORMATS[params.format] : null;
  if (format) return `${name} · ${format}`;   // which file the export makes, as the model's menu names it (#2364)
  if (kind === 'version') return version == null ? name : `${name} v${version}`;   // a split version is named by its version, as a training by its number (#2110)
  if (number == null || !NUMBERED.has(kind)) return name;
  return version == null ? `${name} #${number}` : `${name} #${number} · v${version}`;
}

/**
 * Where a job leads: the tab of its project that shows its work.
 * @param {string} kind The kind of the job.
 * @param {{project_id?: number, project_name?: string, project_deleted?: boolean}} row The job's project.
 * @returns {string} The address, or '' when the kind has no screen or the project is gone.
 */
export function kindHref(kind, row) {
  const tab = KIND_TABS[kind];
  if (!tab || !row.project_id || row.project_deleted) return '';
  return `/projects/${row.project_id}#${tab}`;
}

/**
 * The time a running job has left, when the queue could estimate it (the Activity page and the panel).
 * @param {{status: string, eta_seconds?: number|null}} row A job of the queue.
 * @returns {string} For example "5 min left", or '' while there is no estimate.
 */
export const timeLeft = (row) => (row.status === 'running' && typeof row.eta_seconds === 'number' ? t('activity.time_left', { time: durationText(row.eta_seconds) }) : '');
