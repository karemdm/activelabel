// @ts-check
/* Unlinking a project from a tool (CVAT...): the one flow the CVAT card, the link card and the failed comparison share. */
import { toolName } from './tools.js';
import { api } from '../shell/api.js';
import { confirmDialog } from '../shell/dialogs.js';
import { t } from '../shell/i18n.js';
import { toast, toastError } from '../shell/toast.js';

/**
 * Unlinks the project from a tool: asks first (unless `ask` is false), deletes the link, drops the comparisons that no
 * longer hold, says so and reads the project again; a failure is shown and the link stays.
 * @param {object} o What to unlink and what to redraw.
 * @param {number|string} o.projectId The project.
 * @param {string} o.tool The tool (`cvat`...).
 * @param {{jobs: object[], syncDismissed: Set<string>}} o.ctx The project page's shared state.
 * @param {() => Promise<unknown>} o.refreshProject Reads the project again.
 * @param {() => void} o.redraw Draws the cards again once the link is gone.
 * @param {boolean} [o.removed] The tool no longer exists in the app: the texts say so.
 * @param {boolean} [o.ask] Ask before unlinking (default true; the failed comparison already says why).
 * @returns {Promise<boolean>} True when the link was removed.
 */
export async function unlinkTool(o) {
  const name = toolName(o.tool);
  if (o.ask !== false) {
    const ok = await confirmDialog(o.removed
      ? { title: t('sync.unlink_title_removed'), text: t('sync.unlink_text_removed'), confirmLabel: t('sync.unlink') }
      : { title: t('sync.unlink_title', { tool: name }), text: t('sync.unlink_text', { tool: name }), confirmLabel: t('sync.unlink') });
    if (!ok) return false;
  }
  try {
    await api('DELETE', `/projects/${o.projectId}/links/${o.tool}`);
    dismissPlans(o.ctx, o.tool);   // its comparisons no longer hold (#1702)
    toast(o.removed ? t('sync.unlinked_removed') : t('sync.unlinked', { tool: name }), 'success', 4000);
    await o.refreshProject();
    o.redraw();
    return true;
  } catch (err) {
    toastError(err);
    return false;
  }
}

/**
 * Dismisses every comparison with a tool: after an unlink none of them holds any more (#1702).
 * @param {{jobs: object[], syncDismissed: Set<string>}} ctx The project page's shared state.
 * @param {string} tool The tool unlinked.
 */
export function dismissPlans(ctx, tool) {
  ctx.jobs.filter((j) => j.kind === 'sync_plan' && j.result && j.result.plan_id && (j.result.tool || tool) === tool)
    .forEach((j) => ctx.syncDismissed.add(j.result.plan_id));
}
