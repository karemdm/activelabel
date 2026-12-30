// @ts-check
/* The one place that knows which statuses of a job are "going", "finished" and "stopped" (#3753), mirroring QUEUED,
 * RUNNING, DONE, FAILED, CANCELLED and FINISHED of core/constants.py: a new status is added here and nowhere else. */

/** Whether a status is of work that waits or goes: `queued` or `running`.
 *  @param {string|null|undefined} status The status the server reports.
 *  @returns {boolean} True while there is work to follow. */
export const isActiveStatus = (status) => status === 'queued' || status === 'running';

/** Whether a status is of work that is over: `done`, `failed` or `cancelled`.
 *  @param {string|null|undefined} status The status the server reports.
 *  @returns {boolean} True once nothing more will happen. */
export const isFinishedStatus = (status) => status === 'done' || status === 'failed' || status === 'cancelled';

/** Whether a status is of work that stopped without finishing: `failed` or `cancelled`.
 *  @param {string|null|undefined} status The status the server reports.
 *  @returns {boolean} True when it failed or was cancelled. */
export const isStoppedStatus = (status) => status === 'failed' || status === 'cancelled';

/** Whether a job (or a run, a search, an analysis) is waiting or going.
 *  @param {{status?: string}|null|undefined} job What the server reports; nothing counts as not active.
 *  @returns {boolean} True while there is work to follow. */
export const isActiveJob = (job) => !!job && isActiveStatus(job.status);

/** Whether a job is over: done, failed or cancelled.
 *  @param {{status?: string}|null|undefined} job What the server reports.
 *  @returns {boolean} True once nothing more will happen. */
export const isFinishedJob = (job) => !!job && isFinishedStatus(job.status);

/** Whether a job stopped without finishing: failed or cancelled.
 *  @param {{status?: string}|null|undefined} job What the server reports.
 *  @returns {boolean} True when it failed or was cancelled. */
export const isStoppedJob = (job) => !!job && isStoppedStatus(job.status);
