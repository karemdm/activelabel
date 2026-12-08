// @ts-check
/* The sync block of the Annotations step: the plan of a comparison with CVAT, its review and its result. The block
 * keeps its state in one object (`sb`) that each function receives. */
import { TOOLS, isHttp, toolName } from './tools.js';
import { api } from '../shell/api.js';
import { confirmDialog } from '../shell/dialogs.js';
import { add, el, fill, icon } from '../shell/dom.js';
import { fmtDateTime, num, t, tn, tr } from '../shell/i18n.js';
import { toast, toastError } from '../shell/toast.js';
import { errorState } from '../shell/widgets.js';

const RESULT_KEYS = ['pulled', 'pushed', 'images_new', 'labels_new', 'removed_remote', 'removed_local', 'restored_remote', 'restored_local',
    'tasks_created', 'tasks_imported', 'tasks_deleted', 'tasks_renamed', 'project_renamed', 'conflicts_left'];

/**
 * The sync block of the Annotations step: the plan of a comparison with CVAT, its review, applying it, and the older
 * links of a tool that is paused. It redraws itself from the jobs of the page.
 * @param {object} fm The state of the synchronisation (`ctx`, `projectId`, `startSync`, and what the page brings).
 * @returns {{node: HTMLElement, draw: function(): void, reveal: function(...*): void}} The block, how to redraw it and how to bring a result into view.
 */
export function syncBlock(fm) {
  const sb = { fm };

  stage1(sb);
  return { node: sb.node, draw: () => draw(sb, true), reveal: () => reveal(sb) };
}

function stage1(sb) {
  /* the review area of the CVAT section: the plan, its result and (paused tools) older links */
  sb.node = el('div', { class: 'sync-section', id: 'annotate-sync', tabindex: '-1' });
  sb.box = el('div', { class: 'sync-box' });
  add(sb.node, sb.box);
  sb.states = new Map(); // plan_id -> {res, def, error}
  sb.lastSig = null;
  sb.fm.ctx.syncDraw = () => {
    if (sb.fm.ctx.panels && sb.fm.ctx.panels.annotations && sb.fm.ctx.panels.annotations.mounted) { draw(sb, false); if (sb.fm.ctx.cvatDraw) sb.fm.ctx.cvatDraw(false); }
  };
}

function planJob(sb) {
  const jobs = [...sb.fm.ctx.jobs].sort((a, b) => String(b.created).localeCompare(String(a.created)));
  const job = jobs.find((j) => j.kind === 'sync_plan' && j.status === 'done' && j.result && j.result.plan_id);
  if (!job || sb.fm.ctx.syncDismissed.has(job.result.plan_id)) return null;
  const later = jobs.some((j) => j.kind === 'sync_apply' && j.status !== 'failed' && String(j.created) >= String(job.created));
  return later ? null : job;
}
function planningTools(sb) {
  return sb.fm.ctx.jobs.filter((j) => j.kind === 'sync_plan' && sb.fm.isActive(j)).map(sb.fm.syncJobTool);
}
function perClassText(side) {
  const pc = (side && side.per_class) || {};
  const e = Object.entries(pc).filter(([, n]) => Number(n) > 0);
  return e.length ? e.map(([k, n]) => `${k} ${num(n)}`).join(' · ') : t('sync.no_labels');
}
function linkCard(sb, link) {
  const tool = link.tool;
  const planning = planningTools(sb).length > 0;
  const open = isHttp(link.url)
    ? el('a', { href: link.url, target: '_blank', rel: 'noopener' }, link.remote_name || toolName(tool), ' ', icon('external', 14))
    : el('span', null, link.remote_name || toolName(tool));
  const run = link.supported === false ? null : el('button', { type: 'button', class: 'btn primary', disabled: planning, title: planning ? t('sync.compare_busy_any') : null, onclick: async (e) => {
    const b = e.currentTarget;
    b.disabled = true;
    try { await sb.fm.startSync(tool); } catch (err) { b.disabled = false; toastError(err); }
  } }, t('sync.run'));
  const removed = link.supported === false;
  const unlink = el('button', { type: 'button', class: 'btn danger-outline', onclick: async () => {
    const ok = await confirmDialog(removed
      ? { title: t('sync.unlink_title_removed'), text: t('sync.unlink_text_removed'), confirmLabel: t('sync.unlink') }
      : { title: t('sync.unlink_title', { tool: toolName(tool) }), text: t('sync.unlink_text', { tool: toolName(tool) }), confirmLabel: t('sync.unlink') });
    if (!ok) return;
    try {
      await api('DELETE', `/projects/${sb.fm.projectId}/links/${tool}`);
      toast(removed ? t('sync.unlinked_removed') : t('sync.unlinked', { tool: toolName(tool) }), 'success', 4000);
      await sb.fm.refreshProject();
      draw(sb, true);
      if (sb.fm.ctx.cvatDraw) sb.fm.ctx.cvatDraw(true);  // the CVAT card stops showing the link (#684)
    } catch (err) { toastError(err); }
  } }, t('sync.unlink'));
  return el('li', { class: 'link-card card', 'data-tool': tool },
    el('div', { class: 'session-head' },
      el('span', { class: 'session-tool' }, icon(TOOLS.includes(tool) ? tool : 'info', 22), el('strong', null, toolName(tool)))),
    el('dl', { class: 'facts link-facts' },
      el('div', null, el('dt', null, removed ? t('sync.remote_project_removed') : t('sync.remote_project', { tool: toolName(tool) })), el('dd', null, open)),
      el('div', null, el('dt', null, t('sync.images_linked')), el('dd', null, num(link.images || 0))),
      el('div', null, el('dt', null, t('sync.last')), el('dd', null, link.last_sync ? fmtDateTime(link.last_sync) : t('sync.never')))),
    removed ? el('p', { class: 'muted' }, t('sync.link_unsupported')) : null,
    el('div', { class: 'session-actions' }, run, unlink));
}
/* "Whole project", "Task Batch A" or "Task Batch A · Job 2" */
function scopeText(sb, sc) {
  if (!sc || sc.scope === 'project' || sc.task == null) return t('sync.scope_project');
  const found = (sb.fm.ctx.tasksList || []).find((x) => x.id === sc.task);
  const base = `${t('sync.scope_task')} ${found ? found.name : sc.task}`;
  return sc.scope === 'job' && sc.job != null ? `${base} · ${t('sync.scope_job')} ${sc.job}` : base;
}
function resultJob(sb) {
  const last = [...sb.fm.ctx.jobs].sort((a, b) => String(b.created).localeCompare(String(a.created))).find((j) => j.kind === 'sync_apply');
  if (!last || last.status !== 'done' || sb.fm.ctx.syncDismissed.has(last.id)) return null;
  /* a comparison that failed afterwards (the project is gone, CVAT is down...) makes this result old news */
  return sb.fm.ctx.jobs.some((j) => j.kind === 'sync_plan' && j.status === 'failed' && String(j.created) >= String(last.created)) ? null : last;
}
function resultCard(sb, job) {
  const r = job.result || {};
  const name = toolName(sb.fm.syncJobTool(job) || 'cvat');
  const rows = RESULT_KEYS.filter((k) => Number(r[k]) > 0).map((k) => el('li', { class: 'dir-row' },
    el('span', null, t(`sync.res_${k}`, { tool: name })), el('strong', null, num(r[k]))));
  const renamed = r.renamed_classes || [];
  if (renamed.length) {
    rows.push(el('li', { class: 'dir-line' },
      el('div', { class: 'dir-row' }, el('span', null, t('sync.res_renamed_classes')), el('strong', null, num(renamed.length))),
      el('ul', { class: 'plain dir-sub' }, ...renamed.map((x) => el('li', null, t('sync.rename_item', { old: x.from, new: x.to }))))));
  }
  return el('div', { class: 'card sync-result', id: 'sync-result' },
    el('div', { class: 'session-head' },
      el('span', { class: 'session-tool' }, icon('check', 22), el('strong', null, t('sync.result_title')))),
    rows.length ? el('ul', { class: 'plain dir-list res-list' }, ...rows) : el('p', { class: 'muted' }, t('sync.in_sync')),
    el('div', { class: 'session-actions' },
      el('button', { type: 'button', class: 'btn', onclick: () => { sb.fm.ctx.syncDismissed.add(job.id); draw(sb, true); } }, t('common.close'))));
}
function diffBlock(sb, title, n, diff) {
  if (!n || !diff) return null;
  return el('details', { class: 'sync-diff', open: true }, el('summary', null, title), sb.fm.diffView(sb.fm.projectId, diff));
}
function planCard(sb, job) {
  const fm = { sb, job };
  fm.taskTextFn = (x) => taskText(x);
  fm.renameTextFn = (x) => renameText(x);
  fm.ncTextFn = ncText;
  fm.discardFn = () => discard(fm);

  planCardStage1(fm);
  planCardStage2(fm);
  planCardStage3(fm);
  return fm.card;
}

function planCardStage1(fm) {
  fm.plan = fm.job.result;
  fm.tool = fm.plan.tool || fm.sb.fm.syncJobTool(fm.job);
  fm.name = toolName(fm.tool);
  fm.remote = fm.plan.remote || {};
  fm.conflicts = fm.plan.conflicts || [];
  fm.only = fm.plan.remote_only || {};
  fm.pid = fm.plan.plan_id;
  if (!fm.sb.states.has(fm.pid)) fm.sb.states.set(fm.pid, { res: {}, def: null, error: null, del: false });
  fm.st = fm.sb.states.get(fm.pid);
  fm.tCreate = fm.plan.tasks_create || [];
  fm.tNew = fm.plan.tasks_new || [];
  fm.tDelete = fm.plan.tasks_delete || [];
  fm.tGone = fm.plan.tasks_removed_remote || []; /* tasks deleted in the tool: their images are removed here (#695) */
  /* names (#587): the tasks renamed on one side go to the other; classes renamed in the tool come here; the
     project's own name follows the same rule when the plan carries it */
  fm.renames = fm.plan.tasks_rename || [];
  fm.tRenamePush = fm.renames.filter((x) => x.direction === 'push');
  fm.tRenamePull = fm.renames.filter((x) => x.direction === 'pull');
  fm.cRename = fm.plan.renamed_classes || [];
  fm.pRename = fm.plan.project_rename || null;
  /* images that change only because a class was renamed are not in the detailed comparison below */
  fm.classOnly = fm.cRename.length ? Number(fm.plan.pull || 0) - Number((fm.plan.diff_pull || {}).images_changed || 0) : 0;
  fm.renameConflicts = [...(fm.plan.project_rename_conflict ? [fm.plan.project_rename_conflict] : []), ...(fm.plan.tasks_rename_conflicts || [])];
  /* shapes the tool has that the project cannot hold (ellipses, rotated boxes read as their box...): they stay there (#519) */
  fm.notConverted = Object.entries(fm.plan.not_converted || {}).filter(([, n]) => Number(n) > 0);
  fm.ncTotal = fm.notConverted.reduce((s, [, n]) => s + Number(n), 0);
  fm.nothing = fm.sb.fm.planIsEmpty(fm.plan);
  fm.radios = [];
  fm.deleteBox = el('label', { class: 'dir-check' },
    el('input', { type: 'checkbox', id: 'sync-delete-tasks', onchange: (e) => { fm.st.del = e.target.checked; } }),
    el('span', null, t('sync.delete_in_tool', { tool: fm.name })),
    el('small', { class: 'muted' }, t('sync.delete_in_tool_help', { tool: fm.name })));
  fm.deleteBox.querySelector('input').checked = !!fm.st.del;
  fm.dirs = el('div', { class: 'sync-dirs' },
    dir(t('sync.push', { tool: fm.name }), [
      line(t('sync.row_tasks_create'), fm.tCreate.length, sub(fm.tCreate, fm.taskTextFn)),
      line(t('sync.row_tasks_delete'), fm.tDelete.length, el('div', null, sub(fm.tDelete, (x) => x.name || `#${x.task}`), fm.deleteBox)),
      fm.pRename && fm.pRename.direction === 'push' ? line(t('sync.row_project_rename'), 1, sub([fm.pRename], fm.renameTextFn)) : null,
      line(t('sync.row_tasks_rename'), fm.tRenamePush.length, sub(fm.tRenamePush, fm.renameTextFn)),
      line(t('sync.row_add'), fm.plan.add),
      line(t('sync.row_new_annot'), fm.plan.labels_new, el('p', { class: 'muted dir-sub' }, tn('sync.n_images', Number(fm.plan.images_new) || 0))),
      line(t('sync.row_annot'), fm.plan.push),
      line(t('sync.row_remove'), fm.plan.remove_remote),
      line(t('sync.row_restore'), fm.plan.restore_remote)]),
    dir(t('sync.pull', { tool: fm.name }), [
      line(t('sync.row_tasks_new'), fm.tNew.length, sub(fm.tNew, fm.taskTextFn)),
      fm.pRename && fm.pRename.direction === 'pull' ? line(t('sync.row_project_rename'), 1, sub([fm.pRename], fm.renameTextFn)) : null,
      line(t('sync.row_tasks_rename'), fm.tRenamePull.length, sub(fm.tRenamePull, fm.renameTextFn)),
      line(t('sync.row_classes_rename'), fm.cRename.length, sub(fm.cRename, fm.renameTextFn)),
      line(t('sync.row_not_converted', { tool: fm.name }), fm.ncTotal, sub(fm.notConverted, fm.ncTextFn)),
      line(t('sync.row_annot'), fm.plan.pull, fm.classOnly > 0 ? el('p', { class: 'muted dir-sub' }, tn('sync.pull_class_only', fm.classOnly)) : null),
      line(t('sync.row_remove'), fm.plan.remove_local,
        sub(fm.tGone, (x) => t('sync.removed_task_item', { name: x.name, n: tn('sync.n_images', Number(x.images) || 0) }))),
      line(t('sync.row_restore'), fm.plan.restore_local)]));
  fm.apply = el('button', { type: 'button', class: 'btn primary big', id: 'sync-apply' }, t('sync.apply'));
  fm.hint = el('p', { class: 'muted sync-hint', 'aria-live': 'polite' });
  fm.errorBox = el('div', { class: 'sync-error', role: 'alert' });
  fm.items = fm.conflicts.map((c) => ({ id: c.image_id, name: c.name }));
}

function planCardStage2(fm) {
  fm.rows = fm.conflicts.map((c, i) => {
    const gid = `sync-c-${i}`;
    const seg = (val, label) => {
      const input = el('input', { type: 'radio', name: gid, id: `${gid}-${val}`, value: val, class: 'sr-only' });
      input.addEventListener('change', () => { fm.st.res[c.image_id] = val; update(fm); });
      return { input, label: el('label', { for: `${gid}-${val}`, class: 'seg-opt' }, input, label) };
    };
    const l = seg('local', t('sync.keep_local'));
    const r = seg('remote', t('sync.keep_remote', { tool: fm.name }));
    fm.radios.push({ id: c.image_id, local: l.input, remote: r.input });
    return el('li', { class: 'conflict' },
      el('button', { type: 'button', class: 'conflict-thumb', 'aria-label': c.name, onclick: () => fm.sb.fm.openLightbox(fm.sb.fm.projectId, fm.items, i) },
        el('img', { src: `/api/projects/${fm.sb.fm.projectId}/images/${encodeURIComponent(c.image_id)}/thumb`, alt: '', loading: 'lazy' })),
      el('div', { class: 'conflict-main' },
        el('strong', { class: 'conflict-name', title: c.name }, c.name),
        el('p', { class: 'conflict-kind' }, t(`sync.kind_${c.kind in { removed_local: 1, removed_remote: 1 } ? c.kind : 'labels'}`, { tool: fm.name })),
        /* the same classes and counts on both sides: what differs is where the objects are (#684) */
        !(c.kind in { removed_local: 1, removed_remote: 1 }) && perClassText(c.local) === perClassText(c.remote)
          ? el('p', { class: 'muted conflict-why' }, t('sync.kind_geometry')) : null,
        el('div', { class: 'conflict-sides' },
          el('p', null, el('span', { class: 'side-tag' }, t('sync.side_local')), perClassText(c.local)),
          el('p', null, el('span', { class: 'side-tag' }, fm.name), perClassText(c.remote)))),
      el('div', { class: 'seg', role: 'radiogroup', 'aria-label': c.name }, l.label, r.label));
  });
  fm.conflictBox = fm.conflicts.length
    ? el('div', { class: 'sync-conflicts' },
        el('div', { class: 'conflicts-head' },
          el('h4', null, `${t('sync.conflicts')} (${num(fm.conflicts.length)})`),
          el('div', { class: 'conflicts-all' },
            el('button', { type: 'button', class: 'btn small', onclick: () => setAll(fm, 'local') }, t('sync.all_local')),
            el('button', { type: 'button', class: 'btn small', onclick: () => setAll(fm, 'remote') }, t('sync.all_remote', { tool: fm.name })))),
        el('p', { class: 'muted' }, t('sync.conflicts_help')),
        el('ul', { class: 'plain conflict-list' }, ...fm.rows))
    : null;
  fm.onlyNames = (fm.only.examples || []).map((x) => (typeof x === 'string' ? x : (x && x.name) || ''));
  fm.onlyBox = fm.only.count
    ? el('details', { class: 'sync-diff' },
        el('summary', null, `${t('sync.only', { tool: fm.name })}: ${num(fm.only.count)}`),
        el('p', { class: 'muted' }, t('sync.only_help', { tool: fm.name })),
        fm.onlyNames.length ? el('ul', { class: 'plain only-list' }, ...fm.onlyNames.map((n) => el('li', null, n))) : null,
        fm.only.count > fm.onlyNames.length ? el('p', { class: 'muted' }, t('sync.only_more', { n: num(fm.only.count - fm.onlyNames.length) })) : null)
    : null;
}

function planCardStage3(fm) {
  /* "the tool wins": what exists only in this project is left alone */
  fm.here = fm.plan.only_here || {};
  fm.hereTasks = fm.here.tasks || [];
  fm.hereImages = Number(fm.here.images) || 0;
  fm.hereBox = fm.hereTasks.length || fm.hereImages
    ? el('details', { class: 'sync-diff' },
        el('summary', null, t('sync.only_here')),
        el('p', { class: 'muted' }, t('sync.only_here_help', { tool: fm.name })),
        el('ul', { class: 'plain only-list' },
          fm.hereImages ? el('li', null, tn('sync.n_images', fm.hereImages)) : null,
          ...fm.hereTasks.map((x) => el('li', null, taskText(x)))))
    : null;
  fm.direction = fm.plan.direction || 'both';
  fm.apply.addEventListener('click', async () => {
    fm.apply.dataset.busy = '1';
    fm.apply.disabled = true;
    fm.st.error = null;
    try {
      const job2 = await api('POST', `/projects/${fm.sb.fm.projectId}/sync/${fm.tool}/${encodeURIComponent(fm.pid)}/apply`, { json: { resolutions: fm.st.res, default: fm.st.def, delete_tasks: !!(fm.st.del && fm.tDelete.length) } });
      fm.sb.fm.ctx.syncDismissed.add(fm.pid);
      if (job2 && job2.id) fm.sb.fm.ctx.syncTool[job2.id] = fm.tool;
      toast(t('sync.apply_started'), 'info', 3000);
      await fm.sb.fm.jobStarted(job2);
      draw(fm.sb, true);
    } catch (err) {
      fm.apply.dataset.busy = '0';
      if (err.status === 404) fm.st.error = 'stale'; else toastError(err);  // 404: the comparison is gone; 409 only means a job is running
      update(fm);
    }
  });
  fm.card = el('div', { class: 'card sync-plan', id: 'sync-plan', 'data-plan': fm.pid },
    el('div', { class: 'session-head' },
      el('span', { class: 'session-tool' }, icon(TOOLS.includes(fm.tool) ? fm.tool : 'info', 22), el('strong', null, t('sync.preview_title', { tool: fm.name }))),
      el('span', { class: 'sbadge sbadge-pulled' }, t('sync.review'))),
    el('p', { class: 'session-meta' },
      isHttp(fm.remote.url) ? el('a', { href: fm.remote.url, target: '_blank', rel: 'noopener' }, fm.remote.name || fm.name, ' ', icon('external', 14)) : el('span', null, fm.remote.name || fm.name),
      fm.remote.images != null && !fm.plan.create ? el('span', { class: 'sep', 'aria-hidden': 'true' }, '·') : null,
      fm.remote.images != null && !fm.plan.create ? el('span', null, tn('sync.remote_images', Number(fm.remote.images) || 0, { tool: fm.name })) : null,
      el('span', { class: 'sep', 'aria-hidden': 'true' }, '·'),
      el('strong', { class: 'sync-scope' }, scopeText(fm.sb, fm.plan.scope)),
      el('span', { class: 'sep', 'aria-hidden': 'true' }, '·'),
      el('span', { class: 'sync-direction' }, t(`sync.dir_${fm.direction}`, { tool: fm.name }))),
    fm.dirs,
    fm.nothing ? el('p', { class: 'report-line ok' }, icon('check'), t('sync.in_sync')) : null,
    fm.renameConflicts.length
      ? el('div', { class: 'report-line' }, icon('info'), el('div', null, t('sync.rename_conflicts', { tool: fm.name }),
          sub(fm.renameConflicts, (x) => t('sync.rename_conflict_item', { here: x.local, there: x.remote, tool: fm.name }))))
      : null,
    diffBlock(fm.sb, t('sync.diff_pull', { tool: fm.name }), fm.plan.pull, fm.plan.diff_pull),
    diffBlock(fm.sb, t('sync.diff_push', { tool: fm.name }), fm.plan.push, fm.plan.diff_push),
    fm.hereBox,
    fm.onlyBox,
    fm.conflictBox,
    fm.errorBox,
    el('div', { class: 'session-actions' },
      fm.nothing ? null : fm.apply,
      el('button', { type: 'button', class: 'btn', onclick: fm.discardFn }, fm.nothing ? t('common.close') : t('sync.discard')),
      fm.hint));
  update(fm);
}

function ncText([kind, n]) {
  return t('sync.not_converted_item', { kind: tr(`sync.shape.${kind}`, kind), n: num(n) });
}
function sub(items, text) {
  return (items.length
  ? el('ul', { class: 'plain dir-sub' },
      ...items.slice(0, 8).map((x) => el('li', null, text(x))),
      items.length > 8 ? el('li', { class: 'muted' }, t('sync.only_more', { n: num(items.length - 8) })) : null)
  : null);
}
function line(label, n, extra) {
  return (n
  ? el('li', { class: 'dir-line' },
      el('div', { class: 'dir-row' }, el('span', null, label), el('strong', null, num(n))),
      extra || null)
  : null);
}
function renameText(x) {
  return t('sync.rename_item', { old: x.old || x.from, new: x.new || x.to });
}
function taskText(x) {
  return [x.name, tn('sync.n_images', Number(x.images) || 0), x.job_size ? t('sync.per_job', { n: num(x.job_size) }) : null].filter(Boolean).join(' · ');
}
function dir(title, lines) {
  const shown = lines.filter(Boolean);
  return el('section', { class: 'sync-dir' },
    el('h4', null, title),
    shown.length ? el('ul', { class: 'plain dir-list' }, ...shown) : el('p', { class: 'muted' }, t('sync.dir_empty')));
}
function missing(fm) {
  return fm.conflicts.filter((c) => !fm.st.res[c.image_id] && !fm.st.def).length;
}
function update(fm) {
  const m = missing(fm);
  fm.apply.disabled = m > 0 || fm.apply.dataset.busy === '1';
  fm.hint.textContent = m > 0 ? tn('sync.choose_left', m) : '';
  for (const r of fm.radios) {
    const v = fm.st.res[r.id] || fm.st.def;
    r.local.checked = v === 'local';
    r.remote.checked = v === 'remote';
  }
  fill(fm.errorBox, ...(fm.st.error === 'stale'
    ? [el('p', { class: 'report-line' }, icon('warning'), t('sync.stale')),
       el('button', { type: 'button', class: 'btn', onclick: async () => {
         fm.sb.fm.ctx.syncDismissed.add(fm.pid);
         const sc = fm.plan.scope || {};
         const again = sc.scope && sc.scope !== 'project' ? { scope: sc.scope, task: sc.task, job: sc.job } : {};
         if (fm.plan.direction) again.direction = fm.plan.direction;
         try { await fm.sb.fm.startSync(fm.tool, again); } catch (err) { toastError(err); }
         draw(fm.sb, true);
       } }, t('sync.again'))]
    : []));
}
function setAll(fm, v) { fm.st.def = v; for (const c of fm.conflicts) fm.st.res[c.image_id] = v; update(fm); }
/* the comparison is deleted on the server too: another tab cannot apply it afterwards */
async function discard(fm) {
  try {
    await api('DELETE', `/projects/${fm.sb.fm.projectId}/sync/${fm.tool}/${encodeURIComponent(fm.pid)}`);
  } catch (err) {
    if (err.status !== 404) { toastError(err); return; }  // 404: it is gone already
  }
  fm.sb.fm.ctx.syncDismissed.add(fm.pid);
  draw(fm.sb, true);
}
/* a failed comparison or apply: say why in the interface language and what to do next */
function failedCard(sb, job) {
  const tool = sb.fm.syncJobTool(job) || (sb.fm.ctx.links[0] && sb.fm.ctx.links[0].tool) || 'cvat';
  const close = () => { sb.fm.ctx.syncDismissed.add(job.id); draw(sb, true); };
  let actions;
  if (sb.fm.isStale(job)) {
    actions = [el('button', { type: 'button', class: 'btn primary', onclick: async () => {
      sb.fm.ctx.syncDismissed.add(job.id);
      try { await sb.fm.startSync(tool); } catch (err) { toastError(err); }
      draw(sb, true);
    } }, t('sync.again'))];
  } else if (sb.fm.isRemoteGone(job)) {
    actions = [el('button', { type: 'button', class: 'btn danger-outline', onclick: async () => {
      try {
        await api('DELETE', `/projects/${sb.fm.projectId}/links/${tool}`);
        sb.fm.ctx.syncDismissed.add(job.id);
        toast(t('sync.unlinked', { tool: toolName(tool) }), 'success', 4000);
        await sb.fm.refreshProject();
        draw(sb, true);
        if (sb.fm.ctx.cvatDraw) sb.fm.ctx.cvatDraw(true);  // the CVAT card stops showing the link (#684)
      } catch (err) { toastError(err); }
    } }, t('sync.unlink')), el('button', { type: 'button', class: 'btn', onclick: close }, t('common.close'))];
  } else {
    actions = [el('button', { type: 'button', class: 'btn', onclick: close }, t('common.close'))];
  }
  return errorState({ text: sb.fm.jobError(job), card: true }, ...actions);
}
function draw(sb, force) {
  const job = planJob(sb);
  const plan = job ? job.result : null;
  const st = plan && sb.states.get(plan.plan_id);
  const applying = sb.fm.ctx.jobs.some((j) => j.kind === 'sync_apply' && sb.fm.isActive(j));
  const latest = [...sb.fm.ctx.jobs].sort((a, b) => String(b.created).localeCompare(String(a.created))).find((j) => /^sync_/.test(j.kind));
  const failedJob = latest && latest.status === 'failed' && !sb.fm.ctx.syncDismissed.has(latest.id) && !plan ? latest : null;
  const done = !plan && !applying ? resultJob(sb) : null;
  const sig = JSON.stringify([sb.fm.ctx.links, plan && plan.plan_id, planningTools(sb), applying, failedJob && failedJob.id, done && done.id, (sb.fm.ctx.tasksList || []).length]);
  if (!force && sig === sb.lastSig && !(st && st.error)) return;
  sb.lastSig = sig;
  fill(sb.box, ...[
    /* CVAT has its own card above; a link of a tool that is not synchronised any more can only be forgotten here */
    sb.fm.ctx.links.some((l) => l.tool !== 'cvat')
      ? el('ul', { class: 'plain link-list' }, ...sb.fm.ctx.links.filter((l) => l.tool !== 'cvat').map((link) => linkCard(sb, link)))
      : null,
    planningTools(sb).length ? el('p', { class: 'muted', 'aria-live': 'polite' }, t('sync.comparing')) : null,
    applying ? el('p', { class: 'muted', 'aria-live': 'polite' }, t('sync.apply_started')) : null,
    failedJob ? failedCard(sb, failedJob) : null,
    done ? resultCard(sb, done) : null,
    job ? planCard(sb, job) : null].filter(Boolean));
}
function reveal(sb) {
  sb.node.scrollIntoView({ behavior: 'smooth', block: 'start' });
  sb.node.focus({ preventScroll: true });
  const card = sb.node.querySelector('.sync-plan');
  if (card) { card.classList.add('flash'); setTimeout(() => card.classList.remove('flash'), 2500); }
}
