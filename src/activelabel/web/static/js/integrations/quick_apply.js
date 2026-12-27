// @ts-check
/* Edits of one image made in the FiftyOne App come back by themselves (#807). "Edit in FiftyOne" in the lightbox
 * opens one image in the App; when the person comes back to this window with that image edited, the edits are read
 * and applied at once (the same `pull?apply=auto` as the App's "Enviar ao ActiveLabel"), and a message says what
 * changed, with *Undo*. Nothing is applied when the edits need a look (shapes it cannot read, conflicts, unknown
 * classes) or the project asks for a review first: the message then leads to the session card. Only the sessions
 * started from the lightbox of this page are watched; the others keep their card and the App's button. */
import { api } from '../shell/api.js';
import { el } from '../shell/dom.js';
import { t, tn } from '../shell/i18n.js';
import { toast, toastError } from '../shell/toast.js';

/** Sessions that can be brought back by themselves: still open, or applied and edited again in the App. */
const LIVE = ['open', 'applied'];
const FINISHED = ['done', 'failed', 'cancelled'];

/**
 * The sessions made by the jobs `jobIds` (a job of `jobs` that is done and has `result.session.id`).
 * @param {any[]} jobs The jobs of the page.
 * @param {Set<string>} jobIds The ids of the jobs to look at.
 * @returns {string[]} The ids of the sessions.
 */
export function sessionsOfJobs(jobs, jobIds) {
  return (jobs || []).filter((j) => jobIds.has(j.id) && j.status === 'done' && j.result && j.result.session && j.result.session.id)
    .map((j) => j.result.session.id);
}

/**
 * Which of `ids` to bring back now: edited in the App (`data.edited`), open or applied, and not being brought back
 * already (`busy`).
 * @param {any} data The answer of GET /annotate.
 * @param {string[]} ids The sessions to look at.
 * @param {Set<string>} busy The sessions being brought back now.
 * @returns {string[]} The ids that are due.
 */
export function dueSessions(data, ids, busy) {
  const edited = (data && data.edited) || {};
  const status = new Map(((data && data.sessions) || []).map((s) => [s.id, s.status]));
  return ids.filter((id) => (Number(edited[id]) || 0) > 0 && LIVE.includes(status.get(id)) && !busy.has(id));
}

/**
 * The message of an apply: how many images changed and how (the counts of `applied`).
 * @param {any} applied The counts of the apply (`images_changed`, `added`, `edited`, `removed`).
 * @returns {string} The message.
 */
export function appliedMessage(applied) {
  const a = applied || {};
  return t('quick.applied', {
    images: tn('annotate.images_n', Number(a.images_changed ?? a.images ?? 0) || 0),
    added: a.added || 0, edited: a.edited || 0, removed: a.removed || 0,
  });
}

/**
 * Waits for job `id` to end (one read per `every` ms).
 * @param {string} id The job.
 * @param {{every?: number, sleep?: (ms: number) => Promise<void>}} [options] The wait between reads, and the way to wait (replaced in the tests).
 * @returns {Promise<any>} The finished job.
 */
export async function waitJob(id, { every = 1000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  for (;;) {
    const job = await api('GET', `/jobs/${encodeURIComponent(id)}`);
    if (FINISHED.includes(job.status)) return job;
    await sleep(every);
  }
}

/**
 * What the lightbox's page gives the watcher.
 *
 * @typedef {object} QuickEditsPage
 * @property {{jobs: object[], quickEditJobs: Set<string>, editedWatchers?: ((data: object) => void)[], panels: {annotations: {reveal: (sid: string) => void}}}} ctx
 *   The project page's shared state.
 * @property {number|string} projectId The project.
 * @property {(tab: string, keep?: boolean) => void} showTab Shows another step.
 */

/**
 * What one watcher of quick edits keeps.
 *
 * @typedef {object} QuickEditsState
 * @property {QuickEditsPage} page What the project page gives it.
 * @property {QuickEditsPage['ctx']} ctx The project page's shared state.
 * @property {number|string} projectId The project.
 * @property {() => unknown} after Called after an apply or an undo.
 * @property {(id: string) => Promise<any>} wait Waits for a job to end.
 * @property {Set<string>} busy The sessions being brought back now.
 * @property {((data: object) => void)|null} watcherFn The watcher (set once the state exists).
 * @property {((sid: string) => Promise<void>)|null} bringBackFn Brings a session back (set once the state exists).
 */

/**
 * Brings back the sessions started from the lightbox (`page.ctx.quickEditJobs`, the job ids of "Edit in FiftyOne")
 * each time the count of edited images comes (on coming back to the window, see edited.js).
 * @param {QuickEditsPage} page The project page.
 * @param {{after?: () => unknown, wait?: (id: string) => Promise<any>}} [options] `after()` is called after an apply or an undo (the step redraws its counts and images); `wait` waits for a job.
 * @returns {{watcher: (data: object) => void, bringBack: (sid: string) => Promise<void>}} The watcher and the way to bring a session back (for the tests).
 */
export function watchQuickEdits(page, { after = () => {}, wait = waitJob } = {}) {
  /** @type {QuickEditsState} */
  const watch = { page, ctx: page.ctx, projectId: page.projectId, after, wait, busy: new Set(), watcherFn: null, bringBackFn: null };
  watch.watcherFn = (data) => watcher(watch, data);
  watch.bringBackFn = (sid) => bringBack(watch, sid);
  watch.ctx.editedWatchers = watch.ctx.editedWatchers || [];
  watch.ctx.editedWatchers.push(watch.watcherFn);
  return { watcher: watch.watcherFn, bringBack: watch.bringBackFn };
}

/**
 * Undoes the apply of a session brought back, from the button of the message.
 * @param {QuickEditsState} watch The watcher's state.
 * @param {string} sid The session.
 * @param {HTMLButtonElement} button The button of the message (disabled while it works).
 * @returns {Promise<void>} Resolves when undone or failed.
 */
async function undo(watch, sid, button) {
  button.disabled = true;
  try {
    await api('POST', `/projects/${watch.projectId}/annotate/${encodeURIComponent(sid)}/undo`);
    toast(t('annotate.undone'), 'success', 6000);
    await watch.after();
  } catch (err) { button.disabled = false; toastError(err); }
}
/**
 * Goes to the Annotations step and brings the session card into view.
 * @param {QuickEditsState} watch The watcher's state.
 * @param {string} sid The session.
 */
function review(watch, sid) {
  watch.page.showTab('annotations', true);
  setTimeout(() => watch.ctx.panels.annotations.reveal(sid), 80);
}
/**
 * Reads the edits of a session (`pull?apply=auto`) and says what it applied, or leads to the review.
 * @param {QuickEditsState} watch The watcher's state.
 * @param {string} sid The session.
 * @returns {Promise<void>} Resolves when the message was shown.
 */
async function bringBack(watch, sid) {
  watch.busy.add(sid);
  try {
    const started = await api('POST', `/projects/${watch.projectId}/annotate/${encodeURIComponent(sid)}/pull?apply=auto`);
    const job = await watch.wait(started.id);
    if (job.status !== 'done') { toastError(new Error(job.error || t('quick.failed'))); return; }
    const result = job.result || {};
    if (result.applied) {
      const undoBtn = el('button', { type: 'button', class: 'btn small', 'data-action': 'quick-undo', onclick: () => undo(watch, sid, undoBtn) }, t('annotate.undo'));
      toast(el('span', { class: 'quick-applied' }, appliedMessage(result.applied), ' ', undoBtn), 'success', 15000);
      await watch.after();
    } else if (result.review && result.review !== 'nothing_changed') {
      const go = el('button', { type: 'button', class: 'btn small', onclick: () => review(watch, sid) }, t('quick.review'));
      toast(el('span', null, t(result.review === 'asked' ? 'quick.review_asked' : 'quick.review_needed'), ' ', go), 'info', 15000);
    }
  } catch (err) {
    if (err.status !== 409) toastError(err);   // 409: another read of this session is running (the App's button)
  } finally {
    watch.busy.delete(sid);
  }
}
/**
 * Brings back the sessions of the lightbox that were edited in the App, when the count of edited images comes.
 * @param {QuickEditsState} watch The watcher's state.
 * @param {any} data The answer of GET /annotate.
 */
function watcher(watch, data) {
  if (!watch.ctx.quickEditJobs.size) return;
  const ids = sessionsOfJobs(watch.ctx.jobs, watch.ctx.quickEditJobs);
  dueSessions(data, ids, watch.busy).forEach((sid) => { bringBack(watch, sid); });
}
