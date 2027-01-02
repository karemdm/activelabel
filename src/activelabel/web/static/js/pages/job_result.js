// @ts-check
/* What a finished job gave and what it was started with, in words of the interface (#1693): the strip of a
 * project, the toasts and the Activity page say the same. A result has a text per kind of job; the other numbers
 * show with their translated names, and the parameters as label/value pairs (never raw JSON). */
import { imagesOf, toolName } from '../integrations/tools.js';
import { jobFailure } from '../shell/api.js';
import { resultText, shownStatus } from '../shell/activity_format.js';
import { metricName } from '../cv/common/names.js';
import { fmtMetric, num, t, tn, tr } from '../shell/i18n.js';
import { EXPORT_KIND } from '../cv/datasets/export.js';

/** The words of the main metric an evaluation job records (`result.metric`), as the evaluation screen names them. */
const EVALUATION_METRICS = { accuracy: 'tr.metric.accuracy', r2: 'tr.metric.r2', map: 'tr.metric.map50_95', oks: 'md.eval_oks', miou: 'tr.metric.miou' };

/**
 * The outcome of a finished job in one line, with the words of its kind.
 * @param {{kind: string, params?: Record<string, *>, result?: Record<string, *>}} job The job (or an event of the history).
 * @returns {string} The text ('' when its kind has no words of its own).
 */
export function jobResult(job) {
  const r = job.result || {};
  if (job.kind === 'analyze' && 'measured' in r) {
    const flagged = Object.values(r.issues || {}).reduce((a, n) => a + (Number(n) || 0), 0);
    return (r.measured ? tn('jobs.result_analyze', r.measured, { flagged: num(flagged) }) : t('jobs.result_analyze_none', { flagged: num(flagged) }));
  }
  if (job.kind === 'import_folder' && 'added' in r) return tn('images.added', r.added);
  /* the other processes of the Curation say what they gave too (#4581) */
  if ((job.kind === 'similarity' || job.kind === 'clustering') && 'groups' in r) return tn('jobs.result_similarity', r.images || 0, { groups: num(r.groups) });
  if (job.kind === 'mistakenness' && 'suspects' in r) return tn('lc.summary', r.images || 0, { found: num(r.suspects) });
  if (job.kind === 'uniqueness' && 'images' in r) return tn('jobs.result_uniqueness', r.images);
  if (job.kind === 'annotate_send' && r.session && typeof r.session === 'object') {
    return tn('jobs.result_annotate_send', imagesOf(r.session), { tool: toolName(r.session.tool) });
  }
  if (job.kind === 'sync_plan' && 'plan_id' in r) {
    /* every change counts, in images (#1703): a task counts for its images */
    const len = (x) => (Array.isArray(x) ? x.length : Number(x) || 0);
    const images = (tasks) => (Array.isArray(tasks) ? tasks.reduce((n, x) => n + (Number(x && x.images) || 0), 0) : 0);
    const incoming = len(r.pull) + len(r.remove_local) + len(r.restore_local) + images(r.tasks_new);
    const sent = 'images_new' in r ? len(r.images_new) : len(r.add) + images(r.tasks_create);  /* images sent for the first time, in new tasks or added */
    const outgoing = len(r.push) + sent + len(r.remove_remote) + len(r.restore_remote) + images(r.tasks_delete);
    const conflicts = len(r.conflicts);
    if (!incoming && !outgoing && !conflicts) return t('jobs.result_sync_plan_none');
    return t('jobs.result_sync_plan', { pull: num(incoming), push: num(outgoing), conflicts: num(conflicts) });
  }
  if (job.kind === 'sync_apply') {
    const n = (...keys) => Number(keys.map((k) => r[k]).find((v) => v != null)) || 0;
    /* images only (#1703): the tasks and labels are in the result card of the sync */
    const incoming = n('pulled') + n('removed_local') + n('restored_local');
    const outgoing = n('pushed') + n('images_new') + n('removed_remote') + n('restored_remote');
    const base = t('jobs.result_sync_apply', { pull: num(incoming), push: num(outgoing) });
    const left = n('conflicts_left');
    return left ? `${base} ${tn('jobs.result_sync_left', left)}` : base;
  }
  if (job.kind === EXPORT_KIND && 'images' in r) {
    return tn((job.params || {}).images === false ? 'jobs.result_dataset_export_labels' : 'jobs.result_dataset_export', r.images, { version: (job.params || {}).number, format: String(r.format).toUpperCase() });
  }
  if (job.kind === 'images_export' && 'images' in r) {
    return tn((job.params || {}).images === false ? 'jobs.result_images_export_labels' : 'jobs.result_images_export', r.images, { format: String(r.format).toUpperCase() });
  }
  if (job.kind === 'project_export' && 'images' in r) return tn('jobs.result_project_export', r.images, { files: num(r.files) });
  if (job.kind === 'annotations_import' && 'labels_imported' in r) {
    const mode = String((job.params || {}).mode);
    const text = t('jobs.result_annotations_import', { mode: tr(`ann.mode_${mode}`, tr(`ann.mode_${mode}_values`, mode)), labels: tn('jobs.result_annotations_labels', r.labels_imported), images: tn('ann.impact_images', r.images_imported) });
    return r.backup ? `${text} ${t('jobs.result_annotations_backup')}` : text;
  }
  if (job.kind === 'evaluation' && r.metric && r.value != null) {   // where it was measured and its main metric (#3583)
    return t('jobs.result_evaluation', { model: (job.params || {}).model, part: r.task_name ? r.task_name : tr(`ds.part_${r.part}`, String(r.part)), metric: t(EVALUATION_METRICS[r.metric] || r.metric), value: fmtMetric(r.value) });
  }
  if (job.kind === 'annotate_pull' && r.diff) return tn('jobs.result_annotate_pull', r.diff.images_changed || 0);
  return '';
}

/**
 * What a training or a data version of the history gave (#4613): the best value of a finished training and its
 * epochs, the epochs a paused one kept and where Resume starts (the CL's `ui.activity.kept_epochs`), the images of
 * each part of a version.
 * @param {{kind?: string, status: string, params?: object, result?: Record<string, *>}} item An event of the history.
 * @returns {string} The text ('' for another line, or one with nothing to say).
 */
export function savedResult(item) {
  const r = item.result || {};
  if (item.kind === 'training' && shownStatus(/** @type {*} */ (item)) === 'paused') {
    return r.kept != null && r.epochs ? tn('activity.training_kept', r.epochs, { done: num(r.kept), next: num(Math.min(r.kept + 1, r.epochs)) }) : '';
  }
  if (item.status !== 'done') return '';
  if (item.kind === 'training') {
    const best = r.best != null && r.metric ? t('activity.training_best', { metric: metricName(r.metric), value: fmtMetric(r.best) }) : '';
    return [best, r.epochs ? tn('tr.est_epochs', r.epochs) : ''].filter(Boolean).join(' · ');
  }
  if (item.kind === 'version' && r.parts) return Object.entries(r.parts).map(([part, n]) => `${tr(`ds.part_${part}`, part)} ${num(n)}`).join(' · ');
  return '';
}

/**
 * The outcome of a line of the Activity page: the failure in the language of the interface (by its code, else its
 * error), the words of its kind, else its numbers; a training or a version says what it gave (savedResult).
 * @param {{kind?: string, type?: string, status: string, error?: string, error_code?: string, error_params?: object, params?: object, result?: object}} item The line.
 * @returns {string} The text ('' when there is nothing to say).
 */
export function lineResult(item) {
  if (item.status === 'failed') return jobFailure(/** @type {*} */ (item)) || '';   // "interrupted" was shown raw (#3559)
  const saved = savedResult(item);
  if (saved) return [resultText(/** @type {*} */ (item)), saved].filter(Boolean).join(' · ');   // after "Resumed after a restart"
  return (item.status === 'done' && jobResult({ kind: item.kind || '', params: item.params, result: item.result })) || resultText(/** @type {*} */ (item));
}

/**
 * The text of one parameter's value ('' for what cannot be said in a few words).
 * @param {*} value The value of one parameter of a job.
 * @returns {string} The text of the value.
 */
function paramValue(value) {
  if (typeof value === 'boolean') return t(value ? 'activity.param_true' : 'activity.param_false');
  if (typeof value === 'number') return num(value);
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.every((v) => typeof v !== 'object')) return value.join(', ');
  return '';
}

/**
 * What a job was started with, as label/value pairs: only the parameters the interface has a name for. A name of
 * its kind comes first (the `number` of a training is the run, of a dataset export the version).
 * @param {Record<string, *>} [params] The parameters of the job.
 * @param {string} [kind] The kind of the job.
 * @returns {[string, string][]} The pairs.
 */
export function paramFields(params = {}, kind = '') {
  const label = (key) => tr(`activity.param_${kind}_${key}`, tr(`activity.param_${key}`, ''));
  return Object.entries(params || {})
    .map(([key, value]) => /** @type {[string, string]} */ ([label(key), paramValue(value)]))
    .filter(([label, value]) => label && value !== '');
}
