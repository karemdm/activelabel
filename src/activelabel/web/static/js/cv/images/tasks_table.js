// @ts-check
/* The tasks of the Images step (Tasks tab) as the table of the collections (#1433): one row of 44 px per task with
 * the name (or its rename form), the numbers, the progress and a menu of actions; a task with several jobs unfolds
 * them under its row. The step gives the table the state the rows share and the actions it cannot do alone. */
import { annotateHere } from '../annotations/annotate_tab.js';
import { jobToolbar, needsJobSearch } from './tasks_list.js';
import { toolName } from '../../integrations/tools.js';
import { api } from '../../shell/api.js';
import { dataTable, dateCell } from '../../shell/data_table.js';
import { menuButton } from '../../shell/dialogs.js';
import { el, icon } from '../../shell/dom.js';
import { explained, fullName } from '../../shell/explained.js';
import { fmtDateTime, nf1, num, rangeText, t, tn, tr } from '../../shell/i18n.js';
import { nameLimitNote } from '../../shell/name_limit.js';
import { toast, toastError } from '../../shell/toast.js';
import { jobCount } from '../../shell/task_picker.js';
import { fieldError, progressBar } from '../../shell/widgets.js';

/**
 * Says why a task could not be renamed or deleted when it changed elsewhere (a 404 or a 409): the table reads itself
 * again, so the message of a deleted task does not send the person to the screen they are on.
 * @param {Error & {code?: string|null}} err The failure of the call.
 */
export function toastTaskChanged(err) {
  toastError(err.code === 'task_not_found' ? new Error(t('tasks.gone')) : err);
}

/**
 * A progress bar of the thin kind (jobs and tasks).
 * @param {number} done The units done.
 * @param {number} total The units in all.
 * @param {string} label The label for a screen reader.
 * @returns {HTMLElement} The bar.
 */
const thinBar = (done, total, label) => { const b = progressBar(done, total, label); b.classList.add('thin'); return b; };

/**
 * The open icon of a task or of one of its jobs: a menu with the tools it can be opened in.
 * @param {Record<string, any>} task The task.
 * @param {Record<string, any>} env What `tasksTable` receives.
 * @param {number|null} [job] The job number, or none for the whole task.
 * @returns {HTMLElement} The menu button.
 */
const openMenu = (task, env, job) => menuButton('external',
  job ? t('tasks.open_menu_job', { n: job, name: task.name }) : t('tasks.open_menu', { name: task.name }),
  () => env.openItems(task, job));

/**
 * The name of a task: its rename form while it is being renamed, else the button that filters the gallery by it.
 * @param {object} task The task.
 * @param {object} env What `tasksTable` receives.
 * @param {string} cid The id of the card.
 * @param {boolean} filtered Whether the gallery is filtered by this task.
 * @param {object|null} src The video source of the task, or null for images.
 * @returns {HTMLElement} The form or the heading.
 */
function taskTitle(task, env, cid, filtered, src) {
  const { projectId, view } = env;
  let title;
  if (view.renaming === task.id) {
    const input = el('input', { type: 'text', id: `${cid}-name`, value: view.renameDraft == null ? task.name : view.renameDraft, 'aria-label': t('tasks.rename_label', { name: task.name }), autocomplete: 'off' });
    const limit = nameLimitNote(input);
    const error = fieldError(input, `${cid}-name-error`, limit);
    const save = el('button', { type: 'submit', class: 'btn small primary' }, t('common.save'));
    const cancelBtn = el('button', { type: 'button', class: 'btn small', onclick: () => cancel() }, t('common.cancel'));
    const busy = (on) => { for (const x of [input, save, cancelBtn]) x.disabled = on; save.setAttribute('aria-busy', on ? 'true' : 'false'); };
    input.addEventListener('input', () => { view.renameDraft = input.value; });
    const cancel = () => { view.renaming = null; view.renameDraft = null; view.focusAfter = `tr[data-key="${task.id}"] .task-menu`; env.redraw(); };
    const form = el('form', { class: 'task-rename', novalidate: true,
      onsubmit: async (e) => {
        e.preventDefault();
        const name = input.value.trim();
        if (!name) { error.show(t('error.task_name_empty')); return; }
        if (name === task.name) { cancel(); return; }
        busy(true);
        try {
          await api('PATCH', `/projects/${projectId}/tasks/${task.id}`, { json: { name } });
          toast(t('tasks.renamed'), 'success', 3000);
          view.renaming = null;
          view.renameDraft = null;
          view.focusAfter = `tr[data-key="${task.id}"] .task-menu`;
          await env.reload();
        } catch (err) {
          busy(false);
          /* a name another task has is the person's to fix, in the form (#3022); the rest means the task changed elsewhere */
          if (err.code !== 'task_name_taken' && (err.status === 404 || err.status === 409)) { toastTaskChanged(err); await env.changed(err); } else { error.show(err.message); }
        }
      } },
    input, save, cancelBtn, limit);
    input.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); cancel(); } });
    title = form;
    view.focusAfter = `#${cid}-name`;
  } else {
    title = fullName(el('button', { type: 'button', class: 'task-title', title: t('tasks.see_images_task', { name: task.name }), 'aria-pressed': filtered ? 'true' : 'false', onclick: () => env.select(task.id, null) },
      src ? el('span', { class: 'task-video-icon', title: t('video.mode_video') }, icon('video', 16)) : null, el('span', { translate: 'no' }, task.name)), task.name);
  }
  return title;
}

/**
 * How often a video gave a frame, as a text (every N seconds or every N frames), or null for a task of images.
 * @param {{step?: number, fps?: number, every_seconds?: number}|null} src The video source of the task.
 * @returns {string|null} The text.
 */
export function everyText(src) {
  let text = null;
  if (src && src.step) {
    text = src.fps
      ? t('video.meta_every_seconds', { s: nf1.format(Math.round((src.step / src.fps) * 100) / 100) })
      : tn('video.meta_every_frames', src.step);
  } else if (src && src.every_seconds) {
    text = t('video.meta_every_seconds', { s: nf1.format(src.every_seconds) });
  }
  return text;
}

/**
 * The line of facts under the name of a task: images, excluded, video step, images per job and jobs.
 * @param {object} task The task, as the server lists it.
 * @returns {string} The facts joined with a middle dot.
 */
export function taskMeta(task) {
  const src = task.source && task.source.video ? task.source : null;
  return [
    tn('tasks.meta_images', task.active),
    task.images > task.active ? tn('tasks.meta_excluded', task.images - task.active) : null,
    everyText(src),
    task.job_size ? t('tasks.meta_job_size', { n: num(task.job_size) }) : null,
    tn('tasks.meta_jobs', jobCount(task)),
  ].filter(Boolean).join(' · ');
}


/**
 * The state of a job in the linked CVAT project (new, in progress, completed, rejected) as a badge, or null.
 * @param {Record<string, any>|null|undefined} rj The job as CVAT reports it (`state`).
 * @returns {HTMLElement|null} The badge, or null without a state.
 */
function stateBadge(rj) {
  const state = rj && rj.state ? String(rj.state).replace(/\s+/g, '_') : '';
  return state ? el('span', { class: `job-state state-${state}` }, tr(`tasks.job_state.${state}`, rj.state)) : null;
}

/**
 * The badge of a task CVAT no longer has (deleted there, or its whole project deleted): the row says it at a glance,
 * the menu says what to do.
 * @param {Record<string, any>} task The task (`cvat`).
 * @returns {HTMLElement|null} The badge, or null for any other task.
 */
function removedBadge(task) {
  return task.cvat === 'removed_remote' || task.cvat === 'remote_gone'
    ? explained(el('span', { class: 'job-state state-removed' }, t('tasks.removed_badge')), t(task.cvat === 'remote_gone' ? 'tasks.cvat_remote_gone' : 'tasks.cvat_removed_remote')) : null;
}

/**
 * Who works on a job and at which stage, as text ('' when CVAT says nothing).
 * @param {Record<string, any>|null|undefined} rj The job as CVAT reports it (`stage`, `assignee`).
 * @returns {string} The text.
 */
function whoText(rj) {
  return [rj && rj.stage ? tr(`tasks.job_stage.${rj.stage}`, rj.stage) : null,
    rj && rj.assignee ? t('tasks.job_assignee', { name: rj.assignee }) : null].filter(Boolean).join(' · ');
}

/**
 * The CVAT state of a task with a single job (it has no job row): the badge, with who works on it as its tooltip.
 * @param {Record<string, any>} task The task.
 * @returns {HTMLElement|null} The badge, or null for a task with several jobs or without a state.
 */
function singleJobState(task) {
  if (jobCount(task) > 1) return null;
  const badge = stateBadge(task.remote && (task.remote.jobs || [])[0]);
  if (badge) badge.title = whoText(task.remote.jobs[0]);
  return badge;
}

/**
 * The jobs of a task as rows under it, in the columns of the table: the name (with its range and its state in the linked
 * CVAT project), the images, the progress, "Annotate here" and the open menu. They are read when the task unfolds, a page
 * at a time (#1701), with "Show more jobs" under them while there are more.
 * @param {object} task The task.
 * @param {object} env What `tasksTable` receives.
 * @param {boolean} filtered Whether the gallery is filtered by this task.
 * @returns {import('../../shell/data_table.js').SubRow[]|null} The rows, or null for a task with one job or folded.
 */
function jobRows(task, env, filtered) {
  if (jobCount(task) < 2 || !env.expanded.has(task.id)) return null;
  const page = env.jobsOf ? env.jobsOf(task) : { jobs: task.jobs || [], total: (task.jobs || []).length };
  if (!page) return [{ key: 'loading', className: 'job-li', full: el('span', { class: 'muted small', 'aria-busy': 'true' }, t('item_picker.loading')) }];
  const query = env.jobQuery ? env.jobQuery(task) : { q: '', progress: '' };
  const searching = Boolean(query.q.trim() || query.progress);
  const rows = [];
  if (env.onJobQuery && (needsJobSearch(page) || searching)) {   // a task with a few jobs needs no search
    rows.push({ key: 'search', className: 'job-search', full: jobToolbar(task, query, (change) => env.onJobQuery(task, change)) });
  }
  if (!page.jobs.length && searching) {
    rows.push({ key: 'no-match', className: 'job-more', full: el('span', { class: 'muted small job-more-line' }, t('tasks.jobs_no_match')) });
  }
  rows.push(...page.jobs.map((j) => {
    const on = filtered && env.filter().job === j.n;
    /* state of the job in the linked CVAT project (new, in progress, completed, rejected) */
    const rj = j.remote || (task.remote && (task.remote.jobs || []).find((x) => x.n === j.n));
    const who = whoText(rj);
    const progress = t('tasks.progress', { done: num(j.annotated), total: num(j.active) });
    return { key: String(j.n), className: `job-li${on ? ' is-chosen' : ''}`, cells: {
      name: el('span', { class: 'task-name job-name-cell' },
        el('button', { type: 'button', class: `job-row${on ? ' is-filtered' : ''}`, 'aria-pressed': on ? 'true' : 'false',
          'aria-label': t('tasks.see_images_job', { n: j.n, name: task.name }), onclick: () => env.select(task.id, j.n) },
        el('span', { class: 'job-name' }, t('tasks.job_name', { n: j.n })),
        el('span', { class: 'job-range muted' }, rangeText(j.first, j.last))),
        stateBadge(rj),
        j.images > j.active ? el('span', { class: 'job-excluded muted' }, tn('tasks.job_excluded', j.images - j.active)) : null,
        who ? el('span', { class: 'job-who muted small', title: who }, who) : null),
      images: num(j.active),
      progress: el('span', { class: 'task-progress' }, thinBar(j.annotated, j.active, progress), el('span', { class: 'task-progress-text' }, progress)),
      annotate: j.active && env.canAnnotate?.() ? annotateHere(env.projectId, task, j.n, 'images/tasks') : null,
      menu: openMenu(task, env, j.n),
    } };
  }));
  if (page.jobs.length < page.total) {
    rows.push({ key: 'more', className: 'job-more', full: el('span', { class: 'job-more-line' },
      el('span', { class: 'muted small' }, t('item_picker.showing', { shown: num(page.jobs.length), total: num(page.total) })),
      el('button', { type: 'button', class: 'btn small', onclick: () => env.moreJobs(task) }, t('tasks.more_jobs'))) });
  }
  return rows;
}

/**
 * The menu of a row: where to open the task, rename it and delete it (after a separator).
 * @param {Record<string, any>} task The task.
 * @param {Record<string, any>} env What `tasksTable` receives.
 * @returns {HTMLElement} The menu button.
 */
function rowMenu(task, env) {
  const { view } = env;
  return menuButton('more', t('tasks.actions', { name: task.name }), () => [
    ...env.openItems(task, null),
    { separator: true },
    { label: t('tasks.rename'), onclick: () => { view.renaming = task.id; view.renameDraft = null; env.redraw(); } },
    { separator: true },
    { label: t('tasks.delete'), onclick: () => env.remove(task) },
  ], 'task-menu');
}

/**
 * The button that unfolds the jobs of a task (a task with one job has none).
 * @param {Record<string, any>} task The task.
 * @param {Record<string, any>} env What `tasksTable` receives.
 * @param {string} cid The id of the card.
 * @param {boolean} open Whether the jobs are unfolded.
 * @returns {HTMLElement} The button.
 */
function toggleButton(task, env, cid, open) {
  const { view } = env;
  return el('button', { type: 'button', class: 'icon-btn small task-toggle', 'aria-expanded': open ? 'true' : 'false',
    'aria-label': `${open ? t('tasks.hide_jobs') : t('tasks.show_jobs')}: ${task.name}`, title: open ? t('tasks.hide_jobs') : t('tasks.show_jobs'),
    onclick: () => {
      if (env.expanded.has(task.id)) env.expanded.delete(task.id); else env.expanded.add(task.id);
      view.focusAfter = `tr[data-key="${task.id}"] .task-toggle`;
      env.redraw();
    } }, icon('chevron', 16));
}

/**
 * The name cell: the unfold button (or its room, only when another task has one), the name (or the rename form) and a warning
 * for a task cut off midway (#434).
 * @param {Record<string, any>} task The task.
 * @param {Record<string, any>} env What `tasksTable` receives.
 * @param {string} cid The id of the card.
 * @param {boolean} filtered Whether the gallery is filtered by this task.
 * @param {boolean} open Whether the jobs of the task are unfolded.
 * @param {boolean} room Whether some task of the table has an unfold button (else a name starts at the edge, #2636).
 * @returns {HTMLElement} The cell.
 */
function nameCell(task, env, cid, filtered, open, room) {
  const src = task.source && task.source.video ? task.source : null;
  const renaming = env.view.renaming === task.id;
  return el('span', { class: 'task-name' },
    jobCount(task) > 1 && !renaming ? toggleButton(task, env, cid, open) : room ? el('span', { class: 'task-toggle-spacer', 'aria-hidden': 'true' }) : null,   // the room of the arrow, so every name starts at the same place
    taskTitle(task, env, cid, filtered, src),
    singleJobState(task),
    removedBadge(task),
    task.incomplete ? el('span', { class: 'task-incomplete', title: t('tasks.incomplete_help'), role: 'img', 'aria-label': t('tasks.incomplete') }, icon('error', 14)) : null);
}

/**
 * The images of a task: those to annotate, then "/ all" when some are left out; when every one is left out, the 0
 * with "5 excluded" under it: one reading and not two numbers that disagree (#3464).
 * @param {Record<string, any>} task The task (`images`, `active`).
 * @returns {(string|HTMLElement)[]} The nodes of the cell.
 */
function imagesCell(task) {
  if (task.images > task.active && !task.active) return [num(0), el('span', { class: 'muted small' }, tn('tasks.meta_excluded', task.images))];
  return [task.images > task.active ? `${num(task.active)} / ${num(task.images)}` : num(task.active)];
}

/**
 * The progress cell: the thin bar and "annotated/active".
 * @param {Record<string, any>} task The task.
 * @returns {HTMLElement} The cell.
 */
function progressCell(task) {
  if (!task.active) return el('span', { class: 'muted' }, '—');   // "0/0 annotated" of a task whose images all left (#3464)
  const base = t('tasks.progress', { done: num(task.annotated), total: num(task.active) });
  const text = task.waiting ? `${base} · ${t('tasks.progress_waiting', { n: num(task.waiting) })}` : base;   // the images that wait for review (#3273)
  return el('span', { class: 'task-progress' }, thinBar(task.annotated, task.active, text), el('span', { class: 'task-progress-text' }, text));
}

/**
 * The last edit of a task: when, with the tool and how it ended as the tooltip (a save in the annotator of the application has no session).
 * @param {Record<string, any>} task The task (`last_session`).
 * @returns {HTMLElement|string} The cell, or a dash for a task never edited.
 */
function editedCell(task) {
  const s = task.last_session;
  if (!s) return '—';
  const cell = /** @type {HTMLElement|string} */ (dateCell(s.at));
  if (typeof cell === 'string') return cell;
  if (s.tool === 'project') { cell.title = t('tasks.last_project', { when: fmtDateTime(s.at) }); return cell; }
  if (s.tool === 'annotator') { cell.title = t('tasks.last_annotator', { when: fmtDateTime(s.at) }); return cell; }
  cell.title = t('tasks.last_session', { tool: toolName(s.tool), when: fmtDateTime(s.at), status: tr(`annotate.status.${s.status}`, s.status).toLowerCase() });
  return cell;
}

/**
 * Whether a task is being deleted.
 * @param {Record<string, any>} env What `tasksTable` receives (`view.busy`).
 * @param {Record<string, any>} task The task.
 * @returns {boolean} True while it is being deleted.
 */
const isBusy = (env, task) => !!env.view.busy && env.view.busy.has(task.id);
/** The status of a row being deleted. @returns {HTMLElement} The line. */
const busyStatus = () => el('span', { class: 'muted small', role: 'status' }, t('tasks.deleting'));

/**
 * The columns of the table.
 * @param {object} env What `tasksTable` receives.
 * @param {object[]} tasks The tasks shown (the Video column is there only when one has a video).
 * @returns {import('../../shell/data_table.js').Column[]} The columns.
 */
function columns(env, tasks) {
  const share = (x) => (x.active ? x.annotated / x.active : 0);
  const open = (x) => env.expanded.has(x.id);
  const room = tasks.some((x) => jobCount(x) > 1);
  const filtered = (x) => env.filter().task === x.id;
  return [
    { key: 'name', label: t('tasks.col_name'), value: (x) => x.name, cell: (x) => nameCell(x, env, `task-${x.id}`, filtered(x), open(x), room) },
    { key: 'images', label: t('tasks.col_images'), numeric: true, value: (x) => x.active,
      cell: (x) => explained(el('span', { class: x.active || x.images <= x.active ? null : 'task-images-gone' }, ...imagesCell(x)), taskMeta(x), false) },
    { key: 'jobs', label: t('tasks.col_jobs'), numeric: true, value: jobCount, cell: (x) => (x.active ? num(jobCount(x)) : '—') },   // a task with no image to annotate has no jobs to count (#3464)
    { key: 'progress', label: t('tasks.col_progress'), value: share, cell: progressCell },
    ...(tasks.some((x) => x.source && x.source.video)   // a project of images only has no Video column
      ? [{ key: 'video', label: t('tasks.col_video'), secondary: true, cell: (x) => everyText(x.source && x.source.video ? x.source : null) || '—' }] : []),
    { key: 'edited', label: t('tasks.col_edited'), secondary: true, value: (x) => (x.last_session ? String(x.last_session.at) : ''), cell: editedCell },
    { key: 'annotate', label: el('span', { class: 'sr-only' }, t('annot_tab.here')), cell: (x) => (isBusy(env, x) ? busyStatus() : x.active && env.canAnnotate?.() ? annotateHere(env.projectId, x, null, 'images/tasks') : null) },   // "Deleting…" has the room of the Annotate button; the narrow menu cell made the table scroll sideways
    { key: 'menu', menu: true, label: el('span', { class: 'sr-only' }, t('tasks.col_actions')), cell: (x) => (env.view.renaming === x.id || isBusy(env, x) ? null : rowMenu(x, env)) },
  ];
}

/**
 * The table of the tasks of a project.
 * @param {object[]} tasks The tasks, as the server lists them.
 * @param {object} env What the step gives the table.
 * @param {number} env.projectId The project.
 * @param {{renaming: string|null, renameDraft: string|null, focusAfter: string|null, busy?: Set<string>, sort?: {key: string, dir: 'ascending'|'descending'}|null}} env.view
 *   The state the rows share: the task being renamed, the text typed so far, the selector to focus once the table is
 *   drawn and the sorted column.
 * @param {Set<string>} env.expanded The tasks whose jobs are unfolded.
 * @param {() => boolean} [env.canAnnotate] Whether the annotator labels this project's type (then each row has "Annotate here").
 * @param {() => {task: *, job: *}} env.filter The filter of the gallery now.
 * @param {(task: object, job: number|null) => object[]} env.openItems The tools a task or a job opens in (menu items).
 * @param {(task: string, job: number|null) => void} env.select Filters the gallery by a task or a job.
 * @param {() => void} env.redraw Draws the table again.
 * @param {() => Promise<void>} env.reload Reads the tasks again.
 * @param {(task: object) => void} env.remove Deletes the task (after asking).
 * @param {(err: Error) => Promise<boolean>} env.changed Shows the real state after a 404 or 409; resolves true when it did.
 * @param {(task: object) => ({jobs: object[], total: number}|null)} [env.jobsOf] The jobs read so far of an unfolded task
 *   (null while they are read); without it the task's own `jobs` are listed.
 * @param {(task: object) => void} [env.moreJobs] Reads the next page of the jobs of a task.
 * @param {(task: object) => {q: string, progress: string}} [env.jobQuery] The job number and progress filter typed under a task.
 * @param {(task: object, change: object) => void} [env.onJobQuery] Searches the jobs of a task again.
 * @param {(sort: {key: string, dir: 'ascending'|'descending'}) => void} [env.onSort] Sorts on the server (#1701): the rows
 *   come sorted; without it the table sorts the rows it has.
 * @returns {HTMLElement} The table in its scrolling box.
 */
export function tasksTable(tasks, env) {
  return dataTable({
    columns: columns(env, tasks), rows: tasks, sort: env.view.sort || null, caption: t('tasks.caption'), className: 'tasks-table',
    presorted: Boolean(env.onSort),
    onSort: env.onSort || ((sort) => { env.view.sort = sort; env.redraw(); }),
    rowKey: (x) => String(x.id),
    rowClass: (x) => [env.filter().task === x.id ? 'is-chosen' : '', isBusy(env, x) ? 'is-busy' : ''].filter(Boolean).join(' '),
    subRows: (x) => jobRows(x, env, env.filter().task === x.id),
  });
}
