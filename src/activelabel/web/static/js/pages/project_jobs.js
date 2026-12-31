// @ts-check
/* The activity strip of a project (running and finished jobs), its history, and the job helpers the steps
 * share (is it running, did it go stale, start one and wait for the strip to show it). */
import { isHttp, jobMessage, statusText, toolName } from '../integrations/tools.js';
import { jobName, jobNameForm } from '../shell/activity_format.js';
import { jobResult } from './job_result.js';
import { api, jobFailure } from '../shell/api.js';
import { openModal } from '../shell/dialogs.js';
import { el, externalLink, fill, icon } from '../shell/dom.js';
import { fmtDateTime, num, t, tn, tr } from '../shell/i18n.js';
import { dropTab, showInTab } from '../shell/newtab.js';
import { percent } from '../shell/numbers.js';
import { isActiveJob, poll } from '../shell/poll.js';
import { readJson, writeJson } from '../shell/storage.js';
import { toast, toastError } from '../shell/toast.js';
import { progressBar, statusBadge } from '../shell/widgets.js';
import { EXPORT_KIND, exportUrl } from '../cv/datasets/export.js';
import { QUEUE_ROWS, holdQueue } from '../shell/queue_indicator.js';
import { isActiveStatus } from '../shell/job_status.js';

const STALE_CODES = new Set(['plan_not_found', 'sync_remote_changed', 'sync_local_changed', 'sync_link_changed', 'sync_task_has_new_images']);
const RUN_KINDS = new Set(['training', 'export', 'preannotate']);

const FRESH_MS = 3000;   // a read of the jobs this recent answers a read of the queue (no second request)
const TOAST_GAP = 8;   // px between the activity strip and the toasts above it

/**
 * Builds the activity strip of the project page (`page.jobsBox`) and returns the job helpers the steps share.
 *  `page` is the object of the project page (pages/project.js will build it; today initProject in main.js).
 * @param {any} page The project page (`ctx`, `jobsBox`, `projectId`...).
 * @returns {object} The job helpers (`isActive`, `isStale`, `jobStarted`, `pollJobs`, `renderJobs`, `stopPolling`...).
 */
export function createActivities(page) {
  const fm = { page };

  stage1(fm);
  return { isActive: isActiveJob, isRemoteGone: isRemoteGone, isStale: (job) => isStale(fm, job), jobError: jobFailure, jobStarted: (job) => jobStarted(fm, job), kindActive: (...args) => kindActive(fm, ...args), pollJobs: () => pollJobs(fm), renderJobs: () => renderJobs(fm), syncJobTool: (job) => syncJobTool(fm, job), stopPolling: fm.poller.stop, isPolling: () => fm.poller.running };
}

/**
 * First half of the set-up of the strip: takes what it needs from the page, reads the saved choices of this
 * project and creates the poller.
 * @param {any} fm The state of the activity strip.
 */
function stage1(fm) {
  fm.ctx = fm.page.ctx;
  fm.jobsBox = fm.page.jobsBox;
  fm.planIsEmpty = fm.page.planIsEmpty;
  fm.projectId = fm.page.projectId;
  fm.refreshProject = fm.page.refreshProject;
  fm.showMissing = fm.page.showMissing;
  fm.showTab = fm.page.showTab;
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => placeToasts(fm)).observe(fm.jobsBox);
  /* the comparison no longer matches the project or the tool: compare again */
  /* Runs, exports and pre-annotations stop through their own endpoint (it ends the process and marks the
     run), which needs the run number: the job does not carry it, so these are canceled in their step. */
  /* A small pill in the corner (#262): what is running, or the latest finished activity. A failure stays
     on the pill (red, with its icon and word) until the person opens it; a success fades after a few
     seconds. The pill opens the card with the details and the history; finished activities that were
     closed stay closed (remembered per project in this browser). A hidden live line tells screen
     readers when the activity changes (not at every percent). */
  fm.jobsKey = `al.jobs.${fm.projectId}`;
  fm.jobsPrefs = { min: true, closed: new Set((readJson(fm.jobsKey, {}) || {}).closed || []) };
  fm.jobsFocus = null;
  fm.jobsFade = null;
  fm.jobsSeen = new Set(); // failures the person opened: from then on they fade like successes
  fm.jobsLive = el('p', { class: 'sr-only', role: 'status' });
  document.body.appendChild(fm.jobsLive);
  fm.historyDlg = null;
  fm.poller = poll(() => readJobs(fm), { every: 2000, retry: 5000, tries: Infinity, onError: (err) => readFailed(fm, err) });
  /* a job started elsewhere (another tab, the API) starts no poll here, and a short one ends between two reads:
     each read of the queue (the sidebar's own loop, every 15 s while its panel is closed) reads the project's jobs
     once when this loop is idle, so the strip and the overview's activity card see it within one cycle (#861) */
  fm.shown = false;
  fm.onQueueRead = (e) => onQueueRead(fm, e);   // one function, so the page can stop listening when it is left
  document.addEventListener(QUEUE_ROWS, fm.onQueueRead);
  fm.releaseQueue = holdQueue();   // the read of the queue runs every 3 s while the page is open, not every 15 s
}

/**
 * The toasts stack above the strip, never over it (#868): its height, with a gap, while it shows
 * @param {any} fm The state of the strip.
 */
function placeToasts(fm) {
  const h = fm.jobsBox.isConnected && !fm.jobsBox.hidden ? Math.ceil(fm.jobsBox.getBoundingClientRect().height) : 0;
  document.documentElement.style.setProperty('--jobs-h', h ? `${h + TOAST_GAP}px` : '0px');
}
/**
 * A failed job's text is the one of its code (jobFailure): a stale comparison says what changed, here or in the
 * tool
 * @param {any} fm The state of the strip.
 * @param {any} job The job.
 * @returns {boolean} True for a stale comparison.
 */
function isStale(fm, job) {
  return job.kind === 'sync_apply' && STALE_CODES.has(job.error_code);
}
/**
 * The linked project was deleted in the tool: say so plainly and how to go on
 * @param {any} job The job.
 * @returns {boolean} True when it is gone.
 */
function isRemoteGone(job) {
  return /^sync_/.test(job.kind) && job.error_code === 'remote_gone';
}
/**
 * The tool a sync job talks to, from the job or the answers of the server.
 * @param {any} fm The state of the activity strip.
 * @param {any} job The job.
 * @returns {string} The tool name, or an empty text.
 */
function syncJobTool(fm, job) {
  const r = job.result || {};
  const x = fm.ctx.syncTool[job.id] || job.tool || r.tool || (job.params && job.params.tool) || (job.meta && job.meta.tool);
  return typeof x === 'string' ? x : '';
}
/**
 * The name of a kind of job, with the tool for a sync, in the form of the state it is given (#4035).
 * @param {any} fm The state of the activity strip.
 * @param {string} kind The kind of the job.
 * @param {any} job The job, when there is one.
 * @param {string} [status] The state that picks the form ("Exporting the project", "Project exported"); the plain
 *   noun without one (the summary line already says the state).
 * @returns {string} The text.
 */
function kindText(fm, kind, job, status = '') {
  if (kind === 'sync_plan') {
    const tool = job ? syncJobTool(fm, job) : '';
    const key = tool ? 'job.kind.sync_plan' : 'job.kind.sync_plan_generic';
    const vars = tool ? { tool: toolName(tool) } : undefined;
    return tr(`${key}${jobNameForm(status)}`, t(key, vars), vars);
  }
  return jobName(kind, 'other', status);
}
/**
 * The step of the project a job belongs to, to open it from the strip.
 * @param {any} job The job.
 * @returns {string} The step.
 */
function jobStep(job) {
  const kind = String(job.kind || '');
  if (/^sync_/.test(kind)) return 'annotations';
  if (kind === 'training') return 'training';
  if (kind === 'export') return 'models';
  if (kind === EXPORT_KIND) return 'datasets';
  if (kind === 'preannotate') return 'annotations';
  if (kind === 'video_task') return 'images';
  if (/fiftyone/.test(kind)) return 'fiftyone';
  if (/analy|curat/.test(kind)) return 'curation';
  if (/annot/.test(kind)) return 'annotations';
  return 'images';
}
/**
 * Where a finished job left the App: the address of a view (`url`) or the link of an edit session
 * @param {any} job The job.
 * @returns {string} The address, or an empty text.
 */
function appAddress(job) {
  const r = job.result || {};
  const link = (r.links || []).find((l) => l && isHttp(l.url));
  return isHttp(r.url) ? r.url : (link ? link.url : '');
}
/**
 * The id of the session a job opened, wherever its result holds it.
 * @param {any} job The job.
 * @returns {any} The id, or undefined.
 */
function jobSessionId(job) {
  const s = job.result && job.result.session;
  return s && typeof s === 'object' ? s.id : s;
}
/**
 * One job row (used by the bar and by the history dialog)
 * @param {any} fm The state of the strip.
 * @param {any} job The job.
 * @returns {HTMLElement} The row.
 */
function jobRow(fm, job) {
  const active = isActiveJob(job);
  const step = jobStep(job);
  const url = job.result && job.result.url;
  return el('li', { class: `job job-${job.status}`, 'data-job': job.id },
    el('div', { class: 'job-top' },
      el('strong', null, kindText(fm, job.kind, job, job.status)),
      statusBadge(job.status, statusText(job.status)),
      el('span', { class: 'muted small' }, fmtDateTime(job.finished || job.started || job.created)),
      active && !RUN_KINDS.has(job.kind) ? el('button', { type: 'button', class: 'btn small', onclick: () => cancelJob(fm, job) }, t('queue.cancel')) : null,
      !active && job.status === 'done' && step === 'fiftyone' && url
        ? externalLink(url, { class: 'btn small' }, t('jobs.open'))
        : null,
      !active && job.status === 'done' && job.kind === EXPORT_KIND
        ? el('a', { class: 'btn small', href: exportUrl(fm.projectId, job.params.number, job.id), download: '' }, t('jobs.download'))
        : null,
      !active && job.status === 'done' && step !== 'fiftyone' && job.kind !== EXPORT_KIND
        ? el('button', { type: 'button', class: 'btn small', onclick: () => { closeHistory(fm); fm.showTab(step, true); if (/^annotate_/.test(job.kind)) setTimeout(() => fm.ctx.panels.annotations.reveal(jobSessionId(job)), 80); else if (/^sync_/.test(job.kind)) setTimeout(() => fm.ctx.panels.annotations.reveal('sync'), 80); } }, t('jobs.see_result'))
        : null),
    active ? el('div', { class: 'job-progress' }, progressBar(job.done, job.total, kindText(fm, job.kind, job, job.status)),
      el('span', { class: 'muted' }, job.total ? `${num(job.done)} / ${num(job.total)}` : '')) : null,
    active && job.message ? el('div', { class: 'muted job-msg' }, jobMessage(job)) : null,
    !active && job.status === 'done' && jobResult(job) ? el('div', { class: 'muted job-msg' }, jobResult(job)) : null,
    job.error ? el('div', { class: 'job-error' }, `${t('common.error')} ${jobFailure(job)}`) : null);
}
/**
 * Remembers in this browser whether the strip is minimized and which finished jobs were closed.
 * @param {any} fm The state of the activity strip.
 */
function saveJobsPrefs(fm) {
  writeJson(fm.jobsKey, { min: fm.jobsPrefs.min, closed: [...fm.jobsPrefs.closed].slice(-200) });
}
/** Milliseconds a finished job stays in the minimized strip, and in the open one (a card with the result to read), before it goes. */
const FADE_MS = 6000;
const FADE_OPEN_MS = 10000;
/**
 * Closes a finished job after a while; the time waits while the pointer is on the strip.
 * @param {any} fm The state of the activity strip.
 * @param {string} id The finished job.
 * @param {number} ms The time to stay, in milliseconds.
 */
function fadeAway(fm, id, ms) {
  fm.jobsFade = setTimeout(() => {
    if (fm.jobsBox.matches(':hover')) { fadeAway(fm, id, FADE_MS); return; }
    fm.jobsPrefs.closed.add(id);
    saveJobsPrefs(fm);
    renderJobs(fm);
  }, ms);
}
/**
 * Draws the strip again from the jobs read last.
 * @param {any} fm The state of the activity strip.
 */
function renderJobs(fm) {
  if (fm.ctx.syncDraw) fm.ctx.syncDraw();
  fm.ctx.watchers.forEach((watch) => watch());
  const all = [...fm.ctx.jobs].sort((a, b) => String(b.created).localeCompare(String(a.created)));
  const running = all.filter(isActiveJob);
  const finished = all.filter((j) => !isActiveJob(j));
  const latest = finished.slice(0, 1).filter((j) => !fm.jobsPrefs.closed.has(j.id));
  const shown = [...running, ...latest];
  fm.jobsBox.hidden = !shown.length;
  fm.jobsBox.classList.toggle('min', fm.jobsPrefs.min);
  clearTimeout(fm.jobsFade);
  if (!shown.length) { fill(fm.jobsBox); fm.jobsLive.textContent = ''; return; }
  const pct = running.length === 1 && running[0].total ? percent(running[0].done, running[0].total) : null;
  const summary = running.length
    ? `${tn('jobs.running_n', running.length)}${pct != null ? ` · ${pct}%` : ''}${running.length === 1 && running[0].message ? ` · ${jobMessage(running[0])}` : ''}`
    : `${statusText(latest[0].status)} · ${kindText(fm, latest[0].kind, latest[0])}`;
  const glyph = running.length ? el('span', { class: 'tr-dot', 'aria-hidden': 'true' }) : icon(latest[0].status === 'done' ? 'check' : 'error', 14);
  const said = `${t('jobs.title')}: ${running.length ? tn('jobs.running_n', running.length) : summary}`;
  if (fm.jobsLive.textContent !== said) fm.jobsLive.textContent = said;
  const state = running.length ? 'running' : latest[0].status;
  const fades = !running.length && (state !== 'failed' || fm.jobsSeen.has(latest[0].id));
  if (fades && (fm.jobsPrefs.min || state === 'done')) fadeAway(fm, latest[0].id, fm.jobsPrefs.min ? FADE_MS : FADE_OPEN_MS);   // the open card of a success goes too, as the other notices do; a failure stays (#3402)
  const toggle = (min) => {
    if (!min) finished.forEach((j) => fm.jobsSeen.add(j.id));  // opened: the failure was seen
    fm.jobsPrefs.min = min; saveJobsPrefs(fm); fm.jobsFocus = min ? 'open' : 'min'; renderJobs(fm);
  };
  const close = () => {
    finished.forEach((j) => fm.jobsPrefs.closed.add(j.id));
    if (running.length) fm.jobsPrefs.min = true;
    saveJobsPrefs(fm);
    fm.jobsFocus = running.length ? 'open' : null;
    renderJobs(fm);
  };
  if (fm.jobsPrefs.min) {
    const pill = el('button', { type: 'button', class: `jobs-pill is-${state}${fades ? ' fades' : ''}`, 'data-jobs': 'open', 'aria-expanded': 'false', onclick: () => toggle(false) },
      glyph, el('span', null, summary), el('span', { class: 'sr-only' }, t('jobs.show')));
    /* a failure that stays (a comparison that failed, for instance) can be dismissed without opening it */
    const dismiss = state === 'failed' && !fades
      ? el('button', { type: 'button', class: 'icon-btn small jobs-dismiss', 'data-jobs': 'dismiss', 'aria-label': `${t('jobs.dismiss')}: ${summary}`, title: t('jobs.dismiss'), onclick: close }, icon('close', 14))
      : null;
    fill(fm.jobsBox, el('div', { class: 'jobs-pill-row' }, pill, dismiss));
  } else {
    const head = el('div', { class: 'jobs-head' },
      el('h2', null, t('jobs.title')),
      el('span', { class: 'muted jobs-summary' }, summary),
      finished.length > 1 ? el('button', { type: 'button', class: 'btn small', onclick: () => openHistory(fm) }, t('jobs.history', { n: num(finished.length) })) : null,
      el('button', { type: 'button', class: 'icon-btn', 'data-jobs': 'min', 'aria-expanded': 'true', 'aria-label': t('jobs.minimize'), title: t('jobs.minimize'), onclick: () => toggle(true) }, icon('chevron', 16)),
      running.length ? null : el('button', { type: 'button', class: 'icon-btn', 'data-jobs': 'close', 'aria-label': t('jobs.close'), title: t('jobs.close'), onclick: close }, icon('close', 16)));   // with a job running Minimize is the one way to put the bar away (#3955)
    fill(fm.jobsBox, head, el('ul', { class: 'jobs' }, ...shown.map((job) => jobRow(fm, job))));
  }
  if (fm.jobsFocus) { const b = fm.jobsBox.querySelector(`[data-jobs="${fm.jobsFocus}"]`); if (b) b.focus(); fm.jobsFocus = null; }
  if (fm.historyDlg && fm.historyDlg.open) fillHistory(fm);
}
/**
 * Fills the history dialog with the finished jobs, newest first, and its Clear button.
 * @param {any} fm The state of the activity strip.
 */
function fillHistory(fm) {
  const finished = [...fm.ctx.jobs].filter((j) => !isActiveJob(j))
    .sort((a, b) => String(b.created).localeCompare(String(a.created)));
  const clear = el('button', { type: 'button', class: 'btn danger-outline', onclick: async () => {
    try {
      await api('DELETE', `/projects/${fm.projectId}/jobs`);
      await pollJobs(fm);
      closeHistory(fm);
    } catch (err) { toastError(err); }
  } }, t('jobs.clear'));
  fill(fm.historyDlg, el('div', { class: 'dialog-body' },
    el('h2', null, t('jobs.history_title')),
    finished.length ? el('ul', { class: 'jobs scroll-box' }, ...finished.map((job) => jobRow(fm, job))) : el('p', { class: 'muted' }, t('jobs.history_empty')),
    el('div', { class: 'form-actions' },
      finished.length ? clear : null,
      el('button', { type: 'button', class: 'btn', onclick: () => closeHistory(fm) }, t('common.close')))));
}
/**
 * Opens the history dialog (created on first use).
 * @param {any} fm The state of the activity strip.
 */
function openHistory(fm) {
  if (!fm.historyDlg) { fm.historyDlg = el('dialog', { class: 'dialog wide', 'aria-label': t('jobs.history_title') }); document.body.appendChild(fm.historyDlg); }
  fillHistory(fm);
  openModal(fm.historyDlg);
}
/**
 * Closes the history dialog when it is open.
 * @param {any} fm The state of the activity strip.
 */
function closeHistory(fm) { if (fm.historyDlg && fm.historyDlg.open) fm.historyDlg.close(); }
/**
 * Cancels a job and reads the jobs again; a failure shows as a toast.
 * @param {any} fm The state of the strip.
 * @param {any} job The job.
 * @returns {Promise<void>} Resolves when done.
 */
async function cancelJob(fm, job) {
  try {
    await api('POST', `/jobs/${job.id}/cancel`);
    await pollJobs(fm);
  } catch (err) { toastError(err); }
}
/**
 * A job that ended long before this page opened is old news: its notice in the strip is closed, so it does not come
 * back at every load (#3645). A failure stays until it is dismissed, as before (#3402).
 * @param {any} fm The state of the activity strip.
 * @param {{id: string, status: string, finished?: string}[]} jobs The jobs of the project.
 * @param {number} [now] The time, in milliseconds.
 */
export function closeOldNews(fm, jobs, now = Date.now()) {
  const old = jobs.filter((j) => (j.status === 'done' || j.status === 'cancelled') && j.finished && now - Date.parse(j.finished) > FADE_OPEN_MS);
  if (!old.length) return;
  old.forEach((j) => fm.jobsPrefs.closed.add(j.id));
  saveJobsPrefs(fm);
}
/**
 * Reads the jobs of the project and draws them; the poller calls it.
 * @param {any} fm The state of the activity strip.
 * @returns {Promise<void>} Resolves when the strip is drawn.
 */
async function readJobs(fm) {
  const data = await api('GET', `/projects/${fm.projectId}/jobs`);
  fm.readAt = Date.now();
  fm.ctx.pollFailing = false;   // the connection warning says when the server is back (shell/connection.js)
  const jobs = Array.isArray(data) ? data : (data && data.jobs) || [];
  fm.ctx.jobs = jobs;
  if (!fm.ctx.jobsSeen) {  // a sync finished before this page was opened is old news: its result card is not shown again
    fm.ctx.jobsSeen = true;
    jobs.filter((j) => j.kind === 'sync_apply' && j.status === 'done').forEach((j) => fm.ctx.syncDismissed.add(j.id));
    closeOldNews(fm, jobs);
  }
  let finished = false;
  for (const job of jobs) {
    const before = fm.ctx.jobStatus.get(job.id);
    fm.ctx.jobStatus.set(job.id, job.status);
    if (isActiveStatus(before) && !isActiveJob(job)) {
      finished = true;
      const reason = jobFailure(job) || statusText('failed');
      const hasCard = job.kind.startsWith('sync_') && fm.ctx.panels?.annotations?.mounted;   // the sync block shows it and stays
      if (job.status === 'failed' && !hasCard) toastError(new Error(fm.ctx.openWhenDone.has(job.id) ? t('cur.fo_failed', { reason }) : reason));
      if (fm.ctx.openWhenDone.has(job.id)) {
        const tab = fm.ctx.openWhenDone.get(job.id);
        fm.ctx.openWhenDone.delete(job.id);
        const url = job.status === 'done' ? appAddress(job) : '';
        if (url) showInTab(tab, url); else dropTab(tab);
      }
    }
  }
  renderJobs(fm);
  for (const job of jobs) {
    if (job.status === 'done' && fm.ctx.syncNotify && fm.ctx.syncNotify.has(job.id)) {
      fm.ctx.syncNotify.delete(job.id);
      if (job.kind === 'sync_plan' && fm.ctx.tab === 'annotations') continue;  // the plan is already on screen
      if (job.kind === 'sync_apply') toast(`${t('sync.applied')} ${jobResult(job)}`, 'success', 8000);
      else if (!fm.planIsEmpty(job.result || {})) toast(t('sync.plan_ready'), 'info', 8000);
    }
  }
  if (finished || fm.endedNews) {
    fm.endedNews = false;
    await fm.refreshProject();
    Object.values(fm.ctx.panels).forEach((panel) => panel.mounted && panel.refresh && panel.refresh());
  }
  return jobs.some(isActiveJob);
}
/**
 * A failing read is said once and tried again every 5 s; a 404 means the project was deleted (maybe in another
 * tab)
 * @param {any} fm The state of the strip.
 * @param {any} err The error.
 * @returns {boolean} False when the project is gone (the poll stops).
 */
function readFailed(fm, err) {
  if (err.status === 404) { fm.showMissing(); return false; }
  if (!fm.ctx.pollFailing) toastError(err);
  fm.ctx.pollFailing = true;
  return undefined;
}
/**
 * Reads the jobs now and keeps polling.
 * @param {any} fm The state of the activity strip.
 * @returns {any} What the poller returns.
 */
function pollJobs(fm) {
  return fm.poller.start();
}
/**
 * Reacts to a read of the queue: reads the jobs of this project when the poll is idle, and stops listening when
 * the page was left.
 * @param {any} fm The state of the activity strip.
 * @param {any} e The queue event.
 */
function onQueueRead(fm, e) {
  fm.shown = fm.shown || fm.jobsBox.isConnected;
  if (fm.shown && !fm.jobsBox.isConnected) { document.removeEventListener(QUEUE_ROWS, fm.onQueueRead); fm.releaseQueue(); return; }   // the page was left
  /* a job of this project ended (a map, a Reagrupar or a uniqueness from another tab or the API, even one that ran
     between two reads): the next read of the jobs reads the project and its open steps again (#1737) */
  const ended = e && e.detail && e.detail.ended ? e.detail.ended[fm.projectId] || 0 : undefined;
  if (ended !== undefined && fm.ended !== undefined && ended !== fm.ended) fm.endedNews = true;
  if (ended !== undefined) fm.ended = ended;
  /* the page reads the jobs by itself when it opens, and a read this recent has nothing new to ask (#1891) */
  const fresh = !fm.endedNews && (fm.readAt === undefined || Date.now() - fm.readAt < FRESH_MS);
  if (!fm.poller.running && !fresh) pollJobs(fm);
}
/**
 * Notes a job just started by a step and reads the jobs, so the buttons that wait for it are disabled.
 * @param {any} fm The state of the activity strip.
 * @param {any} job The job.
 * @returns {Promise<void>} Resolves after the read.
 */
async function jobStarted(fm, job) {
  if (job && job.id) {
    fm.ctx.jobStatus.set(job.id, job.status || 'queued');
    if (/^sync_/.test(String(job.kind))) fm.ctx.syncNotify.add(job.id);
  }
  await pollJobs(fm);  // so the buttons that wait for this job are disabled when the caller redraws
}
/**
 * Whether a job of one of the kinds is queued or running.
 * @param {any} fm The state of the activity strip.
 * @param {...string[]} kinds The kinds.
 * @returns {boolean} True when one is active.
 */
function kindActive(fm, ...kinds) {
  return fm.ctx.jobs.some((j) => kinds.includes(j.kind) && isActiveJob(j));
}
