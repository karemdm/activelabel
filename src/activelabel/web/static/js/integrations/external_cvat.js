// @ts-check
/* Annotating in an external tool from the Annotations step: the CVAT card, with its link, the scope and the direction
 * of a synchronization, and the button that compares. */
import { cvatOpenRow, cvatProjectGone } from './open.js';
import { isHttp, openCvatAudit, openToolSetup, serverName, toolName } from './tools.js';
import { jobPicker, taskPicker } from '../shell/task_picker.js';
import { api } from '../shell/api.js';
import { once } from '../shell/dialogs.js';
import { el, fill, icon } from '../shell/dom.js';
import { setUnavailable, whenOn } from '../shell/unavailable.js';
import { fmtDateTime, num, t } from '../shell/i18n.js';
import { toastError } from '../shell/toast.js';
import { counts, isReady } from './external_scope.js';
import { unlinkTool } from './unlink.js';
import { keepEven } from '../shell/even.js';

/** @typedef {import('./external.js').ExternalState} ExternalState */

const DIRECTIONS = ['both', 'pull', 'push'];

/**
 * The task chosen for the synchronization with CVAT (read with its jobs and its state in CVAT), or null.
 * @param {ExternalState} block The step's state.
 * @returns {any} The task, or null.
 */
function cvatTask(block) {
  const task = block.ctx.cvatTask;
  return task && task.id === block.state.cvat.task ? task : null;
}

/**
 * Whether the linked CVAT project is known to be deleted: the last comparison failed for it, or CVAT answered the task
 * list without the project (the card says so before the first comparison, as the tasks table does).
 * @param {ExternalState} block The step's state.
 * @returns {boolean} True when the project is gone from CVAT.
 */
function projectGone(block) {
  return cvatProjectGone(block.page) || (cvatTask(block) || {}).cvat === 'remote_gone';
}

/**
 * Keeps the job and the scope chosen valid for the task chosen.
 * @param {ExternalState} block The step's state.
 */
function normaliseCvat(block) {
  const c = block.state.cvat;
  const task = cvatTask(block);
  if (!task) { c.scope = 'project'; c.task = null; c.job = null; return; }
  if (!task.jobs.some((j) => j.n === c.job)) c.job = task.jobs.length ? task.jobs[0].n : null;
  if (c.scope === 'job' && c.job == null) c.scope = 'task';
}

/**
 * Reads how many tasks the project has and the task chosen for CVAT, with its jobs and its CVAT state: the first task
 * when none is chosen or the one chosen is gone. Only these are read, never every task of the project.
 * @param {ExternalState} block The step's state.
 * @returns {Promise<void>}
 */
export async function readCvatTask(block) {
  const base = `/projects/${block.projectId}/tasks`;
  const first = await api('GET', `${base}?jobs=false&remote_state=false&limit=1`);
  block.ctx.taskTotal = Number(first.total) || 0;
  const firstId = (first.tasks || [])[0] ? first.tasks[0].id : null;
  let found = null;
  for (const id of [...new Set([block.state.cvat.task, firstId])].filter((x) => x != null)) {
    found = ((await api('GET', `${base}?ids=${id}`)).tasks || [])[0] || null;
    if (found) break;
  }
  block.ctx.cvatTask = found;
  block.state.cvat.task = found ? found.id : null;
  normaliseCvat(block);
}

/**
 * The pickers of the task and the job to synchronize (a search and a page at a time), made once.
 * @param {ExternalState} block The step's state.
 * @returns {any} The pickers (`task` and `job`).
 */
function scopePickers(block) {
  const c = block.state.cvat;
  if (!block.cvatPickers) {
    block.cvatPickers = {
      task: taskPicker({ projectId: block.projectId, id: 'cvat-task', allText: null, onPick: async (task) => {
        if (!task) return;
        c.task = task.id; c.job = null;
        if (c.scope === 'project') c.scope = 'task';
        try { await readCvatTask(block); } catch (err) { toastError(err); }
        block.drawScope(); block.drawSend();
      } }),
      job: jobPicker({ projectId: block.projectId, id: 'cvat-job', task: () => c.task, allText: null, onPick: (job) => {
        if (!job) return;
        c.job = job.n; c.scope = 'job';
        block.drawScope(); block.drawSend();
      } }),
    };
  }
  return block.cvatPickers;
}

/**
 * Draws the choice of what to synchronize: the whole project, one task or one job of it.
 * @param {ExternalState} block The step's state.
 * @returns {void}
 */
export function drawCvatScope(block) {
  normaliseCvat(block);
  if (cvatLink(block) && projectGone(block)) { fill(block.cvatScopeBox); drawOpen(block); return; }   // nothing to compare with (#3475)
  const c = block.state.cvat;
  const some = (block.ctx.taskTotal || 0) > 0;
  const task = cvatTask(block);
  const pickers = scopePickers(block);
  pickers.task.setValue(task);
  pickers.job.setValue(task && c.job != null ? (task.jobs.find((j) => j.n === c.job) || { n: c.job }) : null);
  const focusedId = document.activeElement && /** @type {HTMLInputElement} */ (document.activeElement).name === 'cvat-scope' ? document.activeElement.id : null;
  const row = (scope, label, extra, ok = true) => {
    const id = `cvat-scope-${scope}`;
    const input = el('input', { type: 'radio', name: 'cvat-scope', id, value: scope, disabled: !ok });
    input.checked = c.scope === scope;
    input.addEventListener('change', () => { c.scope = scope; block.drawScope(); block.drawSend(); });
    return el('div', { class: `scope-row${c.scope === scope ? ' selected' : ''}${ok ? '' : ' is-disabled'}` },
      el('div', { class: 'scope-line' }, input, el('label', { for: id }, label), extra));
  };
  fill(block.cvatScopeBox, el('fieldset', { class: 'field scope-box' },
    el('legend', null, t('sync.scope_title')),
    el('div', { class: 'scope-rows' },
      row('project', t('sync.scope_project'), el('span', { class: 'count' }, num(counts(block).active || 0))),
      row('task', t('sync.scope_task'), pickers.task.node, some),
      row('job', t('sync.scope_job'), pickers.job.node, some && !!task && task.jobs.length > 0)),
    some ? null : el('p', { class: 'hint' }, t('sync.no_tasks'))));
  if (focusedId) { const f = document.getElementById(focusedId); if (f) f.focus(); }
  drawOpen(block);
}

/**
 * the Open in CVAT / Open in FiftyOne rows (#602): what the scope chosen in CVAT opens, or why it cannot yet
 * @param {ExternalState} block The step's state.
 */
function drawOpen(block) {
  const c = block.state.cvat;
  const task = c.scope === 'project' ? null : cvatTask(block);
  fill(block.cvatOpenBox, cvatOpenRow({ link: cvatLink(block) || plannedLink(block), configured: isReady(block, 'cvat'), task, job: c.scope === 'job' ? c.job : null, gone: !!cvatLink(block) && projectGone(block) }));
}

/**
 * The link of the project to CVAT, or null.
 * @param {ExternalState} block The step's state.
 * @returns {{tool: string, url?: string, remote_name?: string, images?: number, last_sync?: string}|null} The link, or null.
 */
function cvatLink(block) {
  return block.ctx.links.find((l) => l.tool === 'cvat') || null;
}

/**
 * The CVAT project the comparison on screen found, while the project has no link to it yet (an apply that failed after
 * it created the project): the project exists, so "not in CVAT yet" would be wrong.
 * @param {ExternalState} block The step's state.
 * @returns {{tool: string, url?: string}|null} A link to open it by, or null when the comparison found none.
 */
function plannedLink(block) {
  const plan = block.sync.plan();
  return plan && plan.create === false && plan.remote && plan.remote.id ? { tool: 'cvat', url: plan.remote.url } : null;
}

/**
 * Whether a comparison or an apply with CVAT is running: a new comparison waits for it (the server refuses it too).
 * @param {ExternalState} block The step's state.
 * @returns {boolean} True while one runs.
 */
function cvatBusy(block) {
  return block.ctx.jobs.some((j) => /^sync_(plan|apply)$/.test(j.kind) && block.isActive(j));
}

/**
 * The button that unlinks the project from CVAT.
 * @param {ExternalState} block The step's state.
 * @param {string} cls The classes of the button.
 * @returns {HTMLElement} The button.
 */
function unlinkButton(block, cls) {
  return el('button', { type: 'button', class: cls, id: 'cvat-unlink', onclick: once(() => unlinkTool({
    projectId: block.projectId, tool: 'cvat', ctx: block.ctx, refreshProject: () => block.refreshProject(),
    redraw: () => { block.sync.draw(); drawCvatInfo(block); drawCvatSend(block); },
  })) }, t('sync.unlink'));
}

/**
 * Draws the CVAT card: the connection, the link and the way to unlink.
 * @param {ExternalState} block The step's state.
 */
function drawCvatInfo(block) {
  const link = cvatLink(block);
  const gone = !!link && projectGone(block);
  const ready = isReady(block, 'cvat');
  const name = toolName('cvat');
  block.cvatCtaBox.hidden = !block.state.loaded || ready || !!link;
  block.cvatCard.hidden = !block.state.loaded || !(ready || link);
  if (!block.state.loaded) return;
  /* no title of its own: the panel above already names CVAT (#1432) */
  fill(block.cvatCtaBox, el('div', { class: 'callout blocked-callout' }, icon('info', 20),
    el('div', { class: 'blocked-body' }, el('p', null, t('sync.cta_text', { tool: name })),
      el('div', { class: 'blocked-actions' }, el('button', { type: 'button', class: 'btn', id: 'cvat-setup', onclick: () => openToolSetup('cvat', block.state.tools.cvat, () => block.loadTools()) }, t('sync.cta', { tool: name }))))));
  const head = el('div', { class: 'cvat-head' },
    keepEven(el('div', { class: 'cvat-head-actions btn-even' },
      ready ? el('button', { type: 'button', class: 'btn small', id: 'cvat-audit', onclick: openCvatAudit }, t('audit.button')) : null,
      link && !gone ? unlinkButton(block, 'btn small') : null,   // a project gone from CVAT has the primary Unlink under the card (#3475)
      el('button', { type: 'button', class: 'btn small', id: 'cvat-connection', onclick: () => openToolSetup('cvat', block.state.tools.cvat, () => block.loadTools()) }, t('annotate.settings', { tool: name })))));
  const entry = block.state.tools.cvat || {};
  /* only the task list asks CVAT: "connected" when it answered, "did not answer" when it did not, and plainly "set up"
     while nothing has been asked yet (a project not in CVAT, no task): a saved login is not a proven connection (#602) */
  const asked = (cvatTask(block) || {}).cvat;
  const connected = ready && entry.url
    ? el('p', { class: 'muted small cvat-connected' }, t({ ready: 'annotate.connected_as', unreachable: 'annotate.connected_down' }[asked] || 'annotate.set_up_for', { server: serverName(entry.url), user: entry.username || '?' }))
    : null;
  const facts = link
    ? el('dl', { class: 'facts link-facts' },
        el('div', null, el('dt', null, t('sync.remote_project', { tool: name })), el('dd', null,
          gone
            ? el('span', { class: 'muted' }, t('sync.remote_deleted', { name: link.remote_name || name })) /* no link to a deleted project (#695) */
            : isHttp(link.url)
            ? el('a', { href: link.url, target: '_blank', rel: 'noopener' }, link.remote_name || name, ' ', icon('external', 14))
            : el('span', null, link.remote_name || name))),
        el('div', null, el('dt', null, t('sync.images_linked')), el('dd', null, num(link.images || 0))),
        el('div', null, el('dt', null, t('sync.last')), el('dd', null, link.last_sync ? fmtDateTime(link.last_sync) : t('sync.never'))))
    : null;   /* not linked yet: the row below says the comparison creates the project in CVAT (#1703) */
  fill(block.cvatInfoBox, head, connected, facts);
}

/**
 * Draws the choice of the direction of the synchronization.
 * @param {ExternalState} block The step's state.
 * @returns {void}
 */
export function drawCvatDirection(block) {
  if (cvatLink(block) && projectGone(block)) { fill(block.cvatDirBox); return; }   // nothing to compare with (#3475)
  const c = block.state.cvat;
  const name = toolName('cvat');
  const help = el('p', { class: 'muted dir-help', id: 'cvat-dir-help', 'aria-live': 'polite' }, t(`sync.dir_${c.direction}_help`, { tool: name }));
  const focusedId = document.activeElement && /** @type {HTMLInputElement} */ (document.activeElement).name === 'cvat-direction' ? document.activeElement.id : null;
  const opts = DIRECTIONS.map((d) => {
    const id = `cvat-direction-${d}`;
    const input = el('input', { type: 'radio', name: 'cvat-direction', id, value: d, class: 'sr-only', 'aria-describedby': 'cvat-dir-help' });
    input.checked = c.direction === d;
    input.addEventListener('change', () => { c.direction = d; help.textContent = t(`sync.dir_${d}_help`, { tool: name }); });
    return el('label', { for: id, class: 'seg-opt' }, input, t(`sync.dir_${d}`, { tool: name }));
  });
  fill(block.cvatDirBox, el('fieldset', { class: 'field' },
    el('legend', null, t('sync.dir_title')),
    el('div', { class: 'seg', role: 'radiogroup', 'aria-label': t('sync.dir_title') }, ...opts),
    help));
  if (focusedId) { const f = document.getElementById(focusedId); if (f) f.focus(); }
}

/**
 * Draws the button that compares with CVAT.
 * @param {ExternalState} block The step's state.
 */
export function drawCvatSend(block) {
  if (!block.state.loaded) { fill(block.cvatSendBox); return; }
  const lead = block.markLead?.() !== 'session';   // a FiftyOne session waiting for its next step leads Import and sync (#4095)
  const gone = !!cvatLink(block) && projectGone(block);
  /* the card already knows the project was deleted in CVAT: comparing would only fail, so the way out comes first (#3475) */
  if (gone) {
    fill(block.cvatSendBox,
      el('p', { class: 'muted', id: 'cvat-gone', role: 'status' }, t('error.remote_gone')),
      unlinkButton(block, lead ? 'btn primary big' : 'btn big'));
    return;
  }
  fill(block.cvatSendBox,
    setUnavailable(el('button', { type: 'button', class: lead ? 'btn primary big' : 'btn big', id: 'cvat-compare', onclick: whenOn((e) => syncCvat(block, e.currentTarget)) },
      icon('cvat', 20), t('sync.compare', { tool: toolName('cvat') })), cvatBusy(block), t('sync.compare_busy')));
}

/**
 * Draws the CVAT card again, only when what it shows changed (or `force`), to keep the focus.
 * @param {ExternalState} block The step's state.
 * @param {boolean} [force] Draw even when nothing changed.
 */
export function cvatDraw(block, force) {
  if (!block.state.loaded) return;
  const ready = isReady(block, 'cvat');
  if (block.ctx.cvatReady !== ready) { block.ctx.cvatReady = ready; block.sync.draw(); }   // a comparison is not shown while CVAT is not set up
  const sig = JSON.stringify([block.ctx.links, plannedLink(block), cvatBusy(block), isReady(block, 'cvat'), projectGone(block), block.ctx.taskTotal || 0, (cvatTask(block) || {}).cvat, block.state.tools.cvat]);
  if (!force && sig === block.cvatSig) return;
  block.cvatSig = sig;
  const gone = !!cvatLink(block) && projectGone(block);
  if (gone !== !!block.cvatGone) { block.cvatGone = gone; drawCvatScope(block); drawCvatDirection(block); }   // what to compare appears or goes with the project in CVAT (#3475)
  drawCvatInfo(block);
  drawCvatSend(block);
  drawOpen(block);
}

/**
 * Compares the project with CVAT in the scope and direction chosen, creating the link when there is none.
 * @param {ExternalState} block The step's state.
 * @param {HTMLButtonElement} button The button that started it (disabled until the request ends).
 * @returns {Promise<void>} Resolves when the comparison was started or failed.
 */
async function syncCvat(block, button) {
  if (!isReady(block, 'cvat')) { openToolSetup('cvat', block.state.tools.cvat, () => block.loadTools()); return; }
  normaliseCvat(block);
  const c = block.state.cvat;
  const body = { scope: c.scope, direction: c.direction };
  if (c.scope !== 'project') body.task = c.task;
  if (c.scope === 'job') body.job = c.job;
  // no link yet: use the project of the same name in CVAT or create it
  if (!block.ctx.links.some((l) => l.tool === 'cvat')) body.create = true;
  button.disabled = true;
  try {
    await block.startSync('cvat', body);
  } catch (err) { toastError(err); } finally { block.drawSend(); }
}
