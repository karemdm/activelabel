// @ts-check
/* Annotating in an external tool from the Annotations step: the cards of the edit sessions of FiftyOne. */
import { editedCount, sessionEdited } from './edited.js';
import { taskName } from './task_names.js';
import { SESSION_TOOLS, TOOLS, imagesOf, isHttp, statusLabel, toolName } from './tools.js';
import { api } from '../shell/api.js';
import { once, openModal } from '../shell/dialogs.js';
import { el, externalLink, icon } from '../shell/dom.js';
import { fmtDateTime, t, tn, tr } from '../shell/i18n.js';
import { toast, toastError } from '../shell/toast.js';
import { can } from '../shell/capabilities.js';

/** @typedef {import('./external.js').ExternalState} ExternalState */

/**
 * The scope of a session in words: all the images, one task or job, an issue, the images chosen, or one image.
 *
 * @param {ExternalState} block The step's state.
 * @param {any} s The session.
 * @returns {string} The scope.
 */
function sessionScope(block, s) {
  const taskLabel = (s.scope === 'task' && taskName(block.ctx, s.task)) || `#${s.task}`;
  let scopeText = tr(`annotate.scope.${s.scope}`, s.scope || '');
  if (s.scope === 'issue' && s.issue) scopeText = t('annotate.scope_issue_named', { issue: block.issueName(s.issue) });
  else if (s.scope === 'selected' && imagesOf(s) === 1) scopeText = t('annotate.scope_single_image');  // "Edit in FiftyOne" of one image
  else if (s.scope === 'task' && s.task != null) scopeText = s.job ? t('annotate.scope_job_named', { task: taskLabel, n: s.job }) : t('annotate.scope_task_named', { task: taskLabel });
  return scopeText;
}

/**
 * A button of a session that does its action, and shows an error if it fails (reading the session again when
 * another tab changed it).
 *
 * @param {ExternalState} block The step's state.
 * @param {string} label The text of the button.
 * @param {string} cls Its extra classes.
 * @param {() => Promise<void>} fn What it does.
 * @returns {HTMLButtonElement} The button.
 */
function actionButton(block, label, cls, fn) {
  const b = el('button', { type: 'button', class: `btn ${cls}` }, label);
  b.addEventListener('click', once(async () => {
    try { await fn(); } catch (err) { toastError(err); await reloadIfChanged(block, err); }
  }));
  return b;
}

/**
 * The buttons of a session, by its status: bring it back, apply, discard, undo, bring it back after another edit, and close.
 *
 * @param {ExternalState} block The step's state.
 * @param {any} s The session.
 * @param {boolean} lead Whether its next step is the tab's one primary button (#336).
 * @returns {HTMLElement[]} The buttons.
 */
function sessionButtons(block, s, lead) {
  const sid = encodeURIComponent(s.id);
  const legacy = !SESSION_TOOLS.includes(s.tool);
  const live = !legacy && (s.status === 'open' || s.status === 'pulled');
  const act = (label, cls, fn) => actionButton(block, label, cls, fn);
  const changes = s.diff ? (s.diff.images_changed || 0) : 0;
  const buttons = [];
  if (live) {
    buttons.push(act(s.status === 'pulled' ? t('annotate.pull_again') : t('annotate.pull'), lead && s.status === 'open' ? 'primary' : '', async () => {
      const job = await api('POST', `/projects/${block.projectId}/annotate/${sid}/pull`);
      toast(t('annotate.pull_started'), 'info', 3000);
      await block.jobStarted(job);
    }));
  }
  if (!legacy && s.status === 'pulled' && s.diff) {
    const apply = act(t('annotate.apply'), lead ? 'primary' : '', async () => {
      const r = await api('POST', `/projects/${block.projectId}/annotate/${sid}/apply`);
      const a = (r && r.applied) || {};
      toast(tn('annotate.applied_n', Number(a.images_changed ?? a.images ?? changes) || 0), 'success', 6000);
      await block.refreshProject();
      Object.values(block.ctx.panels).forEach((panel) => panel.mounted && panel.refresh && panel.refresh());
    });
    apply.disabled = !changes;
    buttons.unshift(apply);
    if (!changes) buttons.splice(1, 0, el('span', { class: 'muted small' }, t('annotate.apply_none')));
    buttons.push(act(t('annotate.discard'), '', async () => {
      await api('POST', `/projects/${block.projectId}/annotate/${sid}/discard`);
      toast(t('annotate.discarded'), 'success', 4000);
      await block.loadSessions();
    }));
  }
  if (!legacy && s.status === 'applied' && s.applied && 'backup' in s.applied) {
    buttons.push(act(t('annotate.undo'), '', async () => {
      await api('POST', `/projects/${block.projectId}/annotate/${sid}/undo`);
      toast(t('annotate.undone'), 'success', 6000);
      await block.refreshProject();
      await block.loadSessions();
    }));
  }
  const edited = sessionEdited(block.ctx.fiftyoneEdited, s.id);
  if (!legacy && s.status === 'applied' && edited) {   // edited again in the App after the apply
    buttons.unshift(act(t('annotate.edited_pull'), lead ? 'primary' : '', async () => {
      const job = await api('POST', `/projects/${block.projectId}/annotate/${sid}/pull?apply=auto`);
      toast(t('annotate.pull_started'), 'info', 3000);
      await block.jobStarted(job);
    }));
  }
  buttons.push(el('button', { type: 'button', class: 'btn danger-outline', onclick: () => closeSession(block, s) }, t('annotate.close')));
  return buttons;
}

/**
 * One edit session's card; `lead` fills the button of its next step, the tab's one primary (#336).
 *
 * @param {ExternalState} block The step's state.
 * @param {any} s The session.
 * @param {boolean} [lead] Whether its next step is the tab's primary button.
 * @returns {HTMLElement} The card.
 */
export function sessionCard(block, s, lead = false) {
  const tool = s.tool;
  const links = (s.links || []).filter((l) => l && isHttp(l.url));
  const scopeText = sessionScope(block, s);
  const legacy = !SESSION_TOOLS.includes(tool);
  const legacyTool = !TOOLS.includes(tool);  // links to a tool this version does not have are not offered
  const edited = sessionEdited(block.ctx.fiftyoneEdited, s.id);
  const buttons = sessionButtons(block, s, lead);
  const diffShown = s.status === 'pulled' && s.diff;
  return el('li', { class: `session card status-${s.status}`, id: `session-${s.id}`, tabindex: '-1', 'data-session': s.id, 'aria-label': `${toolName(tool)} · ${scopeText}` },
    el('div', { class: 'session-head' },
      el('span', { class: 'session-tool' }, icon(TOOLS.includes(tool) ? tool : 'info', 22), el('strong', null, toolName(tool))),
      el('span', { class: `sbadge sbadge-${s.status}` }, statusLabel(s.status))),
    el('p', { class: 'session-meta' },
      el('span', null, scopeText),
      el('span', { class: 'sep', 'aria-hidden': 'true' }, '·'),
      el('span', null, tn('annotate.images_n', imagesOf(s))),
      el('span', { class: 'sep', 'aria-hidden': 'true' }, '·'),
      el('time', { datetime: s.created || null }, fmtDateTime(s.created))),
    links.length && !legacyTool
      ? el('p', { class: 'session-links' }, ...links.map((l) => externalLink(l.url, { class: 'btn small' },
          links.length === 1 ? t('annotate.open_in', { tool: toolName(tool) }) : l.label || t('annotate.open_in', { tool: toolName(tool) }), icon('external', 14))))
      : null,
    legacy ? el('p', { class: 'muted' }, t('annotate.legacy_note')) : null,
    /* the header says the count of every session; a card says its own only when the edits are in several (#4112) */
    edited && edited < editedCount(block.ctx.fiftyoneEdited) ? el('p', { class: 'fo-session-edited small' }, icon('fiftyone', 14), tn('annotate.edited_n', edited)) : null,
    s.status === 'open' && !legacy ? el('p', { class: 'muted' }, t('annotate.pull_hint')) : null,
    s.status === 'open' && tool === 'fiftyone' ? el('p', { class: 'muted small fo-mouse-hint' },
      /* regions by class are drawn as polygons: the hint of a semantic project leaves the boxes out (#986) */
      t(can(block.ctx.project, 'segmentation_mode') && block.ctx.project.segmentation_mode === 'semantic' ? 'annotate.fo_mouse_hint_semantic' : 'annotate.fo_mouse_hint')) : null,
    diffShown ? block.diffView(block.projectId, s.diff) : null,
    el('div', { class: 'session-actions' }, ...buttons));
}

/**
 * Asks, then closes a session (it is deleted).
 * @param {ExternalState} block The step's state.
 * @param {any} s The session.
 * @returns {Promise<void>} Resolves when closed or the person declined.
 */
async function closeSession(block, s) {
  const ok = await new Promise((resolve) => {
    const okBtn = el('button', { type: 'submit', value: 'ok', class: 'btn danger' }, t('annotate.close_confirm'));
    const cancelBtn = el('button', { type: 'button', class: 'btn', onclick: () => dlg.close('cancel') }, t('common.cancel'));
    const dlg = el('dialog', { class: 'dialog', 'aria-label': t('annotate.close_title') },
      el('form', { method: 'dialog', class: 'dialog-body' },
        el('h2', null, t('annotate.close_title')),
        el('p', null, t('annotate.close_text')),
        el('div', { class: 'form-actions' }, cancelBtn, okBtn)));
    dlg.addEventListener('close', () => { dlg.remove(); resolve(dlg.returnValue === 'ok'); });
    document.body.appendChild(dlg);
    openModal(dlg);
    cancelBtn.focus();
  });
  if (!ok) return;
  try {
    await api('DELETE', `/projects/${block.projectId}/annotate/${encodeURIComponent(s.id)}`);
    toast(t('annotate.closed'), 'success', 4000);
    await block.loadSessions();
  } catch (err) { toastError(err); }
}

/**
 * A 404/409 means the session is not what this tab shows (another tab applied, discarded or closed it): show the real state.
 *
 * @param {ExternalState} block The step's state.
 * @param {any} err The error of the request.
 * @returns {Promise<void>} Resolves when the sessions were read again (or at once for another error).
 */
async function reloadIfChanged(block, err) {
  if (err && (err.status === 404 || err.status === 409)) await block.loadSessions();
}
