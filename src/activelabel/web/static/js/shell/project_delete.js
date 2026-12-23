// @ts-check
/* Deleting a project (#1826), from the list of projects and from its settings: first what goes with it and
 * whether an activity blocks it, then the name to type, then the request inside the dialog. The project goes to the
 * trash (#1911): the next page offers Undo (shell/trash_undo.js). */
import { api } from './api.js';
import { jobName } from './activity_format.js';
import { choiceDialog, confirmDialog } from './dialogs.js';
import { fmtBytes, t, tn } from './i18n.js';
import { rememberDeleted } from './trash_undo.js';

/** The kinds of things a project holds that the question counts: [field of the impact, plural text]. */
const ITEMS = [
  ['images', 'delete.n_images'], ['labels', 'delete.n_labels'], ['tasks', 'delete.n_tasks'], ['videos', 'delete.n_videos'],
  ['versions', 'delete.n_versions'], ['runs', 'delete.n_runs'], ['models', 'delete.n_models'],
];

/**
 * The question of the dialog: what goes to the trash with the project (counted), the disk it takes there, and the
 * export zips, which are removed (they are not part of the project).
 * @param {string} name The name of the project.
 * @param {Record<string, any>|null} impact GET /projects/<id>/delete-impact, or null when it could not be read.
 * @returns {string} The text.
 */
export function deleteText(name, impact) {
  const ask = t('delete.type_to_confirm');
  if (!impact) return `${t('delete.text', { name })} ${ask}`;
  const items = ITEMS.filter(([field]) => impact[field] > 0).map(([field, key]) => tn(key, impact[field]));
  if (impact.fiftyone) items.push(t('delete.n_fiftyone'));
  const what = items.length ? t('delete.text_impact', { name, items: items.join(', '), size: fmtBytes(impact.bytes || 0) }) : t('delete.text_empty', { name });
  const zips = impact.exports > 0 ? `${tn('delete.n_exports_removed', impact.exports)} ` : '';
  return `${what} ${zips}${ask}`;
}

/**
 * Tells which activity of the project must end first and offers the Activity page, where it can be cancelled.
 * @param {{kind: string}} busy The activity that blocks the deletion.
 * @param {string} [what] What is being deleted: 'project' (default) or 'task'.
 * @returns {Promise<void>} Done when the dialog is closed.
 */
async function explainBusy(busy, what = 'project') {
  const choice = await choiceDialog({
    title: t('delete.busy_title'),
    text: t(what === 'task' ? 'delete.busy_task_text' : 'delete.busy_text', { job: jobName(busy.kind) }),
    choices: [{ value: 'activity', label: t('delete.busy_open'), primary: true }],
  });
  if (choice === 'activity') location.href = '/activity';
}

/**
 * Asks to delete a project and moves it to the trash: a project with an activity running is refused before its name
 * is asked; otherwise the dialog counts what goes with it and the request runs inside it. The caller then leaves or
 * reloads the page, whose list of projects shows the toast with Undo.
 * @param {{id: number, name: string, next?: string}} project The project, and the address of the one next to it in the list (the focus goes there).
 * @returns {Promise<boolean>} True when the project was deleted; false when it was not (cancelled or busy).
 */
export async function confirmDeleteProject(project) {
  let impact = null;
  try { impact = await api('GET', `/projects/${project.id}/delete-impact`); } catch { /* the plain question still works */ }
  if (impact && impact.busy) { await explainBusy(impact.busy); return false; }
  return confirmDialog({
    title: t('delete.title'), text: deleteText(project.name, impact), confirmLabel: t('delete.confirm'), requireText: project.name,
    work: async () => {
      const answer = await api('DELETE', `/projects/${project.id}`, { json: { confirm_name: project.name } });
      if (answer && answer.trash) rememberDeleted({ trash: answer.trash, name: project.name, next: project.next });
    },
  });
}

/**
 * Refuses deleting a task while an activity of its project runs: names the activity before anything is asked.
 * @param {number} projectId The project of the task.
 * @returns {Promise<boolean>} True when an activity blocks the deletion (the person was told); false when it can go on.
 */
export async function refuseTaskWhileBusy(projectId) {
  let busy = null;
  try { busy = (await api('GET', `/projects/${projectId}/busy`)).busy; } catch { /* the server refuses it anyway */ }
  if (!busy) return false;
  await explainBusy(busy, 'task');
  return true;
}
