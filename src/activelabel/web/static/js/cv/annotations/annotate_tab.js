// @ts-check
/* The table of the tasks and jobs of the Annotations step (#1420, #4094), shown by the Summary and by the "Tasks and
 * jobs" tab: the way into the full-screen annotator. "Continue" opens the task or job opened last, else the next one
 * with images left (#2296). The list is a page of tasks at a time, with a search and a filter for what is left to
 * annotate; the jobs of a task show as rows under it when it unfolds (all folded at first), as in the Tasks table of
 * Continuous Learning (components/task-list.js): "Job k" with its images, the progress (images with a confirmed label; a
 * model's guess waits for review and does not count) or a check with "Done", "Show images" and one "Annotate" control
 * per row, which opens the queue of that task or job (#2085). The row that "Continue" opens points to that button
 * instead of repeating it (#3958), and "Review" opens the review of the pre-annotations of that task or job when some
 * wait there. On the tab, a link above the list opens the review of the whole project when there are pre-annotations
 * (the Summary has its own button for it). In a project linked to CVAT a notice counts the images changed here and not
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
 * What the list shares with the block: the tasks of the page, the ones unfolded and the jobs read of them.
 * @typedef {object} ListState
 * @property {number|string} projectId The project.
 * @property {string} from Where the annotator's "Back" returns to (`annotations/summary` or `annotations/annotate`).
 * @property {string} prefix Put before the ids of the block, so the Summary and the tab can each hold one.
 * @property {boolean} canAnnotate Whether the annotator of the application labels this project's type.
 * @property {((taskId: number, job: number|null) => void)|undefined} showImages Shows the images of a task or a job in the gallery.
 * @property {Set<number>} expanded The tasks whose jobs are shown.
 * @property {Map<number, {jobs: any[], total: number}|null>} jobs The jobs read of each unfolded task (null while they come).
 * @property {string} continueHref Where "Continue" opens, or '' without it.
 * @property {(task: any) => void} toggle Folds or unfolds a task.
 * @property {(task: any) => void} more Reads the next page of the jobs of a task.
 */

/**
 * The control of a row: "Annotate", or a note pointing to "Continue" when that button already opens the same queue (#3958).
 * @param {ListState} list The state of the list.
 * @param {{id: number, name: string}} task The task.
 * @param {number|null} job The job (1-based), or null for the whole task.
 * @returns {HTMLElement} The link, or the note.
 */
function openHere(list, task, job = null) {
  const link = annotateHere(list.projectId, task, job, list.from);
  if (!list.continueHref || link.getAttribute('href') !== list.continueHref) return link;
  return el('span', { class: 'muted small annotate-above', 'data-task': String(task.id), 'data-job': job ? String(job) : null }, t('annot_tab.open_above'));
}

/**
 * The link that opens the review of the pre-annotations of a task or a job (#1807), only when some wait there.
 * @param {number|string} projectId The project.
 * @param {{id: number, name: string}} task The task.
 * @param {number} waiting The images of it with a pre-annotation to review.
 * @param {number|null} job The job (1-based), or null for the whole task.
 * @param {string} [from] The screen it is shown on (one of `BACK_PLACES`), where the annotator's "Back" returns to.
 * @returns {HTMLAnchorElement|null} A small link, or null when nothing waits.
 */
export function reviewHere(projectId, task, waiting, job = null, from = 'annotations/annotate') {
  if (!waiting) return null;
  const label = job ? tn('annot_tab.review_here_job', waiting, { job, name: task.name }) : tn('annot_tab.review_here_task', waiting, { name: task.name });
  return /** @type {HTMLAnchorElement} */ (el('a', { class: 'btn small review-here', href: annotatorPath(projectId, { task: task.id, job }, true, from), 'aria-label': label, 'data-task': String(task.id), 'data-job': job ? String(job) : null }, tn('annot_tab.review_here', waiting)));
}

/**
 * "Show images" of a task or a job: its images in the gallery (#3318), only when the step gives that way.
 * @param {ListState} list The state of the list.
 * @param {{id: number, name: string}} task The task.
 * @param {number|null} job The job (1-based), or null for the whole task.
 * @returns {HTMLElement|null} The button, or null.
 */
function showHere(list, task, job = null) {
  if (!list.showImages) return null;
  const label = job ? t('tasks.see_images_job', { n: job, name: task.name }) : t('ann.sum_show_task', { name: task.name });
  return el('button', { type: 'button', class: 'link-btn show-here', 'data-act': 'show-task', 'data-task': String(task.id), 'data-job': job ? String(job) : null,
    'aria-label': label, onclick: () => list.showImages?.(task.id, job) }, t('ann.sum_show'));
}

/**
 * The controls of a task or job row: "Show images", then "Review" and "Annotate" where the annotator labels the type.
 * @param {ListState} list The state of the list.
 * @param {any} task The task.
 * @param {{active: number, waiting?: number}} x The task or the job.
 * @param {number|null} job The job (1-based), or null for the whole task.
 * @returns {HTMLElement} The cell.
 */
function actionsCell(list, task, x, job = null) {
  const annotate = list.canAnnotate && x.active > 0;
  return el('span', { class: 'annot-job-actions' }, showHere(list, task, job),
    annotate ? reviewHere(list.projectId, task, x.waiting || 0, job, list.from) : null,
    annotate ? openHere(list, task, job) : null);
}

/**
 * The progress of a task or job: a thin bar and "annotated/active"; a job with every image annotated shows a check and
 * "Done" instead, as the job rows of Continuous Learning (#4094).
 * @param {{annotated: number, active: number}} x The task or job.
 * @param {boolean} [job] Whether it is a job.
 * @returns {HTMLElement} The cell.
 */
function progressCell(x, job = false) {
  if (!x.active) return el('span', { class: 'muted' }, '—');   // no image to annotate (all left): "0/0" says nothing (#3464)
  if (job && x.annotated >= x.active) return el('span', { class: 'job-done' }, icon('check', 16), t('annot_tab.done'));
  const text = t('tasks.progress', { done: num(x.annotated), total: num(x.active) });
  const bar = progressBar(x.annotated, x.active, text);
  bar.classList.add('thin');
  return el('span', { class: 'task-progress' }, bar, el('span', { class: 'task-progress-text' }, `${num(x.annotated)}/${num(x.active)}`));
}

/**
 * The jobs of an unfolded task, as rows under it in the columns of the table (Continuous Learning, task-list.js).
 * @param {ListState} list The state of the list.
 * @param {any} task The task.
 * @returns {import('../../shell/data_table.js').SubRow[]|null} The rows, or null for a folded task or one with one job.
 */
function jobRows(list, task) {
  if (!list.expanded.has(task.id) || !(task.job_count > 1)) return null;
  const read = list.jobs.get(task.id);
  if (!read) return [{ key: 'loading', className: 'annot-job-note', full: el('span', { class: 'muted small annot-jobs-loading', role: 'status' }, t('common.loading')) }];
  /** @type {import('../../shell/data_table.js').SubRow[]} */
  const rows = read.jobs.map((j, i) => ({ key: String(j.n), className: 'annot-job', cells: {
    name: el('span', { class: 'job-name-cell', id: i === 0 ? `${list.prefix}annot-jobs-${task.id}` : null },
      el('span', { class: 'job-name' }, t('tasks.job_name', { n: j.n })), ' ', el('span', { class: 'job-range muted' }, rangeText(j.first, j.last))),
    images: num(j.active),
    progress: progressCell(j, true),
    menu: actionsCell(list, task, j, j.n),
  } }));
  if (read.jobs.length < read.total) {
    rows.push({ key: 'more', className: 'annot-job-note', full: el('button', { type: 'button', class: 'btn small annot-more-jobs', onclick: () => list.more(task) }, t('tasks.more_jobs')) });
  }
  return rows;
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
    ? el('button', { type: 'button', class: 'icon-btn small task-toggle', 'aria-expanded': open ? 'true' : 'false', 'aria-controls': open ? `${list.prefix}annot-jobs-${task.id}` : null,   // only while the rows it unfolds exist
      'aria-label': `${open ? t('tasks.hide_jobs') : t('tasks.show_jobs')}: ${task.name}`, title: open ? t('tasks.hide_jobs') : t('tasks.show_jobs'),
      onclick: () => list.toggle(task) }, icon('chevron', 16))
    : room ? el('span', { class: 'task-toggle-spacer', 'aria-hidden': 'true' }) : null;   // the room of the arrow, only when another task has one: every name starts at the same place
  return el('span', { class: 'task-name', translate: 'no' }, toggle, task.name);
}

/**
 * The table of the tasks of the page, with the jobs of the unfolded ones under them.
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
      { key: 'jobs', label: t('tasks.col_jobs'), numeric: true, cell: (x) => num(x.job_count || 1) },
      { key: 'progress', label: t('tasks.col_progress'), cell: (x) => progressCell(x) },
      { key: 'menu', menu: true, label: el('span', { class: 'sr-only' }, t('tasks.col_actions')), cell: (x) => actionsCell(list, x, x) },
    ],
    subRows: (x) => jobRows(list, x),
  });
}

/**
 * "Continue": the task or job opened last, or else the next one with images left.
 * @param {ListState} list The state of the list (the project, where "Back" returns, the prefix of the ids).
 * @param {import('./annotate_list.js').Resume & {again: boolean}} where The place.
 * @param {boolean} [lead] Whether it is the primary button (not while the Summary has reviews waiting).
 * @returns {HTMLAnchorElement} The button, a link.
 */
function continueLink(list, where, lead = true) {
  const { projectId } = list;
  const place = where.job ? `${where.name} · ${t('tasks.job_name', { n: where.job })}` : where.name;
  return /** @type {HTMLAnchorElement} */ (el('a', { class: lead ? 'btn primary annotate-continue' : 'btn annotate-continue', id: `${list.prefix}annotate-continue`, href: annotatorPath(projectId, { task: where.task, job: where.job }, false, list.from),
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
 * The ways the block gets from the step.
 * @typedef {object} TabWays
 * @property {() => void} [compare] Opens Import and sync, where the comparison with CVAT is.
 * @property {() => void} [preannotate] Opens Pre-annotate, where the review of the pre-annotations is (#3958).
 * @property {(taskId: number, job: number|null) => void} [showImages] Shows the images of a task or a job in the gallery.
 * @property {'annotate'|'summary'} [place] The tab that holds the block: the Summary has a title instead of the
 *   intro, leaves the review of the project to its own button and lists the tasks of every type (#4094).
 */

/**
 * The top of the block: the title (Summary) or the intro (tab), "Continue", the CVAT notice and the review link.
 * @param {ListState} list The state of the list.
 * @param {{project: any, where: any, unsent: number, place: string}} s What the block read.
 * @param {TabWays} ways The ways of the step.
 * @returns {Node[]} The nodes.
 */
function topNodes(list, s, ways) {
  const waiting = (s.project.counts || {}).preannotated || 0;
  const summary = s.place === 'summary';
  const resume = list.canAnnotate && s.where ? continueLink(list, s.where, !(summary && waiting)) : null;   // the review button of the Summary leads while reviews wait (#336)
  list.continueHref = resume?.getAttribute('href') || '';
  const lead = summary ? el('h4', { id: `${list.prefix}annot-title` }, t('ann.sum_tasks')) : el('p', { class: 'muted' }, t('annot_tab.intro'));
  return [
    el('div', { class: 'annot-tab-head' }, lead, resume),
    summary && list.canAnnotate ? el('p', { class: 'muted annot-tab-intro' }, t('annot_tab.intro')) : null,
    list.canAnnotate && s.unsent && ways.compare ? unsentNotice(s.unsent, () => ways.compare?.()) : null,
    !summary && waiting ? el('p', { class: 'annot-review-link' }, reviewWaiting(list.projectId, waiting, ways.preannotate)) : null,
  ];
}

/**
 * The block of the tasks and jobs.
 * @param {{ctx: any, projectId: number}} page The project page (its project and counts).
 * @param {TabWays} [ways] The ways of the step.
 * @returns {{node: HTMLElement, load: () => Promise<void>}} The block and the read of its tasks, run when it shows.
 */
export function annotateTabBlock(page, ways = {}) {
  const place = ways.place || 'annotate';
  const prefix = place === 'annotate' ? '' : `${place}-`;
  const node = el('div', { class: `annot-list annot-list-${place}` });
  const compare = () => ways.compare?.();
  const s = { unsent: 0, query: readAnnotQuery(), tasks: /** @type {any[]} */ ([]), total: 0, count: 0, gen: 0, where: /** @type {(import('./annotate_list.js').Resume & {again: boolean})|null} */ (null), focus: '' };
  const list = /** @type {ListState} */ ({ projectId: page.projectId, from: `annotations/${place}`, prefix, canAnnotate: false, showImages: ways.showImages, expanded: new Set(), jobs: new Map(), continueHref: '', toggle: (task) => toggleTask(task), more: (task) => readMore(task) });
  const top = el('div', { class: 'annot-tab-top' });
  const body = el('div', { class: 'annot-tab-body' });
  const toolbar = annotToolbar(s.query, (change) => changeQuery(change), prefix);
  toolbar.hidden = true;   // until the tasks are known
  fill(node, top, toolbar, body);
  node.addEventListener('click', (e) => {
    const link = s.unsent && ways.compare ? /** @type {HTMLAnchorElement|null} */ ((/** @type {Element} */ (e.target)).closest?.('a.annotate-here, a.annotate-continue')) : null;
    if (!link) return;
    e.preventDefault();
    inviteToCompare(s.unsent, link.getAttribute('href') || '', compare);
  });
  const project = () => page.ctx.project || {};
  const annotates = () => ANNOTATOR_TYPES.includes(project().task);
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
      if (more.jobs.length) s.focus = `.annot-job-actions [data-task="${task.id}"][data-job="${more.jobs[0].n}"]`;   // the first control of the first new job
    } catch (err) { toastError(err); }
    drawBody();
  };
  const drawTop = () => {
    list.canAnnotate = annotates();
    if (place === 'annotate' && !list.canAnnotate) { fill(top); return; }
    fill(top, ...topNodes(list, { project: project(), where: s.where, unsent: s.unsent, place }, ways));
  };
  const drawBody = () => {
    list.canAnnotate = annotates();
    const shown = list.canAnnotate || place !== 'annotate';   // the Summary lists the tasks of every type
    toolbar.hidden = !s.count || !shown;
    if (!shown) {
      fill(body, emptyState('info', { text: t('annotator.only_types'), compact: true }));
      return;
    }
    const active = /** @type {HTMLElement|null} */ (document.activeElement);
    const row = active && body.contains(active) && active.classList.contains('task-toggle') ? active.closest('tr[data-key]') : null;
    if (row && !s.focus) s.focus = `tr[data-key="${/** @type {HTMLElement} */ (row).dataset.key}"] .task-toggle`;   // the arrow keeps the focus through every redraw
    fill(body,
      s.tasks.length ? annotateTable(s.tasks, list) : el('p', { class: 'muted' }, t(s.count ? 'tasks.no_match' : 'annot_tab.no_tasks')),
      s.total > ANNOT_PAGE ? pager({ page: s.query.page, size: ANNOT_PAGE, total: s.total, id: `${prefix}annot-pager`, onGo: (p) => changeQuery({ page: p }) }) : null);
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
      s.where = annotates() ? await continueTarget(page.projectId) : null;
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
