// @ts-check
/* "Annotate in the app", a tab of the Annotations step (#1420): the way into the full-screen annotator. The primary
 * button opens it on every image; the table lists the tasks with their jobs, the progress of each (images with a
 * confirmed label; a model's guess waits for review and does not count) and "Annotate here", which opens the queue of
 * that task or job, and "Review" opens the review of the pre-annotations of that task or job when some wait there. Above the
 * table, a link opens the review of the whole project when there are pre-annotations. In a project linked to
 * CVAT a notice counts the images changed here and not sent (read locally; nothing is sent), with a link to compare, and
 * opening a task or job first offers that comparison (#1485). */
import { ANNOTATOR_TYPES, annotatorPath } from '../annotator/annotator_queue.js';
import { api } from '../../shell/api.js';
import { dataTable } from '../../shell/data_table.js';
import { choiceDialog } from '../../shell/dialogs.js';
import { el, fill } from '../../shell/dom.js';
import { num, rangeText, t, tn } from '../../shell/i18n.js';
import { toastError } from '../../shell/toast.js';
import { emptyState, progressBar } from '../../shell/widgets.js';

/**
 * The button that opens the annotator on a task or a job.
 * @param {number|string} projectId The project.
 * @param {{id: number, name: string}} task The task.
 * @param {number|null} job The job (1-based), or null for the whole task.
 * @param {string} [from] The screen it is shown on (one of `BACK_PLACES`), where the annotator's "Back" returns to.
 * @returns {HTMLAnchorElement} A small button that is a link.
 */
export function annotateHere(projectId, task, job = null, from = 'annotations/annotate') {
  const label = job ? t('annot_tab.here_job', { n: job, name: task.name }) : t('annot_tab.here_task', { name: task.name });
  return /** @type {HTMLAnchorElement} */ (el('a', { class: 'btn small annotate-here', href: annotatorPath(projectId, { task: task.id, job }, false, from), 'aria-label': label, 'data-task': String(task.id), 'data-job': job ? String(job) : null }, t('annot_tab.here')));
}

/**
 * The link that opens the review of the pre-annotations of a task or a job (#1807), only when some wait there.
 * @param {number|string} projectId The project.
 * @param {{id: number, name: string}} task The task.
 * @param {number} waiting The images of it with a pre-annotation to review.
 * @param {number|null} job The job (1-based), or null for the whole task.
 * @returns {HTMLAnchorElement|null} A small link, or null when nothing waits.
 */
export function reviewHere(projectId, task, waiting, job = null) {
  if (!waiting) return null;
  const label = job ? tn('annot_tab.review_here_job', waiting, { job, name: task.name }) : tn('annot_tab.review_here_task', waiting, { name: task.name });
  return /** @type {HTMLAnchorElement} */ (el('a', { class: 'btn small review-here', href: annotatorPath(projectId, { task: task.id, job }, true, 'annotations/annotate'), 'aria-label': label, 'data-task': String(task.id), 'data-job': job ? String(job) : null }, tn('annot_tab.review_here', waiting)));
}

/**
 * The progress of a task or job: a thin bar and "annotated/active".
 * @param {{annotated: number, active: number}} x The task or job.
 * @returns {HTMLElement} The cell.
 */
function progressCell(x) {
  const text = t('tasks.progress', { done: num(x.annotated), total: num(x.active) });
  const bar = progressBar(x.annotated, x.active, text);
  bar.classList.add('thin');
  return el('span', { class: 'task-progress' }, bar, el('span', { class: 'task-progress-text' }, `${num(x.annotated)}/${num(x.active)}`));
}

/**
 * The jobs of a task under its row, each with its progress and "Annotate here".
 * @param {number|string} projectId The project.
 * @param {{id: number, name: string, jobs: {n: number, first: number, last: number, active: number, annotated: number, waiting?: number}[]}} task The task.
 * @returns {HTMLElement|null} The list, or null for a task with one job (its row already says it all).
 */
function jobsList(projectId, task) {
  if (task.jobs.length < 2) return null;
  return el('ul', { class: 'plain annot-jobs' }, ...task.jobs.map((j) => el('li', { class: 'annot-job', 'data-job': String(j.n) },
    el('span', { class: 'job-name' }, t('tasks.job_name', { n: j.n })),
    el('span', { class: 'job-range muted' }, rangeText(j.first, j.last)),
    progressCell(j),
    el('span', { class: 'annot-job-actions' }, reviewHere(projectId, task, j.waiting || 0, j.n), annotateHere(projectId, task, j.n)))));
}

/**
 * The table of the tasks with their jobs.
 * @param {number|string} projectId The project.
 * @param {any[]} tasks The tasks, as the server lists them.
 * @returns {HTMLElement} The table.
 */
export function annotateTable(projectId, tasks) {
  return dataTable({
    caption: t('annot_tab.caption'), className: 'annot-table', rows: tasks, rowKey: (x) => String(x.id),
    columns: [
      { key: 'name', label: t('tasks.col_name'), cell: (x) => el('span', { class: 'task-name' }, x.name) },
      { key: 'images', label: t('tasks.col_images'), numeric: true, cell: (x) => num(x.active) },
      { key: 'progress', label: t('tasks.col_progress'), cell: progressCell },
      { key: 'menu', menu: true, label: el('span', { class: 'sr-only' }, t('tasks.col_actions')), cell: (x) => (x.active ? el('span', { class: 'annot-job-actions' }, reviewHere(projectId, x, x.waiting || 0), annotateHere(projectId, x)) : null) },
    ],
    rowDetail: (x) => jobsList(projectId, x),
  });
}

/**
 * The notice of the images changed here and not sent to CVAT.
 * @param {number} count The images (more than zero).
 * @param {() => void} compare Opens the comparison (Import and sync).
 * @returns {HTMLElement} The line, with its link.
 */
function unsentNotice(count, compare) {
  const link = el('a', { href: '#annotations', onclick: (/** @type {Event} */ e) => { e.preventDefault(); compare(); } }, t('annot_tab.compare'));
  return el('p', { class: 'annot-unsent-notice', role: 'status' }, tn('annotator.unsent', count), ' · ', link);
}

/**
 * Offers the comparison with CVAT before a task or job opens, when images changed here are not sent.
 * @param {number} count The images changed here and not sent.
 * @param {string} href Where the task or job opens.
 * @param {() => void} compare Opens the comparison.
 * @returns {Promise<void>} Done once the person chose (cancelling does nothing).
 */
async function inviteToCompare(count, href, compare) {
  const choice = await choiceDialog({
    title: t('annot_tab.invite_title'), text: tn('annot_tab.invite_text', count),
    choices: [{ value: 'compare', label: t('annot_tab.compare'), primary: true }, { value: 'open', label: t('annot_tab.open_anyway') }],
  });
  if (choice === 'compare') compare();
  else if (choice === 'open') window.location.assign(href);
}

/**
 * The block of the tab.
 * @param {{ctx: any, projectId: number}} page The project page (its project and counts).
 * @param {{compare?: () => void}} [ways] `compare` opens Import and sync, where the comparison with CVAT is.
 * @returns {{node: HTMLElement, load: () => Promise<void>}} The block and the read of its tasks, run when the tab shows.
 */
export function annotateTabBlock(page, ways = {}) {
  const node = el('div', { class: 'annot-tab' });
  const compare = () => ways.compare?.();
  let unsent = 0;
  node.addEventListener('click', (e) => {
    const link = unsent && ways.compare ? /** @type {HTMLAnchorElement|null} */ ((/** @type {Element} */ (e.target)).closest?.('a.annotate-here')) : null;
    if (!link) return;
    e.preventDefault();
    inviteToCompare(unsent, link.getAttribute('href') || '', compare);
  });
  const draw = (/** @type {any[]} */ tasks) => {
    const project = page.ctx.project || {};
    const counts = project.counts || {};
    if (!ANNOTATOR_TYPES.includes(project.task)) {
      fill(node, emptyState('info', { text: t('annotator.only_types'), compact: true }));
      return;
    }
    const waiting = counts.preannotated || 0;
    const open = el('a', { class: 'btn primary', id: 'annotate-open', href: counts.active ? annotatorPath(page.projectId, {}, false, 'annotations/annotate') : null, 'aria-disabled': counts.active ? null : 'true' }, t('annot_tab.open'));
    fill(node,
      el('div', { class: 'annot-tab-head' }, el('p', { class: 'muted' }, t('annot_tab.intro')), open),
      unsent && ways.compare ? unsentNotice(unsent, compare) : null,
      waiting ? el('p', { class: 'annot-review-link' }, el('a', { id: 'annotate-review', href: annotatorPath(page.projectId, {}, true, 'annotations/annotate') }, tn('annot_tab.review', waiting))) : null,
      tasks.length ? annotateTable(page.projectId, tasks) : el('p', { class: 'muted' }, t('annot_tab.no_tasks')));
  };
  const readUnsent = async () => {
    try {
      const data = await api('GET', `/projects/${page.projectId}/sync/cvat/unsent`);
      unsent = data.linked ? data.count : 0;
    } catch {
      unsent = 0; // a failed read just hides the notice
    }
  };
  const load = async () => {
    await readUnsent();
    try {
      draw(((await api('GET', `/projects/${page.projectId}/tasks?remote_state=false`)).tasks || []).filter((/** @type {any} */ x) => x.images));
    } catch (err) {
      toastError(err);
    }
  };
  return { node, load };
}
