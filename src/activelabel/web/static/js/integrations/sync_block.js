// @ts-check
/* The sync block of the Annotations step: the plan of a comparison with CVAT, its review and its result. The block
 * keeps its state in one object (`block`) that each function receives. */
import { planCard } from './sync_plan.js';
import { learnTaskNames } from './task_names.js';
import { unlinkTool } from './unlink.js';
import { TOOLS, isHttp, jobMessage, toolName } from './tools.js';
import { once } from '../shell/dialogs.js';
import { el, fill, icon } from '../shell/dom.js';
import { setUnavailable, whenOn } from '../shell/unavailable.js';
import { fmtDateTime, num, t } from '../shell/i18n.js';
import { scrollToNode } from '../shell/motion.js';
import { toastError } from '../shell/toast.js';
import { errorState, progressBar } from '../shell/widgets.js';

const RESULT_KEYS = ['pulled', 'pushed', 'images_new', 'labels_new', 'removed_remote', 'removed_local', 'restored_remote', 'restored_local',
    'tasks_created', 'tasks_imported', 'tasks_deleted', 'tasks_half_made_deleted', 'tasks_kept_remote', 'tasks_renamed', 'project_renamed', 'conflicts_left'];

/**
 * What the sync block reads of the synchronization (see `SyncState` in `sync.js`).
 *
 * @typedef {object} SyncHost
 * @property {{jobs: object[], links: {tool: string, url?: string, remote_name?: string, supported?: boolean, images?: number, last_sync?: string}[], syncDismissed: Set<string>, taskNames?: Map<number, string>, cvatReady?: boolean|null,
 *   panels?: {annotations?: {mounted?: boolean}}, cvatDraw?: (force: boolean) => void, syncDraw?: () => void, syncTool: Record<string, string>}} ctx The project page's shared state.
 * @property {number} projectId The project.
 * @property {(projectId: number, diff: object) => HTMLElement} diffView Draws a comparison of two sets of images.
 * @property {(job: object) => boolean} isActive Whether a job is queued or running.
 * @property {(job: object) => boolean} isRemoteGone Whether a job failed because the remote project is gone.
 * @property {(job: object) => boolean} isStale Whether a job failed because its comparison is out of date.
 * @property {(job: object) => string} jobError The failure of a job, in the interface language.
 * @property {(job: object) => Promise<void>} jobStarted Follows a job that was just queued.
 * @property {(projectId: number, items: {id: string, name: string}[], index: number) => void} openLightbox Opens the lightbox on an image.
 * @property {(plan: object) => boolean} planIsEmpty Whether a comparison has nothing to apply.
 * @property {() => Promise<void>} refreshProject Reads the project again.
 * @property {(job: object) => string|undefined} syncJobTool The tool a synchronization job belongs to.
 * @property {(tool: string, body?: object) => Promise<void>} startSync Queues a synchronization.
 */

/**
 * What one sync block keeps.
 *
 * @typedef {object} SyncBlockState
 * @property {SyncHost} sync The synchronization.
 * @property {HTMLElement} node The block.
 * @property {HTMLElement} box Holds what the block shows.
 * @property {Map<string, {res: Record<string, string>, def: string|null, error: string|null, del: boolean, ren: boolean}>} states The choices made on each plan.
 * @property {string|null} lastSig What the block showed last.
 * @property {(() => void)|null} redraw Draws the block again (set once it exists).
 */

/**
 * The sync block of the Annotations step: the plan of a comparison with CVAT, its review, applying it, and the older
 * links of a tool that is paused. It redraws itself from the jobs of the page.
 * @param {SyncHost} sync The state of the synchronization (`ctx`, `projectId`, `startSync`, and what the page brings).
 * @returns {{node: HTMLElement, draw: function(): void, reveal: function(...*): void, plan: function(): (object|null)}} The block, how to redraw it, how to bring a result into view and the comparison it shows.
 */
export function syncBlock(sync) {
  /* the review area of the CVAT section: the plan, its result and (paused tools) older links */
  const box = el('div', { class: 'sync-box' });
  const node = el('div', { class: 'sync-section', id: 'annotate-sync', tabindex: '-1' }, box);
  /** @type {SyncBlockState} */
  const block = { sync, node, box, states: new Map(), lastSig: null, redraw: null };   // states: plan_id -> {res, def, error}
  block.redraw = () => draw(block, true);
  sync.ctx.syncDraw = () => {
    if (sync.ctx.panels && sync.ctx.panels.annotations && sync.ctx.panels.annotations.mounted) { draw(block, false); if (sync.ctx.cvatDraw) sync.ctx.cvatDraw(false); }
  };
  return { node: block.node, draw: block.redraw, reveal: () => reveal(block), plan: () => (planJob(block) || {}).result || null };
}

/**
 * The newest finished comparison that was not dismissed or applied, or null. A comparison is old news once another
 * one started (running, failed or stopped) and while CVAT is not set up (forgotten); an unlink dismisses it.
 * @param {SyncBlockState} block The sync block's state.
 * @returns {any} The job, or null.
 */
function planJob(block) {
  const ctx = block.sync.ctx;
  const jobs = [...ctx.jobs].sort((a, b) => String(b.created).localeCompare(String(a.created)));
  const at = jobs.findIndex((j) => j.kind === 'sync_plan' && j.status === 'done' && j.result && j.result.plan_id);
  const job = at < 0 ? null : jobs[at];
  if (!job || ctx.syncDismissed.has(job.result.plan_id)) return null;
  if (jobs.slice(0, at).some((j) => j.kind === 'sync_plan')) return null;
  if ((job.result.tool || block.sync.syncJobTool(job)) === 'cvat' && ctx.cvatReady === false) return null;
  /* an apply names its comparison; the time alone is only seconds, so an apply and the next comparison can share one */
  const applied = (/** @type {any} */ j) => j.kind === 'sync_apply' && j.status !== 'failed'
    && (j.params?.plan_id ? j.params.plan_id === job.result.plan_id || String(j.created) > String(job.created) : String(j.created) >= String(job.created));
  const later = jobs.some(applied);
  /* an apply that failed after it began to write left the comparison out of date: the card offers a new one */
  const wrote = jobs.some((j) => j.kind === 'sync_apply' && j.status === 'failed' && j.params?.plan_id === job.result.plan_id && wroteBefore(j));
  return later || wrote ? null : job;
}
/**
 * Whether an apply that failed had begun to write (to the tool or here) before it did.
 * @param {any} job The failed apply.
 * @returns {boolean} False when it failed while reading, with nothing written.
 */
function wroteBefore(job) {
  return job.params?.stage === 'writing' || job.params?.stage === 'updating';
}
/**
 * The tools a comparison is running for now.
 * @param {SyncBlockState} block The sync block's state.
 * @returns {string[]} The tools.
 */
function planningTools(block) {
  return block.sync.ctx.jobs.filter((j) => j.kind === 'sync_plan' && block.sync.isActive(j)).map(block.sync.syncJobTool);
}
/**
 * The card of a link to a tool: its project, its images, its last synchronization, and the buttons to compare and to unlink.
 * @param {SyncBlockState} block The sync block's state.
 * @param {any} link The link to the tool.
 * @returns {HTMLElement} The card.
 */
function linkCard(block, link) {
  const tool = link.tool;
  const planning = planningTools(block).length > 0;
  const open = isHttp(link.url)
    ? el('a', { href: link.url, target: '_blank', rel: 'noopener' }, link.remote_name || toolName(tool), ' ', icon('external', 14))
    : el('span', null, link.remote_name || toolName(tool));
  const run = link.supported === false ? null : setUnavailable(el('button', { type: 'button', class: 'btn primary', onclick: whenOn(once(async () => {
    try { await block.sync.startSync(tool); } catch (err) { toastError(err); }
  })) }, t('sync.compare', { tool: toolName(tool) })), planning, t('sync.compare_busy_any'));
  const removed = link.supported === false;
  const unlink = el('button', { type: 'button', class: 'btn danger-outline', onclick: once(() => unlinkFrom(block, tool, { removed })) }, t('sync.unlink'));
  return el('li', { class: 'link-card card', 'data-tool': tool },
    el('div', { class: 'session-head' },
      el('span', { class: 'session-tool' }, icon(TOOLS.includes(tool) ? tool : 'info', 22), el('strong', null, toolName(tool)))),
    el('dl', { class: 'facts link-facts' },
      el('div', null, el('dt', null, removed ? t('sync.remote_project_removed') : t('sync.remote_project', { tool: toolName(tool) })), el('dd', null, open)),
      el('div', null, el('dt', null, t('sync.images_linked')), el('dd', null, num(link.images || 0))),
      el('div', null, el('dt', null, t('sync.last')), el('dd', null, link.last_sync ? fmtDateTime(link.last_sync) : t('sync.never')))),
    removed ? el('p', { class: 'muted' }, t('sync.link_unsupported')) : null,
    el('div', { class: 'session-actions' }, run, unlink));
}
/**
 * Unlinks the project from a tool and redraws the cards that showed the link.
 * @param {SyncBlockState} block The sync block's state.
 * @param {string} tool The tool.
 * @param {{removed?: boolean, ask?: boolean}} [how] `removed`: the tool is gone from the app; `ask: false`: no question first.
 * @returns {Promise<boolean>} True when the link was removed.
 */
function unlinkFrom(block, tool, how = {}) {
  return unlinkTool({
    projectId: block.sync.projectId, tool, ctx: block.sync.ctx, refreshProject: () => block.sync.refreshProject(), ...how,
    redraw: () => {
      draw(block, true);
      if (block.sync.ctx.cvatDraw) block.sync.ctx.cvatDraw(true);  // the CVAT card stops showing the link (#684)
    },
  });
}
/**
 * The last apply that finished and was not dismissed, or null (a comparison that failed afterwards makes it old news).
 * @param {SyncBlockState} block The sync block's state.
 * @returns {any} The job, or null.
 */
function resultJob(block) {
  const last = [...block.sync.ctx.jobs].sort((a, b) => String(b.created).localeCompare(String(a.created))).find((j) => j.kind === 'sync_apply');
  if (!last || last.status !== 'done' || block.sync.ctx.syncDismissed.has(last.id)) return null;
  /* a comparison that failed afterwards (the project is gone, CVAT is down...) makes this result old news */
  return block.sync.ctx.jobs.some((j) => j.kind === 'sync_plan' && j.status === 'failed' && String(j.created) >= String(last.created)) ? null : last;
}
/**
 * The card of the result of an apply: what changed in each direction.
 * @param {SyncBlockState} block The sync block's state.
 * @param {any} job The apply job.
 * @returns {HTMLElement} The card.
 */
function resultCard(block, job) {
  const r = job.result || {};
  const name = toolName(block.sync.syncJobTool(job) || 'cvat');
  const rows = RESULT_KEYS.filter((k) => Number(r[k]) > 0).map((k) => el('li', { class: 'dir-row' },
    el('span', null, t(`sync.res_${k}`, { tool: name })), el('strong', null, num(r[k]))));
  const renamed = r.renamed_classes || [];
  if (renamed.length) {
    rows.push(el('li', { class: 'dir-line' },
      el('div', { class: 'dir-row' }, el('span', null, t('sync.res_renamed_classes')), el('strong', null, num(renamed.length))),
      el('ul', { class: 'plain dir-sub' }, ...renamed.map((x) => el('li', null, t('sync.rename_item', { old: x.from, new: x.to }))))));
  }
  return el('div', { class: 'card sync-result', id: 'sync-result' },
    el('div', { class: 'session-head' },
      el('span', { class: 'session-tool' }, icon('check', 22), el('strong', null, t('sync.result_title')))),
    rows.length ? el('ul', { class: 'plain dir-list res-list' }, ...rows) : el('p', { class: 'muted' }, t('sync.in_sync')),
    el('div', { class: 'session-actions' },
      el('button', { type: 'button', class: 'btn', onclick: () => { block.sync.ctx.syncDismissed.add(job.id); draw(block, true); } }, t('common.close'))));
}




/**
 * What a new comparison asks for after an apply failed: the scope and direction of the comparison that apply carried
 * out, and the creation of the remote project while the project is not linked yet (without them the new comparison
 * would be a different one: the whole project, both ways, and no remote project to compare with).
 * @param {SyncBlockState} block The sync block's state.
 * @param {any} job The failed job.
 * @param {string} tool The tool.
 * @returns {object} The body of the comparison (empty when the job names no comparison).
 */
function againBody(block, job, tool) {
  const planId = job.kind === 'sync_apply' ? job.params?.plan_id : null;
  const plan = planId ? block.sync.ctx.jobs.find((j) => j.kind === 'sync_plan' && j.result?.plan_id === planId) : null;
  if (!plan) return {};
  const { scope, direction } = plan.result;
  const body = { scope: scope?.scope || 'project', direction: direction || 'both' };
  if (scope?.task != null) body.task = scope.task;
  if (scope?.job != null) body.job = scope.job;
  if (!block.sync.ctx.links.some((l) => l.tool === tool)) body.create = true;
  return body;
}
/**
 * The card of a failed comparison or apply: why, in the interface language, and what to do next.
 * @param {SyncBlockState} block The sync block's state.
 * @param {any} job The failed job.
 * @returns {HTMLElement} The card.
 */
function failedCard(block, job) {
  const tool = block.sync.syncJobTool(job) || (block.sync.ctx.links[0] && block.sync.ctx.links[0].tool) || 'cvat';
  const close = () => { block.sync.ctx.syncDismissed.add(job.id); draw(block, true); };
  const closeBtn = el('button', { type: 'button', class: 'btn', onclick: close }, t('common.close'));
  const again = el('button', { type: 'button', class: 'btn primary', onclick: once(async () => {
    block.sync.ctx.syncDismissed.add(job.id);
    try { await block.sync.startSync(tool, againBody(block, job, tool)); } catch (err) { toastError(err); }
    draw(block, true);
  }) }, t('sync.again'));
  let actions = [closeBtn];
  if (block.sync.isStale(job)) {
    actions = [again];
  } else if (block.sync.isRemoteGone(job)) {
    actions = [el('button', { type: 'button', class: 'btn danger-outline', onclick: once(async () => {
      if (await unlinkFrom(block, tool, { ask: false })) { block.sync.ctx.syncDismissed.add(job.id); draw(block, true); }   /* the link is gone, so is the failure (#3028) */
    }) }, t('sync.unlink')), closeBtn];
  } else if (job.kind === 'sync_apply' && wroteBefore(job)) {
    actions = [again, closeBtn];
  }
  /* what was done before the failure: nothing yet (reading), or some changes are already there (writing, updating) */
  const stage = job.kind === 'sync_apply' ? job.params?.stage : null;
  const note = stage ? t(`sync.apply_failed_${stage}`, { tool: toolName(tool) }) : '';
  const why = block.sync.jobError(job);
  return errorState({ text: note ? `${why} ${note}` : why, card: true }, ...actions);
}
/**
 * The card of a comparison or an apply that is running: what it does, its progress and that leaving the page is safe.
 * @param {any} job The running synchronization job.
 * @returns {HTMLElement} The card.
 */
function runningCard(job) {
  const title = t(job.kind === 'sync_apply' ? 'sync.apply_started' : 'sync.comparing');
  const bar = progressBar(job.done, job.total, title);
  bar.classList.add('thin');
  return el('div', { class: 'card sync-running', role: 'status', 'aria-live': 'polite' },
    el('strong', null, title),
    el('span', { class: `act-progress${job.total ? '' : ' indeterminate'}` }, bar),
    el('p', { class: 'muted small job-msg' }, job.message ? jobMessage(job) : t('sync.running_wait')),
    el('p', { class: 'muted small' }, t('sync.running_leave')));
}
/**
 * Draws the block (only when what it shows changed, unless `force`): the links, the progress, the failure, the result or the comparison.
 * @param {SyncBlockState} block The sync block's state.
 * @param {boolean} [force] Draw even when nothing changed.
 */
function draw(block, force) {
  const job = planJob(block);
  const plan = job ? job.result : null;
  const st = plan && block.states.get(plan.plan_id);
  const running = (/** @type {string} */ kind) => block.sync.ctx.jobs.find((j) => j.kind === kind && block.sync.isActive(j));
  const activeJob = running('sync_apply') || running('sync_plan');
  const applying = activeJob?.kind === 'sync_apply';
  const latest = [...block.sync.ctx.jobs].sort((a, b) => String(b.created).localeCompare(String(a.created))).find((j) => /^sync_/.test(j.kind));
  const failedJob = latest && latest.status === 'failed' && !block.sync.ctx.syncDismissed.has(latest.id) && (!plan || latest.kind === 'sync_apply') ? latest : null;
  const done = !plan && !applying ? resultJob(block) : null;
  const scope = plan && plan.scope;   // the name of its task is read once, then the block is drawn again
  if (scope && scope.task != null) learnTaskNames(block.sync.ctx, block.sync.projectId, [scope.task]).then((added) => { if (added) draw(block, true); });
  const sig = JSON.stringify([block.sync.ctx.links, plan && plan.plan_id, planningTools(block), activeJob && [activeJob.id, activeJob.done, activeJob.total, activeJob.message], failedJob && failedJob.id, done && done.id, (block.sync.ctx.taskNames || new Map()).size, block.sync.ctx.cvatReady]);
  if (!force && sig === block.lastSig && !(st && st.error)) return;
  block.lastSig = sig;
  fill(block.box, ...[
    /* CVAT has its own card above; a link of a tool that is not synchronized any more can only be forgotten here */
    block.sync.ctx.links.some((l) => l.tool !== 'cvat')
      ? el('ul', { class: 'plain link-list' }, ...block.sync.ctx.links.filter((l) => l.tool !== 'cvat').map((link) => linkCard(block, link)))
      : null,
    activeJob ? runningCard(activeJob) : null,
    failedJob ? failedCard(block, failedJob) : null,
    done ? resultCard(block, done) : null,
    job ? planCard(block, job) : null].filter(Boolean));
}
/**
 * Brings the block into view and makes its comparison flash.
 * @param {SyncBlockState} block The sync block's state.
 */
function reveal(block) {
  scrollToNode(block.node);
  block.node.focus({ preventScroll: true });
  const card = block.node.querySelector('.sync-plan');
  if (card) { card.classList.add('flash'); setTimeout(() => card.classList.remove('flash'), 2500); }
}
