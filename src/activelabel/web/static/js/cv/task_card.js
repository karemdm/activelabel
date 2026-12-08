// @ts-check
/* A task card of the Images step (Tasks tab): the name or its rename form, the facts, the progress, the actions
 * and the jobs. The step gives it the state the cards share and the actions it cannot do alone. */
import { toolName } from '../integrations/tools.js';
import { api } from '../shell/api.js';
import { menuButton } from '../shell/dialogs.js';
import { el, icon } from '../shell/dom.js';
import { fmtDateTime, nf1, num, t, tn, tr } from '../shell/i18n.js';
import { toast, toastError } from '../shell/toast.js';
import { progressBar } from '../shell/widgets.js';

/** A progress bar of the thin kind (jobs and tasks). */
const thinBar = (done, total, label) => { const b = progressBar(done, total, label); b.classList.add('thin'); return b; };

/** A small icon button with its label (as aria-label and title). */
const iconButton = (name, label, extra, onclick, id) => el('button', { type: 'button', class: `icon-btn small${extra ? ` ${extra}` : ''}`, id, 'aria-label': label, title: label, onclick }, icon(name, 16));

/** The open icon of a task or of one of its jobs: a menu with the tools it can be opened in. */
const openMenu = (task, env, job) => menuButton('external',
  job ? t('tasks.open_menu_job', { n: job, name: task.name }) : t('tasks.open_menu', { name: task.name }),
  () => env.openItems(task, job));

/**
 * The name of a task: its rename form while it is being renamed, else the button that filters the gallery by it.
 * @param {object} task The task.
 * @param {object} env What `taskCard` receives.
 * @param {string} cid The id of the card.
 * @param {boolean} filtered Whether the gallery is filtered by this task.
 * @param {object|null} src The video source of the task, or null for images.
 * @returns {HTMLElement} The form or the heading.
 */
function taskTitle(task, env, cid, filtered, src) {
  const { projectId, view } = env;
  let title;
  if (view.renaming === task.id) {
    const input = el('input', { type: 'text', id: `${cid}-name`, value: view.renameDraft == null ? task.name : view.renameDraft, 'aria-label': t('tasks.rename_label', { name: task.name }), autocomplete: 'off', maxlength: '100' });
    input.addEventListener('input', () => { view.renameDraft = input.value; });
    const cancel = () => { view.renaming = null; view.renameDraft = null; view.focusAfter = `#${cid}-rename`; env.redraw(); };
    const form = el('form', { class: 'task-rename', novalidate: true,
      onsubmit: async (e) => {
        e.preventDefault();
        const name = input.value.trim();
        if (!name) { toastError(new Error(t('error.task_name_empty'))); input.focus(); return; }
        if (name === task.name) { cancel(); return; }
        try {
          await api('PATCH', `/projects/${projectId}/tasks/${task.id}`, { json: { name } });
          toast(t('tasks.renamed'), 'success', 3000);
          view.renaming = null;
          view.renameDraft = null;
          view.focusAfter = `#${cid}-rename`;
          await env.reload();
        } catch (err) { toastError(err); if (!(await env.changed(err))) input.focus(); }
      } },
    input,
    el('button', { type: 'submit', class: 'btn small primary' }, t('common.save')),
    el('button', { type: 'button', class: 'btn small', onclick: cancel }, t('common.cancel')));
    input.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); cancel(); } });
    title = form;
    view.focusAfter = `#${cid}-name`;
  } else {
    title = el('h4', { class: 'task-name' },
      el('button', { type: 'button', class: 'task-title', title: t('tasks.see_images_task', { name: task.name }), 'aria-pressed': filtered ? 'true' : 'false', onclick: () => env.select(task.id, null) },
        src ? el('span', { class: 'task-video-icon', title: t('video.mode_video') }, icon('video', 16)) : null, task.name));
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
    tn('tasks.meta_jobs', task.jobs.length),
  ].filter(Boolean).join(' · ');
}


/**
 * The list of the jobs of a task, with the progress of each and its state in the linked CVAT project.
 * @param {object} task The task (with `jobs`).
 * @param {object} env What `taskCard` receives.
 * @param {string} cid The id of the card.
 * @param {boolean} filtered Whether the gallery is filtered by this task.
 * @param {boolean} open Whether the list is unfolded.
 * @returns {HTMLElement|null} The list, or null for a task with one job.
 */
function jobsList(task, env, cid, filtered, open) {
  return task.jobs.length > 1
    ? el('ul', { class: 'plain task-jobs', id: `${cid}-jobs`, hidden: !open },
      ...task.jobs.map((j) => {
        const on = filtered && env.filter().job === j.n;
        /* state of the job in the linked CVAT project (new, in progress, completed, rejected) */
        const rj = task.remote && (task.remote.jobs || []).find((x) => x.n === j.n);
        const state = rj && rj.state ? String(rj.state).replace(/\s+/g, '_') : '';
        const badge = state
          ? el('span', { class: `job-state state-${state}` }, tr(`tasks.job_state.${state}`, rj.state))
          : null;
        /* who works on it and at which stage, as text under the row */
        const who = [rj && rj.stage ? tr(`tasks.job_stage.${rj.stage}`, rj.stage) : null,
          rj && rj.assignee ? t('tasks.job_assignee', { name: rj.assignee }) : null].filter(Boolean).join(' · ');
        return el('li', { class: 'job-li' },
          el('button', { type: 'button', class: `job-row${on ? ' is-filtered' : ''}${badge ? ' has-state' : ''}`, 'aria-pressed': on ? 'true' : 'false',
            'aria-label': t('tasks.see_images_job', { n: j.n, name: task.name }), onclick: () => env.select(task.id, j.n) },
          el('span', { class: 'job-name' }, t('tasks.job_name', { n: j.n })),
          el('span', { class: 'job-range muted' }, `${num(j.first)}–${num(j.last)}`),
          thinBar(j.annotated, j.active, t('tasks.progress', { done: num(j.annotated), total: num(j.active) })),
          el('span', { class: 'job-count' }, `${num(j.annotated)}/${num(j.active)}`),
          badge,
          j.images > j.active ? el('span', { class: 'job-excluded muted' }, tn('tasks.job_excluded', j.images - j.active)) : null,
          who ? el('span', { class: 'job-who muted small' }, who) : null),
          openMenu(task, env, j.n));
      }))
    : null;
}

/**
 * The card of one task in the Tasks tab: its name (or the rename form), the facts, the progress, the actions and the
 * list of its jobs.
 * @param {object} task The task, as the server lists it.
 * @param {object} env What the step gives the card.
 * @param {number} env.projectId The project.
 * @param {{renaming: string|null, renameDraft: string|null, focusAfter: string|null}} env.view The state the cards
 *   share: the task being renamed, the text typed so far and the selector to focus once the cards are drawn.
 * @param {Set<string>} env.expanded The tasks whose jobs are unfolded.
 * @param {() => {task: *, job: *}} env.filter The filter of the gallery now.
 * @param {(task: object, job: number|null) => void} env.openItems Opens a task or a job in a tool.
 * @param {(task: string, job: number|null) => void} env.select Filters the gallery by a task or a job.
 * @param {() => void} env.redraw Draws the cards again.
 * @param {() => Promise<void>} env.reload Reads the tasks again.
 * @param {(task: object) => void} env.remove Deletes the task (after asking).
 * @param {(err: Error) => Promise<boolean>} env.changed Shows the real state after a 404 or 409; resolves true when it did.
 * @returns {HTMLElement} The list item.
 */
export function taskCard(task, env) {
  const { view } = env;
  const cid = `task-${task.id}`;
  const src = task.source && task.source.video ? task.source : null;
  const filtered = env.filter().task === task.id;
  const manyJobs = task.jobs.length > 1;
  const open = manyJobs && env.expanded.has(task.id);
  const progressText = t('tasks.progress', { done: num(task.annotated), total: num(task.active) });
  return el('li', { class: `task-item card${filtered ? ' is-filtered' : ''}`, id: cid, 'aria-label': task.name },
    el('div', { class: 'task-head' },
      taskTitle(task, env, cid, filtered, src),
      view.renaming === task.id ? null : el('div', { class: 'task-actions' },
        openMenu(task, env, null),
        iconButton('edit', `${t('tasks.rename')}: ${task.name}`, '', () => { view.renaming = task.id; view.renameDraft = null; env.redraw(); }, `${cid}-rename`),
        iconButton('trash', `${t('tasks.delete')}: ${task.name}`, 'danger', () => env.remove(task)),
        manyJobs
          ? el('button', { type: 'button', class: 'icon-btn small task-toggle', 'aria-expanded': open ? 'true' : 'false', 'aria-controls': `${cid}-jobs`,
            'aria-label': `${open ? t('tasks.hide_jobs') : t('tasks.show_jobs')}: ${task.name}`, title: open ? t('tasks.hide_jobs') : t('tasks.show_jobs'),
            onclick: () => {
              if (env.expanded.has(task.id)) env.expanded.delete(task.id); else env.expanded.add(task.id);
              view.focusAfter = `#${cid} .task-toggle`;
              env.redraw();
            } }, icon('chevron', 16))
          : null)),
    el('p', { class: 'task-meta muted' }, taskMeta(task)),
    /* the last edit session of the task: tool, when, and how it ended (#526) */
    task.last_session ? el('p', { class: 'task-last-session muted small' }, t('tasks.last_session', {
      tool: toolName(task.last_session.tool), when: fmtDateTime(task.last_session.at),
      status: tr(`annotate.status.${task.last_session.status}`, task.last_session.status).toLowerCase() })) : null,
    /* an upload cut off midway: the app closed the task, some images may be missing (#434) */
    task.incomplete ? el('p', { class: 'task-incomplete', title: t('tasks.incomplete_help') }, icon('error', 14), t('tasks.incomplete')) : null,
    el('div', { class: 'task-progress' },
      thinBar(task.annotated, task.active, progressText),
      el('span', { class: 'task-progress-text' }, progressText)),
    jobsList(task, env, cid, filtered, open));
}
