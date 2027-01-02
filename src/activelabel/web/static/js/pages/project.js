// @ts-check
/* The project page: its header (open in CVAT and FiftyOne), the step bar, the activity strip, the seven steps and the page
 * object they share, and the address (#step) that follows the current step. Each step's module loads the first time the
 * step is needed (cv/project/lazy_steps.js, #2463). */
import { createActivities } from './project_jobs.js';
import { followHash } from './project_hash.js';
import { pendingNotice, readPending } from '../cv/annotations/pending_notice.js';
import { openLightbox } from '../cv/images/lightbox.js';
import { samApi } from '../cv/annotator/shapes/sam_api.js';
import { scopeInfo } from '../cv/map/cluster_scope.js';
import { issueName, taskBadge } from '../cv/common/names.js';
import { segModeOf } from '../cv/common/seg_mode.js';
import { projectSkeleton } from '../cv/project/project_skeleton.js';
import { lazyPanel, preloadStep } from '../cv/project/lazy_steps.js';
import { rememberProject } from '../shell/project_switcher.js';
import { downloadPackages } from '../cv/project/package_export.js';
import { OVERVIEW, SETTINGS, STEPS, createStepper, hashParts } from '../cv/project/stepper.js';
import { projectSummary, syncPageTitle } from '../cv/project/page_title.js';
import { loadFeatures } from '../shell/features.js';
import { editedNotice, editedSession, refreshEdited, watchEdited } from '../integrations/edited.js';
import { watchQuickEdits } from '../integrations/quick_apply.js';
import { createSync } from '../integrations/sync.js';
import { linkBadge, originBadge } from '../integrations/tools.js';
import { api } from '../shell/api.js';
import { crumbsFor, setCrumbs } from '../shell/crumbs.js';
import { dirtyDialogOpen } from '../shell/dialogs.js';
import { add, el, fill, icon } from '../shell/dom.js';
import { explained, fullName } from '../shell/explained.js';
import { num, t } from '../shell/i18n.js';
import { toastError } from '../shell/toast.js';
import { emptyState, problemRow } from '../shell/widgets.js';

/**
 * What changed when annotations came back: counts, per class, unknown classes, problems, examples.
 * @param {number} projectId The project the annotations came back to.
 * @param {any} diff What changed, as the server counts it.
 * @returns {HTMLElement} The summary of the change.
 */
export function diffView(projectId, diff) {
  const d = diff || {};
  const sign = (n, ch) => `${ch}${num(n)}`;
  const stat = (cls, n, label) => el('div', { class: `stat ${cls}` }, el('strong', null, num(n)), el('span', null, label));
  const rows = Object.entries(d.per_class || {}).filter(([, c]) => (c.added || 0) + (c.removed || 0) + (c.edited || 0) + (c.accepted || 0) > 0);
  const accepted = (d.accepted || 0) > 0;  // pre-annotations that came back reviewed (#701)
  const examples = (d.examples || []).slice(0, 20);
  const items = examples.map((x) => ({ id: x.image_id, name: x.name }));
  const unknown = d.unknown_classes || [];
  const problems = d.problems || [];
  const tags = d.tags || {};
  const tagsChanged = (tags.added || 0) + (tags.removed || 0) > 0;
  const tagChip = (x) => ((x.tags_added || 0) + (x.tags_removed || 0) > 0
    ? el('span', { class: 'tags-chip', title: t('annotate.diff_tags') }, `${t('annotate.diff_tags')} ${sign(x.tags_added || 0, '+')} ${sign(x.tags_removed || 0, '−')}`)
    : null);

  const table = rows.length
    ? el('div', { class: 'table-wrap' },
        el('table', { class: 'diff-table', 'aria-label': t('annotate.diff_per_class') },
          el('thead', null, el('tr', null,
            el('th', { scope: 'col' }, t('annotate.diff_class')),
            el('th', { scope: 'col', class: 'num' }, t('annotate.diff_added')),
            el('th', { scope: 'col', class: 'num' }, t('annotate.diff_edited')),
            el('th', { scope: 'col', class: 'num' }, t('annotate.diff_removed')),
            accepted ? el('th', { scope: 'col', class: 'num' }, t('annotate.diff_accepted')) : null)),
          el('tbody', null, ...rows.map(([name, c]) => el('tr', null,
            el('th', { scope: 'row' }, name),
            el('td', { class: 'num add' }, num(c.added || 0)),
            el('td', { class: 'num edit' }, num(c.edited || 0)),
            el('td', { class: 'num del' }, num(c.removed || 0)),
            accepted ? el('td', { class: 'num accept' }, num(c.accepted || 0)) : null)))))
    : null;

  return el('div', { class: 'diff' },
    el('div', { class: 'diff-stats' },
      stat('images', d.images_changed || 0, t('annotate.diff_images')),
      stat('add', d.added || 0, t('annotate.diff_added')),
      stat('edit', d.edited || 0, t('annotate.diff_edited')),
      stat('del', d.removed || 0, t('annotate.diff_removed')),
      accepted ? stat('accept', d.accepted, t('annotate.diff_accepted')) : null,
      (d.attributes || 0) > 0 ? stat('attrs', d.attributes, t('annotate.diff_attributes')) : null,  // label attributes (#702)
      tagsChanged ? el('div', { class: 'stat tags' }, el('strong', null, `${sign(tags.added || 0, '+')} ${sign(tags.removed || 0, '−')}`), el('span', null, t('annotate.diff_tags'))) : null),
    !(d.images_changed || 0) ? el('p', { class: 'report-line ok' }, icon('check'), t('annotate.diff_none')) : null,
    el('div', { class: 'diff-cols' },
      table ? el('div', null, el('h4', null, t('annotate.diff_per_class')), table) : null,
      examples.length
        ? el('div', null,
            el('h4', null, t('annotate.diff_examples')),
            el('ul', { class: 'plain diff-examples' }, ...examples.map((x, i) => el('li', null,
              el('button', { type: 'button', class: 'example-btn tip-row', translate: 'no', onclick: () => openLightbox(projectId, items, i) },
                fullName(el('span', { class: 'example-name' }, x.name), x.name, null),
                el('span', { class: 'example-counts' },
                  tagChip(x),
                  explained(el('span', { class: 'add' }, sign(x.added || 0, '+')), t('annotate.diff_added'), false),
                  explained(el('span', { class: 'edit' }, sign(x.edited || 0, '~')), t('annotate.diff_edited'), false),
                  explained(el('span', { class: 'del' }, sign(x.removed || 0, '−')), t('annotate.diff_removed'), false),
                  x.accepted ? explained(el('span', { class: 'accept' }, sign(x.accepted, '✓')), t('annotate.diff_accepted'), false) : null,
                  x.attributes ? explained(el('span', { class: 'attrs' }, sign(x.attributes, '≈')), t('annotate.diff_attributes'), false) : null))))))
        : null),
    unknown.length
      ? el('div', null,
          el('h4', null, t('annotate.diff_unknown')),
          el('p', { class: 'muted' }, t('annotate.diff_unknown_help')),
          el('ul', { class: 'chips static' }, ...unknown.map((c) => el('li', { class: 'chip static is-new' }, el('span', { translate: 'no' }, c), el('span', { class: 'new-mark' }, t('ann.new'))))))
      : null,
    problems.length
      ? el('div', null, el('h4', null, t('ann.problems')), el('ul', { class: 'plain problems' }, ...problems.map(problemRow)))
      : null);
}

/**
 * The state of the project page, shared by its helpers.
 * @typedef {object} ProjectView
 * @property {HTMLElement} root The element of the page.
 * @property {number} projectId The project.
 * @property {import('../shell/types').Ctx} ctx What the steps share.
 * @property {HTMLElement} headerBox The header of the step.
 * @property {HTMLElement|null} sideSlot The place of the steps in the sidebar (none in a test page).
 * @property {HTMLElement} loadingLine The skeleton shown until the project is read.
 * @property {() => void} renderStepper Redraws the step bar.
 * @property {(step: string, focus?: boolean, fromAddress?: boolean) => void} showTab Opens a step; `fromAddress` when the address already names it (no history entry).
 * @property {*} page The page object every step takes.
 * @property {() => void} pollJobs Starts following the jobs.
 * @property {() => Promise<void>} loadLinks Reads the links of the project to CVAT and FiftyOne.
 * @property {string} startStep The step in the address when the page opened.
 * @property {boolean} [mapRead] Whether the similarity map was read once for the sidebar (#2055).
 */

export function initProject() {
  const view = /** @type {ProjectView} */ ({});
  view.root = document.getElementById('project-root');
  view.projectId = (window.AL || {}).projectId;
  view.ctx = newContext(view.projectId);
  buildPage(view);
  if ((window.AL || {}).gone) { showMissing(view); return; }   // the server knows it: the page asks the API for nothing (#3773)
  startPage(view);
}

/** What the steps share before the project is read.
 *  @param {number} projectId The project.
 *  @returns {import('../shell/types').Ctx} */
function newContext(projectId) {
  return {
    id: projectId,
    project: null,
    tab: OVERVIEW,
    jobs: [],
    busy: new Set(),  // work that leaving the page would lose (an upload in progress)
    jobStatus: new Map(),
    openWhenDone: new Map(),  // job id -> the tab reserved for its App (or null)
    stopPolling: () => {},   // set when the activity strip is made
    renderHeader: () => {},  // redraws the header (set by buildPage; the stepper calls it when the step changes)
    primarySlot: () => null,  // the place for the way on in the title row (set by buildPage)
    panels: {},
    subtabs: {},  // the tabs inside each step, by step (the address names the open one, #1054)
    weightless: new Set(),  // runs whose weights just went with a deleted model (until the list says has_weights: false)
    links: [],
    syncTool: {},
    syncDismissed: new Set(),
    cvatReady: null,
    jobsSeen: false,
    openNewTask: false,  // the Overview's "Add images" asks the Images step to open the dialog once it shows (#1686)
    watchers: [],  // called after every redraw of the activity strip (the buttons that depend on running jobs)
    pendingAnnotations: null,  // report of annotation files that wait for a decision (an upload brought them), or null (#1686)
    fiftyoneEdited: null,  // answer of GET /annotate: the sessions and how many images were edited in the App (#700)
    editedWatchers: [],  // called with it each time it is read
    gone: false,
    shown: false,
    pollFailing: false,
    runCount: null,
    unread: {},  // the lists (versions, runs, models) whose read failed: their steps say so instead of "none"
    countsRead: false,  // the version and run counts were asked (the Training gate waits for them, #1955)
    runActive: 0,
    firstReads: { runs: {}, models: {} },  // the first read of each list, shared by the count and the step (#2112)
    runs: null,
    modelCount: null,
    models: null,
    currentModel: null,
    datasetCount: null,
    versions: null,
    taskNames: new Map(),
    taskTotal: 0,
    cvatTask: null,
    map: null,
    curationSelected: null,
    gallerySelected: null,
    syncDraw: null,
    cvatDraw: null,
    quickEditJobs: new Set(),
    syncNotify: new Set(),
  };

}

/** Builds the header, the step bar, the activity strip, the page object and the steps.
 *  @param {ProjectView} view */
function buildPage(view) {
  view.headerBox = el('header', { class: 'step-head' });
  view.ctx.renderHeader = () => { if (view.ctx.project) renderHeader(view); };
  view.ctx.primarySlot = () => view.headerBox.querySelector('.step-primary');
  /* the steps live in the sidebar (#860); a page without it (a test) keeps them above the panels */
  view.sideSlot = document.getElementById('side-project');
  const stepper = el('nav', { class: 'stepper', 'aria-label': t('project.steps') });
  const panelsBox = el('div', { class: 'panels' });
  /* until the project is read no step is known: the panels stay hidden (not stacked) and its skeleton is shown (#1103, #1379) */
  view.loadingLine = projectSkeleton(() => refreshProject(view));
  const jobsBox = el('section', { class: 'jobs-bar', 'aria-label': t('jobs.title') });
  const { gateDatasetNode, gateNode, hasImages, renderStepper, showTab, tabsView } = createStepper({ ctx: view.ctx, projectId: view.projectId, STEPS, stepper });
  view.renderStepper = renderStepper;
  view.showTab = showTab;
  /* The page object, built here and only here: the activity strip and the sync read it when they are made and
     add their helpers to it; then each step takes it whole. */
  view.page = {
    projectId: view.projectId, ctx: view.ctx, jobsBox, refreshProject: () => refreshProject(view), refreshCounts: () => refreshCounts(view), renderStepper, showMissing: () => showMissing(view), showTab, tabsView,
    hasImages, planIsEmpty: planIsEmpty, diffView, openLightbox, issueName,
  };
  const { pollJobs, renderJobs, ...activities } = createActivities(view.page);
  view.pollJobs = pollJobs;
  view.ctx.stopPolling = activities.stopPolling;
  Object.assign(view.page, activities);
  view.ctx.watchers.push(() => downloadPackages(view.projectId, view.ctx.jobs));
  const { loadLinks, ...sync } = createSync(view.page);
  view.loadLinks = loadLinks;
  Object.assign(view.page, sync);
  // ---- assemble
  const page = view.page;
  const order = [OVERVIEW, ...STEPS, SETTINGS];
  view.ctx.panels = Object.fromEntries(order.map((step) => [step, lazyPanel(step, page)]));   // each a stand-in until its step is needed
  add(panelsBox, view.loadingLine, gateNode, gateDatasetNode, ...order.map((s) => view.ctx.panels[s].node));
  if (view.sideSlot) fill(view.sideSlot, stepper);
  fill(view.root, view.headerBox, el('div', { class: 'project-body' }, view.sideSlot ? null : stepper, panelsBox), jobsBox);
  renderJobs();
  [view.startStep] = hashParts(); // read before anything rewrites the address
}

/** Opens the step of the address, reads the project and follows the address, the App edits and leaving the page.
 *  @param {ProjectView} view */
function startPage(view) {
  /* no step in the address (or #overview) opens the overview (#861); the links to a step (#images...) still work */
  view.ctx.tab = STEPS.includes(view.startStep) || view.startStep === SETTINGS ? view.startStep : OVERVIEW;
  /* the step's modules are asked for now, while the project is read; the step is built when they arrive */
  preloadStep(view.ctx.tab);
  view.ctx.panels[view.ctx.tab].ready().catch(() => { /* said; the step asks again when it is shown */ });
  /* FiftyOne may not be installed (#218): its buttons say so once the server answered (#658) */
  view.ctx.editedWatchers.push(() => { if (view.ctx.project) renderHeader(view); });
  refreshEdited(view.page).catch(() => { /* the count is a hint: the Annotations step asks again */ });
  watchEdited(view.page); // and again each time the person comes back from the App
  watchQuickEdits(view.page, { after: async () => {   // one image edited from the lightbox comes back by itself (#807)
    await refreshProject(view);
    await refreshEdited(view.page).catch(() => { /* the count is a hint */ });
    Object.values(view.ctx.panels).forEach((panel) => panel.mounted && panel.refresh && panel.refresh());
  } });
  loadFeatures(); // the buttons registered with fiftyoneButton are marked when it answers
  refreshProject(view).then((ok) => {
    if (!ok) return;
    view.pollJobs();
    /* the Training gate needs both counts: with runs and no version the runs stay reachable */
    Promise.all([view.ctx.panels.datasets.count(), view.ctx.panels.training.count()])
      .then(() => { view.ctx.countsRead = true; if (view.ctx.tab === 'training') view.showTab('training'); });
    view.ctx.panels.models.count();
  });
  /* back on this tab after a while: the project may have been deleted elsewhere (nothing polls while idle) */
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !view.ctx.gone) refreshProject(view); });
  /* leaving (a link, the language switch, closing the tab) in the middle of an upload, with an import report still
     waiting for a decision, with a form dialog changed (#852) or with Project settings typed and not saved, loses it: ask first */
  window.addEventListener('beforeunload', (e) => {
    if (view.ctx.busy.size || dirtyDialogOpen() || view.ctx.panels.settings?.pending?.() || document.querySelector('.report-card .options [data-action]:not([data-action="other"])')) { e.preventDefault(); e.returnValue = ''; }
  });
  /* a link to another step of this page (#annotations...) changes the step without reloading. Back and Forward to an entry
     whose query differs (?group=...) fire popstate but no hashchange, so both listen (the second finds the step shown) (#2565) */
  window.addEventListener('hashchange', () => followHash(view));
  window.addEventListener('popstate', () => followHash(view));
}

/** The Annotations step on the session that holds the edits made in the FiftyOne App.
 *  @param {ProjectView} view */
function showEdited(view) {
  const session = editedSession(view.ctx.fiftyoneEdited);
  view.showTab('annotations', true);
  setTimeout(() => view.ctx.panels.annotations.reveal(session ? session.id : null), 80);
}
/** The views whose project already asked click-to-segment to load. */
const samWarmed = new WeakSet();
/**
 * A segmentation project starts loading click-to-segment once, as it opens, when its weights are on disk: the first
 * click with S in the annotator then does not wait for the network to load (#3496). Nothing is downloaded here.
 * @param {ProjectView} view
 */
function warmSam(view) {
  const p = view.ctx.project;
  if (p?.task !== 'segmentation' || samWarmed.has(view)) return;
  samWarmed.add(view);
  samApi(p.id).warm().catch(() => {});   // the annotator asks again and says why it could not
}
/**
 * @param {ProjectView} view
 * @returns {Promise<boolean>} True when the project was read and drawn, false when it could not be read.
 */
async function refreshProject(view) {
  const links = view.loadLinks();  // read together with the project, not after it
  const map = view.mapRead ? null : readMap(view);   // read once: Explore keeps it up to date from then on
  try {
    view.ctx.project = await api('GET', `/projects/${view.projectId}`);
  } catch (err) {
    view.loadingLine.remove();
    if (err.status === 404) { showMissing(view); return false; }
    toastError(err);
    return false;
  }
  view.loadingLine.remove();
  syncPageTitle(view.ctx);
  rememberProject(view.ctx.project.id);
  warmSam(view);
  await links;
  await map;
  view.ctx.pendingAnnotations = await readPending(view.projectId);
  renderHeader(view);
  view.showTab(view.ctx.tab);  // also opens a gated step once images arrive
  return true;
}
/** Reads whether the project has a similarity map and how many clusters it has, so the overview says it from any step the
 *  page opens on, not only after Curation is opened (#2055). A map that cannot be read is left for Curation to read.
 *  @param {ProjectView} view */
async function readMap(view) {
  try {
    const state = await api('GET', `/projects/${view.projectId}/curation/similarity?points=0`);
    view.ctx.map = { ready: (state.points_count || 0) > 0, clusters: scopeInfo(state).clusters.length };
    view.mapRead = true;
  } catch (err) {
    view.mapRead = false;   // asked again with the next reading of the project
  }
}
/** Reads the project again and redraws the step summaries, without reopening a step (a step bar click can call it).
 *  @param {ProjectView} view */
async function refreshCounts(view) {
  try {
    view.ctx.project = await api('GET', `/projects/${view.projectId}`);
  } catch (err) { return; }
  view.ctx.pendingAnnotations = await readPending(view.projectId);
  view.renderStepper();
  renderHeader(view);  // its Open in FiftyOne button depends on the image count
}
/** @param {ProjectView} view */
function showMissing(view) {
  view.ctx.stopPolling();
  view.ctx.gone = true;
  if (view.sideSlot) fill(view.sideSlot);
  setCrumbs(crumbsFor('notfound', { missing: t('project.gone_title') }));   // no project: the path has no switcher to leave empty, and the crumb says what the title says
  fill(view.root, emptyState('warning', { title: t('project.gone_title'), text: t('project.gone_text'), level: 1, card: true, start: true },
    el('a', { class: 'btn primary', href: '/' }, t('notfound.back'))));
}
/** @param {ProjectView} view */
function renderHeader(view) {
  const p = view.ctx.project;
  /* the page takes the color of the task type of the project (app.css: data-task, #621) */
  document.documentElement.dataset.task = p.task;
  /* one line: the title of the step, the type and the tools of the project, its summary; the primary action of the step goes
     in `.step-primary`, at the right. The classes, the description and Edit are not here (the overview and the
     settings have them). */
  fill(view.headerBox,
    el('div', { class: 'step-title-row' },
      el('h1', { title: view.ctx.tab === OVERVIEW ? p.description || null : null, translate: view.ctx.tab === OVERVIEW ? 'no' : null }, view.ctx.tab === OVERVIEW ? p.name : t(`step.${view.ctx.tab}`)),
      taskBadge(p.task, segModeOf(p)),
      view.ctx.links.length ? view.ctx.links.map(linkBadge) : originBadge(p.origin),
      projectSummary(p) ? el('span', { class: 'step-summary', 'data-testid': 'project-summary', title: projectSummary(p) }, projectSummary(p)) : null,
      el('div', { class: 'step-primary' })),
    /* edits made in the FiftyOne App that are not in the project yet (#700): the line leads to the session */
    editedNotice(view.ctx.fiftyoneEdited, { id: 'head-edited', onReview: () => showEdited(view) }),
    /* annotation files that came with the images or were checked and not imported: the step that decides shows them itself */
    view.ctx.tab === 'annotations' ? null : pendingNotice(view.ctx.pendingAnnotations, () => { view.showTab('annotations', true); view.ctx.panels.annotations.openFiles(); }));
  const overview = view.ctx.panels && view.ctx.panels[OVERVIEW];
  if (view.ctx.tab === OVERVIEW && overview && overview.mounted) overview.refresh();   // its way on sits in the title row, which was just drawn again
}
// ---- what the steps share
/**
 * Whether a comparison found nothing to bring, send, rename or decide. A plan with only renames (a task, a class or
 * the project renamed on one side) is not empty: Apply sends or takes the names (#587).
 * @param {Object<string, *>} plan The comparison with the other tool.
 * @returns {boolean} True when there is nothing to apply.
 */
export function planIsEmpty(plan) {
  const n = (x) => (Array.isArray(x) ? x.length : x && typeof x === 'object' ? 1 : Number(x) || 0);
  return !['pull', 'push', 'add', 'conflicts', 'remove_remote', 'remove_local', 'restore_remote', 'restore_local',
    'tasks_create', 'tasks_new', 'tasks_delete', 'tasks_half_made', 'tasks_rename', 'renamed_classes', 'project_rename'].some((k) => n(plan[k]));
}
