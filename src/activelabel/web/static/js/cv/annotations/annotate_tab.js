// @ts-check
/* "Annotate in the app", a tab of the Annotations step (#1420): the way into the full-screen annotator. "Continue" opens
 * the task or job opened last, else the next one with images left (#2296). The list is a page of tasks at a time, with a
 * search and a filter for what is left to annotate; the jobs of a task show when it unfolds (all folded at first), each
 * with the progress (images with a confirmed label; a model's guess waits for review and does not count) and one "Annotate"
 * control per row, which opens the queue of that task or job (#2085); the row that "Continue" opens points to that button
 * instead of repeating it (#3958), and "Review" opens the review of the
 * pre-annotations of that task or job when some wait there. Above the list, a link opens the review of the whole
 * project when there are pre-annotations. In a project linked to CVAT a notice counts the images changed here and not
 * sent (read locally; nothing is sent), with a link to compare, and opening a task or job first offers that comparison
 * (#1485). */
import { ANNOTATOR_TYPES, annotatorPath } from '../annotator/annotator_queue.js';
import { ANNOT_PAGE, annotToolbar, continueTarget, pagePath, readAnnotQuery, readJobs, withAnnotQuery, writeLast } from './annotate_list.js';
import { api } from '../../shell/api.js';
import { dataTable } from '../../shell/data_table.js';
import { choiceDialog } from '../../shell/dialogs.js';
import { el, fill, icon } from '../../shell/dom.js';
import { num, rangeText, t, tn } from '../../shell/i18n.js';
import { onLanguage } from '../../shell/language.js';
import { pager } from '../../shell/pager.js';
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
  return /** @type {HTMLAnchorElement} */ (el('a', { class: 'btn small annotate-here', href: annotatorPath(projectId, { task: task.id, job }, false, from), 'aria-label': label, 'data-task': String(task.id), 'data-job': job ? String(job) : null, onclick: () => writeLast(projectId, { task: task.id, job, name: task.name }) }, t('annot_tab.here')));
}

/**
 * The control of a row: "Annotate", or a note pointing to "Continue" when that button already opens the same queue (#3958).
 * @param {ListState} list The state of the list.
 * @param {{id: number, name: string}} task The task.
 * @param {number|null} job The job (1-based), or null for the whole task.
 * @returns {HTMLElement} The link, or the note.
 */
function openHere(list, task, job = null) {
  const link = annotateHere(list.projectId, task, job);
  if (!list.continueHref || link.getAttribute('href') !== list.continueHref) return link;
  return el('span', { class: 'muted small annotate-above', 'data-task': String(task.id), 'data-job': job ? String(job) : null }, t('annot_tab.open_above'));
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
  if (!x.active) return el('span', { class: 'muted' }, '—');   // no image to annotate (all left): "0/0" says nothing (#3464)
  const text = t('tasks.progress', { done: num(x.annotated), total: num(x.active) });
  const bar = progressBar(x.annotated, x.active, text);
  bar.classList.add('thin');
  return el('span', { class: 'task-progress' }, bar, el('span', { class: 'task-progress-text' }, `${num(x.annotated)}/${num(x.active)}`));
}

/**
 * What the list shares with the block: the tasks of the page, the ones unfolded and the jobs read of them.
 * @typedef {object} ListState
 * @property {number|string} projectId The project.
 * @property {Set<number>} expanded The tasks whose jobs are shown.
 * @property {Map<number, {jobs: any[], total: number}|null>} jobs The jobs read of each unfolded task (null while they come).
 * @property {string} continueHref Where "Continue" opens, or '' without it.
 * @property {(task: any) => void} toggle Folds or unfolds a task.
 * @property {(task: any) => void} more Reads the next page of the jobs of a task.
 */

/**
 * The jobs of a task under its row, each with its progress and "Annotate".
 * @param {ListState} list The state of the list.
 * @param {{id: number, name: string}} task The task.
 * @returns {HTMLElement} The jobs read so far, or a line while they are read.
 */
function jobsList(list, task) {
  const read = list.jobs.get(task.id);
  if (!read) return el('p', { class: 'muted small annot-jobs-loading', role: 'status' }, t('common.loading'));
  const rows = read.jobs.map((j) => el('li', { class: 'annot-job', 'data-job': String(j.n) },
    el('span', { class: 'job-name' }, t('tasks.job_name', { n: j.n })),
    el('span', { class: 'job-range muted' }, rangeText(j.first, j.last)),
    progressCell(j),
    el('span', { class: 'annot-job-actions' }, reviewHere(list.projectId, task, j.waiting || 0, j.n), openHere(list, task, j.n))));
  return el('div', null, el('ul', { class: 'plain annot-jobs', id: `annot-jobs-${task.id}` }, ...rows),
    read.jobs.length < read.total ? el('button', { type: 'button', class: 'btn small annot-more-jobs', onclick: () => list.more(task) }, t('tasks.more_jobs')) : null);
}

/**
 * The name of a task, with the button that unfolds its jobs (a task with one job has none).
 * @param {ListState} list The state of the list.
 * @param {any} task The task.
 * @param {boolean} room Whether some task of the table has an unfold button (else a name starts at the edge, as the header, #3541).
 * @returns {HTMLElement} The cell.
 */
function nameCell(list, task, room) {
  const open = list.expanded.has(task.id);
  const toggle = task.job_count > 1
    ? el('button', { type: 'button', class: 'icon-btn small task-toggle', 'aria-expanded': open ? 'true' : 'false', 'aria-controls': open ? `annot-jobs-${task.id}` : null,   // only while the list it unfolds exists
      'aria-label': `${open ? t('tasks.hide_jobs') : t('tasks.show_jobs')}: ${task.name}`, title: open ? t('tasks.hide_jobs') : t('tasks.show_jobs'),
      onclick: () => list.toggle(task) }, icon('chevron', 16))
    : room ? el('span', { class: 'task-toggle-spacer', 'aria-hidden': 'true' }) : null;   // the room of the arrow, only when another task has one: every name starts at the same place
  return el('span', { class: 'task-name', translate: 'no' }, toggle, task.name);
}

/**
 * The table of the tasks of the page.
 * @param {any[]} tasks The tasks of the page, as the server lists them (without their jobs).
 * @param {ListState} list The state of the list.
 * @returns {HTMLElement} The table.
 */
function annotateTable(tasks, list) {
  const room = tasks.some((x) => x.job_count > 1);
  return dataTable({
    caption: t('annot_tab.caption'), className: 'annot-table', rows: tasks, rowKey: (x) => String(x.id), presorted: true,
    columns: [
      { key: 'name', label: t('tasks.col_name'), cell: (x) => nameCell(list, x, room) },
      { key: 'images', label: t('tasks.col_images'), numeric: true, cell: (x) => num(x.active) },
      { key: 'progress', label: t('tasks.col_progress'), cell: progressCell },
      { key: 'menu', menu: true, label: el('span', { class: 'sr-only' }, t('tasks.col_actions')), cell: (x) => (x.active ? el('span', { class: 'annot-job-actions' }, reviewHere(list.projectId, x, x.waiting || 0), openHere(list, x)) : null) },
    ],
    rowDetail: (x) => (list.expanded.has(x.id) && x.job_count > 1 ? jobsList(list, x) : null),
  });
}

/**
 * "Continue": the task or job opened last, or else the next one with images left.
 * @param {number|string} projectId The project.
 * @param {import('./annotate_list.js').Resume & {again: boolean}} where The place.
 * @returns {HTMLAnchorElement} The button, a link.
 */
function continueLink(projectId, where) {
  const place = where.job ? `${where.name} · ${t('tasks.job_name', { n: where.job })}` : where.name;
  return /** @type {HTMLAnchorElement} */ (el('a', { class: 'btn primary', id: 'annotate-continue', href: annotatorPath(projectId, { task: where.task, job: where.job }, false, 'annotations/annotate'),
    onclick: () => writeLast(projectId, { task: where.task, job: where.job, name: where.name }) }, icon('edit', 16), t(where.again ? 'annot_tab.continue' : 'annot_tab.next', { where: place })));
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
 * @returns {Promise<void>} Done once the person chose (canceling does nothing).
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
 * The pointer to the review of the pre-annotations: the review is on Pre-annotate (#3958), so this only leads there; without that way it opens the review itself.
 * @param {number|string} projectId The project.
 * @param {number} waiting The images waiting for review.
 * @param {(() => void)|undefined} open Opens the Pre-annotate tab.
 * @returns {HTMLElement} The link or the button.
 */
function reviewWaiting(projectId, waiting, open) {
  if (open) return el('button', { type: 'button', class: 'link-btn', id: 'annotate-review', onclick: open }, tn('annot_tab.review', waiting));
  return el('a', { id: 'annotate-review', href: annotatorPath(projectId, {}, true, 'annotations/annotate') }, tn('annot_tab.review', waiting));
}

/**
 * The block of the tab.
 * @param {{ctx: any, projectId: number}} page The project page (its project and counts).
 * @param {{compare?: () => void, preannotate?: () => void}} [ways] `compare` opens Import and sync, where the comparison with CVAT is; `preannotate` opens Pre-annotate, where the review of the pre-annotations is (#3958).
 * @returns {{node: HTMLElement, load: () => Promise<void>}} The block and the read of its tasks, run when the tab shows.
 */
export function annotateTabBlock(page, ways = {}) {
  const node = el('div', { class: 'annot-list' });
  const compare = () => ways.compare?.();
  const s = { unsent: 0, query: readAnnotQuery(), tasks: /** @type {any[]} */ ([]), total: 0, count: 0, gen: 0, where: /** @type {(import('./annotate_list.js').Resume & {again: boolean})|null} */ (null), focus: '' };
  const list = /** @type {ListState} */ ({ projectId: page.projectId, expanded: new Set(), jobs: new Map(), continueHref: '', toggle: (task) => toggleTask(task), more: (task) => readMore(task) });
  const top = el('div', { class: 'annot-tab-top' });
  const body = el('div', { class: 'annot-tab-body' });
  const toolbar = annotToolbar(s.query, (change) => changeQuery(change));
  toolbar.hidden = true;   // until the tasks are known
  fill(node, top, toolbar, body);
  node.addEventListener('click', (e) => {
    const link = s.unsent && ways.compare ? /** @type {HTMLAnchorElement|null} */ ((/** @type {Element} */ (e.target)).closest?.('a.annotate-here, a#annotate-continue')) : null;
    if (!link) return;
    e.preventDefault();
    inviteToCompare(s.unsent, link.getAttribute('href') || '', compare);
  });
  const project = () => page.ctx.project || {};
  /** Folds or unfolds a task; its jobs are read the first time. */
  const toggleTask = (/** @type {any} */ task) => {
    if (list.expanded.has(task.id)) list.expanded.delete(task.id);
    else {
      list.expanded.add(task.id);
      readFirstJobs(task);
    }
    drawBody();
  };
  const readFirstJobs = async (/** @type {any} */ task) => {
    if (list.jobs.has(task.id)) return;
    list.jobs.set(task.id, null);
    try { list.jobs.set(task.id, await readJobs(page.projectId, task.id, 0)); } catch (err) { list.jobs.delete(task.id); list.expanded.delete(task.id); toastError(err); }
    drawBody();
  };
  const readMore = async (/** @type {any} */ task) => {
    const read = list.jobs.get(task.id);
    if (!read) return;
    try {
      const more = await readJobs(page.projectId, task.id, read.jobs.length);
      list.jobs.set(task.id, { jobs: [...read.jobs, ...more.jobs], total: more.total });
      s.focus = `#annot-jobs-${task.id} li:nth-child(${read.jobs.length + 1}) a`;
    } catch (err) { toastError(err); }
    drawBody();
  };
  const drawTop = () => {
    const counts = project().counts || {};
    const waiting = counts.preannotated || 0;
    if (!ANNOTATOR_TYPES.includes(project().task)) { fill(top); return; }
    const resume = s.where ? continueLink(page.projectId, s.where) : null;
    list.continueHref = resume?.getAttribute('href') || '';
    fill(top,
      el('div', { class: 'annot-tab-head' }, el('p', { class: 'muted' }, t('annot_tab.intro')), resume),
      s.unsent && ways.compare ? unsentNotice(s.unsent, compare) : null,
      waiting ? el('p', { class: 'annot-review-link' }, reviewWaiting(page.projectId, waiting, ways.preannotate)) : null);
  };
  const drawBody = () => {
    toolbar.hidden = !s.count || !ANNOTATOR_TYPES.includes(project().task);
    if (!ANNOTATOR_TYPES.includes(project().task)) {
      fill(body, emptyState('info', { text: t('annotator.only_types'), compact: true }));
      return;
    }
    const active = /** @type {HTMLElement|null} */ (document.activeElement);
    const row = active && body.contains(active) && active.classList.contains('task-toggle') ? active.closest('tr[data-key]') : null;
    if (row && !s.focus) s.focus = `tr[data-key="${/** @type {HTMLElement} */ (row).dataset.key}"] .task-toggle`;   // the arrow keeps the focus through every redraw
    fill(body,
      s.tasks.length ? annotateTable(s.tasks, list) : el('p', { class: 'muted' }, t(s.count ? 'tasks.no_match' : 'annot_tab.no_tasks')),
      s.total > ANNOT_PAGE ? pager({ page: s.query.page, size: ANNOT_PAGE, total: s.total, id: 'annot-pager', onGo: (p) => changeQuery({ page: p }) }) : null);
    if (s.focus) { /** @type {HTMLElement|null} */ (body.querySelector(s.focus))?.focus(); s.focus = ''; }
  };
  /** Changes the query, writes it in the address and reads the page again. */
  const changeQuery = (/** @type {Partial<import('./annotate_list.js').AnnotQuery>} */ change) => {
    s.query = { ...s.query, page: 0, ...change };
    window.history.replaceState(window.history.state, '', withAnnotQuery(s.query));
    return readTasks();
  };
  const readTasks = async () => {
    const gen = ++s.gen;
    let read;
    try { read = await api('GET', pagePath(page.projectId, s.query)); } catch (err) { toastError(err); return; }
    if (gen !== s.gen) return;   // a newer search was typed meanwhile
    const total = Number(read.total ?? 0) || 0;
    if (!(read.tasks || []).length && total && s.query.page > 0) { await changeQuery({ page: Math.ceil(total / ANNOT_PAGE) - 1 }); return; }   // the last page emptied
    s.tasks = read.tasks || [];
    s.total = total;
    s.count = Number(read.count ?? total) || 0;
    for (const id of list.expanded) {
      if (s.tasks.some((x) => x.id === id)) readFirstJobs({ id });
    }
    drawBody();
  };
  const readUnsent = async () => {
    try {
      const data = await api('GET', `/projects/${page.projectId}/sync/cvat/unsent`);
      s.unsent = data.linked ? data.count : 0;
    } catch {
      s.unsent = 0; // a failed read just hides the notice
    }
  };
  const readResume = async () => {
    try {
      s.where = ANNOTATOR_TYPES.includes(project().task) ? await continueTarget(page.projectId) : null;
    } catch { s.where = null; }   // without it the list still works
  };
  const load = async () => {
    list.jobs.clear();
    await Promise.all([readUnsent(), readResume(), readTasks()]);
    drawTop();
    drawBody();   // the row that "Continue" opens is known only now
  };
  onLanguage(node, () => { if (s.gen) { drawTop(); drawBody(); } });   // the texts that carry a name or a count are written again
  return { node, load };
}
