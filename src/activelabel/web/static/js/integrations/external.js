// @ts-check
/* Annotating in an external tool from the Annotations step: CVAT tasks and FiftyOne edit sessions, their
 * setup, and bringing the annotations back. */
import { refreshEdited, sessionEdited } from './edited.js';
import { fiftyoneOpenRow } from './open.js';
import { learnTaskNames } from './task_names.js';
import { fiftyoneError, sayFiftyoneMissing } from '../shell/features.js';
import { SESSION_TOOLS, toolName } from './tools.js';
import { api } from '../shell/api.js';
import { can } from '../shell/capabilities.js';
import { el, fill, icon } from '../shell/dom.js';
import { num, t } from '../shell/i18n.js';
import { scrollToNode } from '../shell/motion.js';
import { dropTab, reserveTab } from '../shell/newtab.js';
import { toast, toastError } from '../shell/toast.js';
import { cvatDraw, drawCvatDirection, drawCvatScope, drawCvatSend, readCvatTask } from './external_cvat.js';
import { defaultScope, isReady, issueEntries, rememberScope, scopeAvailable, scopeCount, selectedIds, counts, unlabeledCount } from './external_scope.js';
import { sessionCard } from './external_sessions.js';

/**
 * The id of the edit session whose next step is the FiftyOne tab's one primary button (#336): the first one to bring
 * back (open), to apply (brought back with changes) or edited again after its apply (`edited` is the count of edited
 * images, see edited.js). Null when none waits: then "Edit in FiftyOne" is the primary.
 * @param {any[]} sessions The edit sessions, newest first.
 * @param {any} edited The answer of GET /annotate (the count of edited images by session).
 * @returns {string|null} The id of the session, or null.
 */
export function leadSession(sessions, edited) {
  const waiting = (s) => SESSION_TOOLS.includes(s.tool) && (s.status === 'open'
    || (s.status === 'pulled' && !!s.diff && (s.diff.images_changed || 0) > 0)
    || (s.status === 'applied' && sessionEdited(edited, s.id)));
  const found = (sessions || []).find(waiting);
  return found ? found.id : null;
}

/**
 * What the Annotations step needs from the project page: the fields of the object it passes to every step.
 *
 * @typedef {object} ExternalPage
 * @property {{links: {tool: string, url?: string, remote_name?: string, images?: number, last_sync?: string}[], jobs: any[], syncDismissed: Set<string>, taskNames?: Map<number, string>, taskTotal?: number, cvatTask?: any,
 *   project?: {counts?: Record<string, number>, task?: string, segmentation_mode?: string}, curationSelected?: () => string[], fiftyoneEdited?: any,
 *   panels: Record<string, {mounted?: boolean, refresh?: () => void}>, openWhenDone: Map<string, any>, cvatDraw?: (force?: boolean) => void, cvatReady?: boolean|null,
 *   editedWatchers?: ((data: any) => void)[]}} ctx The project page's shared state.
 * @property {(projectId: number, diff: object) => HTMLElement} diffView Draws a comparison of two sets of images.
 * @property {(job: object) => boolean} isActive Whether a job is queued or running.
 * @property {(issue: string) => string} issueName The name of a kind of issue, in the interface language.
 * @property {(job: object) => Promise<void>} jobStarted Follows a job that was just queued.
 * @property {number} projectId The project.
 * @property {() => Promise<void>} refreshProject Reads the project again.
 * @property {(tool: string, body?: object) => Promise<void>} startSync Queues a synchronization.
 * @property {() => {node: HTMLElement, draw: () => void, reveal: () => void, plan: () => (object|null)}} syncBlock Makes the sync block.
 */

/**
 * What the choices of the Annotations step hold.
 *
 * @typedef {object} ExternalChoices
 * @property {Record<string, {url?: string, username?: string, configured?: boolean}>} tools The login saved for each tool.
 * @property {any[]} sessions The edit sessions.
 * @property {Record<string, number>} issues How many images have each kind of issue.
 * @property {string|null} scope The images to send to FiftyOne: `all`, `unlabeled`, `selected`, `preannotated` or `issue`.
 * @property {string} issue The kind of issue chosen.
 * @property {boolean} loaded Whether the tools and sessions were read.
 * @property {{scope: string, task: number|null, job: number|null, direction: string}} cvat What to synchronize with CVAT.
 * @property {number} [pre] How many pre-annotated images wait for review.
 */

/**
 * What one block of the Annotations step keeps.
 *
 * @typedef {object} ExternalState
 * @property {ExternalPage} page What the project page gives the step.
 * @property {ExternalPage['ctx']} ctx The project page's shared state.
 * @property {ExternalPage['diffView']} diffView Draws a comparison of two sets of images.
 * @property {ExternalPage['isActive']} isActive Whether a job is queued or running.
 * @property {ExternalPage['issueName']} issueName The name of a kind of issue.
 * @property {ExternalPage['jobStarted']} jobStarted Follows a job that was just queued.
 * @property {number} projectId The project.
 * @property {ExternalPage['refreshProject']} refreshProject Reads the project again.
 * @property {ExternalPage['startSync']} startSync Queues a synchronization.
 * @property {ExternalChoices} state The choices and what was read.
 * @property {HTMLElement} cvatScopeBox The scope of the synchronization.
 * @property {HTMLElement} cvatInfoBox The link and the connection.
 * @property {HTMLElement} cvatDirBox The direction of the synchronization.
 * @property {HTMLElement} cvatSendBox The button that compares.
 * @property {HTMLElement} cvatCtaBox The invitation to connect CVAT.
 * @property {HTMLElement} cvatOpenBox The links that open CVAT.
 * @property {HTMLElement} cvatCard The CVAT card.
 * @property {HTMLElement} foOpenBox The button that opens FiftyOne.
 * @property {HTMLInputElement} reviewFirst Whether to review before applying (#706): off, the App's "Send to ActiveLabel" applies at once when nothing needs a look.
 * @property {HTMLElement} prefsBox The preferences.
 * @property {HTMLElement} scopeBox The images to send to FiftyOne.
 * @property {HTMLDetailsElement} chooseBox Holds `scopeBox`.
 * @property {HTMLElement} sessionsBox The edit sessions.
 * @property {ReturnType<ExternalPage['syncBlock']>} sync The sync block.
 * @property {HTMLElement} cvatSection The CVAT tab.
 * @property {HTMLElement} fiftyoneSection The FiftyOne tab.
 * @property {string} scopeKey Where the last scope chosen is remembered.
 * @property {string|null} cvatSig What the CVAT card showed last (it is drawn again only when that changes, to keep the focus).
 * @property {boolean} [cvatGone] Whether the card knew the linked CVAT project was deleted when it was drawn last (#3475).
 * @property {any} [cvatPickers] The task and job pickers of the CVAT scope, made on first use.
 * @property {string|null} editedSig What the sessions showed last.
 * @property {() => void} [drawScope] Draws the choice of images again.
 * @property {() => void} [drawSend] Draws the buttons that send again.
 * @property {() => Promise<void>} [loadSessions] Reads the sessions again.
 * @property {() => Promise<void>} [loadTools] Reads the saved logins again.
 * @property {SyncLead} [lead] What leads Import and sync now, with its one primary button (#4095).
 * @property {() => SyncLead} [markLead] Works out what leads and tells the step.
 * @property {(lead: SyncLead) => void} [onLead] Tells the step what leads, so its files button is primary only then.
 */

/**
 * What leads Import and sync (#4095): a FiftyOne session waiting for its next step, else the comparison with CVAT once its
 * login is saved, else importing files.
 * @typedef {'session'|'cvat'|'files'} SyncLead
 */

/**
 * Works out what leads Import and sync, keeps it on the block and tells the step when it changed.
 * @param {ExternalState} block The step's state.
 * @returns {SyncLead} What leads.
 */
function markLead(block) {
  /** @type {SyncLead} */
  const lead = leadSession(block.state.sessions, block.ctx.fiftyoneEdited) ? 'session' : isReady(block, 'cvat') ? 'cvat' : 'files';
  if (lead !== block.lead) { block.lead = lead; block.onLead?.(lead); }
  return lead;
}

/** The CVAT and FiftyOne tabs of the Annotations step (tasks to annotate, edit sessions, the sync block).
 *  `page` is the object of the project page; it also brings diffView and issueName from the layers above.
 *
 * @param {ExternalPage} page What the project page gives the step.
 * @param {(lead: SyncLead) => void} [onLead] Told what leads Import and sync each time it changes (#4095).
 * @returns {object} The block: its two sections and the functions the step calls.
 */
export function annotateBlock(page, onLead) {
  const block = createState(page);
  block.onLead = onLead;
  block.markLead = () => markLead(block);
  block.drawScope = () => drawScope(block);
  block.drawSend = () => drawSend(block);
  block.loadSessions = () => loadSessions(block);
  block.loadTools = () => loadTools(block);
  block.ctx.cvatDraw = (force) => cvatDraw(block, force);   /* redraws the CVAT card only when what it shows changed (keeps the focus) */
  /* the sessions and the count came (here, or when the person came back to the window): draw them */
  block.ctx.editedWatchers = block.ctx.editedWatchers || [];
  block.ctx.editedWatchers.push((data) => onEdited(block, data));
  return {
    cvatSection: block.cvatSection,
    fiftyoneSection: block.fiftyoneSection,
    reveal: (sessionId) => reveal(block, sessionId),
    mount: async () => { block.sync.draw(); await Promise.all([loadTools(block), loadIssues(block), loadTasks(block), loadPre(block), loadPrefs(block)]); await loadSessions(block); },
    refresh: async () => { block.sync.draw(); await Promise.all([loadTools(block), loadIssues(block), loadTasks(block), loadPre(block)]); await loadSessions(block); },
    show: async () => { await Promise.all([loadTools(block), loadIssues(block), loadTasks(block), loadPre(block)]); drawScope(block); drawSend(block); },
    /** whether the CVAT login is saved (the pre-annotation review button needs it) */
    cvatReady: () => isReady(block, 'cvat'),
    /** the CVAT tab with one task chosen (review of its pre-annotations) */
    focusCvatTask: async (taskId) => { block.state.cvat.scope = 'task'; block.state.cvat.task = taskId; block.state.cvat.job = null; try { await readCvatTask(block); } catch (err) { toastError(err); } drawScope(block); drawSend(block); },
    /** the FiftyOne tab with a scope chosen */
    focusScope: async (scope) => { await loadPre(block); block.state.scope = scope; block.chooseBox.open = true; drawScope(block); drawSend(block); },
  };
}

/**
 * Makes the state of the step with the nodes of both tabs.
 *
 * @param {ExternalPage} page What the project page gives the step.
 * @returns {ExternalState} The state; `drawScope`, `drawSend` and `loadSessions` are set by the caller.
 */
function createState(page) {
  const cvatScopeBox = el('div', { class: 'scope-wrap' });
  const cvatInfoBox = el('div', { class: 'cvat-info' });
  const cvatDirBox = el('div', { class: 'cvat-dir' });
  const cvatSendBox = el('div', { class: 'send-row' });
  const cvatCtaBox = el('div', { class: 'cvat-cta', hidden: true });
  const cvatOpenBox = el('div', { class: 'cvat-open' });
  const cvatCard = el('div', { class: 'card cvat-card', hidden: true }, cvatInfoBox, cvatScopeBox, cvatOpenBox, cvatDirBox, cvatSendBox);
  const foOpenBox = el('div', { class: 'fo-open' });
  const reviewFirst = el('input', { type: 'checkbox', id: 'annotate-review-first' });
  const prefsBox = el('div', { class: 'fo-prefs' },
    el('label', { for: 'annotate-review-first' }, reviewFirst, ' ', t('annotate.review_first')),
    el('p', { class: 'muted small fo-prefs-help', id: 'annotate-review-first-help' }, t('annotate.review_first_help')));   // the help on its own line (#2088)
  reviewFirst.setAttribute('aria-describedby', 'annotate-review-first-help');
  const scopeBox = el('div', { class: 'scope-wrap' });
  const chooseBox = el('details', { class: 'choose-images', id: 'annotate-choose' },
    el('summary', null, t('annotate.choose')), scopeBox);
  const sessionsBox = el('div', { class: 'sessions' });
  const sync = page.syncBlock();
  const cvatSection = el('section', { class: 'annot-section', id: 'annotate-cvat' }, cvatCtaBox, cvatCard, sync.node);
  const fiftyoneSection = el('section', { class: 'annot-section', id: 'annotate-fiftyone' },
    foOpenBox, prefsBox, chooseBox,
    el('div', { class: 'sessions-section', id: 'annotate-sessions', role: 'region', 'aria-labelledby': 'h-sessions' },
      el('h4', { id: 'h-sessions' }, t('annotate.sessions')),
      sessionsBox));
  /** @type {ExternalState} */
  const block = {
    page, ctx: page.ctx, diffView: page.diffView, isActive: page.isActive, issueName: page.issueName, jobStarted: page.jobStarted, projectId: page.projectId,
    refreshProject: page.refreshProject, startSync: page.startSync,
    state: { tools: {}, sessions: [], issues: {}, scope: null, issue: '', loaded: false, cvat: { scope: 'project', task: null, job: null, direction: 'both' } },
    cvatScopeBox, cvatInfoBox, cvatDirBox, cvatSendBox, cvatCtaBox, cvatOpenBox, cvatCard, foOpenBox,
    reviewFirst, prefsBox, scopeBox, chooseBox, sessionsBox, sync, cvatSection, fiftyoneSection,
    scopeKey: `al-scope-${page.projectId}`,   /* the scope the person chose last in this project, else all the images (never a silent "only the unannotated") */
    cvatSig: null, editedSig: null,
  };
  /* "Revisar antes de aplicar" (#706): off, the App's "Send to ActiveLabel" applies at once when nothing needs a look */
  reviewFirst.addEventListener('change', (e) => saveReviewFirst(block, /** @type {HTMLInputElement} */ (e.target)));
  return block;
}

/**
 * Draws the buttons that send: the CVAT one and the FiftyOne one.
 * @param {ExternalState} block The step's state.
 */
function drawSend(block) {
  drawCvatSend(block);
  drawSendDefault(block);
}
/**
 * Draws the choice of the images to send, in CVAT and in FiftyOne.
 * @param {ExternalState} block The step's state.
 * @returns {void}
 */
function drawScope(block) {
  if (!block.state.loaded) return;
  drawCvatScope(block);
  if (!block.state.scope || !scopeAvailable(block, block.state.scope)) block.state.scope = defaultScope(block);
  if (!block.state.issue || !block.state.issues[block.state.issue]) block.state.issue = (issueEntries(block)[0] || [''])[0];
  const focusedId = document.activeElement && /** @type {HTMLInputElement} */ (document.activeElement).name === 'annotate-scope' ? document.activeElement.id : null;
  const row = (scope, label, extra, hint) => {
    const id = `annotate-scope-${scope}`;
    const ok = scopeAvailable(block, scope);
    const input = el('input', { type: 'radio', name: 'annotate-scope', id, value: scope, disabled: !ok, 'aria-describedby': hint && !ok ? `${id}-hint` : null });
    input.checked = block.state.scope === scope;
    input.addEventListener('change', () => { block.state.scope = scope; rememberScope(block, scope); drawScope(block); drawSend(block); });
    return el('div', { class: `scope-row${block.state.scope === scope ? ' selected' : ''}${ok ? '' : ' is-disabled'}` },
      el('div', { class: 'scope-line' },
        input,
        el('label', { for: id }, label),
        extra),
      hint && !ok ? el('p', { id: `${id}-hint`, class: 'hint' }, hint) : null);
  };
  const issueSelect = el('select', {
    id: 'annotate-issue', 'aria-label': t('annotate.scope_issue_pick'), disabled: !issueEntries(block).length,
    onchange: (e) => { block.state.issue = e.target.value; block.state.scope = 'issue'; drawScope(block); drawSend(block); },
  }, ...issueEntries(block).map(([k, n]) => el('option', { value: k, selected: k === block.state.issue }, `${block.issueName(k)} (${num(n)})`)));
  fill(block.scopeBox, el('fieldset', { class: 'field scope-box' },
    el('legend', null, t('annotate.scope_title')),
    el('div', { class: 'scope-rows' },
      row('all', t('annotate.scope_all'), el('span', { class: 'count' }, num(counts(block).active || 0))),
      row('unlabeled', t('annotate.scope_unlabeled'), el('span', { class: 'count' }, num(unlabeledCount(block))), t('annotate.scope_unlabeled_none')),
      /* the other choices only appear when they apply (no grayed-out cards) */
      scopeAvailable(block, 'preannotated') ? row('preannotated', t('annotate.scope.preannotated'), el('span', { class: 'count' }, num(block.state.pre || 0))) : null,
      scopeAvailable(block, 'selected') ? row('selected', t('annotate.scope_selected'), el('span', { class: 'count' }, num(selectedIds(block).length))) : null,
      scopeAvailable(block, 'issue') ? row('issue', t('annotate.scope_issue'), issueSelect) : null),
    el('p', { class: 'hint' }, t('annotate.scope_more'))));
  if (focusedId) { const f = document.getElementById(focusedId); if (f) f.focus(); }
}
/**
 * Draws the FiftyOne button, with the count of the images chosen; never the primary of Import and sync, where importing
 * files, the comparison with CVAT or a session's next step leads (#4095).
 * @param {ExternalState} block The step's state.
 */
function drawSendDefault(block) {
  const n = block.state.loaded ? scopeCount(block, block.state.scope) : 0;
  fill(block.foOpenBox, fiftyoneOpenRow(block.page, { edit: () => send(block), count: n, primary: false }));
  /* the App only shows keypoints and values: "review before applying", the choice of images and the sessions have nothing to do (#2356) */
  const project = /** @type {*} */ (block.ctx.project);   // read with its capabilities
  const viewOnly = !!(project && project.capabilities) && !can(project, 'fiftyone_edit');
  block.prefsBox.hidden = viewOnly;
  block.chooseBox.hidden = viewOnly;
  const sessions = block.fiftyoneSection.querySelector('#annotate-sessions');
  if (sessions) /** @type {HTMLElement} */ (sessions).hidden = viewOnly;
}
/**
 * "Edit in FiftyOne": sends the images chosen (all, unless chosen otherwise) and opens the App in a new tab.
 *
 * @param {ExternalState} block The step's state.
 */
async function send(block) {
  if (sayFiftyoneMissing()) return;   // #658
  const tool = 'fiftyone';
  const body = { tool, scope: block.state.scope };
  if (block.state.scope === 'selected') body.ids = selectedIds(block);
  if (block.state.scope === 'issue') body.issue = block.state.issue;
  const button = document.getElementById('fo-open');
  if (button) /** @type {HTMLButtonElement} */ (button).disabled = true;
  const tab = reserveTab(t('cur.fo_waiting'));
  try {
    const job = await api('POST', `/projects/${block.projectId}/annotate`, { json: body });
    if (job && job.id) block.ctx.openWhenDone.set(job.id, tab); else dropTab(tab);
    toast(t('annotate.send_started', { tool: toolName(tool) }), 'info', 4000);
    await block.jobStarted(job);
  } catch (err) {
    dropTab(tab);
    if (!fiftyoneError(err)) toastError(err);
  } finally {
    drawSend(block);
  }
}
// ---- sessions
/**
 * Draws the cards of the edit sessions, or the note that there is none.
 * @param {ExternalState} block The step's state.
 */
function drawSessions(block) {
  if (!block.state.loaded) { fill(block.sessionsBox, el('p', { class: 'muted' }, t('common.loading'))); return; }
  const lead = leadSession(block.state.sessions, block.ctx.fiftyoneEdited);
  fill(block.sessionsBox, block.state.sessions.length
    ? el('ul', { class: 'plain session-list' }, ...block.state.sessions.map((s) => sessionCard(block, s, s.id === lead)))
    : el('div', { class: 'empty-note' }, icon('info'), el('p', null, t('annotate.sessions_empty'))));
}
// ---- data
/**
 * Reads the login saved for each tool and draws the buttons and the CVAT card.
 * @param {ExternalState} block The step's state.
 */
async function loadTools(block) {
  try {
    const list = await api('GET', '/annotation-tools');
    block.state.tools = {};
    (Array.isArray(list) ? list : []).forEach((x) => { block.state.tools[x.tool] = x; });
  } catch (err) { toastError(err); }
  drawSend(block);
  cvatDraw(block, true);
}
/**
 * Reads whether the project reviews before applying.
 * @param {ExternalState} block The step's state.
 */
async function loadPrefs(block) {
  try {
    const prefs = await api('GET', `/projects/${block.projectId}/annotate/prefs`);
    block.reviewFirst.checked = !!(prefs && prefs.review_first);
  } catch (err) { if (err.status !== 404) toastError(err); }
}
/**
 * Saves whether the project reviews before applying; the box goes back if it fails.
 * @param {ExternalState} block The step's state.
 * @param {HTMLInputElement} box The checkbox.
 * @returns {Promise<void>} Resolves when saved (or put back).
 */
async function saveReviewFirst(block, box) {
  try {
    const prefs = await api('PUT', `/projects/${block.projectId}/annotate/prefs`, { json: { review_first: box.checked } });
    box.checked = !!(prefs && prefs.review_first);
  } catch (err) { box.checked = !box.checked; toastError(err); }
}
/**
 * Reads the sessions and the count of edited images, and draws everything that shows them.
 * @param {ExternalState} block The step's state.
 */
async function loadSessions(block) {
  try {
    await refreshEdited(block.page);   // the sessions and the count of edited images, drawn by `onEdited`
  } catch (err) { toastError(err); }
  block.state.loaded = true;
  block.editedSig = JSON.stringify(block.ctx.fiftyoneEdited);
  drawSessions(block);
  learnTaskNames(block.ctx, block.projectId, block.state.sessions.map((s) => (s.scope === 'task' ? s.task : null))).then((added) => { if (added) drawSessions(block); });
  drawScope(block);
  drawCvatDirection(block);
  drawSend(block);
  cvatDraw(block, true);
}
/**
 * Draws the sessions when the count of edited images came and something changed.
 * @param {ExternalState} block The step's state.
 * @param {any} data The answer of GET /annotate.
 */
function onEdited(block, data) {
  block.state.sessions = (data && data.sessions) || [];
  const sig = JSON.stringify(data);
  if (!block.state.loaded || sig === block.editedSig) return;   // nothing new: keep the cards (and the focus) as they are
  block.editedSig = sig;
  drawSessions(block);
  drawSend(block);   // the primary moves between importing files, the comparison with CVAT and a session's next step (#4095)
}
/**
 * Reads the tasks of the project and draws what lists them.
 * @param {ExternalState} block The step's state.
 */
async function loadTasks(block) {
  try {
    await readCvatTask(block);
  } catch (err) { if (err.status !== 404) toastError(err); }
  block.sync.draw();
  drawScope(block);
}
/**
 * Reads how many pre-annotated images wait for review.
 * @param {ExternalState} block The step's state.
 */
async function loadPre(block) {
  try {
    const d = await api('GET', `/projects/${block.projectId}/preannotations?unreviewed_only=true`);   // not every task and job (#2583)
    block.state.pre = d.unreviewed || 0;
  } catch (err) { block.state.pre = 0; }
}
/**
 * Reads how many images have each kind of issue.
 * @param {ExternalState} block The step's state.
 */
async function loadIssues(block) {
  try {
    const summary = await api('GET', `/projects/${block.projectId}/curation`);
    block.state.issues = (summary && summary.issues) || {};
  } catch (err) { block.state.issues = {}; }
}
/**
 * Brings a session card, the sync block or the list of sessions into view.
 * @param {ExternalState} block The step's state.
 * @param {string} [sessionId] The session to show, `sync` for the sync block, or none for the list.
 */
function reveal(block, sessionId) {
  const card = sessionId ? document.getElementById(`session-${sessionId}`) : null;
  if (sessionId === 'sync') { block.sync.reveal(); return; }
  const target = card || document.getElementById('annotate-sessions');
  if (!target) return;
  scrollToNode(target);
  if (card) { card.focus({ preventScroll: true }); card.classList.add('flash'); setTimeout(() => card.classList.remove('flash'), 2500); }
}
