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

/** The sessions made by the jobs `jobIds` (a job of `jobs` that is done and has `result.session.id`). */
export function sessionsOfJobs(jobs, jobIds) {
  return (jobs || []).filter((j) => jobIds.has(j.id) && j.status === 'done' && j.result && j.result.session && j.result.session.id)
    .map((j) => j.result.session.id);
}

/** Which of `ids` to bring back now: edited in the App (`data.edited`), open or applied, and not being brought back
 *  already (`busy`). `data` is the answer of GET /annotate. */
export function dueSessions(data, ids, busy) {
  const edited = (data && data.edited) || {};
  const status = new Map(((data && data.sessions) || []).map((s) => [s.id, s.status]));
  return ids.filter((id) => (Number(edited[id]) || 0) > 0 && LIVE.includes(status.get(id)) && !busy.has(id));
}

/** The message of an apply: how many images changed and how (the counts of `applied`). */
export function appliedMessage(applied) {
  const a = applied || {};
  return t('quick.applied', {
    images: tn('annotate.images_n', Number(a.images_changed ?? a.images ?? 0) || 0),
    added: a.added || 0, edited: a.edited || 0, removed: a.removed || 0,
  });
}

/** Waits for job `id` to end (one read per `every` ms). Returns the finished job. */
export async function waitJob(id, { every = 1000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  for (;;) {
    const job = await api('GET', `/jobs/${encodeURIComponent(id)}`);
    if (FINISHED.includes(job.status)) return job;
    await sleep(every);
  }
}

/** Brings back the sessions started from the lightbox (`page.ctx.quickEditJobs`, the job ids of "Edit in FiftyOne")
 *  each time the count of edited images comes (on coming back to the window, see edited.js). `after()` is called
 *  after an apply or an undo (the step redraws its counts and images). Returns the watcher (for the tests). */
export function watchQuickEdits(page, { after = () => {}, wait = waitJob } = {}) {
  const fm = { page, after, wait };
  fm.watcherFn = (data) => watcher(fm, data);
  fm.bringBackFn = (sid) => bringBack(fm, sid);

  watchQuickEditsStage1(fm);
  return { watcher: fm.watcherFn, bringBack: fm.bringBackFn };
}

function watchQuickEditsStage1(fm) {
  fm.ctx = fm.page.ctx;
  fm.projectId = fm.page.projectId;
  fm.busy = new Set();
  fm.ctx.editedWatchers = fm.ctx.editedWatchers || [];
  fm.ctx.editedWatchers.push(fm.watcherFn);
}

async function undo(fm, sid, button) {
  button.disabled = true;
  try {
    await api('POST', `/projects/${fm.projectId}/annotate/${encodeURIComponent(sid)}/undo`);
    toast(t('annotate.undone'), 'success', 6000);
    await fm.after();
  } catch (err) { button.disabled = false; toastError(err); }
}
function review(fm, sid) {
  fm.page.showTab('annotations', true);
  setTimeout(() => fm.ctx.panels.annotations.reveal(sid), 80);
}
async function bringBack(fm, sid) {
  fm.busy.add(sid);
  try {
    const started = await api('POST', `/projects/${fm.projectId}/annotate/${encodeURIComponent(sid)}/pull?apply=auto`);
    const job = await fm.wait(started.id);
    if (job.status !== 'done') { toastError(new Error(job.error || t('quick.failed'))); return; }
    const result = job.result || {};
    if (result.applied) {
      const undoBtn = el('button', { type: 'button', class: 'btn small', 'data-action': 'quick-undo', onclick: () => undo(fm, sid, undoBtn) }, t('annotate.undo'));
      toast(el('span', { class: 'quick-applied' }, appliedMessage(result.applied), ' ', undoBtn), 'success', 15000);
      await fm.after();
    } else if (result.review && result.review !== 'nothing_changed') {
      const go = el('button', { type: 'button', class: 'btn small', onclick: () => review(fm, sid) }, t('quick.review'));
      toast(el('span', null, t(result.review === 'asked' ? 'quick.review_asked' : 'quick.review_needed'), ' ', go), 'info', 15000);
    }
  } catch (err) {
    if (err.status !== 409) toastError(err);   // 409: another read of this session is running (the App's button)
  } finally {
    fm.busy.delete(sid);
  }
}
function watcher(fm, data) {
  if (!fm.ctx.quickEditJobs.size) return;
  const ids = sessionsOfJobs(fm.ctx.jobs, fm.ctx.quickEditJobs);
  dueSessions(data, ids, fm.busy).forEach((sid) => { bringBack(fm, sid); });
}
