// @ts-check
/* The sync block of the Annotations step: the card of a comparison (plan) with CVAT: what each direction does, the
 * conflicts to resolve, what exists on one side only, and the button that applies it. */
import { taskName } from './task_names.js';
import { TOOLS, isHttp, toolName } from './tools.js';
import { api } from '../shell/api.js';
import { el, fill, icon } from '../shell/dom.js';
import { fullName } from '../shell/explained.js';
import { num, t, tn, tr } from '../shell/i18n.js';
import { toastError } from '../shell/toast.js';

/**
 * What the card of a comparison reads of the sync block.
 *
 * @typedef {object} PlanHost
 * @property {{ctx: {syncDismissed: Set<string>, syncTool: Record<string, string>, taskNames?: Map<number, string>}, projectId: number, diffView: (projectId: number, diff: object) => HTMLElement,
 *   jobStarted: (job: object) => Promise<void>, openLightbox: (projectId: number, items: {id: string, name: string}[], index: number) => void,
 *   planIsEmpty: (plan: object) => boolean, startSync: (tool: string, body?: object) => Promise<void>, syncJobTool: (job: object) => string|undefined}} sync The synchronization.
 * @property {Map<string, {res: Record<string, string>, def: string|null, error: string|null, del: boolean, ren: boolean}>} states The choices made on each plan.
 * @property {() => void} redraw Draws the block again.
 */

/**
 * What one card of a comparison keeps.
 *
 * @typedef {object} PlanView
 * @property {PlanHost} block The sync block.
 * @property {object} job The job that made the comparison.
 * @property {any} plan The comparison: `result` of the job.
 * @property {string} tool The tool compared with.
 * @property {string} name The tool's name.
 * @property {any} remote The remote project.
 * @property {any[]} conflicts The images changed on both sides.
 * @property {any} only What exists only in the tool.
 * @property {string} pid The id of the comparison.
 * @property {{res: Record<string, string>, def: string|null, error: string|null, del: boolean, ren: boolean}} st The choices made.
 * @property {any[]} tCreate Tasks to create in the tool.
 * @property {any[]} tSkip Tasks of the scope that are not sent: an upload still open, or no images left (`reason`).
 * @property {any[]} tNew Tasks to bring here.
 * @property {any[]} tDelete Tasks to delete in the tool.
 * @property {any[]} tHalf Tasks a stopped send left incomplete in the tool: the apply deletes them (#4609).
 * @property {any[]} tGone Tasks deleted in the tool, whose images are removed here (#695).
 * @property {any[]} renames Tasks renamed on one side.
 * @property {any[]} tRenamePush Renames that go to the tool.
 * @property {any[]} tRenamePull Renames that come here.
 * @property {any[]} cRename Classes renamed in the tool.
 * @property {string[]} cNew Classes created in the tool before anything is sent there (#3937).
 * @property {any|null} pRename The project's own rename.
 * @property {number} classOnly Images that change only because a class was renamed.
 * @property {any[]} renameConflicts Renames that clash.
 * @property {[string, number][]} notConverted Shapes the tool has that the project cannot hold (#519).
 * @property {number} ncTotal How many of them.
 * @property {boolean} nothing Whether there is nothing to apply.
 * @property {boolean} noRemote Whether the comparison only brings from a tool that has no project yet.
 * @property {{id: string, local: HTMLInputElement, remote: HTMLInputElement}[]} radios The choices of the conflicts.
 * @property {{id: string, name: string}[]} items The images in conflict, for the lightbox.
 * @property {any} here What exists only in this project.
 * @property {any[]} hereTasks The tasks that exist only here.
 * @property {number} hereImages The images that exist only here.
 * @property {string} direction The direction of the comparison.
 * @property {HTMLElement} [deleteBox] The choice to delete tasks in the tool.
 * @property {HTMLElement|null} [renameBox] The choice to carry out the rename of the project.
 * @property {HTMLElement} [dirs] What each direction does.
 * @property {HTMLButtonElement} [apply] The button that applies the comparison.
 * @property {HTMLElement} [hint] How many conflicts are left to choose.
 * @property {HTMLElement} [errorBox] The error of the comparison.
 * @property {HTMLElement[]} [rows] The rows of the conflicts.
 * @property {HTMLElement|null} [conflictBox] The conflicts.
 * @property {string[]} [onlyNames] Examples of what exists only in the tool.
 * @property {HTMLElement|null} [onlyBox] What exists only in the tool.
 * @property {HTMLElement|null} [hereBox] What exists only here.
 * @property {HTMLElement} [card] The card.
 */

/**
 * The card of a comparison: what each direction does, the conflicts to resolve and the button that applies it.
 *
 * @param {PlanHost} block The sync block.
 * @param {object} job The job that made the comparison.
 * @returns {HTMLElement} The card.
 */
export function planCard(block, job) {
  const view = planFacts(block, job);
  buildDirections(view);
  buildConflicts(view);
  buildOnlyBoxes(view);
  bindApply(view);
  buildCard(view);
  return view.card;
}

/**
 * Reads what the card shows out of the comparison.
 *
 * @param {PlanHost} block The sync block.
 * @param {any} job The job that made the comparison.
 * @returns {PlanView} The facts of the comparison; the nodes are built by the next steps.
 */
function planFacts(block, job) {
  const plan = job.result;
  const tool = plan.tool || block.sync.syncJobTool(job);
  const pid = plan.plan_id;
  if (!block.states.has(pid)) block.states.set(pid, { res: {}, def: null, error: null, del: false, ren: true });
  /* names (#587): the tasks renamed on one side go to the other; classes renamed in the tool come here; the
     project's own name follows the same rule when the plan carries it */
  const renames = plan.tasks_rename || [];
  const cRename = plan.renamed_classes || [];
  const notConverted = Object.entries(plan.not_converted || {}).filter(([, n]) => Number(n) > 0);   // shapes the tool has that the project cannot hold (ellipses, rotated boxes read as their box...): they stay there (#519)
  const conflicts = plan.conflicts || [];
  const here = plan.only_here || {};   // "the tool wins": what exists only in this project is left alone
  return {
    block, job, plan, tool, name: toolName(tool), remote: plan.remote || {}, conflicts, only: plan.remote_only || {}, pid, st: block.states.get(pid),
    tCreate: plan.tasks_create || [], tSkip: plan.skipped_tasks || [], tNew: plan.tasks_new || [], tDelete: plan.tasks_delete || [],
    tHalf: plan.tasks_half_made || [],
    tGone: plan.tasks_removed_remote || [], /* tasks deleted in the tool: their images are removed here (#695) */
    renames, tRenamePush: renames.filter((x) => x.direction === 'push'), tRenamePull: renames.filter((x) => x.direction === 'pull'),
    cRename, cNew: plan.classes_new || [], pRename: plan.project_rename || null,
    /* images that change only because a class was renamed are not in the detailed comparison below */
    classOnly: cRename.length ? Number(plan.pull || 0) - Number((plan.diff_pull || {}).images_changed || 0) : 0,
    renameConflicts: [...(plan.project_rename_conflict ? [plan.project_rename_conflict] : []), ...(plan.tasks_rename_conflicts || [])],
    notConverted, ncTotal: notConverted.reduce((s, [, n]) => s + Number(n), 0), nothing: block.sync.planIsEmpty(plan), radios: [],
    items: conflicts.map((c) => ({ id: c.image_id, name: c.name })), here, hereTasks: here.tasks || [], hereImages: Number(here.images) || 0,
    direction: plan.direction || 'both',
    /* "only bring" while the project is not in the tool yet: there is nothing to bring (#1702) */
    noRemote: !!plan.create && plan.direction === 'pull',
  };
}

/**
 * Builds the two directions of the card, the choice to delete tasks in the tool, and the apply button, hint and error.
 *
 * @param {PlanView} view The card's state.
 */
function buildDirections(view) {
  view.deleteBox = el('label', { class: 'dir-check' },
    el('input', { type: 'checkbox', id: 'sync-delete-tasks', onchange: (e) => { view.st.del = e.target.checked; } }),
    el('span', null, t('sync.delete_in_tool', { tool: view.name })),
    el('small', { class: 'muted' }, t('sync.delete_in_tool_help', { tool: view.name })));
  view.deleteBox.querySelector('input').checked = !!view.st.del;
  /* the project's new name is its own choice: refusing it keeps the rest of the comparison (#3941) */
  const toTool = !!view.pRename && view.pRename.direction === 'push';
  view.renameBox = view.pRename ? el('label', { class: 'dir-check' },
    el('input', { type: 'checkbox', id: 'sync-rename-project', onchange: (e) => { view.st.ren = e.target.checked; } }),
    el('span', null, toTool ? t('sync.rename_project_in_tool', { tool: view.name }) : t('sync.rename_project_here')),
    el('small', { class: 'muted' }, t('sync.rename_project_help'))) : null;
  if (view.renameBox) view.renameBox.querySelector('input').checked = view.st.ren !== false;
  view.dirs = el('div', { class: 'sync-dirs' },
    dir(t('sync.push', { tool: view.name }), [
      line(t('sync.row_tasks_create'), view.tCreate.length, sub(view.tCreate, taskText)),
      line(t('sync.row_tasks_skipped'), view.tSkip.length, sub(view.tSkip, skippedText)),
      line(t('sync.row_classes_new', { tool: view.name }), view.cNew.length, sub(view.cNew, String)),
      line(t('sync.row_tasks_delete'), view.tDelete.length, el('div', null, sub(view.tDelete, (x) => x.name || `#${x.task}`), view.deleteBox)),
      line(t('sync.row_tasks_half_made', { tool: view.name }), view.tHalf.length, el('div', null,
        sub(view.tHalf, (x) => x.name || `#${x.remote_task}`), el('p', { class: 'muted dir-sub' }, t('sync.row_tasks_half_made_help')))),
      toTool ? line(t('sync.row_project_rename'), 1, el('div', null, sub([view.pRename], renameText), view.renameBox)) : null,
      line(t('sync.row_tasks_rename'), view.tRenamePush.length, sub(view.tRenamePush, renameText)),
      /* images and labels each in their own line, with their unit (#1703); `add` is the part of `images_new` that goes to tasks already there */
      line(t('sync.row_images_new'), view.plan.images_new, Number(view.plan.add) > 0 ? el('p', { class: 'muted dir-sub' }, tn('sync.row_images_new_added', Number(view.plan.add), { tool: view.name })) : null),
      line(t('sync.row_new_annot'), view.plan.labels_new),
      line(t('sync.row_annot'), view.plan.push),
      line(t('sync.row_remove'), view.plan.remove_remote),
      line(t('sync.row_restore'), view.plan.restore_remote)]),
    dir(t('sync.pull', { tool: view.name }), [
      line(t('sync.row_tasks_new'), view.tNew.length, sub(view.tNew, taskText)),
      view.pRename && !toTool ? line(t('sync.row_project_rename'), 1, el('div', null, sub([view.pRename], renameText), view.renameBox)) : null,
      line(t('sync.row_tasks_rename'), view.tRenamePull.length, sub(view.tRenamePull, renameText)),
      line(t('sync.row_classes_rename'), view.cRename.length, sub(view.cRename, renameText)),
      line(t('sync.row_not_converted', { tool: view.name }), view.ncTotal, sub(view.notConverted, ncText)),
      line(t('sync.row_annot'), view.plan.pull, view.classOnly > 0 ? el('p', { class: 'muted dir-sub' }, tn('sync.pull_class_only', view.classOnly)) : null),
      line(t('sync.row_remove'), view.plan.remove_local,
        sub(view.tGone, (x) => t('sync.removed_task_item', { name: x.name, n: tn('sync.n_images', Number(x.images) || 0) }))),
      line(t('sync.row_restore'), view.plan.restore_local)]));
  view.apply = el('button', { type: 'button', class: 'btn primary big', id: 'sync-apply' }, t('sync.apply'));
  view.hint = el('p', { class: 'muted sync-hint', 'aria-live': 'polite' });
  view.errorBox = el('div', { class: 'sync-error', role: 'alert' });
}

/**
 * Builds the conflicts: one row per image with the choice of the side to keep.
 *
 * @param {PlanView} view The card's state.
 * @returns {void}
 */
function buildConflicts(view) {
  view.rows = view.conflicts.map((c, i) => {
    const gid = `sync-c-${i}`;
    const seg = (val, label) => {
      const input = el('input', { type: 'radio', name: gid, id: `${gid}-${val}`, value: val, class: 'sr-only' });
      input.addEventListener('change', () => { view.st.res[c.image_id] = val; update(view); });
      return { input, label: el('label', { for: `${gid}-${val}`, class: 'seg-opt' }, input, label) };
    };
    const l = seg('local', t('sync.keep_local'));
    const r = seg('remote', t('sync.keep_remote', { tool: view.name }));
    view.radios.push({ id: c.image_id, local: l.input, remote: r.input });
    return el('li', { class: 'conflict tip-row' },
      el('button', { type: 'button', class: 'conflict-thumb', 'aria-label': c.name, onclick: () => view.block.sync.openLightbox(view.block.sync.projectId, view.items, i) },
        el('img', { src: `/api/projects/${view.block.sync.projectId}/images/${encodeURIComponent(c.image_id)}/thumb`, alt: '', loading: 'lazy' })),
      el('div', { class: 'conflict-main' },
        fullName(el('strong', { class: 'conflict-name' }, c.name), c.name, null),
        el('p', { class: 'conflict-kind' }, t(`sync.kind_${c.kind in { removed_local: 1, removed_remote: 1 } ? c.kind : 'labels'}`, { tool: view.name })),
        /* the same classes and counts on both sides: what differs is where the objects are (#684) */
        !(c.kind in { removed_local: 1, removed_remote: 1 }) && perClassText(c.local) === perClassText(c.remote)
          ? el('p', { class: 'muted conflict-why' }, t('sync.kind_geometry')) : null,
        el('div', { class: 'conflict-sides' },
          el('p', null, el('span', { class: 'side-tag' }, t('sync.side_local')), perClassText(c.local)),
          el('p', null, el('span', { class: 'side-tag' }, view.name), perClassText(c.remote)))),
      el('div', { class: 'seg', role: 'radiogroup', 'aria-label': c.name }, l.label, r.label));
  });
  view.conflictBox = view.conflicts.length
    ? el('div', { class: 'sync-conflicts' },
        el('div', { class: 'conflicts-head' },
          el('h4', null, `${t('sync.conflicts')} (${num(view.conflicts.length)})`),
          el('div', { class: 'conflicts-all' },
            el('button', { type: 'button', class: 'btn small', onclick: () => setAll(view, 'local') }, t('sync.all_local')),
            el('button', { type: 'button', class: 'btn small', onclick: () => setAll(view, 'remote') }, t('sync.all_remote', { tool: view.name })))),
        el('p', { class: 'muted' }, t('sync.conflicts_help')),
        el('ul', { class: 'plain conflict-list' }, ...view.rows))
    : null;
}

/**
 * Builds the notes of what exists on one side only: in the tool, and here.
 *
 * @param {PlanView} view The card's state.
 */
function buildOnlyBoxes(view) {
  view.onlyNames = (view.only.examples || []).map((x) => (typeof x === 'string' ? x : (x && x.name) || ''));
  view.onlyBox = view.only.count
    ? el('details', { class: 'sync-diff' },
        el('summary', null, `${t('sync.only', { tool: view.name })}: ${num(view.only.count)}`),
        el('p', { class: 'muted' }, t('sync.only_help', { tool: view.name })),
        view.onlyNames.length ? el('ul', { class: 'plain only-list' }, ...view.onlyNames.map((n) => el('li', null, n))) : null,
        view.only.count > view.onlyNames.length ? el('p', { class: 'muted' }, t('sync.only_more', { n: num(view.only.count - view.onlyNames.length) })) : null)
    : null;
  view.hereBox = view.hereTasks.length || view.hereImages
    ? el('details', { class: 'sync-diff' },
        el('summary', null, t('sync.only_here')),
        el('p', { class: 'muted' }, t('sync.only_here_help', { tool: view.name })),
        el('ul', { class: 'plain only-list' },
          view.hereImages ? el('li', null, tn('sync.n_images', view.hereImages)) : null,
          ...view.hereTasks.map((x) => el('li', null, taskText(x)))))
    : null;
}

/**
 * Makes the apply button apply the comparison with the choices made.
 *
 * @param {PlanView} view The card's state.
 */
function bindApply(view) {
  view.apply.addEventListener('click', async () => {
    view.apply.dataset.busy = '1';
    view.apply.disabled = true;
    view.st.error = null;
    try {
      const job2 = await api('POST', `/projects/${view.block.sync.projectId}/sync/${view.tool}/${encodeURIComponent(view.pid)}/apply`, { json: { resolutions: view.st.res, default: view.st.def, delete_tasks: !!(view.st.del && view.tDelete.length), rename_project: view.st.ren !== false } });
      if (job2 && job2.id) view.block.sync.ctx.syncTool[job2.id] = view.tool;
      await view.block.sync.jobStarted(job2);
      view.block.redraw();
    } catch (err) {
      view.apply.dataset.busy = '0';
      if (err.status === 404) view.st.error = 'stale'; else toastError(err);  // 404: the comparison is gone; 409 only means a job is running
      update(view);
    }
  });
}

/**
 * Lays the card out and shows its state.
 *
 * @param {PlanView} view The card's state.
 */
function buildCard(view) {
  view.card = el('div', { class: 'card sync-plan', id: 'sync-plan', 'data-plan': view.pid },
    el('div', { class: 'session-head' },
      el('span', { class: 'session-tool' }, icon(TOOLS.includes(view.tool) ? view.tool : 'info', 22), el('strong', null, t('sync.preview_title', { tool: view.name }))),
      el('span', { class: 'sbadge sbadge-pulled' }, t('sync.review'))),
    el('p', { class: 'session-meta' },
      isHttp(view.remote.url) ? el('a', { href: view.remote.url, target: '_blank', rel: 'noopener' }, view.remote.name || view.name, ' ', icon('external', 14)) : el('span', null, view.remote.name || view.name),
      view.remote.images != null && !view.plan.create ? el('span', { class: 'sep', 'aria-hidden': 'true' }, '·') : null,
      view.remote.images != null && !view.plan.create ? el('span', null, tn('sync.remote_images', Number(view.remote.images) || 0, { tool: view.name })) : null,
      el('span', { class: 'sep', 'aria-hidden': 'true' }, '·'),
      el('strong', { class: 'sync-scope' }, scopeText(view.block, view.plan.scope)),
      el('span', { class: 'sep', 'aria-hidden': 'true' }, '·'),
      el('span', { class: 'sync-direction' }, t(`sync.dir_${view.direction}`, { tool: view.name }))),
    view.dirs,
    view.noRemote ? el('p', { class: 'report-line' }, icon('info'), t('sync.pull_no_remote', { tool: view.name })) : null,
    view.nothing && !view.noRemote ? el('p', { class: 'report-line ok' }, icon('check'), t('sync.in_sync')) : null,
    view.renameConflicts.length
      ? el('div', { class: 'report-line' }, icon('info'), el('div', null, t('sync.rename_conflicts', { tool: view.name }),
          sub(view.renameConflicts, (x) => t('sync.rename_conflict_item', { here: x.local, there: x.remote, tool: view.name }))))
      : null,
    diffBlock(view.block, t('sync.diff_pull', { tool: view.name }), view.plan.pull, view.plan.diff_pull),
    diffBlock(view.block, t('sync.diff_push', { tool: view.name }), view.plan.push, view.plan.diff_push),
    view.noRemote ? null : view.hereBox,
    view.onlyBox,
    view.conflictBox,
    view.errorBox,
    el('div', { class: 'session-actions' },
      view.nothing ? null : view.apply,
      el('button', { type: 'button', class: 'btn', onclick: () => discard(view) }, view.nothing ? t('common.close') : t('sync.discard')),
      view.hint));
  update(view);
}

/**
 * The detailed comparison of one direction, or null when it has nothing.
 * @param {PlanHost} block The sync block.
 * @param {string} title The heading of the direction.
 * @param {number} n How many images that direction changes.
 * @param {any} diff The comparison of that direction.
 * @returns {HTMLElement|null} The details, or null.
 */
function diffBlock(block, title, n, diff) {
  if (!n || !diff) return null;
  return el('details', { class: 'sync-diff', open: true }, el('summary', null, title), block.sync.diffView(block.sync.projectId, diff));
}
/**
 * The labels of one side of the plan, per class, as one line.
 * @param {any} side One side of the plan (with `per_class`).
 * @returns {string} The line, or the text for no labels.
 */
function perClassText(side) {
  const pc = (side && side.per_class) || {};
  const e = Object.entries(pc).filter(([, n]) => Number(n) > 0);
  return e.length ? e.map(([k, n]) => `${k} ${num(n)}`).join(' · ') : t('sync.no_labels');
}
/**
 * "Whole project", "Task Batch A" or "Task Batch A · Job 2".
 * @param {PlanHost} block The sync block.
 * @param {any} sc The scope of the comparison (`scope`, `task`, `job`).
 * @returns {string} The text.
 */
function scopeText(block, sc) {
  if (!sc || sc.scope === 'project' || sc.task == null) return t('sync.scope_project');
  const base = `${t('sync.scope_task')} ${taskName(block.sync.ctx, sc.task) || sc.task}`;
  return sc.scope === 'job' && sc.job != null ? `${base} · ${t('sync.scope_job')} ${sc.job}` : base;
}
/**
 * One kind of shape the project cannot hold, with how many there are.
 * @param {[string, number]} entry The kind and its count.
 * @returns {string} The text.
 */
function ncText([kind, n]) {
  return t('sync.not_converted_item', { kind: tr(`sync.shape.${kind}`, kind), n: num(n) });
}
/**
 * The short list of the items of a line of the card (the first eight, then how many more).
 * @param {any[]} items The items.
 * @param {Function} text Writes one item.
 * @returns {HTMLElement|null} The list, or null for no items.
 */
function sub(items, text) {
  return (items.length
  ? el('ul', { class: 'plain dir-sub' },
      ...items.slice(0, 8).map((x) => el('li', null, text(x))),
      items.length > 8 ? el('li', { class: 'muted' }, t('sync.only_more', { n: num(items.length - 8) })) : null)
  : null);
}
/**
 * One line of a direction of the card: the label and its count, with an optional detail list.
 * @param {string} label What is counted.
 * @param {number} n How many; with none the line is not drawn.
 * @param {HTMLElement|null} [extra] The detail list below the line.
 * @returns {HTMLElement|null} The line, or null.
 */
function line(label, n, extra) {
  return (n
  ? el('li', { class: 'dir-line' },
      el('div', { class: 'dir-row' }, el('span', null, label), el('strong', null, num(n))),
      extra || null)
  : null);
}
/**
 * One rename, from the old to the new name.
 * @param {any} x The rename (`old`/`from` and `new`/`to`).
 * @returns {string} The text.
 */
function renameText(x) {
  return t('sync.rename_item', { old: x.old || x.from, new: x.new || x.to });
}
/**
 * One task to create or bring, with its image count and job size.
 * @param {any} x The task.
 * @returns {string} The text.
 */
function taskText(x) {
  return [x.name, tn('sync.n_images', Number(x.images) || 0), x.job_size ? t('sync.per_job', { n: num(x.job_size) }) : null].filter(Boolean).join(' · ');
}
/**
 * One task of the scope that is not sent, with why: its upload is still open, or it has no images left.
 * @param {any} x The task (`name`, `images`, `reason`: `open` or `no_images`).
 * @returns {string} The text.
 */
function skippedText(x) {
  return t(`sync.skipped_${x.reason === 'open' ? 'open' : 'no_images'}`, { name: x.name, n: tn('sync.n_images', Number(x.images) || 0) });
}
/**
 * One direction of the card (to the tool or from it) with its lines; null lines are left out.
 * @param {string} title The heading.
 * @param {any[]} lines The lines of the direction.
 * @returns {HTMLElement} The section.
 */
function dir(title, lines) {
  const shown = lines.filter(Boolean);
  return el('section', { class: 'sync-dir' },
    el('h4', null, title),
    shown.length ? el('ul', { class: 'plain dir-list' }, ...shown) : el('p', { class: 'muted' }, t('sync.dir_empty')));
}
/**
 * How many conflicts have no choice yet.
 * @param {PlanView} view The card's state.
 * @returns {number} The count.
 */
function missing(view) {
  return view.conflicts.filter((c) => !view.st.res[c.image_id] && !view.st.def).length;
}
/**
 * Shows the choices on the radios, how many conflicts are left, and the error of a stale comparison; the apply button is on only when none is left.
 * @param {PlanView} view The card's state.
 */
function update(view) {
  const m = missing(view);
  view.apply.disabled = m > 0 || view.apply.dataset.busy === '1';
  view.hint.textContent = m > 0 ? tn('sync.choose_left', m) : '';
  for (const r of view.radios) {
    const v = view.st.res[r.id] || view.st.def;
    r.local.checked = v === 'local';
    r.remote.checked = v === 'remote';
  }
  fill(view.errorBox, ...(view.st.error === 'stale'
    ? [el('p', { class: 'report-line' }, icon('warning'), t('error.plan_not_found')),
       el('button', { type: 'button', class: 'btn', onclick: async () => {
         view.block.sync.ctx.syncDismissed.add(view.pid);
         const sc = view.plan.scope || {};
         const again = sc.scope && sc.scope !== 'project' ? { scope: sc.scope, task: sc.task, job: sc.job } : {};
         if (view.plan.direction) again.direction = view.plan.direction;
         try { await view.block.sync.startSync(view.tool, again); } catch (err) { toastError(err); }
         view.block.redraw();
       } }, t('sync.again'))]
    : []));
}
/**
 * Chooses the same side for every conflict.
 * @param {PlanView} view The card's state.
 * @param {'local'|'remote'} v The side.
 */
function setAll(view, v) { view.st.def = v; for (const c of view.conflicts) view.st.res[c.image_id] = v; update(view); }
/**
 * Deletes the comparison here and on the server (another tab cannot apply it afterwards) and closes its card.
 * @param {PlanView} view The card's state.
 */
async function discard(view) {
  try {
    await api('DELETE', `/projects/${view.block.sync.projectId}/sync/${view.tool}/${encodeURIComponent(view.pid)}`);
  } catch (err) {
    if (err.status !== 404) { toastError(err); return; }  // 404: it is gone already
  }
  view.block.sync.ctx.syncDismissed.add(view.pid);
  view.block.redraw();
}
