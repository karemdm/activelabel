// @ts-check
/* Annotating in an external tool from the Annotations step: CVAT tasks and FiftyOne edit sessions, their
 * setup, and bringing the annotations back. */
import { editedNotice, editedSession, refreshEdited, sessionEdited } from './edited.js';
import { cvatOpenRow, cvatProjectGone, fiftyoneOpenRow } from './open.js';
import { fiftyoneError, sayFiftyoneMissing } from '../shell/features.js';
import { SESSION_TOOLS, TOOLS, imagesOf, isHttp, openCvatAudit, openToolSetup, serverName, statusLabel, toolName } from './tools.js';
import { api } from '../shell/api.js';
import { confirmDialog, openModal } from '../shell/dialogs.js';
import { el, externalLink, fill, icon } from '../shell/dom.js';
import { fmtDateTime, num, t, tn, tr } from '../shell/i18n.js';
import { dropTab, reserveTab } from '../shell/newtab.js';
import { toast, toastError } from '../shell/toast.js';
import { blockedState } from '../shell/widgets.js';

const DIRECTIONS = ['both', 'pull', 'push'];

/** The id of the edit session whose next step is the FiftyOne tab's one primary button (#336): the first one to bring
 *  back (open), to apply (brought back with changes) or edited again after its apply (`edited` is the count of edited
 *  images, see edited.js). Null when none waits: then "Edit in FiftyOne" is the primary. */
export function leadSession(sessions, edited) {
  const waiting = (s) => SESSION_TOOLS.includes(s.tool) && (s.status === 'open'
    || (s.status === 'pulled' && !!s.diff && (s.diff.images_changed || 0) > 0)
    || (s.status === 'applied' && sessionEdited(edited, s.id)));
  const found = (sessions || []).find(waiting);
  return found ? found.id : null;
}

/** The CVAT and FiftyOne tabs of the Annotations step (tasks to annotate, edit sessions, the sync block).
 *  `page` is the object of the project page; it also brings diffView and issueName from the layers above.
 *  Returns the block (its node and the functions the step calls). */
export function annotateBlock(page) {
  const fm = { page };

  stage1(fm);
  stage2(fm);
  return {
    cvatSection: fm.cvatSection,
    fiftyoneSection: fm.fiftyoneSection,
    reveal: (sessionId) => reveal(fm, sessionId),
    mount: async () => { fm.sync.draw(); await Promise.all([loadTools(fm), loadIssues(fm), loadTasks(fm), loadPre(fm), loadPrefs(fm)]); await loadSessions(fm); },
    refresh: async () => { fm.sync.draw(); await Promise.all([loadIssues(fm), loadTasks(fm), loadPre(fm)]); await loadSessions(fm); },
    show: async () => { await Promise.all([loadIssues(fm), loadTasks(fm), loadPre(fm)]); drawScope(fm); drawSend(fm); },
    /** the CVAT tab with one task chosen (review of its pre-annotations) */
    focusCvatTask: (taskId) => { fm.state.cvat.scope = 'task'; fm.state.cvat.task = taskId; fm.state.cvat.job = null; drawScope(fm); drawSend(fm); },
    /** the FiftyOne tab with a scope chosen */
    focusScope: async (scope) => { await loadPre(fm); fm.state.scope = scope; fm.chooseBox.open = true; drawScope(fm); drawSend(fm); },
  };
}

function stage1(fm) {
  fm.ctx = fm.page.ctx;
  fm.diffView = fm.page.diffView;
  fm.isActive = fm.page.isActive;
  fm.issueName = fm.page.issueName;
  fm.jobStarted = fm.page.jobStarted;
  fm.projectId = fm.page.projectId;
  fm.refreshProject = fm.page.refreshProject;
  fm.startSync = fm.page.startSync;
  fm.syncBlock = fm.page.syncBlock;
  fm.state = { tools: {}, sessions: [], issues: {}, scope: null, issue: '', loaded: false, cvat: { scope: 'project', task: null, job: null, direction: 'both' } };
  fm.cvatScopeBox = el('div', { class: 'scope-wrap' });
  fm.cvatInfoBox = el('div', { class: 'cvat-info' });
  fm.cvatDirBox = el('div', { class: 'cvat-dir' });
  fm.cvatSendBox = el('div', { class: 'send-row' });
  fm.cvatCtaBox = el('div', { class: 'cvat-cta', hidden: true });
  fm.cvatOpenBox = el('div', { class: 'cvat-open' });
  fm.cvatCard = el('div', { class: 'card cvat-card', hidden: true }, fm.cvatInfoBox, fm.cvatScopeBox, fm.cvatOpenBox, fm.cvatDirBox, fm.cvatSendBox);
  fm.foOpenBox = el('div', { class: 'fo-open' });
  fm.editedBox = el('div', { class: 'fo-edited-box' }); // "N images edited in FiftyOne, not in the project yet" (#700)
  /* "Revisar antes de aplicar" (#706): off, the App's "Send to ActiveLabel" applies at once when nothing needs a look */
  fm.reviewFirst = el('input', { type: 'checkbox', id: 'annotate-review-first', onchange: (e) => saveReviewFirst(fm, e.target) });
  fm.prefsBox = el('p', { class: 'fo-prefs' },
    el('label', { for: 'annotate-review-first' }, fm.reviewFirst, ' ', t('annotate.review_first')),
    el('span', { class: 'muted small', id: 'annotate-review-first-help' }, ' ', t('annotate.review_first_help')));
  fm.reviewFirst.setAttribute('aria-describedby', 'annotate-review-first-help');
  fm.scopeBox = el('div', { class: 'scope-wrap' });
  fm.chooseBox = el('details', { class: 'choose-images', id: 'annotate-choose' },
    el('summary', null, t('annotate.choose')), fm.scopeBox);
  fm.sessionsBox = el('div', { class: 'sessions' });
  fm.sync = fm.syncBlock();
  fm.cvatSection = el('section', { class: 'annot-section', id: 'annotate-cvat', 'aria-labelledby': 'h-cvat' },
    el('h3', { id: 'h-cvat', class: 'sr-only' }, toolName('cvat')),
    fm.cvatCtaBox, fm.cvatCard, fm.sync.node);
  fm.fiftyoneSection = el('section', { class: 'annot-section', id: 'annotate-fiftyone', 'aria-labelledby': 'h-fiftyone' },
    el('h3', { id: 'h-fiftyone', class: 'sr-only' }, t('annotate.edit_title', { tool: toolName('fiftyone') })),
    fm.foOpenBox, fm.editedBox, fm.prefsBox, fm.chooseBox,
    el('div', { class: 'sessions-section', id: 'annotate-sessions', role: 'region', 'aria-labelledby': 'h-sessions' },
      el('h4', { id: 'h-sessions' }, t('annotate.sessions')),
      fm.sessionsBox));
}

function stage2(fm) {
  /* the scope the person chose last in this project, else all the images (never a silent "only the unannotated") */
  fm.scopeKey = `al-scope-${fm.projectId}`;
  /* redraws the CVAT card only when what it shows changed (keeps the focus) */
  fm.cvatSig = null;
  fm.ctx.cvatDraw = (force) => cvatDraw(fm, force);
  /* the sessions and the count came (here, or when the person came back to the window): draw them */
  fm.editedSig = null;
  fm.ctx.editedWatchers = fm.ctx.editedWatchers || [];
  fm.ctx.editedWatchers.push((data) => onEdited(fm, data));
}

function counts(fm) {
  return (fm.ctx.project && fm.ctx.project.counts) || {};
}
function isReady(fm, tool) {
  return tool === 'fiftyone' || !!(fm.state.tools[tool] && fm.state.tools[tool].configured);
}
function selectedIds(fm) {
  return (fm.ctx.curationSelected ? fm.ctx.curationSelected() : []);
}
function unlabeledCount(fm) {
  return Math.max(0, (counts(fm).active || 0) - (counts(fm).annotated || 0) - (counts(fm).empty || 0) - (counts(fm).preannotated || 0));
}
function issueEntries(fm) {
  return Object.entries(fm.state.issues).filter(([, n]) => n > 0);
}
function scopeCount(fm, scope) {
  if (scope === 'all') return counts(fm).active || 0;
  if (scope === 'unlabeled') return unlabeledCount(fm);
  if (scope === 'selected') return selectedIds(fm).length;
  if (scope === 'preannotated') return fm.state.pre || 0;
  return Number(fm.state.issues[fm.state.issue]) || 0;
}
function scopeAvailable(fm, scope) {
  return (scope === 'issue' ? issueEntries(fm).length > 0 : scopeCount(fm, scope) > 0);
}
function rememberScope(fm, scope) { try { localStorage.setItem(fm.scopeKey, scope); } catch (err) { /* not remembered */ } }
function defaultScope(fm) {
  let last = null;
  try { last = localStorage.getItem(fm.scopeKey); } catch (err) { /* not remembered */ }
  return last && last !== 'issue' && scopeAvailable(fm, last) ? last : 'all';
}
// ---- which images
/* CVAT: what to synchronise (whole project, one task or one job of it) */
function cvatTasks(fm) {
  return fm.ctx.tasksList || [];
}
function cvatTask(fm) {
  return cvatTasks(fm).find((x) => x.id === fm.state.cvat.task) || null;
}
function normaliseCvat(fm) {
  const c = fm.state.cvat;
  const list = cvatTasks(fm);
  if (!list.length) { c.scope = 'project'; c.task = null; c.job = null; return; }
  if (!list.some((x) => x.id === c.task)) c.task = list[0].id;
  const task = cvatTask(fm);
  if (!task.jobs.some((j) => j.n === c.job)) c.job = task.jobs.length ? task.jobs[0].n : null;
  if (c.scope === 'job' && c.job == null) c.scope = 'task';
}
function drawCvatScope(fm) {
  normaliseCvat(fm);
  const c = fm.state.cvat;
  const list = cvatTasks(fm);
  const task = cvatTask(fm);
  const focusedId = document.activeElement && /** @type {HTMLInputElement} */ (document.activeElement).name === 'cvat-scope' ? document.activeElement.id : null;
  const row = (scope, label, extra, ok = true) => {
    const id = `cvat-scope-${scope}`;
    const input = el('input', { type: 'radio', name: 'cvat-scope', id, value: scope, disabled: !ok });
    input.checked = c.scope === scope;
    input.addEventListener('change', () => { c.scope = scope; drawScope(fm); drawSend(fm); });
    return el('div', { class: `scope-row${c.scope === scope ? ' selected' : ''}${ok ? '' : ' is-disabled'}` },
      el('div', { class: 'scope-line' }, input, el('label', { for: id }, label), extra));
  };
  const taskSelect = el('select', {
    id: 'cvat-task', 'aria-label': t('sync.scope_task'), disabled: !list.length,
    onchange: (e) => { c.task = Number(e.target.value); c.job = null; if (c.scope === 'project') c.scope = 'task'; drawScope(fm); drawSend(fm); },
  }, ...list.map((x) => el('option', { value: String(x.id), selected: x.id === c.task }, `${x.name} (${num(x.active)})`)));
  const jobSelect = el('select', {
    id: 'cvat-job', 'aria-label': t('sync.scope_job'), disabled: !task || !task.jobs.length,
    onchange: (e) => { c.job = Number(e.target.value); c.scope = 'job'; drawScope(fm); drawSend(fm); },
  }, ...(task ? task.jobs : []).map((j) => el('option', { value: String(j.n), selected: j.n === c.job }, t('tasks.job_option', { n: j.n, first: num(j.first), last: num(j.last) }))));
  fill(fm.cvatScopeBox, el('fieldset', { class: 'field scope-box' },
    el('legend', null, t('sync.scope_title')),
    el('div', { class: 'scope-rows' },
      row('project', t('sync.scope_project'), el('span', { class: 'count' }, num(counts(fm).active || 0))),
      row('task', t('sync.scope_task'), taskSelect, list.length > 0),
      row('job', t('sync.scope_job'), jobSelect,list.length > 0 && !!task && task.jobs.length > 0)),
    list.length ? null : el('p', { class: 'hint' }, t('sync.no_tasks'))));
  if (focusedId) { const f = document.getElementById(focusedId); if (f) f.focus(); }
  drawOpen(fm);
}
/* the Open in CVAT / Open in FiftyOne rows (#602): what the scope chosen in CVAT opens, or why it cannot yet */
function drawOpen(fm) {
  const c = fm.state.cvat;
  const task = c.scope === 'project' ? null : cvatTask(fm);
  fill(fm.cvatOpenBox, cvatOpenRow({ link: cvatLink(fm), configured: isReady(fm, 'cvat'), task, job: c.scope === 'job' ? c.job : null, gone: !!cvatLink(fm) && cvatProjectGone(fm.page) }));
}
function drawSend(fm) {
  drawCvatSend(fm);
  drawSendDefault(fm);
}
// ---- CVAT section: link info, direction, compare
function cvatLink(fm) {
  return fm.ctx.links.find((l) => l.tool === 'cvat') || null;
}
function cvatBusy(fm) {
  return fm.ctx.jobs.some((j) => j.kind === 'sync_plan' && fm.isActive(j));
}
function drawCvatInfo(fm) {
  const link = cvatLink(fm);
  const gone = !!link && cvatProjectGone(fm.page);
  const ready = isReady(fm, 'cvat');
  const name = toolName('cvat');
  fm.cvatCtaBox.hidden = !fm.state.loaded || ready || !!link;
  fm.cvatCard.hidden = !fm.state.loaded || !(ready || link);
  if (!fm.state.loaded) return;
  fill(fm.cvatCtaBox, blockedState({ title: name, level: 4, icon: 'cvat', text: t('sync.cta_text', { tool: name }) },
    el('button', { type: 'button', class: 'btn primary', id: 'cvat-setup', onclick: () => openSetup(fm, 'cvat') }, t('sync.cta', { tool: name }))));
  const unlink = el('button', { type: 'button', class: 'btn small', onclick: async () => {
    const ok = await confirmDialog({ title: t('sync.unlink_title', { tool: name }), text: t('sync.unlink_text', { tool: name }), confirmLabel: t('sync.unlink') });
    if (!ok) return;
    try {
      await api('DELETE', `/projects/${fm.projectId}/links/cvat`);
      toast(t('sync.unlinked', { tool: name }), 'success', 4000);
      await fm.refreshProject();
      fm.sync.draw();
      drawCvatInfo(fm);
      drawCvatSend(fm);
    } catch (err) { toastError(err); }
  } }, t('sync.unlink'));
  const head = el('div', { class: 'cvat-head' },
    el('span', { class: 'session-tool' }, icon('cvat', 22), el('strong', null, name)),
    el('div', { class: 'cvat-head-actions' },
      ready ? el('button', { type: 'button', class: 'btn small', id: 'cvat-audit', onclick: openCvatAudit }, t('audit.button')) : null,
      link ? unlink : null,
      el('button', { type: 'button', class: 'btn small', 'aria-label': t('annotate.setup_for', { tool: name }), onclick: () => openSetup(fm, 'cvat') }, t('annotate.settings'))));
  const entry = fm.state.tools.cvat || {};
  /* the task list asks CVAT: when it did not answer, the connection is set up but not "connected" now (#602) */
  const down = cvatTasks(fm).some((x) => x.cvat === 'unreachable');
  const connected = ready && entry.url
    ? el('p', { class: 'muted small cvat-connected' }, t(down ? 'annotate.connected_down' : 'annotate.connected_as', { server: serverName(entry.url), user: entry.username || '?' }))
    : null;
  const facts = link
    ? el('dl', { class: 'facts link-facts' },
        el('div', null, el('dt', null, t('sync.remote_project', { tool: name })), el('dd', null,
          gone
            ? el('span', { class: 'muted' }, t('sync.remote_deleted', { name: link.remote_name || name })) /* no link to a deleted project (#695) */
            : isHttp(link.url)
            ? el('a', { href: link.url, target: '_blank', rel: 'noopener' }, link.remote_name || name, ' ', icon('external', 14))
            : el('span', null, link.remote_name || name))),
        el('div', null, el('dt', null, t('sync.images_linked')), el('dd', null, num(link.images || 0))),
        el('div', null, el('dt', null, t('sync.last')), el('dd', null, link.last_sync ? fmtDateTime(link.last_sync) : t('sync.never'))))
    : el('p', { class: 'muted' }, t('sync.creates', { tool: name }));
  fill(fm.cvatInfoBox, head, connected, facts);
}
function drawCvatDirection(fm) {
  const c = fm.state.cvat;
  const name = toolName('cvat');
  const help = el('p', { class: 'muted dir-help', id: 'cvat-dir-help', 'aria-live': 'polite' }, t(`sync.dir_${c.direction}_help`, { tool: name }));
  const focusedId = document.activeElement && /** @type {HTMLInputElement} */ (document.activeElement).name === 'cvat-direction' ? document.activeElement.id : null;
  const opts = DIRECTIONS.map((d) => {
    const id = `cvat-direction-${d}`;
    const input = el('input', { type: 'radio', name: 'cvat-direction', id, value: d, class: 'sr-only', 'aria-describedby': 'cvat-dir-help' });
    input.checked = c.direction === d;
    input.addEventListener('change', () => { c.direction = d; help.textContent = t(`sync.dir_${d}_help`, { tool: name }); });
    return el('label', { for: id, class: 'seg-opt' }, input, t(`sync.dir_${d}`, { tool: name }));
  });
  fill(fm.cvatDirBox, el('fieldset', { class: 'field' },
    el('legend', null, t('sync.dir_title')),
    el('div', { class: 'seg', role: 'radiogroup', 'aria-label': t('sync.dir_title') }, ...opts),
    help));
  if (focusedId) { const f = document.getElementById(focusedId); if (f) f.focus(); }
}
function drawCvatSend(fm) {
  if (!fm.state.loaded) { fill(fm.cvatSendBox); return; }
  fill(fm.cvatSendBox,
    el('button', { type: 'button', class: 'btn primary big', id: 'cvat-compare', disabled: cvatBusy(fm), title: cvatBusy(fm) ? t('sync.compare_busy') : null, onclick: (e) => syncCvat(fm, e.currentTarget) },
      icon('cvat', 20), t('sync.compare', { tool: toolName('cvat') })));
}
function cvatDraw(fm, force) {
  if (!fm.state.loaded) return;
  const sig = JSON.stringify([fm.ctx.links, cvatBusy(fm), isReady(fm, 'cvat'), cvatProjectGone(fm.page), (fm.ctx.tasksList || []).length, cvatTasks(fm).some((x) => x.cvat === 'unreachable'), fm.state.tools.cvat]);
  if (!force && sig === fm.cvatSig) return;
  fm.cvatSig = sig;
  drawCvatInfo(fm);
  drawCvatSend(fm);
  drawOpen(fm);
}
async function syncCvat(fm, button) {
  if (!isReady(fm, 'cvat')) { openSetup(fm, 'cvat'); return; }
  normaliseCvat(fm);
  const c = fm.state.cvat;
  const body = { scope: c.scope, direction: c.direction };
  if (c.scope !== 'project') body.task = c.task;
  if (c.scope === 'job') body.job = c.job;
  // no link yet: use the project of the same name in CVAT or create it
  if (!fm.ctx.links.some((l) => l.tool === 'cvat')) body.create = true;
  button.disabled = true;
  try {
    await fm.startSync('cvat', body);
  } catch (err) { toastError(err); } finally { drawSend(fm); }
}
function drawScope(fm) {
  if (!fm.state.loaded) return;
  drawCvatScope(fm);
  if (!fm.state.scope || !scopeAvailable(fm, fm.state.scope)) fm.state.scope = defaultScope(fm);
  if (!fm.state.issue || !fm.state.issues[fm.state.issue]) fm.state.issue = (issueEntries(fm)[0] || [''])[0];
  const focusedId = document.activeElement && /** @type {HTMLInputElement} */ (document.activeElement).name === 'annotate-scope' ? document.activeElement.id : null;
  const row = (scope, label, extra, hint) => {
    const id = `annotate-scope-${scope}`;
    const ok = scopeAvailable(fm, scope);
    const input = el('input', { type: 'radio', name: 'annotate-scope', id, value: scope, disabled: !ok, 'aria-describedby': hint && !ok ? `${id}-hint` : null });
    input.checked = fm.state.scope === scope;
    input.addEventListener('change', () => { fm.state.scope = scope; rememberScope(fm, scope); drawScope(fm); drawSend(fm); });
    return el('div', { class: `scope-row${fm.state.scope === scope ? ' selected' : ''}${ok ? '' : ' is-disabled'}` },
      el('div', { class: 'scope-line' },
        input,
        el('label', { for: id }, label),
        extra),
      hint && !ok ? el('p', { id: `${id}-hint`, class: 'hint' }, hint) : null);
  };
  const issueSelect = el('select', {
    id: 'annotate-issue', 'aria-label': t('annotate.scope_issue_pick'), disabled: !issueEntries(fm).length,
    onchange: (e) => { fm.state.issue = e.target.value; fm.state.scope = 'issue'; drawScope(fm); drawSend(fm); },
  }, ...issueEntries(fm).map(([k, n]) => el('option', { value: k, selected: k === fm.state.issue }, `${fm.issueName(k)} (${num(n)})`)));
  fill(fm.scopeBox, el('fieldset', { class: 'field scope-box' },
    el('legend', null, t('annotate.scope_title')),
    el('div', { class: 'scope-rows' },
      row('all', t('annotate.scope_all'), el('span', { class: 'count' }, num(counts(fm).active || 0))),
      row('unlabeled', t('annotate.scope_unlabeled'), el('span', { class: 'count' }, num(unlabeledCount(fm))), t('annotate.scope_unlabeled_none')),
      /* the other choices only appear when they apply (no greyed-out cards) */
      scopeAvailable(fm, 'preannotated') ? row('preannotated', t('annotate.scope_preannotated'), el('span', { class: 'count' }, num(fm.state.pre || 0))) : null,
      scopeAvailable(fm, 'selected') ? row('selected', t('annotate.scope_selected'), el('span', { class: 'count' }, num(selectedIds(fm).length))) : null,
      scopeAvailable(fm, 'issue') ? row('issue', t('annotate.scope_issue'), issueSelect) : null),
    el('p', { class: 'hint' }, t('annotate.scope_more'))));
  if (focusedId) { const f = document.getElementById(focusedId); if (f) f.focus(); }
}
function drawSendDefault(fm) {
  const n = fm.state.loaded ? scopeCount(fm, fm.state.scope) : 0;
  fill(fm.foOpenBox, fiftyoneOpenRow(fm.page, { edit: () => send(fm), count: n, primary: !leadSession(fm.state.sessions, fm.ctx.fiftyoneEdited) }));
}
/** "Edit in FiftyOne": sends the images chosen (all, unless chosen otherwise) and opens the App in a new tab. */
async function send(fm) {
  if (sayFiftyoneMissing()) return;   // #658
  const tool = 'fiftyone';
  const body = { tool, scope: fm.state.scope };
  if (fm.state.scope === 'selected') body.ids = selectedIds(fm);
  if (fm.state.scope === 'issue') body.issue = fm.state.issue;
  const button = document.getElementById('fo-open');
  if (button) /** @type {HTMLButtonElement} */ (button).disabled = true;
  const tab = reserveTab(t('cur.fo_waiting'));
  try {
    const job = await api('POST', `/projects/${fm.projectId}/annotate`, { json: body });
    if (job && job.id) fm.ctx.openWhenDone.set(job.id, tab); else dropTab(tab);
    toast(t('annotate.send_started', { tool: toolName(tool) }), 'info', 4000);
    await fm.jobStarted(job);
  } catch (err) {
    dropTab(tab);
    if (!fiftyoneError(err)) toastError(err);
  } finally {
    drawSend(fm);
  }
}
function openSetup(fm, tool) {
  return openToolSetup(tool, fm.state.tools[tool], () => loadTools(fm));
}
// ---- sessions
/** One edit session's card; `lead` fills the button of its next step, the tab's one primary (#336). */
function sessionCard(fm, s, lead = false) {
  const tool = s.tool;
  const sid = encodeURIComponent(s.id);
  const links = (s.links || []).filter((l) => l && isHttp(l.url));
  const sessionTask = s.scope === 'task' ? (fm.ctx.tasksList || []).find((x) => x.id === s.task) : null;
  const taskLabel = sessionTask ? sessionTask.name : `#${s.task}`;
  let scopeText = tr(`annotate.scope.${s.scope}`, s.scope || '');
  if (s.scope === 'issue' && s.issue) scopeText = t('annotate.scope_issue_named', { issue: fm.issueName(s.issue) });
  else if (s.scope === 'selected' && imagesOf(s) === 1) scopeText = t('annotate.scope_one');  // "Edit in FiftyOne" of one image
  else if (s.scope === 'task' && s.task != null) scopeText = s.job ? t('annotate.scope_job_named', { task: taskLabel, n: s.job }) : t('annotate.scope_task_named', { task: taskLabel });
  const legacy = !SESSION_TOOLS.includes(tool);
  const legacyTool = !TOOLS.includes(tool);  // links to a tool this version does not have are not offered
  const live = !legacy && (s.status === 'open' || s.status === 'pulled');
  const act = (label, cls, fn) => {
    const b = el('button', { type: 'button', class: `btn ${cls}` }, label);
    b.addEventListener('click', async () => {
      b.disabled = true;
      try { await fn(); } catch (err) { b.disabled = false; toastError(err); await reloadIfChanged(fm, err); }
    });
    return b;
  };
  const changes = s.diff ? (s.diff.images_changed || 0) : 0;
  const buttons = [];
  if (live) {
    buttons.push(act(s.status === 'pulled' ? t('annotate.pull_again') : t('annotate.pull'), lead && s.status === 'open' ? 'primary' : '', async () => {
      const job = await api('POST', `/projects/${fm.projectId}/annotate/${sid}/pull`);
      toast(t('annotate.pull_started'), 'info', 3000);
      await fm.jobStarted(job);
    }));
  }
  if (!legacy && s.status === 'pulled' && s.diff) {
    const apply = act(t('annotate.apply'), lead ? 'primary' : '', async () => {
      const r = await api('POST', `/projects/${fm.projectId}/annotate/${sid}/apply`);
      const a = (r && r.applied) || {};
      toast(tn('annotate.applied_n', Number(a.images_changed ?? a.images ?? changes) || 0), 'success', 6000);
      await fm.refreshProject();
      Object.values(fm.ctx.panels).forEach((panel) => panel.mounted && panel.refresh && panel.refresh());
    });
    apply.disabled = !changes;
    buttons.unshift(apply);
    if (!changes) buttons.splice(1, 0, el('span', { class: 'muted small' }, t('annotate.apply_none')));
    buttons.push(act(t('annotate.discard'), '', async () => {
      await api('POST', `/projects/${fm.projectId}/annotate/${sid}/discard`);
      toast(t('annotate.discarded'), 'success', 4000);
      await loadSessions(fm);
    }));
  }
  if (!legacy && s.status === 'applied' && s.applied && 'backup' in s.applied) {
    buttons.push(act(t('annotate.undo'), '', async () => {
      await api('POST', `/projects/${fm.projectId}/annotate/${sid}/undo`);
      toast(t('annotate.undone'), 'success', 6000);
      await fm.refreshProject();
      await loadSessions(fm);
    }));
  }
  const edited = sessionEdited(fm.ctx.fiftyoneEdited, s.id);
  if (!legacy && s.status === 'applied' && edited) {   // edited again in the App after the apply
    buttons.unshift(act(t('annotate.edited_pull'), lead ? 'primary' : '', async () => {
      const job = await api('POST', `/projects/${fm.projectId}/annotate/${sid}/pull?apply=auto`);
      toast(t('annotate.pull_started'), 'info', 3000);
      await fm.jobStarted(job);
    }));
  }
  buttons.push(el('button', { type: 'button', class: 'btn danger-outline', onclick: () => closeSession(fm, s) }, t('annotate.close')));
  const diffShown = s.status === 'pulled' && s.diff;
  return el('li', { class: `session card status-${s.status}`, id: `session-${s.id}`, tabindex: '-1', 'data-session': s.id, 'aria-label': `${toolName(tool)} · ${scopeText}` },
    el('div', { class: 'session-head' },
      el('span', { class: 'session-tool' }, icon(TOOLS.includes(tool) ? tool : 'info', 22), el('strong', null, toolName(tool))),
      el('span', { class: `sbadge sbadge-${s.status}` }, statusLabel(s.status))),
    el('p', { class: 'session-meta' },
      el('span', null, scopeText),
      el('span', { class: 'sep', 'aria-hidden': 'true' }, '·'),
      el('span', null, tn('annotate.images_n', imagesOf(s))),
      el('span', { class: 'sep', 'aria-hidden': 'true' }, '·'),
      el('time', { datetime: s.created || null }, fmtDateTime(s.created))),
    links.length && !legacyTool
      ? el('p', { class: 'session-links' }, ...links.map((l) => externalLink(l.url, { class: 'btn small' },
          links.length === 1 ? t('annotate.open_in', { tool: toolName(tool) }) : l.label || t('annotate.open_in', { tool: toolName(tool) }), icon('external', 14))))
      : null,
    legacy ? el('p', { class: 'muted' }, t('annotate.legacy_note')) : null,
    edited ? el('p', { class: 'fo-session-edited small' }, icon('fiftyone', 14), tn('annotate.edited_n', edited)) : null,
    s.status === 'open' && !legacy ? el('p', { class: 'muted' }, t('annotate.pull_hint')) : null,
    s.status === 'open' && tool === 'fiftyone' ? el('p', { class: 'muted small fo-mouse-hint' },
      /* regions by class are drawn as polygons: the hint of a semantic project leaves the boxes out (#986) */
      t(fm.ctx.project && fm.ctx.project.task === 'segmentation' && fm.ctx.project.segmentation_mode === 'semantic' ? 'annotate.fo_mouse_hint_semantic' : 'annotate.fo_mouse_hint')) : null,
    diffShown ? fm.diffView(fm.projectId, s.diff) : null,
    el('div', { class: 'session-actions' }, ...buttons));
}
async function closeSession(fm, s) {
  const ok = await new Promise((resolve) => {
    const okBtn = el('button', { type: 'submit', value: 'ok', class: 'btn danger' }, t('annotate.close_confirm'));
    const cancelBtn = el('button', { type: 'button', class: 'btn', onclick: () => dlg.close('cancel') }, t('common.cancel'));
    const dlg = el('dialog', { class: 'dialog', 'aria-label': t('annotate.close_title') },
      el('form', { method: 'dialog', class: 'dialog-body' },
        el('h2', null, t('annotate.close_title')),
        el('p', null, t('annotate.close_text')),
        el('div', { class: 'form-actions' }, cancelBtn, okBtn)));
    dlg.addEventListener('close', () => { dlg.remove(); resolve(dlg.returnValue === 'ok'); });
    document.body.appendChild(dlg);
    openModal(dlg);
    cancelBtn.focus();
  });
  if (!ok) return;
  try {
    await api('DELETE', `/projects/${fm.projectId}/annotate/${encodeURIComponent(s.id)}`);
    toast(t('annotate.closed'), 'success', 4000);
    await loadSessions(fm);
  } catch (err) { toastError(err); }
}
/** A 404/409 means the session is not what this tab shows (another tab applied, discarded or closed it): show the real state. */
async function reloadIfChanged(fm, err) {
  if (err && (err.status === 404 || err.status === 409)) await loadSessions(fm);
}
/** The line with the count of images edited in the App, and where it leads: the session that holds them. */
function drawEdited(fm) {
  const data = fm.ctx.fiftyoneEdited;
  const session = editedSession(data);
  fill(fm.editedBox, fm.state.loaded ? editedNotice(data, { id: 'fo-edited', onReview: session ? () => reveal(fm, session.id) : null }) : null);
}
function drawSessions(fm) {
  if (!fm.state.loaded) { fill(fm.sessionsBox, el('p', { class: 'muted' }, t('common.loading'))); return; }
  const lead = leadSession(fm.state.sessions, fm.ctx.fiftyoneEdited);
  fill(fm.sessionsBox, fm.state.sessions.length
    ? el('ul', { class: 'plain session-list' }, ...fm.state.sessions.map((s) => sessionCard(fm, s, s.id === lead)))
    : el('div', { class: 'empty-note' }, icon('info'), el('p', null, t('annotate.sessions_empty'))));
}
// ---- data
async function loadTools(fm) {
  try {
    const list = await api('GET', '/annotation-tools');
    fm.state.tools = {};
    (Array.isArray(list) ? list : []).forEach((x) => { fm.state.tools[x.tool] = x; });
  } catch (err) { toastError(err); }
  drawSend(fm);
  cvatDraw(fm, true);
}
async function loadPrefs(fm) {
  try {
    const prefs = await api('GET', `/projects/${fm.projectId}/annotate/prefs`);
    fm.reviewFirst.checked = !!(prefs && prefs.review_first);
  } catch (err) { if (err.status !== 404) toastError(err); }
}
async function saveReviewFirst(fm, box) {
  try {
    const prefs = await api('PUT', `/projects/${fm.projectId}/annotate/prefs`, { json: { review_first: box.checked } });
    box.checked = !!(prefs && prefs.review_first);
  } catch (err) { box.checked = !box.checked; toastError(err); }
}
async function loadSessions(fm) {
  try {
    await refreshEdited(fm.page);   // the sessions and the count of edited images, drawn by `onEdited`
  } catch (err) { toastError(err); }
  fm.state.loaded = true;
  fm.editedSig = JSON.stringify(fm.ctx.fiftyoneEdited);
  drawSessions(fm);
  drawEdited(fm);
  drawScope(fm);
  drawCvatDirection(fm);
  drawSend(fm);
  cvatDraw(fm, true);
}
function onEdited(fm, data) {
  fm.state.sessions = (data && data.sessions) || [];
  const sig = JSON.stringify(data);
  if (!fm.state.loaded || sig === fm.editedSig) return;   // nothing new: keep the cards (and the focus) as they are
  fm.editedSig = sig;
  drawSessions(fm);
  drawEdited(fm);
  drawSendDefault(fm);   // the primary moves between "Edit in FiftyOne" and a session's next step
}
async function loadTasks(fm) {
  try {
    fm.ctx.tasksList = (await api('GET', `/projects/${fm.projectId}/tasks`)).tasks || [];
  } catch (err) { if (err.status !== 404) toastError(err); }
  fm.sync.draw();
  drawScope(fm);
}
async function loadPre(fm) {
  try {
    const d = await api('GET', `/projects/${fm.projectId}/preannotations`);
    fm.state.pre = (d.tasks || []).reduce((a, x) => a + (x.unreviewed || 0), 0);
  } catch (err) { fm.state.pre = 0; }
}
async function loadIssues(fm) {
  try {
    const summary = await api('GET', `/projects/${fm.projectId}/curation`);
    fm.state.issues = (summary && summary.issues) || {};
  } catch (err) { fm.state.issues = {}; }
}
function reveal(fm, sessionId) {
  const card = sessionId ? document.getElementById(`session-${sessionId}`) : null;
  if (sessionId === 'sync') { fm.sync.reveal(); return; }
  const target = card || document.getElementById('annotate-sessions');
  if (!target) return;
  target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  if (card) { card.focus({ preventScroll: true }); card.classList.add('flash'); setTimeout(() => card.classList.remove('flash'), 2500); }
}
