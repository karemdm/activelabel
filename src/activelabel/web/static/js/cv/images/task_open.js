// @ts-check
/* What the Images step opens in another tool: a task or a job in CVAT or in the FiftyOne App, and one image
 * in the App from the viewer, or the images selected in the gallery. */
import { CVAT_FIXABLE, cvatTarget } from '../../integrations/open.js';
import { toolName } from '../../integrations/tools.js';
import { api } from '../../shell/api.js';
import { fiftyoneError, fiftyoneMissing, sayFiftyoneMissing } from '../../shell/features.js';
import { t } from '../../shell/i18n.js';
import { dropTab, reserveTab } from '../../shell/newtab.js';
import { toast, toastError } from '../../shell/toast.js';

/**
 * The ways out of the Images step to CVAT and the FiftyOne App.
 * @param {object} page The project page (`ctx`, `projectId`, `jobStarted`, `showTab`).
 * @returns {{openItems: function(object, (number|null)=): object[], canEditInApp: function(): boolean,
 *   canEditPoints: function(): boolean, editImage: function(object): Promise<void>,
 *   editImages: function(string[]): Promise<void>}} The menu items of a task or job, what the viewer may offer, and
 *   the edit in the App of one image or of the images selected.
 */
export function taskOpening(page) {
  const fm = { page };
  fm.openItemsFn = (task, job) => openItems(fm, task, job);
  fm.canEditInAppFn = () => canEditInApp(fm);
  fm.canEditPointsFn = () => canEditPoints(fm);
  fm.editImageFn = (img) => editImage(fm, img);
  fm.editImagesFn = (ids) => editImages(fm, ids);

  taskOpeningStage1(fm);
  return { openItems: fm.openItemsFn, canEditInApp: fm.canEditInAppFn, canEditPoints: fm.canEditPointsFn, editImage: fm.editImageFn, editImages: fm.editImagesFn };
}

function taskOpeningStage1(fm) {
  fm.ctx = fm.page.ctx;
  fm.jobStarted = fm.page.jobStarted;
  fm.projectId = fm.page.projectId;
  fm.showTab = fm.page.showTab;
}

/** What a task (or one of its jobs) can be opened in. A disabled item says why. */
function openItems(fm, task, job) {
  const kind = fm.ctx.project && fm.ctx.project.task;
  const regression = kind === 'regression';   // numbers per image: FiftyOne to look at them, no CVAT (#619)
  const viewOnly = kind === 'keypoints' || regression;
  const link = (fm.ctx.links || []).find((l) => l.tool === 'cvat') || null;
  /* a task always says its own reason (not the project's), linked or not */
  const target = cvatTarget({ link: link || {}, configured: true, task, job: job || null });
  /** @type {Array<{label: string, disabled?: boolean, reason?: string, href?: string, onclick?: function(): *}>} */
  const items = [viewOnly
    ? { label: t('tasks.menu_edit_fo'), disabled: true, reason: t(regression ? 'tasks.fo_no_regression' : 'tasks.fo_no_keypoints') }
    : { label: t('tasks.menu_edit_fo'), onclick: () => editInFiftyOne(fm, task, job) }];
  if (viewOnly) items.push({ label: t('tasks.menu_view_fo'), onclick: () => openTaskInFiftyOne(fm, task, job) });
  if (regression) return items;
  /* what a comparison can fix (not in CVAT yet, deleted there) leads to the CVAT tab with the reason; a
     connection not set up or CVAT down cannot be fixed there, so the item stays disabled with why (#684) */
  if (target.url) items.push({ label: t('tasks.menu_cvat'), href: target.url });
  else if (CVAT_FIXABLE.has(task.cvat)) {
    items.push({ label: t('tasks.menu_cvat_go'), reason: t(target.reason), onclick: () => goToCvat(fm, task) });
  } else items.push({ label: t('tasks.menu_cvat'), disabled: true, reason: t(target.reason) });
  return items;
}
/** Annotations → CVAT with this task chosen: the comparison there creates it in CVAT, or decides what to do
 *  with what was deleted there. */
function goToCvat(fm, task) {
  fm.showTab('annotations', true);
  const panel = fm.ctx.panels && fm.ctx.panels.annotations;
  if (panel && panel.focusCvatTask) panel.focusCvatTask(task.id);
  if (panel && panel.reveal) panel.reveal('sync');
}
/** The FiftyOne view of a task or job, to look at (a video task shows each video as an ordered sequence). */
async function openTaskInFiftyOne(fm, task, job) {
  if (sayFiftyoneMissing()) return;   // #675
  const tab = reserveTab(t('cur.fo_waiting'));
  try {
    const started = await api('POST', `/projects/${fm.projectId}/fiftyone`, { json: job ? { task: task.id, job } : { task: task.id } });
    if (started && started.id) fm.ctx.openWhenDone.set(started.id, tab); else dropTab(tab);
    toast(t('cur.fo_starting'), 'info', 4000);
    await fm.jobStarted(started);
  } catch (err) { dropTab(tab); if (!fiftyoneError(err)) toastError(err); }
}
/** The App can edit this project's labels (not keypoints) and FiftyOne is installed. */
function canEditInApp(fm) {
  return !fiftyoneMissing() && !!fm.ctx.project && fm.ctx.project.task !== 'keypoints';
}
/** The FiftyOne App does not edit keypoints: a keypoints project edits its points in the lightbox (#807). */
function canEditPoints(fm) {
  return !!fm.ctx.project && fm.ctx.project.task === 'keypoints';
}
/** "Edit in FiftyOne" from the lightbox (#706) or from the gallery selection (#863): an edit session on these
 *  images; the App opens on them. Coming back to this window with them edited applies the edits, with Undo (#807,
 *  integrations/quick_apply.js). */
async function editImages(fm, ids) {
  if (sayFiftyoneMissing()) return;
  const tab = reserveTab(t('cur.fo_waiting'));
  try {
    const started = await api('POST', `/projects/${fm.projectId}/annotate`, { json: { tool: 'fiftyone', scope: 'selected', ids } });
    if (started && started.id) {
      fm.ctx.openWhenDone.set(started.id, tab);
      fm.ctx.quickEditJobs.add(started.id);   // its edits come back by themselves (quick_apply.js)
    } else dropTab(tab);
    toast(t('quick.started'), 'info', 8000);
    await fm.jobStarted(started);
  } catch (err) { dropTab(tab); if (!fiftyoneError(err)) toastError(err); }
}
/** "Edit in FiftyOne" from the lightbox: the one image shown. */
function editImage(fm, img) {
  return editImages(fm, [img.id]);
}
/** An edit session on exactly the active images of the task or job (its card is in Annotations). */
async function editInFiftyOne(fm, task, job) {
  if (sayFiftyoneMissing()) return;   // #675
  const tab = reserveTab(t('cur.fo_waiting'));
  try {
    const started = await api('POST', `/projects/${fm.projectId}/annotate`, { json: { tool: 'fiftyone', scope: 'task', task: task.id, ...(job ? { job } : {}) } });
    if (started && started.id) fm.ctx.openWhenDone.set(started.id, tab); else dropTab(tab);
    toast(t('annotate.send_started', { tool: toolName('fiftyone') }), 'info', 4000);
    await fm.jobStarted(started);
  } catch (err) { dropTab(tab); if (!fiftyoneError(err)) toastError(err); }
}
