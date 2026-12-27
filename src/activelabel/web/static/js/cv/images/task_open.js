// @ts-check
/* What the Images step opens in another tool: a task or a job in CVAT or in the FiftyOne App, and one image
 * in the App from the viewer, or the images selected in the gallery. */
import { CVAT_FIXABLE, cvatTarget } from '../../integrations/open.js';
import { ANNOTATOR_TYPES } from '../annotator/annotator_queue.js';
import { toolName } from '../../integrations/tools.js';
import { api } from '../../shell/api.js';
import { fiftyoneError, fiftyoneMissing, sayFiftyoneMissing } from '../../shell/features.js';
import { t } from '../../shell/i18n.js';
import { dropTab, reserveTab } from '../../shell/newtab.js';
import { toast, toastError } from '../../shell/toast.js';
import { can } from '../../shell/capabilities.js';

/**
 * What the ways out of the Images step read from the project page.
 * @typedef {object} TaskOpening
 * @property {*} ctx The context of the project page (`project`, `links`, `panels`, `openWhenDone`, `quickEditJobs`).
 * @property {(job: object) => Promise<void>} jobStarted Follows a job that was started.
 * @property {number} projectId The project.
 * @property {(step: string, focus?: boolean) => void} showTab Shows a step of the page.
 */

/**
 * The ways out of the Images step to CVAT and the FiftyOne App.
 * @param {object} page The project page (`ctx`, `projectId`, `jobStarted`, `showTab`).
 * @returns {{openItems: function(object, (number|null)=): object[], canEditInApp: function(): boolean,
 *   canAnnotate: function(): boolean, editImage: function(object): Promise<void>,
 *   editImages: function(string[]): Promise<void>}} The menu items of a task or job, what the viewer may offer, and
 *   the edit in the App of one image or of the images selected.
 */
export function taskOpening(page) {
  /** @type {TaskOpening} */
  const opening = { ctx: page.ctx, jobStarted: page.jobStarted, projectId: page.projectId, showTab: page.showTab };
  return {
    openItems: (task, job) => openItems(opening, task, job),
    canEditInApp: () => canEditInApp(opening),
    canAnnotate: () => canAnnotate(opening),
    editImage: (img) => editImage(opening, img),
    editImages: (ids) => editImages(opening, ids),
  };
}

/**
 * What a task (or one of its jobs) can be opened in. A disabled item says why.
 * @param {TaskOpening} opening
 * @param {Record<string, any>} task The task.
 * @param {number|null|undefined} job The job number inside the task, or none for the whole task.
 * @returns {Array<{label: string, disabled?: boolean, reason?: string, href?: string, onclick?: function(): *}>} The items of the menu.
 */
function openItems(opening, task, job) {
  const project = opening.ctx.project;
  const noCvat = !!project && !can(project, 'cvat');   // numbers per image: FiftyOne to look at them, no CVAT (#619)
  const viewOnly = !!project && !can(project, 'fiftyone_edit');   // keypoints and values: the App only shows them
  const link = (opening.ctx.links || []).find((l) => l.tool === 'cvat') || null;
  /* a task always says its own reason (not the project's), linked or not */
  const target = cvatTarget({ link: link || {}, configured: true, task, job: job || null });
  /** @type {Array<{label: string, disabled?: boolean, reason?: string, href?: string, onclick?: function(): *}>} */
  const items = [viewOnly
    ? { label: t('tasks.menu_edit_fo'), disabled: true, reason: t(can(project, 'numeric_targets') ? 'tasks.fo_no_regression' : 'tasks.fo_no_keypoints') }
    : { label: t('tasks.menu_edit_fo'), onclick: () => editInFiftyOne(opening, task, job) }];
  if (viewOnly) items.push({ label: t('tasks.menu_view_fo'), onclick: () => openTaskInFiftyOne(opening, task, job) });
  if (noCvat) return items;
  /* what a comparison can fix (not in CVAT yet, deleted there) leads to the CVAT tab with the reason; a
     connection not set up or CVAT down cannot be fixed there, so the item stays disabled with why (#684) */
  if (target.url) items.push({ label: t('tasks.menu_cvat'), href: target.url });
  else if (CVAT_FIXABLE.has(task.cvat)) {
    items.push({ label: t('tasks.menu_cvat_go'), reason: t(target.reason), onclick: () => goToCvat(opening, task) });
  } else items.push({ label: t('tasks.menu_cvat'), disabled: true, reason: t(target.reason) });
  return items;
}
/**
 * Annotations â†’ CVAT with this task chosen: the comparison there creates it in CVAT, or decides what to do
 * with what was deleted there.
 * @param {TaskOpening} opening
 * @param {Record<string, any>} task The task (`id`).
 */
function goToCvat(opening, task) {
  opening.showTab('annotations', true);
  const panel = opening.ctx.panels && opening.ctx.panels.annotations;
  if (panel && panel.focusCvatTask) panel.focusCvatTask(task.id);
  if (panel && panel.reveal) panel.reveal('sync');
}
/**
 * The FiftyOne view of a task or job, to look at (a video task shows each video as an ordered sequence).
 * @param {TaskOpening} opening
 * @param {Record<string, any>} task The task (`id`).
 * @param {number|null|undefined} job The job number inside the task, or none for the whole task.
 * @returns {Promise<void>} Settles when the job was asked for.
 */
async function openTaskInFiftyOne(opening, task, job) {
  if (sayFiftyoneMissing()) return;   // #675
  const tab = reserveTab(t('cur.fo_waiting'));
  try {
    const started = await api('POST', `/projects/${opening.projectId}/fiftyone`, { json: job ? { task: task.id, job } : { task: task.id } });
    if (started && started.id) opening.ctx.openWhenDone.set(started.id, tab); else dropTab(tab);
    toast(t('cur.fo_starting'), 'info', 4000);
    await opening.jobStarted(started);
  } catch (err) { dropTab(tab); if (!fiftyoneError(err)) toastError(err); }
}
/**
 * The App can edit this project's labels (not keypoints, not the values of a regression project: the server
 * refuses both, #1915) and FiftyOne is installed.
 * @param {TaskOpening} opening
 * @returns {boolean} Whether the edit in FiftyOne is offered.
 */
function canEditInApp(opening) {
  return !fiftyoneMissing() && can(opening.ctx.project, 'fiftyone_edit');
}
/**
 * The annotator of the app labels the type of the project (a class per image, boxes, polygons or points: #1678).
 * @param {TaskOpening} opening
 * @returns {boolean} Whether the project has the annotator.
 */
function canAnnotate(opening) {
  const project = opening.ctx.project;
  return !!project && ANNOTATOR_TYPES.includes(project.task);
}
/**
 * "Edit in FiftyOne" from the lightbox (#706) or from the gallery selection (#863): an edit session on these
 * images; the App opens on them. Coming back to this window with them edited applies the edits, with Undo (#807,
 * integrations/quick_apply.js).
 * @param {TaskOpening} opening
 * @param {string[]} ids The images to edit.
 * @returns {Promise<void>} Settles when the job was asked for.
 */
async function editImages(opening, ids) {
  if (sayFiftyoneMissing()) return;
  const tab = reserveTab(t('cur.fo_waiting'));
  try {
    const started = await api('POST', `/projects/${opening.projectId}/annotate`, { json: { tool: 'fiftyone', scope: 'selected', ids } });
    if (started && started.id) {
      opening.ctx.openWhenDone.set(started.id, tab);
      opening.ctx.quickEditJobs.add(started.id);   // its edits come back by themselves (quick_apply.js)
    } else dropTab(tab);
    toast(t('quick.started'), 'info', 8000);
    await opening.jobStarted(started);
  } catch (err) { dropTab(tab); if (!fiftyoneError(err)) toastError(err); }
}
/**
 * "Edit in FiftyOne" from the lightbox: the one image shown.
 * @param {TaskOpening} opening
 * @param {{id: string}} img The image shown.
 * @returns {Promise<void>} Settles when the job was asked for.
 */
function editImage(opening, img) {
  return editImages(opening, [img.id]);
}
/**
 * An edit session on exactly the active images of the task or job (its card is in Annotations).
 * @param {TaskOpening} opening
 * @param {Record<string, any>} task The task (`id`).
 * @param {number|null|undefined} job The job number inside the task, or none for the whole task.
 * @returns {Promise<void>} Settles when the job was asked for.
 */
async function editInFiftyOne(opening, task, job) {
  if (sayFiftyoneMissing()) return;   // #675
  const tab = reserveTab(t('cur.fo_waiting'));
  try {
    const started = await api('POST', `/projects/${opening.projectId}/annotate`, { json: { tool: 'fiftyone', scope: 'task', task: task.id, ...(job ? { job } : {}) } });
    if (started && started.id) opening.ctx.openWhenDone.set(started.id, tab); else dropTab(tab);
    toast(t('annotate.send_started', { tool: toolName('fiftyone') }), 'info', 4000);
    await opening.jobStarted(started);
  } catch (err) { dropTab(tab); if (!fiftyoneError(err)) toastError(err); }
}
