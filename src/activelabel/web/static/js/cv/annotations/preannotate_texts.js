// @ts-check
/* The texts of the pre-annotation tab that change with the project type: a regression project (#712) has values
 * where the others have labels or classes. */

import { num, t } from '../../shell/i18n.js';
import { can } from '../../shell/capabilities.js';

/** @typedef {import('./preannotate.js').PreannotateState} PreannotateState */

/* the texts that say "values" instead of "labels" or "classes" in a regression project (#712) */
const VALUE_TEXTS = {
  'pre.accept_text': 'pre.accept_text_values',
  'pre.classes_all': 'pre.classes_all_values',
  'pre.classes_count': 'pre.classes_count_values',
  'error.no_class_selected': 'pre.classes_none_values',
  'pre.classes_none_btn': 'pre.classes_none_btn_values',
  'pre.classes_title': 'pre.classes_title_values',
  'pre.form_intro': 'pre.form_intro_values',
  'pre.pending': 'pre.pending_values',
  'pre.reject_text': 'pre.reject_text_values',
  'pre.reject_title': 'pre.reject_title_values',
  'pre.replace_text': 'pre.replace_text_values',
  'pre.result': 'pre.result_values',
  'pre.kept_labels': 'pre.kept_values',
  'pre.result_cancelled': 'pre.result_cancelled_values',
  'pre.result_done': 'pre.result_done_values',
  'pre.result_paused': 'pre.result_paused_values',
  'pre.review_help': 'pre.review_help_values',
  'pre.scope_unlabeled': 'pre.scope_unlabeled_values',
  'pre.set_classes': 'pre.set_classes_values',
  'pre.task_unlabeled': 'pre.task_unlabeled_values',
};

/** The key of a text, or of its variant for regression projects, whose pre-annotations are values (#712).
 *  @param {string} key A text key of the pre-annotation tab.
 *  @param {boolean} values Whether the project is a regression project.
 *  @returns {string} The key to use. */
export const textKey = (key, values) => (values && VALUE_TEXTS[key]) || key;

/** Whether the project is a regression project (#619, #712).
 *  @param {PreannotateState} block The state of the tab.
 *  @returns {boolean} True for a regression project. */
export function regression(block) {
  return can(block.page.ctx && block.page.ctx.project, 'numeric_targets');
}

/** The key of a text for the project of the tab (see textKey).
 *  @param {PreannotateState} block The state of the tab.
 *  @param {string} key A text key of the pre-annotation tab.
 *  @returns {string} The key to use. */
export function tk(block, key) {
  return textKey(key, regression(block));
}

/** The name of a requirement as the training environment lists it (``torch>=2``, ``Pillow``): lower case, one dash.
 *  @param {string} requirement A requirement of a model.
 *  @returns {string} */
const requirementName = (requirement) => String(requirement).split(/[<>=!~;[ ]/)[0].toLowerCase().replace(/[-_.]+/g, '-');

/** What a public model downloads and installs the first time, said before the run (#1809).
 *  @param {{public?: boolean, download_mb?: number|null, cached?: boolean, packages?: string[]}} model A model of the tab.
 *  @param {{exists: boolean, packages: Object<string, string>}|null} environment The training environment, null while unknown.
 *  @returns {string[]} The sentences: the weights, then the packages still to install; empty for a model trained here. */
export function weightsNotes(model, environment) {
  if (!model || !model.public) return [];
  const notes = [model.cached ? t('pre.weights_kept') : t('pre.weights_download', { size: num(model.download_mb || 0) })];
  if (environment) {
    const have = new Set(Object.keys(environment.packages || {}).map(requirementName));
    const missing = (model.packages || []).filter((r) => !environment.exists || !have.has(requirementName(r)));
    if (missing.length) notes.push(t('tr.packages_note', { list: missing.map(requirementName).join(', ') }));
  }
  return notes;
}

const WHY_SHOWN = 5;   // models explained at once; the rest are counted

/** Why each saved model that cannot pre-annotate is not offered, one sentence per model (#1809): a model that
 *  vanishes from the list leaves the person wondering where it went.
 *  @param {Array<{number: number, label?: string, task_kind?: string, why_not?: string}>} models The models of the tab.
 *  @returns {string[]} The sentences (at most five, then "and n more"); empty when every model can run. */
export function unavailableNotes(models) {
  const gone = (models || []).filter((m) => m.why_not);
  const notes = gone.slice(0, WHY_SHOWN).map((m) => t(`pre.why.${m.why_not}`, { model: `m${m.number}${m.label ? ` · ${m.label}` : ''}`, kind: m.task_kind || '?' }));
  if (gone.length > WHY_SHOWN) notes.push(t('pre.why.more', { n: num(gone.length - WHY_SHOWN) }));
  return notes;
}

/** The value of the task choice that means every task (#1809). */
export const allTasks = 'all';

/** The value of the task choice that means the images selected in the gallery (#1809). */
export const selectionTask = 'selection';

/** The job of a task as a choice: its number and the positions of its images.
 *  @param {{n: number, first: number, last: number}} job A job of a task.
 *  @returns {string} For example "Job 2 (images 101-200)". */
export const jobLabel = (job) => t('pre.job_range', { n: job.n, first: num(job.first), last: num(job.last) });

/** The counts of what the form points at: a job, a task, or every task together (#1809).
 *  @param {{data: *, form: {task: number|string|null, job: number|null}, selection?: {counts: {unlabeled: number, unreviewed: number}|null}}} block
 *   The state of the tab (`selection.counts`: what the gallery selection would fill, once the server said).
 *  @returns {{unlabeled: number, unreviewed: number, job?: boolean}|null} Null when there is no task to point at. */
export function focusOf(block) {
  const tasks = (block.data && block.data.tasks) || [];
  if (block.form.task === selectionTask) return block.selection && block.selection.counts ? block.selection.counts : { unlabeled: 0, unreviewed: 0 };
  if (block.form.task === allTasks) {
    return { unlabeled: tasks.reduce((sum, x) => sum + x.unlabeled, 0), unreviewed: tasks.reduce((sum, x) => sum + x.unreviewed, 0) };
  }
  const task = tasks.find((x) => x.id === block.form.task);
  if (!task) return null;
  const job = block.form.job && (task.jobs || []).find((j) => j.n === block.form.job);
  return job ? { ...job, job: true } : task;
}
