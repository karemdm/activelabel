// @ts-check
/* What the Activity page (#1387) shows of an event or a job: the relative time, the name of the event, the
 * result in one line, the project (no link once it is deleted) and the status as a dot and a word. */
import { LOCALE, num, t, tr } from '../../shell/i18n.js';
import { el } from '../../shell/dom.js';

/** The types of event the history filters by (the order of the menu). */
export const EVENT_TYPES = ['training', 'version', 'import', 'map', 'preannotate', 'model', 'sync', 'export'];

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
 * The name of what happened.
 * @param {{type: string}} event An event of GET /api/activity/history.
 * @returns {string} The name of its type.
 */
export const eventName = (event) => t(`activity.type_${event.type}`);

/**
 * The outcome of an event in one line: the first line of the error of a failure, the number of a training or
 * version, otherwise up to two numbers of the job's result.
 * @param {{type: string, status: string, error?: string, result?: Record<string, *>}} event The event.
 * @returns {string} The text ('' when there is nothing to say).
 */
export function resultText(event) {
  const result = event.result || {};
  if (event.status === 'failed') return event.error || '';
  if (event.type === 'training' && result.number != null) return `#${result.number}`;
  if (event.type === 'version' && result.version != null) return `v${result.version}`;
  return Object.entries(result)
    .filter(([, value]) => typeof value === 'number')
    .slice(0, 2)
    .map(([key, value]) => `${tr(`activity.result_${key}`, key.replace(/_/g, ' '))} ${num(value)}`)
    .join(' · ');
}

/**
 * The project of a row: a link to it, or its id marked as deleted (the project is gone, so is its link).
 * @param {{project_id?: number, project_name?: string, project_deleted?: boolean}} row An event or a queue row.
 * @returns {Node|string} The cell's content ('—' for the work that belongs to no project).
 */
export function projectCell(row) {
  if (!row.project_id) return '—';
  if (row.project_deleted || !row.project_name) return el('span', { class: 'muted' }, t('activity.project_deleted', { id: `#${row.project_id}` }));
  return el('a', { href: `/projects/${row.project_id}` }, row.project_name);
}

/**
 * A status as a dot and a word (never the colour alone).
 * @param {string} status `running`, `queued`, `done`, `failed` or `cancelled`.
 * @param {string} text The word.
 * @returns {HTMLElement} The mark.
 */
export const statusDot = (status, text) => el('span', { class: `act-status st-${status}` }, el('span', { class: 'act-dot', 'aria-hidden': 'true' }), text);

/** The word of a finished event's status. */
export const statusWord = (status) => t(`activity.status_${status}`);

/** The tab of the project page where the work of each kind of job shows (the address after `#`). */
const KIND_TABS = {
  training: 'training', version: 'datasets', dataset_export: 'datasets', export: 'models', analyze: 'explore/map',
  import_folder: 'images', import_project: 'images', video_task: 'images', preannotate: 'annotations', box_masks: 'annotations',
  similarity: 'explore/map', clustering: 'explore/map', uniqueness: 'explore/map', mistakenness: 'explore/map',
  evaluation: 'models', gradcam: 'models', own_check: 'models', batch_prediction: 'models', project_export: 'datasets',
  sync_plan: 'annotations', sync_apply: 'annotations', annotate_send: 'annotations', annotate_pull: 'annotations',
};

/**
 * The name of a job or event in the language of the interface, never its internal kind.
 * @param {string} kind The kind of the job (`training`, `analyze`, `version`, ...).
 * @param {string} [type] The type of the event (`other` when unknown); names a kind that has no text of its own.
 * @returns {string} The name.
 */
export function jobName(kind, type = 'other') {
  const key = kind === 'sync_plan' ? 'job.kind.sync_plan_generic' : `job.kind.${kind}`;
  return tr(key, t(`activity.type_${type}`));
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
