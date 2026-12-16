// @ts-check
/* The activity strip of a project (running and finished jobs), its history, and the job helpers the steps
 * share (is it running, did it go stale, start one and wait for the strip to show it). */
import { imagesOf, isHttp, jobMessage, statusText, toolName } from '../integrations/tools.js';
import { api, jobFailure } from '../shell/api.js';
import { openModal } from '../shell/dialogs.js';
import { el, externalLink, fill, icon } from '../shell/dom.js';
import { fmtDateTime, num, t, tn, tr } from '../shell/i18n.js';
import { dropTab, showInTab } from '../shell/newtab.js';
import { poll } from '../shell/poll.js';
import { toast, toastError } from '../shell/toast.js';
import { progressBar, statusBadge } from '../shell/widgets.js';
import { EXPORT_KIND, exportUrl } from '../cv/datasets/export.js';
import { QUEUE_ROWS } from './queue.js';

const STALE_CODES = new Set(['plan_not_found', 'sync_remote_changed', 'sync_local_changed', 'sync_link_changed', 'sync_task_has_new_images']);
const RUN_KINDS = new Set(['training', 'export', 'preannotate']);

const TOAST_GAP = 8;   // px between the activity strip and the toasts above it

/** Builds the activity strip of the project page (`page.jobsBox`) and returns the job helpers the steps share.
 *  `page` is the object of the project page (pages/project.js will build it; today initProject in main.js). */
export function createActivities(page) {
  const fm = { page };

  stage1(fm);
  return { isActive: isActive, isRemoteGone: isRemoteGone, isStale: (job) => isStale(fm, job), jobError: (job) => jobError(fm, job), jobStarted: (job) => jobStarted(fm, job), kindActive: (...args) => kindActive(fm, ...args), pollJobs: () => pollJobs(fm), renderJobs: () => renderJobs(fm), syncJobTool: (job) => syncJobTool(fm, job), stopPolling: fm.poller.stop, isPolling: () => fm.poller.running };
}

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
     run), which needs the run number: the job does not carry it, so these are cancelled in their step. */
  /* A small pill in the corner (#262): what is running, or the latest finished activity. A failure stays
     on the pill (red, with its icon and word) until the person opens it; a success fades after a few
     seconds. The pill opens the card with the details and the history; finished activities that were
     closed stay closed (remembered per project in this browser). A hidden live line tells screen
     readers when the activity changes (not at every percent). */
  fm.jobsKey = `al.jobs.${fm.projectId}`;
  fm.jobsPrefs = (() => {
    try { const v = JSON.parse(localStorage.getItem(fm.jobsKey) || '{}'); return { min: true, closed: new Set(v.closed || []) }; } catch (err) { return { min: true, closed: new Set() }; }
  })();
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
  fm.onQueueRead = () => onQueueRead(fm);   // one function, so the page can stop listening when it is left
  document.addEventListener(QUEUE_ROWS, fm.onQueueRead);
}

/* the toasts stack above the strip, never over it (#868): its height, with a gap, while it shows */
function placeToasts(fm) {
  const h = fm.jobsBox.isConnected && !fm.jobsBox.hidden ? Math.ceil(fm.jobsBox.getBoundingClientRect().height) : 0;
  document.documentElement.style.setProperty('--jobs-h', h ? `${h + TOAST_GAP}px` : '0px');
}
function isStale(fm, job) {
  return job.kind === 'sync_apply' && STALE_CODES.has(job.error_code);
}
/* the linked project was deleted in the tool: say so plainly and how to go on */
function isRemoteGone(job) {
  return /^sync_/.test(job.kind) && job.error_code === 'remote_gone';
}
/* a failed job's text: by its code in the interface language, else the server's own words */
function jobError(fm, job) {
  return (isStale(fm, job) ? t('sync.stale') : jobFailure(job));
}
function syncJobTool(fm, job) {
  const r = job.result || {};
  const x = fm.ctx.syncTool[job.id] || job.tool || r.tool || (job.params && job.params.tool) || (job.meta && job.meta.tool);
  return typeof x === 'string' ? x : '';
}
function kindText(fm, kind, job) {
  if (kind === 'sync_plan') {
    const tool = job ? syncJobTool(fm, job) : '';
    return tool ? t('job.kind.sync_plan', { tool: toolName(tool) }) : t('job.kind.sync_plan_generic');
  }
  return tr(`job.kind.${kind}`, kind);
}
function isActive(job) {
  return job.status === 'queued' || job.status === 'running';
}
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
/* where a finished job left the App: the address of a view (`url`) or the link of an edit session */
function appAddress(job) {
  const r = job.result || {};
  const link = (r.links || []).find((l) => l && isHttp(l.url));
  return isHttp(r.url) ? r.url : (link ? link.url : '');
}
function jobSessionId(job) {
  const s = job.result && job.result.session;
  return s && typeof s === 'object' ? s.id : s;
}
/* one job row (used by the bar and by the history dialog) */
function jobRow(fm, job) {
  const active = isActive(job);
  const step = jobStep(job);
  const url = job.result && job.result.url;
  return el('li', { class: `job job-${job.status}`, 'data-job': job.id },
    el('div', { class: 'job-top' },
      el('strong', null, kindText(fm, job.kind, job)),
      statusBadge(job.status, statusText(job.status)),
      el('span', { class: 'muted small' }, fmtDateTime(job.finished || job.started || job.created)),
      active && !RUN_KINDS.has(job.kind) ? el('button', { type: 'button', class: 'btn small', onclick: () => cancelJob(fm, job) }, t('jobs.stop')) : null,
      !active && job.status === 'done' && step === 'fiftyone' && url
        ? externalLink(url, { class: 'btn small' }, t('jobs.open'))
        : null,
      !active && job.status === 'done' && job.kind === EXPORT_KIND
        ? el('a', { class: 'btn small', href: exportUrl(fm.projectId, job.params.number, job.id), download: '' }, t('jobs.download'))
        : null,
      !active && job.status === 'done' && step !== 'fiftyone' && job.kind !== EXPORT_KIND
        ? el('button', { type: 'button', class: 'btn small', onclick: () => { closeHistory(fm); fm.showTab(step, true); if (/^annotate_/.test(job.kind)) setTimeout(() => fm.ctx.panels.annotations.reveal(jobSessionId(job)), 80); else if (/^sync_/.test(job.kind)) setTimeout(() => fm.ctx.panels.annotations.reveal('sync'), 80); } }, t('jobs.see_result'))
        : null),
    active ? el('div', { class: 'job-progress' }, progressBar(job.done, job.total, kindText(fm, job.kind, job)),
      el('span', { class: 'muted' }, job.total ? `${num(job.done)} / ${num(job.total)}` : '')) : null,
    active && job.message ? el('div', { class: 'muted job-msg' }, jobMessage(job)) : null,
    !active && job.status === 'done' && resultText(job) ? el('div', { class: 'muted job-msg' }, resultText(job)) : null,
    job.error ? el('div', { class: 'job-error' }, `${t('common.error')} ${jobError(fm, job)}`) : null);
}
function saveJobsPrefs(fm) {
  try { localStorage.setItem(fm.jobsKey, JSON.stringify({ min: fm.jobsPrefs.min, closed: [...fm.jobsPrefs.closed].slice(-200) })); } catch (err) { /* not remembered */ }
}
function renderJobs(fm) {
  if (fm.ctx.syncDraw) fm.ctx.syncDraw();
  fm.ctx.watchers.forEach((watch) => watch());
  const all = [...fm.ctx.jobs].sort((a, b) => String(b.created).localeCompare(String(a.created)));
  const running = all.filter(isActive);
  const finished = all.filter((j) => !isActive(j));
  const latest = finished.slice(0, 1).filter((j) => !fm.jobsPrefs.closed.has(j.id));
  const shown = [...running, ...latest];
  fm.jobsBox.hidden = !shown.length;
  fm.jobsBox.classList.toggle('min', fm.jobsPrefs.min);
  clearTimeout(fm.jobsFade);
  if (!shown.length) { fill(fm.jobsBox); fm.jobsLive.textContent = ''; return; }
  const pct = running.length === 1 && running[0].total ? Math.round((running[0].done / running[0].total) * 100) : null;
  const summary = running.length
    ? `${tn('jobs.running_n', running.length)}${pct != null ? ` · ${pct}%` : ''}${running.length === 1 && running[0].message ? ` · ${jobMessage(running[0])}` : ''}`
    : `${statusText(latest[0].status)} · ${kindText(fm, latest[0].kind, latest[0])}`;
  const glyph = running.length ? el('span', { class: 'tr-dot', 'aria-hidden': 'true' }) : icon(latest[0].status === 'done' ? 'check' : 'error', 14);
  const said = `${t('jobs.title')}: ${running.length ? tn('jobs.running_n', running.length) : summary}`;
  if (fm.jobsLive.textContent !== said) fm.jobsLive.textContent = said;
  const state = running.length ? 'running' : latest[0].status;
  const fades = !running.length && (state !== 'failed' || fm.jobsSeen.has(latest[0].id));
  if (fades && fm.jobsPrefs.min) {
    fm.jobsFade = setTimeout(() => { fm.jobsPrefs.closed.add(latest[0].id); saveJobsPrefs(fm); renderJobs(fm); }, 6000);
  }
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
      el('button', { type: 'button', class: 'icon-btn', 'data-jobs': 'close', 'aria-label': t('jobs.close'), title: t('jobs.close'), onclick: close }, icon('close', 16)));
    fill(fm.jobsBox, head, el('ul', { class: 'jobs' }, ...shown.map((job) => jobRow(fm, job))));
  }
  if (fm.jobsFocus) { const b = fm.jobsBox.querySelector(`[data-jobs="${fm.jobsFocus}"]`); if (b) b.focus(); fm.jobsFocus = null; }
  if (fm.historyDlg && fm.historyDlg.open) fillHistory(fm);
}
function fillHistory(fm) {
  const finished = [...fm.ctx.jobs].filter((j) => !isActive(j))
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
function openHistory(fm) {
  if (!fm.historyDlg) { fm.historyDlg = el('dialog', { class: 'dialog wide', 'aria-label': t('jobs.history_title') }); document.body.appendChild(fm.historyDlg); }
  fillHistory(fm);
  openModal(fm.historyDlg);
}
function closeHistory(fm) { if (fm.historyDlg && fm.historyDlg.open) fm.historyDlg.close(); }
/* one line saying what a finished job changed */
function resultText(job) {
  const r = job.result || {};
  if (job.kind === 'analyze' && 'measured' in r) {
    const flagged = Object.values(r.issues || {}).reduce((a, n) => a + (Number(n) || 0), 0);
    return (r.measured ? tn('jobs.result_analyze', r.measured, { flagged: num(flagged) }) : t('jobs.result_analyze_none', { flagged: num(flagged) }));
  }
  if (job.kind === 'import_folder' && 'added' in r) return tn('images.added', r.added);
  if (job.kind === 'annotate_send' && r.session && typeof r.session === 'object') {
    return tn('jobs.result_annotate_send', imagesOf(r.session), { tool: toolName(r.session.tool) });
  }
  if (job.kind === 'sync_plan' && 'plan_id' in r) {
    /* every change counts: images, annotations and tasks, each way */
    const len = (x) => (Array.isArray(x) ? x.length : Number(x) || 0);
    const incoming = len(r.pull) + len(r.remove_local) + len(r.restore_local) + len(r.tasks_new);
    const sent = 'images_new' in r ? len(r.images_new) : len(r.add) + len(r.tasks_create);  /* images sent for the first time, in new tasks or added */
    const outgoing = len(r.push) + sent + len(r.remove_remote) + len(r.restore_remote) + len(r.tasks_delete);
    const conflicts = len(r.conflicts);
    if (!incoming && !outgoing && !conflicts) return t('jobs.result_sync_plan_none');
    return t('jobs.result_sync_plan', { pull: num(incoming), push: num(outgoing), conflicts: num(conflicts) });
  }
  if (job.kind === 'sync_apply') {
    const n = (...keys) => Number(keys.map((k) => r[k]).find((v) => v != null)) || 0;
    const incoming = n('pulled') + n('removed_local') + n('restored_local') + n('tasks_imported');
    const outgoing = n('pushed') + n('images_new') + n('removed_remote') + n('restored_remote') + n('tasks_deleted');
    const base = t('jobs.result_sync_apply', { pull: num(incoming), push: num(outgoing) });
    const left = n('conflicts_left');
    return left ? `${base} ${tn('jobs.result_sync_left', left)}` : base;
  }
  if (job.kind === EXPORT_KIND && 'images' in r) {
    return tn('jobs.result_dataset_export', r.images, { version: job.params.number, format: String(r.format).toUpperCase() });
  }
  if (job.kind === 'project_export' && 'images' in r) return tn('jobs.result_project_export', r.images, { files: num(r.files) });
  if (job.kind === 'annotate_pull' && r.diff) return tn('jobs.result_annotate_pull', r.diff.images_changed || 0);
  return '';
}
async function cancelJob(fm, job) {
  try {
    await api('POST', `/jobs/${job.id}/cancel`);
    await pollJobs(fm);
  } catch (err) { toastError(err); }
}
async function readJobs(fm) {
  const data = await api('GET', `/projects/${fm.projectId}/jobs`);
  fm.ctx.pollFailing = false;   // the connection warning says when the server is back (shell/connection.js)
  const jobs = Array.isArray(data) ? data : (data && data.jobs) || [];
  fm.ctx.jobs = jobs;
  if (!fm.ctx.jobsSeen) {  // a sync finished before this page was opened is old news: its result card is not shown again
    fm.ctx.jobsSeen = true;
    jobs.filter((j) => j.kind === 'sync_apply' && j.status === 'done').forEach((j) => fm.ctx.syncDismissed.add(j.id));
  }
  let finished = false;
  for (const job of jobs) {
    const before = fm.ctx.jobStatus.get(job.id);
    fm.ctx.jobStatus.set(job.id, job.status);
    if (before && (before === 'queued' || before === 'running') && !isActive(job)) {
      finished = true;
      const reason = jobError(fm, job) || statusText('failed');
      if (job.status === 'failed') toastError(new Error(fm.ctx.openWhenDone.has(job.id) ? t('cur.fo_failed', { reason }) : reason));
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
      if (job.kind === 'sync_apply') toast(`${t('sync.applied')} ${resultText(job)}`, 'success', 8000);
      else if (!fm.planIsEmpty(job.result || {})) toast(t('sync.plan_ready'), 'info', 8000);
    }
  }
  if (finished) {
    await fm.refreshProject();
    Object.values(fm.ctx.panels).forEach((panel) => panel.mounted && panel.refresh && panel.refresh());
  }
  return jobs.some(isActive);
}
/* a failing read is said once and tried again every 5 s; a 404 means the project was deleted (maybe in another tab) */
function readFailed(fm, err) {
  if (err.status === 404) { fm.showMissing(); return false; }
  if (!fm.ctx.pollFailing) toastError(err);
  fm.ctx.pollFailing = true;
  return undefined;
}
function pollJobs(fm) {
  return fm.poller.start();
}
function onQueueRead(fm) {
  fm.shown = fm.shown || fm.jobsBox.isConnected;
  if (fm.shown && !fm.jobsBox.isConnected) { document.removeEventListener(QUEUE_ROWS, fm.onQueueRead); return; }   // the page was left
  if (!fm.poller.running) pollJobs(fm);
}
async function jobStarted(fm, job) {
  if (job && job.id) {
    fm.ctx.jobStatus.set(job.id, job.status || 'queued');
    if (/^sync_/.test(String(job.kind))) fm.ctx.syncNotify.add(job.id);
  }
  await pollJobs(fm);  // so the buttons that wait for this job are disabled when the caller redraws
}
function kindActive(fm, ...kinds) {
  return fm.ctx.jobs.some((j) => kinds.includes(j.kind) && isActive(j));
}
