// @ts-check
/* Step 3, Curation: what the summary of the analysis says (were the images measured, which ones have an issue). */

import { el } from '../../shell/dom.js';
import { num, t } from '../../shell/i18n.js';
import { isActiveJob } from '../../shell/job_status.js';
import { queuedText } from '../../shell/queued.js';
import { progressBar } from '../../shell/widgets.js';

/** @typedef {import('./curation.js').CurationState} CurationState */

/**
 * Whether the images were measured.
 * @param {CurationState} state The step.
 * @returns {boolean} True when the summary has measured images.
 */
export function analyzed(state) {
  return !!state.summary && ((state.summary.totals || {}).measured || 0) > 0;
}
/**
 * How many images have a problem (an informative check alone is not one): the server counts them (#1743).
 * @param {CurationState} state The step.
 * @returns {number} The count, 0 when there is none.
 */
export function flaggedCount(state) {
  return (state.summary && state.summary.flagged) || 0;
}
/**
 * How many images are excluded in the scope the step shows: the project's, or the task's when one is chosen (the
 * summary counts them for the task), so the tab never says 3 above an empty grid.
 * @param {CurationState} state The step.
 * @returns {number} The count, 0 when there is none.
 */
export function excludedCount(state) {
  const totals = state.task != null && state.summary ? state.summary.totals : null;
  if (totals && totals.excluded != null) return totals.excluded;
  return ((state.ctx.project || {}).counts || {}).excluded || 0;
}

/**
 * The analysis of the images queued or running now in the project, from the jobs the activity strip reads.
 * @param {{kind?: string, status?: string}[]|null|undefined} jobs The jobs of the project.
 * @returns {Record<string, any>|null} The job, null when no analysis is going on.
 */
export function analysisJob(jobs) {
  return (jobs || []).find((j) => j.kind === 'analyze' && isActiveJob(j)) || null;
}

/**
 * Where a running analysis is (#3990), as the notice of the step says it instead of "not analyzed yet": its place in
 * the queue, the images measured of all, or only that it runs before it counts.
 * @param {Record<string, any>} job The job (`status`, `done`, `total`, `position`).
 * @returns {string} The line.
 */
export function analysisText(job) {
  if (job.status === 'queued') return queuedText(job);
  return job.total ? t('cur.analyzing_n', { done: num(job.done || 0), total: num(job.total) }) : t('cur.analyzing');
}

/**
 * The line and the bar of a running analysis, for the notice of the step (#3990).
 * @param {Record<string, any>} job The job (see :func:`analysisText`).
 * @returns {HTMLElement} The line, with the bar once the job counts its images (moving without a count before).
 */
export function analysisProgress(job) {
  const text = analysisText(job);
  const counted = job.status === 'running' && !!job.total;
  return el('span', { class: 'cur-analysis', id: 'cur-analysis', role: 'status' }, el('strong', null, text),
    job.status === 'running' ? el('span', { class: `act-progress${counted ? '' : ' indeterminate'}` }, progressBar(counted ? job.done || 0 : 0, counted ? job.total : 0, text)) : null);
}
