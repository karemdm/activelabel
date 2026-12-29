// @ts-check
/* Opening the project in CVAT and in FiftyOne to look at and edit the annotations there (#602): what can be
 * opened, or why not, and the rows of the Annotations tabs (the project header has none). The edits come back
 * through the CVAT comparison and the FiftyOne edit sessions, as before. */
import { isHttp, toolName } from './tools.js';
import { api } from '../shell/api.js';
import { fiftyoneButton, fiftyoneError, fiftyoneMissing, fiftyoneMissingNote, sayFiftyoneMissing } from '../shell/features.js';
import { el, externalLink, icon } from '../shell/dom.js';
import { t, tn } from '../shell/i18n.js';
import { dropTab, reserveTab } from '../shell/newtab.js';
import { toast, toastError } from '../shell/toast.js';
import { can } from '../shell/capabilities.js';

/* why a task cannot be opened in CVAT, by the `cvat` state the task list gives */
const TASK_REASONS = {
  not_configured: 'tasks.cvat_not_configured',
  not_linked: 'tasks.cvat_not_linked',
  unreachable: 'tasks.cvat_unreachable',
  not_synchronised: 'tasks.cvat_not_synced',
  removed_remote: 'tasks.cvat_removed_remote',
  remote_gone: 'tasks.cvat_remote_gone',
};

/* the reasons the CVAT tab can do something about: a comparison creates the project or the task there, or
   decides what to do with what was deleted there (#684); the others (not set up, CVAT down) cannot */
export const CVAT_FIXABLE = new Set(['not_linked', 'not_synchronised', 'removed_remote', 'remote_gone']);

/**
 * Whether the last comparison with CVAT found the linked CVAT project deleted (`page.isRemoteGone` tells a job).
 * @param {any} page The project page (`ctx.jobs` and `isRemoteGone`).
 * @returns {boolean} True when the last comparison failed because the CVAT project is gone.
 */
export function cvatProjectGone(page) {
  const plans = (page.ctx.jobs || []).filter((j) => j.kind === 'sync_plan' && (j.status === 'done' || j.status === 'failed'));
  const last = plans.sort((a, b) => String(b.created).localeCompare(String(a.created)))[0];
  return !!last && last.status === 'failed' && !!page.isRemoteGone && page.isRemoteGone(last);
}

/**
 * What "Open in CVAT" opens: the linked project, or one of its tasks or jobs.
 *  `link` is the project's CVAT link (or null), `configured` whether the CVAT connection is set up, `task` a
 *  task of the task list (with its `cvat` state and `remote` tasks and jobs) and `job` the number of one of its
 *  jobs. Returns `{ url, label }`, or `{ reason }` (the key of the text that says why it cannot be opened).
 * @param {{link?: any, configured?: boolean, task?: any, job?: number|null}} [o] The state, as above.
 * @returns {{url?: string, label?: string, reason?: string}} `url` and `label` (the key of its text) when it can be opened, `reason` when not.
 */
export function cvatTarget({ link = null, configured = false, task = null, job = null } = {}) {
  if (!link) return { reason: configured ? 'open.cvat_not_synced' : 'open.cvat_not_configured' };
  if (!task) {
    return isHttp(link.url) ? { url: link.url, label: 'open.cvat_project' } : { reason: 'open.cvat_no_address' };
  }
  const remote = task.remote || {};
  const remoteJob = job != null ? (remote.jobs || []).find((x) => x.n === job) : null;
  const url = job != null ? remoteJob && remoteJob.url : remote.url;
  if (task.cvat === 'ready' && isHttp(url)) return { url, label: job != null ? 'open.cvat_job' : 'open.cvat_task' };
  return { reason: TASK_REASONS[task.cvat] || 'tasks.cvat_not_synced' };
}

/**
 * Why the project cannot be opened in FiftyOne (`null` when it can): FiftyOne must be installed (#658) and the
 *  project needs images.
 * @param {any} project The project (`counts.active`), or null.
 * @returns {string|null} The key of the text that says why not, or null.
 */
export const fiftyoneReason = (project) => {
  if (fiftyoneMissing()) return 'open.fo_not_installed';
  return (project && project.counts && project.counts.active) ? null : 'open.fo_no_images';
};

/**
 * Prepares the project's FiftyOne dataset (its labels and label schema) and opens the App in a new tab when
 *  the job ends. `page` is the project page (projectId, ctx, jobStarted).
 * @param {any} page The project page.
 * @returns {Promise<void>}
 */
async function openInFiftyOne(page) {
  const tab = reserveTab(t('cur.fo_waiting'));  // at the click: a tab opened when the job ends would be blocked
  try {
    const job = await api('POST', `/projects/${page.projectId}/fiftyone`, { json: {} });
    if (job && job.id) page.ctx.openWhenDone.set(job.id, tab); else dropTab(tab);
    toast(t('cur.fo_starting'), 'info', 4000);
    await page.jobStarted(job);
  } catch (err) { dropTab(tab); if (!fiftyoneError(err)) toastError(err); }
}

/**
 * A reason as a sentence of a paragraph: the task-list texts (also used as short titles) end without a stop.
 * @param {string} text The reason.
 * @returns {string} The text as a sentence.
 */
export const sentence = (text) => (/[.!?…]$/.test(text) ? text : `${text}.`);

/**
 * A link that opens `url` in a new tab, as a button.
 * @param {string} id The id of the link.
 * @param {string} url The address to open.
 * @param {string} tool The tool (the name of its icon).
 * @param {string} text The label.
 * @returns {HTMLElement} The link.
 */
const openLink = (id, url, tool, text) => externalLink(url, { class: 'btn', id },
  icon(tool, 18), text, ' ', icon('external', 14));

/**
 * The open row of the CVAT tab, the one place (with the menu of each task) that opens CVAT (#602): the project,
 *  task or job chosen below opens in CVAT, or a clear line says why not; then one line on how the edits come back.
 *  Arguments as in cvatTarget; `gone` when the last comparison found the linked CVAT project deleted (#684): the
 *  project has nothing to open and says nothing here, the project line and the card of the failed comparison already
 *  say it once (with Unlink), so the row is null.
 * @param {{link?: any, configured?: boolean, task?: any, job?: number|null, gone?: boolean}} o The state, as above.
 * @returns {HTMLElement|null} The row, or null when there is nothing to say.
 */
export function cvatOpenRow({ link, configured, task, job, gone = false }) {
  if (gone && !task) return null;
  const target = cvatTarget({ link, configured, task, job });
  /* the way back is said only when there is something to open; a reason stands alone, as a sentence (#602) */
  if (!target.url) return el('div', { class: 'open-row' }, el('p', { class: 'open-reason', id: 'cvat-open-reason' }, icon('info', 16), sentence(t(target.reason))));
  return el('div', { class: 'open-row' },
    openLink('cvat-open', target.url, 'cvat', t(target.label, { task: task ? task.name : '', n: job })),
    el('p', { class: 'muted small' }, t('open.cvat_back')));
}

/**
 * The one button of the FiftyOne tab (#699): "Edit in FiftyOne" sends the images chosen (all, by default) and opens
 *  the App; a keypoints project, which the App cannot edit (or a regression project, whose values are edited in ActiveLabel), gets "Open in FiftyOne" to look, with the reason on one
 *  line; without images or without FiftyOne the button says why not.
 *  A detection project's button reads "Edit boxes in FiftyOne" and is never the primary: the editor of the app is the default (#1428).
 *  `page` is the project page; `edit` sends the images and opens the App (it brings its own new tab), `count` is
 *  how many images it sends and `primary` is false while an edit session waits for its next step, whose button is
 *  then the tab's one primary (#336).
 * @param {any} page The project page.
 * @param {{edit?: () => any, count?: number, primary?: boolean}} [o] The options, as above.
 * @returns {HTMLElement} The row.
 */
export function fiftyoneOpenRow(page, { edit = () => openInFiftyOne(page), count = 0, primary = true } = {}) {
  const reason = fiftyoneReason(page.ctx.project);
  const project = page.ctx.project;
  const keypoints = !!project && !can(project, 'fiftyone_edit');   // the App only shows them (#619 for values)
  const missing = reason === 'open.fo_not_installed';
  const go = () => (sayFiftyoneMissing() ? null : (keypoints ? openInFiftyOne(page) : edit()));
  const boxes = !!project && project.task === 'detection';   // the editor of the app is the default there; FiftyOne is an option (#1428)
  const label = keypoints ? t('open.fo_view', { tool: toolName('fiftyone') }) : t(boxes ? 'open.fo_edit_boxes' : 'open.fo_edit', { tool: toolName('fiftyone') });
  const help = reason || (keypoints ? (can(project, 'numeric_targets') ? 'open.fo_regression' : 'open.fo_keypoints') : null);
  return el('div', { class: 'open-row' },
    /* without FiftyOne: dimmed, not disabled, so a tap says how to install it (#675); without images: disabled */
    fiftyoneButton(el('button', { type: 'button', class: `btn${primary && !boxes ? ' primary' : ''}${missing ? ' is-unavailable' : ''}`, id: 'fo-open',
      disabled: (!!reason && !missing) || (!keypoints && !reason && count === 0), 'aria-disabled': missing ? 'true' : null, 'aria-describedby': 'fo-open-help', onclick: go },
      icon('fiftyone', 20), label)),
    missing
      ? el('div', { id: 'fo-open-help' }, fiftyoneMissingNote())
      : el('p', { class: 'muted small', id: 'fo-open-help', 'aria-live': 'polite' },
        help ? t(help) : (count ? tn('annotate.will_send', count, { tool: toolName('fiftyone') }) : t('annotate.nothing_to_send'))),
    boxes ? el('p', { class: 'muted small', id: 'fo-open-default' }, `${t('open.fo_default_editor')} `, el('a', { href: `/projects/${page.projectId}/annotate` }, t('open.fo_open_annotator'))) : null);
}
