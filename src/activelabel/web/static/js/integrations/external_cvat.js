// @ts-check
/* Annotating in an external tool from the Annotations step: the CVAT card, with its link, the scope and the direction
 * of a synchronisation, and the button that compares. */
import { cvatOpenRow, cvatProjectGone } from './open.js';
import { INTEGRATIONS_URL, isHttp, openCvatAudit, serverName, toolName } from './tools.js';
import { api } from '../shell/api.js';
import { confirmDialog } from '../shell/dialogs.js';
import { el, fill, icon } from '../shell/dom.js';
import { fmtDateTime, num, rangeText, t } from '../shell/i18n.js';
import { toast, toastError } from '../shell/toast.js';
import { counts, isReady } from './external_scope.js';
import { dismissPlans } from './sync_block.js';

/** @typedef {import('./external.js').ExternalState} ExternalState */

const DIRECTIONS = ['both', 'pull', 'push'];

/**
 * CVAT: what to synchronise (whole project, one task or one job of it)
 * @param {ExternalState} block The step's state.
 */
function cvatTasks(block) {
  return block.ctx.tasksList || [];
}

/**
 * The task chosen for the synchronisation with CVAT, or null.
 * @param {ExternalState} block The step's state.
 */
function cvatTask(block) {
  return cvatTasks(block).find((x) => x.id === block.state.cvat.task) || null;
}

/**
 * Keeps the task and job chosen valid for the tasks the project has now.
 * @param {ExternalState} block The step's state.
 */
function normaliseCvat(block) {
  const c = block.state.cvat;
  const list = cvatTasks(block);
  if (!list.length) { c.scope = 'project'; c.task = null; c.job = null; return; }
  if (!list.some((x) => x.id === c.task)) c.task = list[0].id;
  const task = cvatTask(block);
  if (!task.jobs.some((j) => j.n === c.job)) c.job = task.jobs.length ? task.jobs[0].n : null;
  if (c.scope === 'job' && c.job == null) c.scope = 'task';
}

/**
 * Draws the choice of what to synchronise: the whole project, one task or one job of it.
 * @param {ExternalState} block The step's state.
 */
export function drawCvatScope(block) {
  normaliseCvat(block);
  const c = block.state.cvat;
  const list = cvatTasks(block);
  const task = cvatTask(block);
  const focusedId = document.activeElement && /** @type {HTMLInputElement} */ (document.activeElement).name === 'cvat-scope' ? document.activeElement.id : null;
  const row = (scope, label, extra, ok = true) => {
    const id = `cvat-scope-${scope}`;
    const input = el('input', { type: 'radio', name: 'cvat-scope', id, value: scope, disabled: !ok });
    input.checked = c.scope === scope;
    input.addEventListener('change', () => { c.scope = scope; block.drawScope(); block.drawSend(); });
    return el('div', { class: `scope-row${c.scope === scope ? ' selected' : ''}${ok ? '' : ' is-disabled'}` },
      el('div', { class: 'scope-line' }, input, el('label', { for: id }, label), extra));
  };
  const taskSelect = el('select', {
    id: 'cvat-task', 'aria-label': t('sync.scope_task'), disabled: !list.length,
    onchange: (e) => { c.task = Number(e.target.value); c.job = null; if (c.scope === 'project') c.scope = 'task'; block.drawScope(); block.drawSend(); },
  }, ...list.map((x) => el('option', { value: String(x.id), selected: x.id === c.task }, `${x.name} (${num(x.active)})`)));
  const jobSelect = el('select', {
    id: 'cvat-job', 'aria-label': t('sync.scope_job'), disabled: !task || !task.jobs.length,
    onchange: (e) => { c.job = Number(e.target.value); c.scope = 'job'; block.drawScope(); block.drawSend(); },
  }, ...(task ? task.jobs : []).map((j) => el('option', { value: String(j.n), selected: j.n === c.job }, t('tasks.job_option', { n: j.n, range: rangeText(j.first, j.last) }))));
  fill(block.cvatScopeBox, el('fieldset', { class: 'field scope-box' },
    el('legend', null, t('sync.scope_title')),
    el('div', { class: 'scope-rows' },
      row('project', t('sync.scope_project'), el('span', { class: 'count' }, num(counts(block).active || 0))),
      row('task', t('sync.scope_task'), taskSelect, list.length > 0),
      row('job', t('sync.scope_job'), jobSelect,list.length > 0 && !!task && task.jobs.length > 0)),
    list.length ? null : el('p', { class: 'hint' }, t('sync.no_tasks'))));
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
  fill(block.cvatOpenBox, cvatOpenRow({ link: cvatLink(block), configured: isReady(block, 'cvat'), task, job: c.scope === 'job' ? c.job : null, gone: !!cvatLink(block) && cvatProjectGone(block.page) }));
}

/**
 * The link of the project to CVAT, or null.
 * @param {ExternalState} block The step's state.
 */
function cvatLink(block) {
  return block.ctx.links.find((l) => l.tool === 'cvat') || null;
}

/**
 * Whether a comparison with CVAT is running.
 * @param {ExternalState} block The step's state.
 */
function cvatBusy(block) {
  return block.ctx.jobs.some((j) => j.kind === 'sync_plan' && block.isActive(j));
}

/**
 * Draws the CVAT card: the connection, the link and the way to unlink.
 * @param {ExternalState} block The step's state.
 */
function drawCvatInfo(block) {
  const link = cvatLink(block);
  const gone = !!link && cvatProjectGone(block.page);
  const ready = isReady(block, 'cvat');
  const name = toolName('cvat');
  block.cvatCtaBox.hidden = !block.state.loaded || ready || !!link;
  block.cvatCard.hidden = !block.state.loaded || !(ready || link);
  if (!block.state.loaded) return;
  /* no title of its own: the panel above already names CVAT (#1432) */
  fill(block.cvatCtaBox, el('div', { class: 'callout blocked-callout' }, icon('info', 20),
    el('div', { class: 'blocked-body' }, el('p', null, t('sync.cta_text', { tool: name })),
      el('div', { class: 'blocked-actions' }, el('a', { class: 'btn primary', id: 'cvat-setup', href: INTEGRATIONS_URL }, t('ps.cvat_connect_button'))))));
  const unlink = el('button', { type: 'button', class: 'btn small', onclick: async () => {
    const ok = await confirmDialog({ title: t('sync.unlink_title', { tool: name }), text: t('sync.unlink_text', { tool: name }), confirmLabel: t('sync.unlink') });
    if (!ok) return;
    try {
      await api('DELETE', `/projects/${block.projectId}/links/cvat`);
      dismissPlans(block.ctx, 'cvat');   // its comparisons no longer hold (#1702)
      toast(t('sync.unlinked', { tool: name }), 'success', 4000);
      await block.refreshProject();
      block.sync.draw();
      drawCvatInfo(block);
      drawCvatSend(block);
    } catch (err) { toastError(err); }
  } }, t('sync.unlink'));
  const head = el('div', { class: 'cvat-head' },
    el('div', { class: 'cvat-head-actions' },
      ready ? el('button', { type: 'button', class: 'btn small', id: 'cvat-audit', onclick: openCvatAudit }, t('audit.button')) : null,
      link ? unlink : null,
      el('a', { class: 'btn small', id: 'cvat-connection', href: INTEGRATIONS_URL, 'aria-label': t('annotate.setup_for', { tool: name }) }, t('annotate.settings'))));
  const entry = block.state.tools.cvat || {};
  /* the task list asks CVAT: when it did not answer, the connection is set up but not "connected" now (#602) */
  const down = cvatTasks(block).some((x) => x.cvat === 'unreachable');
  const connected = ready && entry.url
    ? el('p', { class: 'muted small cvat-connected' }, t(down ? 'annotate.connected_down' : 'annotate.connected_as', { server: serverName(entry.url), user: entry.username || '?' }))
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
 * Draws the choice of the direction of the synchronisation.
 * @param {ExternalState} block The step's state.
 */
export function drawCvatDirection(block) {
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
  fill(block.cvatSendBox,
    el('button', { type: 'button', class: 'btn primary big', id: 'cvat-compare', disabled: cvatBusy(block), title: cvatBusy(block) ? t('sync.compare_busy') : null, onclick: (e) => syncCvat(block, e.currentTarget) },
      icon('cvat', 20), t('sync.compare', { tool: toolName('cvat') })));
}

/**
 * Draws the CVAT card again, only when what it shows changed (or `force`), to keep the focus.
 * @param {ExternalState} block The step's state.
 */
export function cvatDraw(block, force) {
  if (!block.state.loaded) return;
  const ready = isReady(block, 'cvat');
  if (block.ctx.cvatReady !== ready) { block.ctx.cvatReady = ready; block.sync.draw(); }   // a comparison is not shown while CVAT is not set up
  const sig = JSON.stringify([block.ctx.links, cvatBusy(block), isReady(block, 'cvat'), cvatProjectGone(block.page), (block.ctx.tasksList || []).length, cvatTasks(block).some((x) => x.cvat === 'unreachable'), block.state.tools.cvat]);
  if (!force && sig === block.cvatSig) return;
  block.cvatSig = sig;
  drawCvatInfo(block);
  drawCvatSend(block);
  drawOpen(block);
}

/**
 * Compares the project with CVAT in the scope and direction chosen, creating the link when there is none.
 * @param {ExternalState} block The step's state.
 */
async function syncCvat(block, button) {
  if (!isReady(block, 'cvat')) { location.href = INTEGRATIONS_URL; return; }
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
